"""FLAME agganciato alla scansione e splat legati ai suoi triangoli (GaussianAvatars, Qian et al., CVPR 2024).

Gira sul PC dentro head3d_worker (opzione `flame`). Dai due metodi prende i pezzi che contano per una testa ferma:
1. il FLAME stimato come in VHAP (Qian 2024): punti del viso + silhouette in tutte le viste, con spostamenti
   statici per vertice (capelli, collo) tenuti lisci dal laplaciano e ammessi solo fuori dal viso;
2. ogni splat legato a un triangolo, come in GaussianAvatars: posizione, rotazione e scala nel riferimento del
   triangolo, piu' le due spinte che lo tengono vicino alla superficie (posizione oltre 1 lato, scala oltre 0,6).
La testa e' ferma: una posa sola. L'avatar resta animabile perche' si salvano legame e parametri FLAME (avatar.npz).
Senza pytorch3d: qui FLAME e' forma + espressione + spostamenti in posa neutra (mascella e collo a zero).
Asset: flame2023.pkl e FLAME_masks.pkl (dentro LAM_human_model.tar di 3DAIGC/LAM-assets),
mediapipe_landmark_embedding.npz (Zielon/metrical-tracker)."""
import os
import pickle

import numpy as np

OFFSET_PARTS = ("scalp", "boundary", "neck", "left_ear", "right_ear", "forehead")


class _Stub:
    def __setstate__(self, st):
        self.__dict__.update(st if isinstance(st, dict) else {"x": st})


class _Unpickler(pickle.Unpickler):
    """Il pkl di FLAME e' fatto con chumpy, che non regge numpy recenti: gli array stanno nel campo x."""
    def find_class(self, mod, name):
        if mod.startswith("chumpy"):
            return _Stub
        return super().find_class(mod, name)


def _arr(v):
    if isinstance(v, _Stub):
        return np.asarray(v.__dict__["x"])
    return v.toarray() if hasattr(v, "toarray") else np.asarray(v)


def load_flame(d):
    base = os.path.join(d, "pretrained_models", "human_model_files", "flame_vhap")
    m = _Unpickler(open(os.path.join(base, "flame2023.pkl"), "rb"), encoding="latin1").load()
    masks = pickle.load(open(os.path.join(base, "FLAME_masks.pkl"), "rb"), encoding="latin1")
    e = np.load(os.path.join(d, "mp_emb.npz"))
    return {"v": _arr(m["v_template"]).astype(np.float64), "dirs": _arr(m["shapedirs"]).astype(np.float64),
            "f": np.asarray(m["f"]).astype(np.int64), "masks": {k: np.asarray(v) for k, v in masks.items()},
            "emb_face": e["lmk_face_idx"].astype(np.int64), "emb_bc": e["lmk_b_coords"].astype(np.float64),
            "emb_mp": e["landmark_indices"].astype(np.int64)}


def umeyama(A, B):
    """Similarita' s, R, t che porta i punti A sui punti B (minimi quadrati)."""
    ma, mb = A.mean(0), B.mean(0)
    a, b = A - ma, B - mb
    U, S, Vt = np.linalg.svd(b.T @ a / len(A))
    d = np.sign(np.linalg.det(U @ Vt))
    D = np.diag([1, 1, d])
    R = U @ D @ Vt
    s = float(np.trace(np.diag(S) @ D) / (a ** 2).sum(1).mean())
    return s, R, mb - s * R @ ma


def face_frames(V, F):
    """Riferimento di ogni triangolo come in GaussianAvatars: origine nel baricentro, x sul primo lato,
    z sulla normale; scala k = lunghezza media dei lati. R ha per colonne gli assi locali."""
    a, b, c = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
    x = b - a
    x = x / (np.linalg.norm(x, axis=1, keepdims=True) + 1e-12)
    n = np.cross(b - a, c - a)
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-12)
    R = np.stack([x, np.cross(n, x), n], -1)
    k = (np.linalg.norm(b - a, axis=1) + np.linalg.norm(c - b, axis=1) + np.linalg.norm(a - c, axis=1)) / 3
    return R, (a + b + c) / 3, k


def mat_to_quat(R):
    """Matrici di rotazione -> quaternioni wxyz."""
    tr = np.stack([1 + R[:, 0, 0] + R[:, 1, 1] + R[:, 2, 2], 1 + R[:, 0, 0] - R[:, 1, 1] - R[:, 2, 2],
                   1 - R[:, 0, 0] + R[:, 1, 1] - R[:, 2, 2], 1 - R[:, 0, 0] - R[:, 1, 1] + R[:, 2, 2]], -1)
    q = np.sqrt(np.maximum(tr, 0)) / 2
    q[:, 1] = np.copysign(q[:, 1], R[:, 2, 1] - R[:, 1, 2])
    q[:, 2] = np.copysign(q[:, 2], R[:, 0, 2] - R[:, 2, 0])
    q[:, 3] = np.copysign(q[:, 3], R[:, 1, 0] - R[:, 0, 1])
    return q / np.linalg.norm(q, axis=1, keepdims=True)


class Binding:
    """Triangoli del FLAME stimato (fermo durante l'addestramento): mondo <-> riferimento del triangolo."""
    def __init__(self, V, F):
        self.V, self.F = np.asarray(V, np.float64), np.asarray(F, np.int64)
        self.R, self.c, self.k = face_frames(self.V, self.F)
        self.q = mat_to_quat(self.R)

    def nearest(self, P, chunk=2048):
        P = np.asarray(P, np.float64)
        c2 = (self.c ** 2).sum(1)
        return np.concatenate([np.argmin(c2[None] - 2 * P[s:s + chunk] @ self.c.T, 1) for s in range(0, len(P), chunk)])

    def local(self, P, b):
        return np.einsum("nji,nj->ni", self.R[b], np.asarray(P) - self.c[b]) / self.k[b][:, None]

    def world(self, L, b):
        return self.c[b] + np.einsum("nij,nj->ni", self.R[b], np.asarray(L) * self.k[b][:, None])

    def torch(self, dev="cuda"):
        import torch
        return {k: torch.tensor(getattr(self, k), dtype=torch.float32, device=dev) for k in ("R", "c", "k", "q")}


def quat_mul(a, b):
    import torch
    aw, ax, ay, az = a.unbind(-1)
    bw, bx, by, bz = b.unbind(-1)
    return torch.stack([aw * bw - ax * bx - ay * by - az * bz, aw * bx + ax * bw + ay * bz - az * by,
                        aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw], -1)


def to_world(params, T):
    """Splat legati -> mondo (differenziabile): media, quaternione, scala."""
    import torch
    b = params["binding"].detach().long()
    k = T["k"][b][:, None]
    means = T["c"][b] + torch.einsum("nij,nj->ni", T["R"][b], params["means"] * k)
    quats = quat_mul(T["q"][b], torch.nn.functional.normalize(params["quats"], dim=-1))
    return means, quats, torch.exp(params["scales"]) * k


def _rodrigues(w):
    import torch
    th = w.norm() + 1e-12
    K = torch.zeros(3, 3, device=w.device)
    k = w / th
    K[0, 1], K[0, 2], K[1, 0], K[1, 2], K[2, 0], K[2, 1] = -k[2], k[1], k[2], -k[0], -k[1], k[0]
    return torch.eye(3, device=w.device) + torch.sin(th) * K + (1 - torch.cos(th)) * K @ K


def fit(fl, X, labs, Ks, Rs, ts, log, weights=None, long_side=320, iters=(400, 800), lap_w=0.1, dense=None, dense_w=0.01):
    """FLAME sui punti del viso (BA, metri, riferimento della testa) e poi sulle silhouette (0 sfondo, 1 testa,
    2 ignorato). `dense`: per vista (vertici, pixel, lato del ritaglio) da Pixel3DMM o None. Torna vertici nel riferimento della scansione, parametri e misure dell'aggancio."""
    import torch
    import nvdiffrast.torch as dr
    import cv2
    dev = "cuda"
    vt = torch.tensor(fl["v"], dtype=torch.float32, device=dev)
    D = torch.tensor(fl["dirs"], dtype=torch.float32, device=dev)
    nsh = min(300, D.shape[2] - 100)
    F = torch.tensor(fl["f"], dtype=torch.int32, device=dev)
    fi = torch.tensor(fl["f"][fl["emb_face"]], dtype=torch.long, device=dev)
    bc = torch.tensor(fl["emb_bc"], dtype=torch.float32, device=dev)
    tgt = torch.tensor(np.asarray(X)[fl["emb_mp"]], dtype=torch.float32, device=dev)
    lm0 = (fl["v"][fl["f"][fl["emb_face"]]] * fl["emb_bc"][..., None]).sum(1)
    s0, R0, t0 = umeyama(lm0, np.asarray(X)[fl["emb_mp"]])
    R0t = torch.tensor(R0, dtype=torch.float32, device=dev)
    allow = np.zeros(len(fl["v"]), np.float32)
    for p in OFFSET_PARTS:
        allow[fl["masks"][p]] = 1
    allow = torch.tensor(allow, device=dev)[:, None]
    # laplaciano uniforme per tenere lisci gli spostamenti (capelli e collo senza spine)
    e = np.concatenate([fl["f"][:, [0, 1]], fl["f"][:, [1, 2]], fl["f"][:, [2, 0]]])
    e = np.unique(np.sort(np.concatenate([e, e[:, ::-1]]), 1), axis=0)
    e = np.concatenate([e, e[:, ::-1]])
    nv = len(fl["v"])
    A = torch.sparse_coo_tensor(torch.tensor(e.T), torch.ones(len(e)), (nv, nv)).coalesce().to(dev)
    deg = torch.sparse.sum(A, 1).to_dense()[:, None]
    beta = torch.zeros(nsh, device=dev, requires_grad=True)
    psi = torch.zeros(100, device=dev, requires_grad=True)
    ls = torch.tensor(np.log(s0), dtype=torch.float32, device=dev, requires_grad=True)
    rw = torch.full((3,), 1e-6, device=dev, requires_grad=True)
    tt = torch.tensor(t0, dtype=torch.float32, device=dev, requires_grad=True)
    off = torch.zeros(nv, 3, device=dev, requires_grad=True)  # millimetri, nel riferimento FLAME

    def verts():
        v = vt + D[:, :, :nsh] @ beta + D[:, :, D.shape[2] - 100:] @ psi + off * allow / 1000
        return torch.exp(ls) * v @ (_rodrigues(rw) @ R0t).T + tt

    def lmk(V):
        return (V[fi] * bc[..., None]).sum(1)

    # viste piccole per le silhouette
    rng = np.random.default_rng(0)
    views = []
    for k in range(len(labs)):
        h, w = labs[k].shape
        sc = long_side / max(h, w)
        hh, ww = max(8, int(round(h * sc / 8)) * 8), max(8, int(round(w * sc / 8)) * 8)
        K = np.array(Ks[k], np.float64).copy()
        K[0] *= ww / w
        K[1] *= hh / h
        lab = cv2.resize(labs[k].astype(np.uint8), (ww, hh), interpolation=cv2.INTER_NEAREST)
        views.append((torch.tensor(lab, device=dev), torch.tensor(K, dtype=torch.float32, device=dev),
                      torch.tensor(np.asarray(Rs[k]), dtype=torch.float32, device=dev),
                      torch.tensor(np.asarray(ts[k]), dtype=torch.float32, device=dev), hh, ww,
                      1.0 if weights is None else float(weights[k])))
    glctx = dr.RasterizeCudaContext()
    # corrispondenze dense di Pixel3DMM: vertice -> pixel, residuo in pixel del ritaglio 512 e scartato oltre 20
    # (dist_uv di Pixel3DMM), cosi' un errore della rete su una zona non trascina la forma
    dv = [] if dense is None else [
        (torch.tensor(d[0], dtype=torch.long, device=dev), torch.tensor(d[1], dtype=torch.float32, device=dev), 512.0 / float(d[2]),
         torch.tensor(np.asarray(Ks[k], np.float64), dtype=torch.float32, device=dev), views[k][2], views[k][3])
        for k, d in enumerate(dense) if d is not None and len(d[0]) > 50]

    def dense_loss(V, items, cap=20.0):
        tot, rms = 0.0, []
        for vi, px, sc, K, R, t in items:
            c = V[vi] @ R.T + t
            uv = torch.stack([K[0, 0] * c[:, 0] / c[:, 2] + K[0, 2], K[1, 1] * c[:, 1] / c[:, 2] + K[1, 2]], 1)
            r = (uv - px) * sc
            m = (r.norm(dim=1) < cap).float()
            e = (r.pow(2).sum(1) * m).sum() / m.sum().clamp(min=1)
            tot, rms = tot + e, rms + [float(e.detach().sqrt())]
        return tot / max(1, len(items)), rms

    def pick_dense():
        return [dv[j] for j in rng.choice(len(dv), size=min(4, len(dv)), replace=False)] if dv else []

    def coverage(V, view):
        lab, K, R, t, hh, ww, _ = view
        c = V @ R.T + t
        z = c[:, 2:3]
        x = (K[0, 0] * c[:, :1] / z + K[0, 2]) * 2 / ww - 1
        y = (K[1, 1] * c[:, 1:2] / z + K[1, 2]) * 2 / hh - 1
        n_, f_ = 0.05, 5.0
        pos = torch.cat([x * z, y * z, (z * (f_ + n_) - 2 * f_ * n_) / (f_ - n_), z], 1)[None]
        rast, _ = dr.rasterize(glctx, pos, F, (hh, ww))
        return dr.antialias((rast[..., 3:] > 0).float(), rast, pos, F)[0, ..., 0]

    opt = torch.optim.Adam([{"params": [beta, psi], "lr": 2e-2}, {"params": [rw, ls], "lr": 2e-3}, {"params": [tt], "lr": 2e-4}])
    for step in range(iters[0]):
        V = verts()
        loss = ((lmk(V) - tgt) * 1000).pow(2).sum(1).mean() + 1e-1 * (beta ** 2).sum() + 1e-1 * (psi ** 2).sum()
        if dv:
            loss = loss + 5 * dense_w * dense_loss(V, pick_dense())[0]
        opt.zero_grad()
        loss.backward()
        opt.step()
    lm_rms0 = float(((lmk(verts()) - tgt) * 1000).pow(2).sum(1).mean().sqrt())
    log(f"FLAME sui punti del viso: scarto {lm_rms0:.2f} mm (scala {float(torch.exp(ls)):.3f})")
    opt = torch.optim.Adam([{"params": [beta, psi], "lr": 5e-3}, {"params": [rw, ls], "lr": 5e-4}, {"params": [tt], "lr": 5e-5},
                            {"params": [off], "lr": 0.1}])
    for step in range(iters[1]):
        V = verts()
        sil = 0.0
        for k in rng.choice(len(views), size=min(4, len(views)), replace=False):
            v = views[k]
            cov = coverage(V, v)
            m = (v[0] == 1).float()
            valid = (v[0] != 2).float()
            sil = sil + v[6] * ((cov - m).abs() * valid).sum() / valid.sum()
        o = off * allow
        lap = o - torch.sparse.mm(A, o) / deg
        loss = sil / 4 + 1e-2 * ((lmk(V) - tgt) * 1000).pow(2).sum(1).mean() + lap_w * lap.pow(2).sum(1).mean() \
            + 1e-4 * o.pow(2).sum(1).mean() + 1e-1 * (beta ** 2).sum() + 1e-1 * (psi ** 2).sum()
        if dv:
            loss = loss + dense_w * dense_loss(V, pick_dense())[0]
        opt.zero_grad()
        loss.backward()
        opt.step()
        if step % 200 == 0:
            log(f"FLAME silhouette step {step} loss {float(loss):.4f}")
    with torch.no_grad():
        V = verts()
        lm_rms = float(((lmk(V) - tgt) * 1000).pow(2).sum(1).mean().sqrt())
        ious = []
        for v in views:
            cov = coverage(V, v) > 0.5
            m, valid = v[0] == 1, v[0] != 2
            ious.append(float((cov & m & valid).sum() / ((cov | m) & valid).sum().clamp(min=1)))
        om = (off * allow).norm(dim=1)
        drms = dense_loss(V, dv, cap=1e9)[1] if dv else []
    info = {"landmark_rms_mm": lm_rms, "landmark_rms_mm_before_silhouette": lm_rms0, "silhouette_iou_median": float(np.median(ious)),
            "silhouette_iou_p10": float(np.percentile(ious, 10)), "offset_mm_max": float(om.max()), "offset_mm_p90": float(torch.quantile(om, 0.9)),
            "scale": float(torch.exp(ls)), "dense_views": len(dv),
            "dense_rms_px512_median": float(np.median(drms)) if drms else None}
    log("FLAME agganciato:", info)
    return {"V": V.cpu().numpy().astype(np.float64), "F": fl["f"], "beta": beta.detach().cpu().numpy(), "psi": psi.detach().cpu().numpy(),
            "offsets_mm": (off * allow).detach().cpu().numpy(), "scale": float(torch.exp(ls)),
            "R": (_rodrigues(rw) @ R0t).detach().cpu().numpy(), "t": tt.detach().cpu().numpy(), "info": info}


def write_obj(path, V, F):
    with open(path, "w") as f:
        f.writelines(f"v {x:.6f} {y:.6f} {z:.6f}\n" for x, y, z in V)
        f.writelines(f"f {a + 1} {b + 1} {c + 1}\n" for a, b, c in F)


def dechumpy(src, dst):
    """Copia del pkl di FLAME senza oggetti chumpy (gli array al loro posto): LAM e VHAP lo leggono con pickle
    senza dover installare chumpy, che non regge numpy >= 1.24."""
    m = _Unpickler(open(src, "rb"), encoding="latin1").load()
    with open(dst, "wb") as f:
        pickle.dump({k: _arr(v) if isinstance(v, _Stub) else v for k, v in m.items()}, f)
