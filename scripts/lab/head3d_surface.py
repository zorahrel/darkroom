"""head3d_surface: testa solida dalle stesse foto, pose e maschere di un lavoro head3d (studio-6, 18/12).

Gira sul PC di casa dentro una cartella di lavoro di head3d_worker (frames, job.json, prior):

  python head3d_surface.py prep JOB           pose, maschere (parsing Sapiens) e FLAME come il predefinito,
                                              poi 2DGS (dischi, normali e distorsione) -> scene.pkl
  python head3d_surface.py tsdf JOB           A: profondita' 2DGS fuse in un TSDF -> mesh -> colori dalle foto
  python head3d_surface.py flame JOB          B: mesh FLAME agganciata, colori proiettati e fusi dalle foto
  python head3d_surface.py trim JOB CAND      A4: toglie dalla mesh di CAND cio' che le foto (parsing Sapiens) chiamano collo
                                              sotto il taglio, vestiti o sfondo, con un bordo liscio
  python head3d_surface.py refine JOB CAND    C: colori e piccolo spostamento lungo la normale ottimizzati
                                              sulle foto, la mesh resta la superficie (niente splat staccati)
  python head3d_surface.py eval JOB CAND      errore sui punti del viso dei fotogrammi tenuti fuori

Ogni candidato finisce in JOB/surf/<cand>/: model.glb (vertici colorati, unlit), model.splat (la stessa
superficie come dischi opachi, per eval e visore), coverage.json (imbardata e beccheggio coperti dalle foto).
Perche' una mesh: uno splat libero, fuori dagli angoli delle foto, mostra buchi, nebbia e schegge;
una superficie chiusa al peggio e' liscia.
"""
import json, math, os, pickle, sys, time

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import head3d_geom as G  # noqa: E402
import head3d_worker as W  # noqa: E402

log = W.log


# --- scena: esattamente quello che il predefinito passa all'addestramento -------------------------

class _Captured(Exception):
    pass


def capture(job):
    """Fa girare head3d_worker.run fino alla chiamata di train e ne prende gli argomenti e le variabili:
    stesse pose, stesse maschere, stesse viste del prior, stesso FLAME. Niente copia della logica."""
    box = {}

    def fake(*a, **k):
        f = sys._getframe(1).f_locals
        box.update({k_: f[k_] for k_ in ("T_imgs", "T_labs", "T_K", "T_R", "T_t", "T_w", "fixed", "pts", "init_rgb", "voxel",
                                         "half", "center", "rt", "X", "cut", "neck", "names", "kinds", "tr", "keep", "bind")})
        raise _Captured

    W.train = fake
    try:
        W.run(job)
    except _Captured:
        pass
    if not box:
        raise SystemExit("run() non e' arrivato all'addestramento")
    box["view_kind"] = [box["kinds"][k] for k in box["tr"]] + ["prior"] * len(box["fixed"])
    box["bindVF"] = None if box["bind"] is None else (box["bind"].V, box["bind"].F)
    del box["bind"]
    return box


def viewmats(S, dr, dt):
    out = []
    for k, (R, t) in enumerate(zip(S["T_R"], S["T_t"])):
        V = np.r_[np.c_[R, t], [[0, 0, 0, 1]]]
        E = np.eye(4)
        if k != S["rt"] and k not in S["fixed"]:
            E[:3, :3] = cv2.Rodrigues(dr[k].astype(np.float64))[0]
            E[:3, 3] = dt[k]
        out.append(E @ V)
    return out


def train_2dgs(S, iters=7000, seed=0, normal_w=0.05, dist_w=0.01):
    """2DGS (Huang et al. 2024) con gsplat: dischi al posto degli ellissoidi, normale del disco tirata verso
    quella della profondita' resa, distorsione che schiaccia i pesi su una superficie sola. Stesso ciclo di
    head3d_worker.train (pose, esposizione, maschera, potatura a 72%)."""
    import torch
    from gsplat import rasterization_2dgs
    from gsplat.strategy import DefaultStrategy
    from gsplat.strategy.ops import remove
    torch.manual_seed(seed)
    dev = "cuda"
    imgs, labs, Ks, Rs, ts = S["T_imgs"], S["T_labs"], S["T_K"], S["T_R"], S["T_t"]
    N, n, voxel, scene_scale = len(imgs), len(S["pts"]), S["voxel"], S["half"]
    rgb = torch.tensor(S["init_rgb"], dtype=torch.float32, device=dev)
    params = torch.nn.ParameterDict({
        "means": torch.nn.Parameter(torch.tensor(S["pts"], dtype=torch.float32, device=dev)),
        "scales": torch.nn.Parameter(torch.full((n, 3), math.log(voxel * 0.8), device=dev)),
        "quats": torch.nn.Parameter(torch.nn.functional.normalize(torch.randn(n, 4, device=dev), dim=-1)),
        "opacities": torch.nn.Parameter(torch.zeros(n, device=dev)),
        "sh0": torch.nn.Parameter(((rgb - 0.5) / G.C0)[:, None, :]),
        "shN": torch.nn.Parameter(torch.zeros(n, 3, 3, device=dev)),
    })
    lrs = {"means": 1.6e-4 * scene_scale, "scales": 5e-3, "quats": 1e-3, "opacities": 5e-2, "sh0": 2.5e-3, "shN": 2.5e-3 / 20}
    opts = {k: torch.optim.Adam([{"params": params[k], "lr": lr, "name": k}], eps=1e-15) for k, lr in lrs.items()}
    sched = torch.optim.lr_scheduler.ExponentialLR(opts["means"], gamma=0.01 ** (1.0 / iters))
    strat = DefaultStrategy(refine_start_iter=300, refine_stop_iter=int(iters * 0.7), reset_every=3000, refine_every=100,
                            key_for_gradient="gradient_2dgs", verbose=False)
    strat.check_sanity(params, opts)
    state = strat.initialize_state(scene_scale=scene_scale)
    ca = torch.nn.Parameter(torch.ones(N, 3, device=dev))
    cb = torch.nn.Parameter(torch.zeros(N, 3, device=dev))
    dr = torch.nn.Parameter(torch.zeros(N, 3, device=dev))
    dt = torch.nn.Parameter(torch.zeros(N, 3, device=dev))
    extra = torch.optim.Adam([{"params": [ca, cb], "lr": 1e-3}, {"params": [dr], "lr": 2e-4}, {"params": [dt], "lr": 2e-5}])
    frozen = torch.ones(N, 1, device=dev)
    frozen[S["rt"]] = 0
    for k in S["fixed"]:
        frozen[k] = 0
    I = [torch.from_numpy(im).to(dev).float() / 255 for im in imgs]
    L = [torch.from_numpy(l).to(dev) for l in labs]
    V = [torch.tensor(np.r_[np.c_[R, t], [[0, 0, 0, 1]]], dtype=torch.float32, device=dev) for R, t in zip(Rs, ts)]
    KK = [torch.tensor(K, dtype=torch.float32, device=dev) for K in Ks]
    wts = S["T_w"]
    rng = np.random.default_rng(seed)
    for step in range(iters):
        i = int(rng.integers(N))
        h, w = labs[i].shape
        E = torch.eye(4, device=dev)
        E[:3, :3] = W.skew_exp(dr[i] * frozen[i])
        E[:3, 3] = dt[i] * frozen[i]
        col = torch.cat([params["sh0"], params["shN"]], 1)
        out, alpha, rn, sn, dist, med, info = rasterization_2dgs(
            params["means"], params["quats"], torch.exp(params["scales"]), torch.sigmoid(params["opacities"]), col,
            (E @ V[i])[None], KK[i][None], w, h, sh_degree=0 if step < 1000 else 1, render_mode="RGB+ED", distloss=True)
        strat.step_pre_backward(params, opts, state, step, info)
        a = alpha[0]
        pred_fg = out[0][..., :3] * (1 + (ca[i] - 1) * frozen[i]) + a * cb[i] * frozen[i]
        bgc = torch.rand(3, device=dev)
        pred = pred_fg + (1 - a) * bgc
        m = (L[i] == 1).float()[..., None]
        ign = (L[i] == 2)[..., None]
        target = torch.where(ign, pred.detach(), I[i] * m + bgc * (1 - m))
        loss = float(wts[i]) * (0.8 * (pred - target).abs().mean() + 0.2 * (1 - W.ssim(pred, target)) + 0.1 * ((a - m).abs() * (~ign)).mean())
        loss = loss + 1e-2 * (dt ** 2).sum() + 1e-3 * (dr ** 2).sum()
        if step > iters * 0.3:
            nerr = 1 - (rn[0] * sn[0] * a.detach()).sum(-1)
            loss = loss + normal_w * (nerr * m[..., 0]).mean()
        if step > iters * 0.2:
            loss = loss + dist_w * dist.mean()
        loss.backward()
        for o in list(opts.values()) + [extra]:
            o.step()
            o.zero_grad(set_to_none=True)
        sched.step()
        strat.step_post_backward(params, opts, state, step, info, packed=False)
        if step == int(iters * 0.72):
            with torch.no_grad():
                bg, fg, ig = W.votes(params["means"], labs, Ks, Rs, ts)
                kk = (bg <= max(1, 0.05 * len(labs))) & (fg >= ig)
                kk &= torch.from_numpy(W.geo_keep(params["means"].cpu().numpy(), S["X"], S["cut"], S["neck"])).to(dev)
            remove(params, opts, state, ~kk)
            log(f"2dgs: potati {int((~kk).sum())}")
        if step % 1000 == 0 or step == iters - 1:
            log(f"2dgs step {step} loss {loss.item():.4f} dischi {len(params['means'])}")
    p = {k: v.detach() for k, v in params.items()}
    return p, dr.detach().cpu().numpy(), dt.detach().cpu().numpy(), ca.detach().cpu().numpy(), cb.detach().cpu().numpy()


def render_2dgs_depth(p, S, Vm):
    import torch
    from gsplat import rasterization_2dgs
    D, A = [], []
    with torch.no_grad():
        for k, (lab, K) in enumerate(zip(S["T_labs"], S["T_K"])):
            h, w = lab.shape
            out, alpha, rn, sn, dist, med, info = rasterization_2dgs(
                p["means"], p["quats"], torch.exp(p["scales"]), torch.sigmoid(p["opacities"]), p["sh0"],
                torch.tensor(Vm[k], dtype=torch.float32, device="cuda")[None], torch.tensor(K, dtype=torch.float32, device="cuda")[None],
                w, h, sh_degree=0, render_mode="RGB+ED")
            D.append(med[0, ..., 0].cpu().numpy())
            A.append(alpha[0, ..., 0].cpu().numpy())
    return D, A


# --- mesh --------------------------------------------------------------------------------------------

def tsdf_mesh(S, Vm, D, A, res=320, trunc=0.004, solid=0.06):
    """TSDF classico (Curless-Levoy) sulle profondita' mediane 2DGS, con lo scavo della silhouette: dove una
    vista vede sfondo nella maschera, li' non c'e' testa. Fuori da ogni osservazione il volume resta vuoto."""
    import torch
    from skimage.measure import marching_cubes
    dev = "cuda"
    c0, half = np.asarray(S["center"], np.float64), float(S["half"])
    g = torch.linspace(-half, half, res, device=dev)
    P = torch.stack(torch.meshgrid(g, g, g, indexing="ij"), -1).reshape(-1, 3) + torch.tensor(c0, dtype=torch.float32, device=dev)
    tsdf = torch.ones(len(P), device=dev)
    wsum = torch.zeros(len(P), device=dev)
    for k in range(len(D)):
        h, w = D[k].shape
        Vk = torch.tensor(Vm[k], dtype=torch.float32, device=dev)
        K = S["T_K"][k]
        c = P @ Vk[:3, :3].T + Vk[:3, 3]
        z = c[:, 2]
        u = (K[0][0] * c[:, 0] / z + K[0][2]).round().long()
        v = (K[1][1] * c[:, 1] / z + K[1][2]).round().long()
        ins = (z > 0.05) & (u >= 0) & (u < w) & (v >= 0) & (v < h)
        idx = torch.where(ins, v * w + u, torch.zeros_like(u))
        lab = torch.from_numpy(S["T_labs"][k]).to(dev).reshape(-1)[idx]
        d = torch.from_numpy(D[k]).to(dev).reshape(-1)[idx]
        a = torch.from_numpy(A[k]).to(dev).reshape(-1)[idx]
        wk = float(S["T_w"][k])
        sdf = d - z
        hit = ins & (lab == 1) & (a > 0.5)
        obs = hit & (sdf > -trunc)
        val = torch.clamp(sdf / trunc, -1, 1)
        # dietro la pelle, fino a `solid`, e' testa piena: senza questo i salti di profondita' (frangia davanti
        # alla fronte) restano voxel mai visti e il marching cubes ci lascia un buco passante (prova A del 17/12)
        inner = hit & (sdf <= -trunc) & (sdf > -solid)
        carve = ins & (lab == 0)
        for sel, x, ww in ((obs, val, wk), (inner, -torch.ones_like(val), 0.3 * wk), (carve, torch.ones_like(val), 0.5 * wk)):
            nw = wsum[sel] + ww
            tsdf[sel] = (tsdf[sel] * wsum[sel] + x[sel] * ww) / nw
            wsum[sel] = nw
    vol = tsdf.reshape(res, res, res).cpu().numpy()
    verts, faces, _, _ = marching_cubes(vol, 0.0)  # mai visto = vuoto: la superficie si chiude da sola
    step = 2 * half / (res - 1)
    return verts * step - half + c0, faces.astype(np.int64)


def components(F, nv):
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    e = np.r_[F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]]
    A = coo_matrix((np.ones(len(e)), (e[:, 0], e[:, 1])), shape=(nv, nv))
    return connected_components(A, directed=False)[1]


def compact(V, F, keep_v=None, ret_used=False):
    if keep_v is not None:
        F = F[keep_v[F].all(1)]
    used = np.unique(F)
    remap = -np.ones(len(V), np.int64)
    remap[used] = np.arange(len(used))
    return (V[used], remap[F], used) if ret_used else (V[used], remap[F])


def largest(V, F, ret_used=False):
    lab = components(F, len(V))
    big = np.bincount(lab[F[:, 0]]).argmax()
    return compact(V, F[lab[F[:, 0]] == big], ret_used=ret_used)


def vertex_normals(V, F):
    fn = np.cross(V[F[:, 1]] - V[F[:, 0]], V[F[:, 2]] - V[F[:, 0]])
    n = np.zeros_like(V)
    for j in range(3):
        np.add.at(n, F[:, j], fn)
    return n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)


def orient_out(V, F):
    n = vertex_normals(V, F)
    return F if ((V - V.mean(0)) * n).sum(1).mean() > 0 else F[:, ::-1].copy()


def taubin(V, F, iters=10, lam=0.5, mu=-0.53):
    from scipy.sparse import coo_matrix, diags
    e = np.r_[F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]]
    e = np.r_[e, e[:, ::-1]]
    A = coo_matrix((np.ones(len(e)), (e[:, 0], e[:, 1])), shape=(len(V), len(V))).tocsr()
    A.data[:] = 1
    Lm = diags(1 / np.maximum(A.sum(1).A1, 1)) @ A
    for _ in range(iters):
        V = V + lam * (Lm @ V - V)
        V = V + mu * (Lm @ V - V)
    return V


def cap_holes(V, F, C=None):
    """Chiude ogni bordo aperto (taglio del collo, buchi) con un ventaglio sul baricentro: niente vuoti da guardarci dentro."""
    e = np.r_[F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]]
    key = {}
    for a, b in e:
        key[(a, b)] = key.get((a, b), 0) + 1
    nxt = {a: b for (a, b) in key if (b, a) not in key}  # spigoli di bordo, orientati come la faccia
    newF, newV, newC, seen = [], [], [], set()
    for s in list(nxt):
        if s in seen:
            continue
        loop, a = [], s
        while a in nxt and a not in seen:
            seen.add(a)
            loop.append(a)
            a = nxt[a]
        if len(loop) < 3:
            continue
        ci = len(V) + len(newV)
        newV.append(V[loop].mean(0))
        if C is not None:
            newC.append(C[loop].mean(0))
        for j in range(len(loop)):
            newF.append([loop[(j + 1) % len(loop)], loop[j], ci])
    if not newV:
        return V, F, C, 0
    V = np.r_[V, np.array(newV)]
    F = np.r_[F, np.array(newF, np.int64)]
    if C is not None:
        C = np.r_[C, np.array(newC)]
    return V, F, C, len(newV)


def subdivide(V, F):
    e = np.sort(np.r_[F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]], 1)
    ue, inv = np.unique(e, axis=0, return_inverse=True)
    inv = inv.reshape(-1)
    m = len(V) + inv.reshape(3, -1).T  # punto medio di (0,1), (1,2), (2,0)
    V2 = np.r_[V, (V[ue[:, 0]] + V[ue[:, 1]]) / 2]
    a, b, c = F.T
    ab, bc, ca = m.T
    F2 = np.r_[np.c_[a, ab, ca], np.c_[ab, b, bc], np.c_[ca, bc, c], np.c_[ab, bc, ca]]
    return V2, F2


def median_edge(V, F):
    return float(np.median(np.linalg.norm(V[F[:, 0]] - V[F[:, 1]], axis=1)))


def refine_to(V, F, edge=0.0007, max_levels=3):
    for _ in range(max_levels):
        if median_edge(V, F) <= edge:
            break
        V, F = subdivide(V, F)
    return V, F


# --- colore dalle foto ---------------------------------------------------------------------------------

KIND_W = {"photo": 1.0, "extra": 0.5, "video": 0.3, "prior": 0.01}


def bake(V, F, S, Vm, ca, cb, min_cos=0.2, erode=7):
    """Colore per vertice proiettato dalle foto vere: visibile (z-buffer dei vertici), dentro la maschera erosa,
    pesato per incidenza (cos^4) e per tipo di vista, esposizione riportata a quella comune. Le viste del prior
    pesano 0,01: contano solo dove nessuna foto arriva. I vertici mai visti prendono il colore dei vicini."""
    import torch
    dev = "cuda"
    Vt = torch.tensor(V, dtype=torch.float32, device=dev)
    Nt = torch.tensor(vertex_normals(V, F), dtype=torch.float32, device=dev)
    acc = torch.zeros(len(V), 3, device=dev)
    wacc = torch.zeros(len(V), device=dev)
    ker = np.ones((erode, erode), np.uint8)
    for k in range(len(Vm)):
        kind = S["view_kind"][k]
        if kind not in KIND_W:
            continue
        lab = S["T_labs"][k]
        h, w = lab.shape
        Vk = torch.tensor(Vm[k], dtype=torch.float32, device=dev)
        K = S["T_K"][k]
        c = Vt @ Vk[:3, :3].T + Vk[:3, 3]
        z = c[:, 2]
        uf = K[0][0] * c[:, 0] / z + K[0][2]
        vf = K[1][1] * c[:, 1] / z + K[1][2]
        u, v = uf.round().long(), vf.round().long()
        ins = (z > 0.05) & (u >= 1) & (u < w - 1) & (v >= 1) & (v < h - 1)
        cam = -Vk[:3, :3].T @ Vk[:3, 3]
        dirv = torch.nn.functional.normalize(cam - Vt, dim=1)
        cos = (Nt * dirv).sum(1)
        front = ins & (cos > 0)
        pix = (v * w + u).clamp(0, h * w - 1)
        zb = torch.full((h * w,), 1e9, device=dev)
        zb.scatter_reduce_(0, pix[front], z[front], reduce="amin")
        zb = -torch.nn.functional.max_pool2d(-zb.reshape(1, 1, h, w), 5, 1, 2).reshape(-1)
        vis = front & (z <= zb[pix] + 0.003)
        er = torch.from_numpy(cv2.erode((lab == 1).astype(np.uint8), ker)).to(dev).reshape(-1)
        ok = vis & (er[pix] > 0) & (cos > min_cos)
        img = torch.from_numpy(S["T_imgs"][k]).to(dev).float().permute(2, 0, 1)[None] / 255
        grid = torch.stack([uf / (w - 1) * 2 - 1, vf / (h - 1) * 2 - 1], -1)[None, None]
        col = torch.nn.functional.grid_sample(img, grid, align_corners=True)[0, :, 0].T
        if kind != "prior" and k != S["rt"]:
            col = (col - torch.tensor(cb[k], device=dev)) / torch.tensor(ca[k], device=dev)
        wk = KIND_W[kind] * cos.clamp(0) ** 4 * ok.float()
        acc += wk[:, None] * col
        wacc += wk
    C = (acc / wacc.clamp(min=1e-8)[:, None]).clamp(0, 1).cpu().numpy()
    seen = (wacc > 1e-4).cpu().numpy()
    return fill_unseen(C, F, seen), float(seen.mean())


def fill_unseen(C, F, seen, iters=400):
    from scipy.sparse import coo_matrix, diags
    if seen.all():
        return C
    e = np.r_[F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]]
    e = np.r_[e, e[:, ::-1]]
    A = coo_matrix((np.ones(len(e)), (e[:, 0], e[:, 1])), shape=(len(C), len(C))).tocsr()
    A.data[:] = 1
    Lm = diags(1 / np.maximum(A.sum(1).A1, 1)) @ A
    C = C.copy()
    C[~seen] = C[seen].mean(0)
    for _ in range(iters):
        C[~seen] = (Lm @ C)[~seen]
    return C


# --- uscite -----------------------------------------------------------------------------------------

def srgb_to_linear(c):
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def write_glb(path, V, F, C):
    """glTF binario: posizioni, COLOR_0 lineare (float, niente bande nei toni scuri), materiale unlit:
    la luce e' gia' nelle foto, il visore non deve rifarla."""
    import struct
    pos = V.astype("<f4").tobytes()
    col = srgb_to_linear(C).astype("<f4").tobytes()
    idx = F.astype("<u4").tobytes()
    blob = pos + col + idx
    gl = {
        "asset": {"version": "2.0", "generator": "darkroom head3d_surface"},
        "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0}],
        "extensionsUsed": ["KHR_materials_unlit"],
        "materials": [{"pbrMetallicRoughness": {"baseColorFactor": [1, 1, 1, 1], "metallicFactor": 0, "roughnessFactor": 1},
                       "extensions": {"KHR_materials_unlit": {}}}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "COLOR_0": 1}, "indices": 2, "material": 0}]}],
        "buffers": [{"byteLength": len(blob)}],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": len(pos), "target": 34962},
                        {"buffer": 0, "byteOffset": len(pos), "byteLength": len(col), "target": 34962},
                        {"buffer": 0, "byteOffset": len(pos) + len(col), "byteLength": len(idx), "target": 34963}],
        "accessors": [{"bufferView": 0, "componentType": 5126, "count": len(V), "type": "VEC3",
                       "min": V.min(0).tolist(), "max": V.max(0).tolist()},
                      {"bufferView": 1, "componentType": 5126, "count": len(V), "type": "VEC3"},
                      {"bufferView": 2, "componentType": 5125, "count": int(F.size), "type": "SCALAR"}],
    }
    js = json.dumps(gl).encode()
    js += b" " * (-len(js) % 4)
    blob += b"\0" * (-len(blob) % 4)
    with open(path, "wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(blob)))
        f.write(struct.pack("<II", len(js), 0x4E4F534A) + js)
        f.write(struct.pack("<II", len(blob), 0x004E4942) + blob)


def surfels(V, F, C):
    """La stessa superficie come dischi opachi (uno per vertice, piatti lungo la normale): per l'eval
    con il rasterizzatore degli splat e per chi apre solo il visore .splat."""
    n = vertex_normals(V, F)
    a = np.where(np.abs(n[:, :1]) < 0.9, [[1.0, 0, 0]], [[0, 1.0, 0]])
    t1 = np.cross(n, a)
    t1 /= np.linalg.norm(t1, axis=1, keepdims=True)
    t2 = np.cross(n, t1)
    R = np.stack([t1, t2, n], -1)
    q = np.array([G_quat(r) for r in R])
    s = median_edge(V, F) * 0.9
    sc = np.c_[np.full(len(V), s), np.full(len(V), s), np.full(len(V), s * 0.05)]
    return V, sc, q, C, np.full(len(V), 0.995)


def G_quat(R):
    w = math.sqrt(max(1e-12, 1 + R[0, 0] + R[1, 1] + R[2, 2])) / 2
    return [w, (R[2, 1] - R[1, 2]) / (4 * w), (R[0, 2] - R[2, 0]) / (4 * w), (R[1, 0] - R[0, 1]) / (4 * w)]


def coverage(S, Vm):
    """Dove le foto vere guardano la testa: direzione camera -> centro dei punti del viso nel riferimento del
    modello, imbardata e beccheggio (stessa formula del visore), dal minimo al massimo delle foto della seduta."""
    c = np.asarray(S["X"]).mean(0)
    yaws, pitches = [], []
    for k, M in enumerate(Vm):
        # solo le foto della seduta: il video passa per pose di transizione e le extra sono di altre sedute
        if S["view_kind"][k] != "photo":
            continue
        C = -M[:3, :3].T @ M[:3, 3]
        d = C - c
        yaws.append(math.degrees(math.atan2(d[0], -d[2])))
        pitches.append(math.degrees(math.atan2(-d[1], math.hypot(d[0], d[2]))))
    p = lambda x, q: float(np.percentile(x, q))
    return {"yaw": [round(p(yaws, 0), 1), round(p(yaws, 100), 1)], "pitch": [round(p(pitches, 0), 1), round(p(pitches, 100), 1)],
            "center": c.tolist(), "views": len(yaws),
            "note": "yaw = atan2(dx, -dz), pitch = atan2(-dy, |dxz|) della camera rispetto al centro dei punti del viso"}


def save(cdir, S, Vm, V, F, C, info):
    os.makedirs(cdir, exist_ok=True)
    write_glb(os.path.join(cdir, "model.glb"), V, F, C)
    G.write_splat(os.path.join(cdir, "model.splat"), *surfels(V, F, C))
    json.dump(coverage(S, Vm), open(os.path.join(cdir, "coverage.json"), "w"), indent=1)
    json.dump({"points": np.asarray(S["X"]).tolist(), "center": np.asarray(S["X"]).mean(0).tolist(), "mirror": False, "units": "m"},
              open(os.path.join(cdir, "landmarks.json"), "w"))
    np.savez_compressed(os.path.join(cdir, "mesh.npz"), V=V, F=F, C=C)
    info = {**info, "vertices": len(V), "faces": len(F), "edge_mm": median_edge(V, F) * 1000}
    json.dump(info, open(os.path.join(cdir, "info.json"), "w"), indent=1)
    # anteprima: la superficie nella posa del fotogramma di riferimento, accanto al vero; il render con alpha
    # e' anche il -frontale.png dei refs (sovrapposizione sulle versioni)
    k = S["rt"]
    lab = S["T_labs"][k]
    im, al = W.render(surfels(V, F, C), Vm[k][:3, :3], Vm[k][:3, 3], None, lab.shape[1], lab.shape[0], K=np.asarray(S["T_K"][k]))
    cv2.imwrite(os.path.join(cdir, "frontal.png"), np.dstack([cv2.cvtColor(im, cv2.COLOR_RGB2BGR), (al * 255).astype(np.uint8)]))
    cv2.imwrite(os.path.join(cdir, "preview.jpg"), cv2.cvtColor(np.hstack([S["T_imgs"][k], im]), cv2.COLOR_RGB2BGR))
    log("salvato", cdir, json.dumps(info))


def load(job):
    return pickle.load(open(os.path.join(job, "surf", "scene.pkl"), "rb"))


# --- comandi ------------------------------------------------------------------------------------------

def cmd_prep(job, iters=7000, seed=0):
    import torch
    T0 = time.time()
    S = capture(job)
    log(f"scena: {len(S['T_imgs'])} viste ({len(S['fixed'])} del prior), FLAME {'si' if S['bindVF'] else 'no'}")
    p, dr, dt, ca, cb = train_2dgs(S, iters, seed)
    Vm = viewmats(S, dr, dt)
    D, A = render_2dgs_depth(p, S, Vm)
    os.makedirs(os.path.join(job, "surf"), exist_ok=True)
    S.update(Vm=Vm, ca=ca, cb=cb, D=D, A=A, seconds_prep=time.time() - T0)
    pickle.dump(S, open(os.path.join(job, "surf", "scene.pkl"), "wb"))
    torch.save(p, os.path.join(job, "surf", "2dgs.pt"))
    log(f"prep fatto in {time.time() - T0:.0f} s")


def cmd_tsdf(job, res=320):
    S = load(job)
    V, F = tsdf_mesh(S, S["Vm"], S["D"], S["A"], res)
    log(f"marching cubes: {len(V)} vertici")
    V, F = largest(V, F)
    V, F = compact(V, F, W.geo_keep(V, S["X"], S["cut"], S["neck"]))
    V, F = largest(V, F)
    F = orient_out(V, F)
    V = taubin(V, F, 10)
    V, F, _, ncap = cap_holes(V, F)
    V, F = refine_to(V, F, 0.0015)  # ~1 mm dal marching cubes: suddividere quadruplica il GLB (70 MB) per poco
    # A3 (18/12): dietro le orecchie e sul collo le viste radenti portavano il bordo della maschera (sfondo, pile)
    # nel colore: strisce chiare e scure a +-40 gradi. Solo viste piu' frontali e maschera piu' erosa.
    C, seen = bake(V, F, S, S["Vm"], S["ca"], S["cb"], min_cos=0.4, erode=13)
    save(os.path.join(job, "surf", "A3-tsdf-pulito"), S, S["Vm"], V, F, C, {"method": "2DGS -> TSDF -> colori proiettati (viste radenti escluse)", "caps": ncap, "seen": seen, "res": res})


def cmd_flame(job):
    S = load(job)
    if not S["bindVF"]:
        raise SystemExit("nel lavoro manca il FLAME (job.json: flame/p3dmm)")
    V, F = (np.asarray(a) for a in S["bindVF"])
    V, F = compact(V.astype(np.float64), F.astype(np.int64), W.geo_keep(V, S["X"], S["cut"], S["neck"]))
    V, F = largest(V, F)
    F = orient_out(V, F)
    V, F, _, ncap = cap_holes(V, F)
    V, F = refine_to(V, F, 0.0007, 3)
    V = taubin(V, F, 3)
    C, seen = bake(V, F, S, S["Vm"], S["ca"], S["cb"])
    save(os.path.join(job, "surf", "B-flame"), S, S["Vm"], V, F, C, {"method": "FLAME (Pixel3DMM) -> colori proiettati", "caps": ncap, "seen": seen})


def visible_votes(V, F, S, Vm):
    """Per vertice: in quante viste vere e' visibile (frontale, z-buffer, cos > 0,2) e in quante di queste cade
    su testa (etichetta 1). Le etichette sono quelle del predefinito: parsing Sapiens, vestiti = sfondo,
    collo sotto il taglio = ignorato."""
    import torch
    dev = "cuda"
    Vt = torch.tensor(V, dtype=torch.float32, device=dev)
    Nt = torch.tensor(vertex_normals(V, F), dtype=torch.float32, device=dev)
    seen = torch.zeros(len(V), device=dev)
    head = torch.zeros(len(V), device=dev)
    for k in range(len(Vm)):
        if S["view_kind"][k] not in ("photo", "video", "extra"):
            continue
        lab = S["T_labs"][k]
        h, w = lab.shape
        Vk = torch.tensor(Vm[k], dtype=torch.float32, device=dev)
        K = S["T_K"][k]
        c = Vt @ Vk[:3, :3].T + Vk[:3, 3]
        z = c[:, 2]
        u = (K[0][0] * c[:, 0] / z + K[0][2]).round().long()
        v = (K[1][1] * c[:, 1] / z + K[1][2]).round().long()
        ins = (z > 0.05) & (u >= 0) & (u < w) & (v >= 0) & (v < h)
        cam = -Vk[:3, :3].T @ Vk[:3, 3]
        cos = (Nt * torch.nn.functional.normalize(cam - Vt, dim=1)).sum(1)
        front = ins & (cos > 0.2)
        pix = (v * w + u).clamp(0, h * w - 1)
        zb = torch.full((h * w,), 1e9, device=dev)
        zb.scatter_reduce_(0, pix[front], z[front], reduce="amin")
        zb = -torch.nn.functional.max_pool2d(-zb.reshape(1, 1, h, w), 5, 1, 2).reshape(-1)
        vis = front & (z <= zb[pix] + 0.003)
        L = torch.from_numpy(lab).to(dev).reshape(-1)[pix]
        seen += vis.float()
        head += (vis & (L == 1)).float()
    return seen.cpu().numpy(), head.cpu().numpy()


def smooth_scalar(s, F, iters):
    from scipy.sparse import coo_matrix, diags
    e = np.r_[F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]]
    e = np.r_[e, e[:, ::-1]]
    A = coo_matrix((np.ones(len(e)), (e[:, 0], e[:, 1])), shape=(len(s), len(s))).tocsr()
    A.data[:] = 1
    Lm = diags(1 / np.maximum(A.sum(1).A1, 1)) @ A
    for _ in range(iters):
        s = Lm @ s
    return s


def trim_mask(share, d, keep_min=0.5, below=-0.3):
    """Vertici da togliere: quota di viste su testa sotto `keep_min`, e solo sotto `below` altezze-viso dal mento."""
    return (share < keep_min) & (d > below)


def cmd_trim(job, cand, out="A4-tagliata", keep_min=0.5, below=-0.3, diffuse=30):
    """Le frange dietro le orecchie e sul collo stanno dove le foto vedono collo sotto il taglio o pile: si tolgono i
    vertici che nella maggioranza delle viste in cui si vedono non cadono su testa. Solo sotto `below` altezze-viso
    dal mento (circa il naso), cosi' i ricci che Sapiens a volte chiama sfondo restano. La quota si liscia sulla
    mesh prima della soglia: il bordo segue una curva, non i singoli triangoli."""
    S = load(job)
    z = np.load(os.path.join(job, "surf", cand, "mesh.npz"))
    V, F, C = z["V"], z["F"], z["C"]
    seen, head = visible_votes(V, F, S, S["Vm"])
    share = smooth_scalar(np.where(seen > 0, head / np.maximum(seen, 1), 1.0), F, diffuse)
    X = np.asarray(S["X"], np.float64)
    axis = X[152] - X[10]
    fh = np.linalg.norm(axis)
    drop = trim_mask(share, (V - X[152]) @ (axis / fh) / fh, keep_min, below)
    V, F, used = compact(V, F, ~drop, ret_used=True)
    C = C[used]
    V, F, used = largest(V, F, ret_used=True)
    C = C[used]
    V = taubin(V, F, 8)
    V, F, C, ncap = cap_holes(V, F, C)
    save(os.path.join(job, "surf", out), S, S["Vm"], V, F, C,
         {"method": f"{cand} tagliata dove le foto vedono collo/vestiti/sfondo", "dropped": int(drop.sum()), "caps": ncap,
          "keep_min": keep_min, "below": below})


def cmd_refine(job, cand, iters=4000, max_off=0.0015):
    """C: la superficie di `cand` come dischi opachi agganciati ai vertici (opacita' e forma ferme), si ottimizzano
    solo il colore e uno spostamento lungo la normale entro +-1,5 mm: le foto affilano il colore senza che
    nessun disco si stacchi dalla superficie."""
    import torch
    from gsplat import rasterization
    S = load(job)
    z = np.load(os.path.join(job, "surf", cand, "mesh.npz"))
    V, F, C = z["V"], z["F"], z["C"]
    xyz, sc, q, _, al = surfels(V, F, C)
    dev = "cuda"
    n0 = torch.tensor(vertex_normals(V, F), dtype=torch.float32, device=dev)
    x0 = torch.tensor(xyz, dtype=torch.float32, device=dev)
    q0 = torch.tensor(np.asarray(q), dtype=torch.float32, device=dev)
    s0 = torch.tensor(sc, dtype=torch.float32, device=dev)
    o0 = torch.tensor(al, dtype=torch.float32, device=dev)
    col = torch.nn.Parameter(torch.logit(torch.tensor(C, dtype=torch.float32, device=dev).clamp(0.01, 0.99)))
    off = torch.nn.Parameter(torch.zeros(len(V), device=dev))
    opt = torch.optim.Adam([{"params": [col], "lr": 1e-2}, {"params": [off], "lr": 1e-2}])
    use = [k for k in range(len(S["Vm"])) if S["view_kind"][k] in KIND_W and S["view_kind"][k] != "prior"]
    rng = np.random.default_rng(0)
    for step in range(iters):
        k = use[int(rng.integers(len(use)))]
        lab = S["T_labs"][k]
        h, w = lab.shape
        img = torch.from_numpy(S["T_imgs"][k]).to(dev).float() / 255
        if k != S["rt"]:
            img = (img - torch.tensor(S["cb"][k], device=dev)) / torch.tensor(S["ca"][k], device=dev)
        Vk = torch.tensor(S["Vm"][k], dtype=torch.float32, device=dev)
        K = torch.tensor(S["T_K"][k], dtype=torch.float32, device=dev)
        means = x0 + n0 * (max_off * torch.tanh(off))[:, None]
        out, a, _ = rasterization(means, q0, s0, o0, torch.sigmoid(col), Vk[None], K[None], w, h, sh_degree=None)
        m = torch.from_numpy(cv2.erode((lab == 1).astype(np.uint8), np.ones((5, 5), np.uint8))).to(dev).bool() & (a[0, ..., 0] > 0.95)
        pred = out[0]
        loss = KIND_W[S["view_kind"][k]] * (0.8 * (pred - img).abs()[m].mean() + 0.2 * (1 - W.ssim(pred * m[..., None], img * m[..., None])))
        loss.backward()
        opt.step()
        opt.zero_grad(set_to_none=True)
        if step % 1000 == 0:
            log(f"refine step {step} loss {loss.item():.4f}")
    with torch.no_grad():
        V2 = (x0 + n0 * (max_off * torch.tanh(off))[:, None]).cpu().numpy()
        C2 = torch.sigmoid(col).cpu().numpy()
    save(os.path.join(job, "surf", "C-" + cand.split("-", 1)[-1] + "-affinato"), S, S["Vm"], V2.astype(np.float64), F, C2,
         {"method": f"{cand} + colore e spostamento lungo la normale ottimizzati sulle foto", "max_off_mm": max_off * 1000})


def cmd_eval(job, cand):
    import shutil
    out = os.path.join(job, "out")
    os.makedirs(out, exist_ok=True)
    cdir = os.path.join(job, "surf", cand)
    for f in ("model.splat", "landmarks.json"):
        shutil.copy(os.path.join(cdir, f), os.path.join(out, f))
    W.eval_(job)
    shutil.copy(os.path.join(out, "eval.json"), os.path.join(cdir, "eval.json"))
    shutil.copytree(os.path.join(out, "boards"), os.path.join(cdir, "boards"), dirs_exist_ok=True)


if __name__ == "__main__":
    W.T0 = time.time()
    c, job = sys.argv[1], sys.argv[2]
    if c == "prep":
        cmd_prep(job, int(sys.argv[3]) if len(sys.argv) > 3 else 7000)
    elif c == "tsdf":
        cmd_tsdf(job)
    elif c == "flame":
        cmd_flame(job)
    elif c == "refine":
        cmd_refine(job, sys.argv[3])
    elif c == "trim":
        cmd_trim(job, sys.argv[3], sys.argv[4] if len(sys.argv) > 4 else "A4-tagliata", float(sys.argv[5]) if len(sys.argv) > 5 else 0.5)
    elif c == "cover":
        S = load(job)
        print(json.dumps(coverage(S, S["Vm"])))
    elif c == "eval":
        cmd_eval(job, sys.argv[3])
    else:
        raise SystemExit(__doc__)
