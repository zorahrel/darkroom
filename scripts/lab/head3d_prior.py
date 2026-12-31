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


# --- prior generativo di testa intera (FaceLift o un altro .ply di splat 3DGS) -------------------------

def read_ply(path):
    """Splat 3DGS standard (x y z, f_dc, opacity logit, scale log, rot wxyz) nel formato di read_splat."""
    from plyfile import PlyData
    v = PlyData.read(path)["vertex"]
    xyz = np.stack([v["x"], v["y"], v["z"]], 1).astype(np.float64)
    rgb = np.clip(0.5 + 0.28209479177387814 * np.stack([v[f"f_dc_{i}"] for i in range(3)], 1), 0, 1)
    alpha = 1 / (1 + np.exp(-np.asarray(v["opacity"], np.float64)))
    scale = np.exp(np.stack([v[f"scale_{i}"] for i in range(3)], 1).astype(np.float64))
    q = np.stack([v[f"rot_{i}"] for i in range(4)], 1).astype(np.float64)
    return xyz, scale, q / (np.linalg.norm(q, axis=1, keepdims=True) + 1e-12), rgb, alpha


def umeyama(A, B):
    """s, R, t con B ~= s R A + t (minimi quadrati)."""
    A, B = np.asarray(A, np.float64), np.asarray(B, np.float64)
    ma, mb = A.mean(0), B.mean(0)
    a, b = A - ma, B - mb
    U, S, Vt = np.linalg.svd(b.T @ a / len(A))
    D = np.diag([1, 1, np.sign(np.linalg.det(U @ Vt))])
    R = U @ D @ Vt
    s = float(np.trace(np.diag(S) @ D) / (a ** 2).sum(1).mean())
    return s, R, mb - s * R @ ma


def transform_model(model, s, R, t):
    xyz, scale, q, rgb, alpha = model
    w, x, y, z = q.T
    Rq = np.stack([1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
                   2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
                   2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)], 1).reshape(-1, 3, 3)
    q2 = _mat_to_quat(R[None] @ Rq)
    return xyz @ (s * R).T + t, scale * s, q2, rgb, alpha


def _mat_to_quat(M):
    import cv2 as _cv
    out = []
    for m in M:
        r = _cv.Rodrigues(m)[0].ravel()
        a = np.linalg.norm(r)
        ax = r / a if a > 1e-12 else np.array([1.0, 0, 0])
        out.append(np.r_[np.cos(a / 2), np.sin(a / 2) * ax])
    return np.array(out)


def render_depth(model, R, t, K, w, h):
    """Colore (uint8), alpha e profondita' attesa di un modello splat, camera OpenCV."""
    import torch
    from gsplat import rasterization
    xyz, scale, q, rgb, alpha = (torch.tensor(np.asarray(a), dtype=torch.float32, device="cuda") for a in model)
    V = torch.eye(4, device="cuda")
    V[:3, :3], V[:3, 3] = torch.tensor(R, dtype=torch.float32), torch.tensor(t, dtype=torch.float32)
    out, a, _ = rasterization(xyz, q, scale, alpha.reshape(-1), rgb, V[None], torch.tensor(K, dtype=torch.float32, device="cuda")[None],
                              w, h, render_mode="RGB+ED", packed=False)
    o = out[0].cpu().numpy()
    return (np.clip(o[..., :3], 0, 1) * 255).astype(np.uint8), a[0, ..., 0].cpu().numpy(), o[..., 3]


def axis_rotations():
    """Le 24 rotazioni che mandano gli assi in assi (permutazioni con segno, determinante +1)."""
    import itertools
    out = []
    for perm in itertools.permutations(range(3)):
        for sg in itertools.product((1.0, -1.0), repeat=3):
            R = np.zeros((3, 3))
            R[range(3), perm] = sg
            if np.linalg.det(R) > 0:
                out.append(R)
    return out


def align_prior(model, cam, X, detect, log=print):
    """Porta il prior nel riferimento della testa: render dalla sua camera frontale, punti MediaPipe sul render,
    sollevati in 3D con la profondita' del render, similarita' sui 478 punti della scansione."""
    w2c = np.asarray(cam["w2c"], np.float64)
    w, h = int(cam.get("w", 512)), int(cam.get("h", 512))
    K = np.array([[cam["fx"], 0, cam["cx"]], [0, cam["fy"], cam["cy"]], [0, 0, 1]], np.float64)
    img, a, d = render_depth(model, w2c[:3, :3], w2c[:3, 3], K, w, h)
    lm = detect(img)
    if lm is None:
        # prior con un altro riferimento (LAM: spazio canonico di FLAME): stessa distanza, le 24 orientazioni
        # degli assi; si tiene quella col viso dritto (fronte sopra il mento) e gli occhi piu' distanti, cioe' la piu' frontale
        xyz = np.asarray(model[0], np.float64)
        c = (np.percentile(xyz, 2, 0) + np.percentile(xyz, 98, 0)) / 2
        dist = float((w2c[:3, :3] @ c + w2c[:3, 3])[2])
        best = None
        for Rc in axis_rotations():
            tc = -Rc @ c + np.array([0.0, 0.0, dist])
            im_, a_, d_ = render_depth(model, Rc, tc, K, w, h)
            l_ = detect(im_)
            if l_ is None or l_[10][1] >= l_[152][1]:
                continue
            sc = abs(l_[263][0] - l_[33][0])
            if best is None or sc > best[0]:
                best = (sc, Rc, tc, im_, a_, d_, l_)
        if best is None:
            raise SystemExit("prior: nessun viso nel render del prior, in nessuna orientazione")
        _, Rc, tc, img, a, d, lm = best
        w2c = np.eye(4)
        w2c[:3, :3], w2c[:3, 3] = Rc, tc
        log("prior: camera frontale trovata fra le 24 orientazioni degli assi")
    uv = np.array([[x * w, y * h] for x, y, _ in lm])
    ui, vi = np.clip(uv[:, 0].astype(int), 0, w - 1), np.clip(uv[:, 1].astype(int), 0, h - 1)
    ok = a[vi, ui] > 0.5
    z = d[vi, ui]
    cpts = (np.c_[uv, np.ones(len(uv))] @ np.linalg.inv(K).T) * z[:, None]
    P = (cpts - w2c[:3, 3]) @ w2c[:3, :3]
    s, R, t = umeyama(P[ok], np.asarray(X)[ok])
    res = np.linalg.norm((P[ok] @ (s * R).T + t) - np.asarray(X)[ok], axis=1)
    log(f"prior allineato: {int(ok.sum())} punti, scarto mediano {np.median(res) * 1000:.1f} mm")
    return transform_model(model, s, R, t), float(np.median(res))


# --- parsing della testa: solo pelle di viso e collo, capelli, labbra e denti; vestiti e sfondo fuori ----------

# classi Goliath di Sapiens (28, dopo le 6 tolte): Background, Apparel, Face_Neck, Hair, ..., Torso, Upper_Clothing, labbra, denti, lingua
HEAD_CLASSES = (2, 3, 23, 24, 25, 26, 27)
CLOTH_CLASSES = (1, 12, 21, 22)  # Apparel, Lower_Clothing, Torso, Upper_Clothing


def parse_labels(lab, cls):
    """Etichette di head3d (0 sfondo, 1 testa, 2 ignorato) corrette dal parsing Sapiens (mappa delle classi):
    - i vestiti diventano sfondo ovunque: il pile faceva le schegge sotto il mento e la macchia a ventaglio a 60 gradi;
    - sotto il taglio del mento resta ignorata solo la pelle del collo (non gira con la testa), il resto e' sfondo.
    Sopra il taglio non si toglie altro: i ricci in controluce che Sapiens chiama sfondo restano a BiRefNet
    (prova del 18/12: con la sola maschera di Sapiens la testa perdeva la cima dei capelli)."""
    head, cloth = np.isin(cls, HEAD_CLASSES), np.isin(cls, CLOTH_CLASSES)
    out = lab.copy()
    out[(lab == 1) & cloth] = 0
    out[(lab == 2) & ~head] = 0
    return out


def sapiens_parse(imgs, log=print, size="1b"):
    """Mappa delle classi Goliath per fotogramma dal parsing Sapiens (torchscript, 1024x768)."""
    import torch
    from huggingface_hub import hf_hub_download, list_repo_files
    repo = f"facebook/sapiens-seg-{size}-torchscript"
    f = next(n for n in list_repo_files(repo) if n.endswith((".pt2", ".pt")))
    model = torch.jit.load(hf_hub_download(repo, f)).eval().cuda()
    mean = torch.tensor([123.675, 116.28, 103.53], device="cuda")[:, None, None]
    std = torch.tensor([58.395, 57.12, 57.375], device="cuda")[:, None, None]
    cloth_ids = torch.tensor(CLOTH_CLASSES, device="cuda")
    out, frac = [], []
    for im in imgs:
        h, w = im.shape[:2]
        x = torch.from_numpy(cv2.resize(im, (768, 1024), interpolation=cv2.INTER_AREA)).cuda().permute(2, 0, 1).float()
        with torch.no_grad(), torch.autocast("cuda", dtype=torch.bfloat16):
            lg = model(((x - mean) / std)[None])
        cls = torch.nn.functional.interpolate(lg.float(), (h, w), mode="bilinear", align_corners=False)[0].argmax(0)
        frac.append(float(torch.isin(cls, cloth_ids).float().mean()))
        out.append(cls.to(torch.uint8).cpu().numpy())
    log(f"parsing Sapiens {size}: {len(out)} fotogrammi, vestiti {100 * np.median(frac):.0f}% del quadro (mediana)")
    del model
    torch.cuda.empty_cache()
    return out
