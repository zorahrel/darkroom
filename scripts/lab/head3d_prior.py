"""Prior per head3d. Pose e profondita' da VGGT (Wang et al., CVPR 2025) sui fotogrammi mascherati: testa sola, sfondo e
busto neri, cosi' la rete vede un oggetto fermo e una camera che gira, non uno sfondo fermo.
Profondita' monoculare da Sapiens (Khirodkar et al., ECCV 2024), addestrato su persone.
Gira sul PC (PyTorch puro e torchscript, niente nvcc). Pesi scaricati da Hugging Face, le foto restano in locale.

Prova del 18/12 sulla scansione 08/12: le pose VGGT distano dai punti del viso 10,9 gradi di mediana (p90 22, max 147)
e il modello addestrato con quelle crolla (1422 splat, nessun viso nei render): sulla pelle con poca trama e la
luce fioca VGGT non tiene, le pose restano al bundle adjustment."""
import numpy as np
import cv2

SIDE = 518  # lato d'ingresso di VGGT, multiplo della patch 14


def _pad(img, lab):
    """Testa su nero, lato lungo 518, quadrato con il centro ottico al centro (VGGT lo presume li')."""
    h, w = lab.shape
    x = img * (lab == 1)[..., None]
    sc = SIDE / max(h, w)
    nw, nh = max(14, round(w * sc / 14) * 14), max(14, round(h * sc / 14) * 14)
    x = cv2.resize(x, (nw, nh), interpolation=cv2.INTER_AREA)
    out = np.zeros((SIDE, SIDE, 3), np.uint8)
    y0, x0 = (SIDE - nh) // 2, (SIDE - nw) // 2
    out[y0:y0 + nh, x0:x0 + nw] = x
    return out, (y0, x0, nh, nw)


def chunks(kinds, size=90):
    """Gruppi da passare insieme: le foto (poche, nitide, angoli estremi) in tutti come ancore, il video diviso."""
    anchors = [k for k, kind in enumerate(kinds) if kind != "video"]
    video = [k for k, kind in enumerate(kinds) if kind == "video"]
    step = max(1, size - len(anchors))
    groups = [anchors + video[i:i + step] for i in range(0, len(video), step)]
    return groups or [anchors]


def predict(imgs, labs, kinds, log=print, size=90):
    """Ritorna per ogni fotogramma (R, t) camera-da-mondo nel riferimento del suo gruppo, indice del gruppo e profondita'
    alla risoluzione del fotogramma (scala arbitraria, 0 fuori dalla testa)."""
    import torch
    from vggt.models.vggt import VGGT
    from vggt.utils.pose_enc import pose_encoding_to_extri_intri
    dev = "cuda"
    model = VGGT.from_pretrained("facebook/VGGT-1B").to(dev).eval()
    dtype = torch.bfloat16 if torch.cuda.get_device_capability()[0] >= 8 else torch.float16
    N = len(imgs)
    R, t, grp, depth = [None] * N, [None] * N, [None] * N, [None] * N
    for g, idx in enumerate(chunks(kinds, size)):
        packed = [_pad(imgs[k], labs[k]) for k in idx]
        x = torch.from_numpy(np.stack([p[0] for p in packed])).to(dev).permute(0, 3, 1, 2).float() / 255
        with torch.no_grad(), torch.autocast("cuda", dtype=dtype):
            toks, ps_idx = model.aggregator(x[None])
            pose_enc = model.camera_head(toks)[-1]
            dmap, _ = model.depth_head(toks, x[None], ps_idx)
        ext, _ = pose_encoding_to_extri_intri(pose_enc.float(), (SIDE, SIDE))
        ext, dmap = ext[0].cpu().numpy(), dmap[0, ..., 0].float().cpu().numpy()
        for j, k in enumerate(idx):
            if R[k] is not None:  # ancora gia' presa dal primo gruppo
                continue
            R[k], t[k], grp[k] = ext[j][:, :3], ext[j][:, 3], g
            y0, x0, nh, nw = packed[j][1]
            h, w = labs[k].shape
            d = cv2.resize(dmap[j, y0:y0 + nh, x0:x0 + nw], (w, h), interpolation=cv2.INTER_LINEAR)
            depth[k] = np.where(labs[k] == 1, d, 0).astype(np.float32)
        log(f"VGGT gruppo {g}: {len(idx)} fotogrammi")
        del toks, dmap
        torch.cuda.empty_cache()
    del model
    torch.cuda.empty_cache()
    return R, t, grp, depth


def poses_and_depth(imgs, labs, kinds, Rt, tt, log=print, size=90):
    """Pose VGGT portate nel riferimento del bundle adjustment (gruppo per gruppo) e scarto in gradi."""
    from head3d_geom import align_poses
    R, t, grp, depth = predict(imgs, labs, kinds, log, size)
    Rn, tn, diff = [None] * len(R), [None] * len(R), np.zeros(len(R))
    for g in sorted(set(grp)):
        ks = [k for k in range(len(R)) if grp[k] == g]
        a, b, d = align_poses([R[k] for k in ks], [t[k] for k in ks], [Rt[k] for k in ks], [tt[k] for k in ks])
        for j, k in enumerate(ks):
            Rn[k], tn[k], diff[k] = a[j], b[j], d[j]
    return Rn, tn, diff, depth


def sapiens_depth(imgs, labs, log=print, size="1b"):
    """Profondita' relativa per fotogramma (torchscript, 1024x768), 0 fuori dalla testa. Il segno non e' garantito:
    lo fissa landmark_fit contro i punti del viso."""
    import torch
    from huggingface_hub import hf_hub_download, list_repo_files
    repo = f"facebook/sapiens-depth-{size}-torchscript"
    f = next(n for n in list_repo_files(repo) if n.endswith((".pt2", ".pt")))
    model = torch.jit.load(hf_hub_download(repo, f)).eval().cuda()
    mean = torch.tensor([123.675, 116.28, 103.53], device="cuda")[:, None, None]
    std = torch.tensor([58.395, 57.12, 57.375], device="cuda")[:, None, None]
    out = []
    for im, lab in zip(imgs, labs):
        h, w = lab.shape
        x = torch.from_numpy(cv2.resize(im, (768, 1024), interpolation=cv2.INTER_AREA)).cuda().permute(2, 0, 1).float()
        with torch.no_grad(), torch.autocast("cuda", dtype=torch.bfloat16):
            d = model(((x - mean) / std)[None])
        d = torch.nn.functional.interpolate(d.float(), (h, w), mode="bilinear", align_corners=False)[0, 0].cpu().numpy()
        out.append(np.where(lab == 1, d, 0).astype(np.float32))
    log(f"Sapiens {size}: {len(out)} profondita'")
    del model
    torch.cuda.empty_cache()
    return out


def landmark_fit(depths, X, Ks, Rs, ts):
    """Quanto il prior somiglia alla profondita' vera dei 478 punti del viso (Pearson per fotogramma), e il segno.
    Ritorna (profondita' orientate: piu' grande = piu' lontano, correlazioni)."""
    out, rs = [], []
    for d, K, R, t in zip(depths, Ks, Rs, ts):
        c = np.asarray(X) @ np.asarray(R).T + np.asarray(t)
        u = np.clip((K[0][0] * c[:, 0] / c[:, 2] + K[0][2]).astype(int), 0, d.shape[1] - 1)
        v = np.clip((K[1][1] * c[:, 1] / c[:, 2] + K[1][2]).astype(int), 0, d.shape[0] - 1)
        p, ok = d[v, u], d[v, u] != 0
        r = float(np.corrcoef(p[ok], c[ok, 2])[0, 1]) if ok.sum() > 50 else 0.0
        out.append(d if r >= 0 else np.where(d != 0, -d, 0).astype(np.float32))
        rs.append(abs(r))
    return out, np.array(rs)
