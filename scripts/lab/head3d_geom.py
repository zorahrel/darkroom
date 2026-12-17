"""Geometria di head3d: pose della testa dai 478 punti MediaPipe e formato .splat.

La cattura e' a telefono fermo con la testa che ruota: si lavora nel riferimento della testa,
come per un oggetto su un piatto girevole. Le pose non vengono da COLMAP (pelle poco
texturizzata, luce fioca, sfondo fermo che contraddice la testa) ma da un bundle adjustment
sui punti del viso: 478 corrispondenze per fotogramma, gratis e gia' etichettate.
Solo numpy, scipy e OpenCV: gira sul Mac (test) e sul PC (pipeline).
"""
import numpy as np
import cv2

IOD_M = 0.063  # distanza interpupillare media: fissa la scala, il modello esce in metri
IRIS_A, IRIS_B = 468, 473
C0 = 0.28209479177387814


def K_of(f, w, h):
    return np.array([[f, 0, w / 2], [0, f, h / 2], [0, 0, 1]], dtype=np.float64)


def project(X, rvec, tvec, f, w, h):
    p, _ = cv2.projectPoints(np.asarray(X, np.float64), np.asarray(rvec, np.float64), np.asarray(tvec, np.float64), K_of(f, w, h), None)
    return p.reshape(-1, 2)


def init_points(lm_norm, w, h):
    """Punti 3D iniziali da un fotogramma frontale: x, y in pixel e la z relativa di MediaPipe
    (stessa scala della x), centrati. Ortografici: il bundle adjustment li corregge."""
    a = np.asarray(lm_norm, np.float64)
    X = np.stack([(a[:, 0] - 0.5) * w, (a[:, 1] - 0.5) * h, a[:, 2] * w], 1)
    return X - X.mean(0)


def _pnp(X, p2, f, w, h):
    ok, rvec, tvec = cv2.solvePnP(X, p2, K_of(f, w, h), None, flags=cv2.SOLVEPNP_EPNP)
    ok, rvec, tvec = cv2.solvePnP(X, p2, K_of(f, w, h), None, rvec, tvec, True, flags=cv2.SOLVEPNP_ITERATIVE)
    return rvec.reshape(3), tvec.reshape(3)


def bundle_adjust(obs, sizes, source, f0, X0, max_nfev=60):
    """obs (N,P,2) pixel (nan dove manca), sizes [(w,h)], source [indice della focale per
    fotogramma: foto e video possono avere ottiche diverse], f0 [focale iniziale per sorgente].
    Ritorna X (P,3), rvecs (N,3), tvecs (N,3), f (per sorgente), rms px."""
    from scipy.optimize import least_squares
    from scipy.sparse import lil_matrix

    obs = np.asarray(obs, np.float64)
    N, P, _ = obs.shape
    S = len(f0)
    source = np.asarray(source, int)
    X0 = np.asarray(X0, np.float64)
    # scala iniziale: la profondita' di un viso e' qualche volta la sua larghezza
    poses = [_pnp(X0, np.nan_to_num(obs[i]), f0[source[i]], *sizes[i]) for i in range(N)]
    vis = ~np.isnan(obs[..., 0])
    ii, jj = np.nonzero(vis)
    nf = S + 6 * N
    x0 = np.concatenate([np.asarray(f0, float), np.concatenate([np.r_[r, t] for r, t in poses]), X0.ravel()])
    W = np.array([s[0] for s in sizes], float)
    H = np.array([s[1] for s in sizes], float)

    def residuals(x):
        f = x[:S]
        pr = x[S:nf].reshape(N, 6)
        X = x[nf:].reshape(P, 3)
        out = np.empty((len(ii), 2))
        for i in range(N):
            m = ii == i
            out[m] = project(X[jj[m]], pr[i, :3], pr[i, 3:], f[source[i]], W[i], H[i]) - obs[i, jj[m]]
        return out.ravel()

    A = lil_matrix((2 * len(ii), len(x0)), dtype=np.uint8)
    for k, (i, j) in enumerate(zip(ii, jj)):
        for r in (2 * k, 2 * k + 1):
            A[r, source[i]] = 1
            A[r, S + 6 * i:S + 6 * i + 6] = 1
            A[r, nf + 3 * j:nf + 3 * j + 3] = 1
    sol = least_squares(residuals, x0, jac_sparsity=A, loss="soft_l1", f_scale=3.0, x_scale="jac", max_nfev=max_nfev, method="trf")
    r = residuals(sol.x).reshape(-1, 2)
    f = sol.x[:S]
    pr = sol.x[S:nf].reshape(N, 6)
    return sol.x[nf:].reshape(P, 3), pr[:, :3], pr[:, 3:], f, float(np.sqrt(np.mean(np.sum(r ** 2, 1))))


def to_head_frame(X, rvecs, tvecs, ref):
    """Riferimento della testa: assi della camera del fotogramma `ref` (x destra, y giu', z avanti),
    origine nel baricentro dei punti, scala in metri dalla distanza interpupillare.
    Ritorna X, Rs (N,3,3), ts (N,3) con x_cam = R X + t."""
    Rf, _ = cv2.Rodrigues(np.asarray(rvecs[ref], np.float64))
    tf = np.asarray(tvecs[ref], np.float64)
    Xc = X @ Rf.T + tf
    c = Xc.mean(0)
    Xn = Xc - c
    s = IOD_M / np.linalg.norm(Xn[IRIS_A] - Xn[IRIS_B])
    Rs, ts = [], []
    for rv, t in zip(rvecs, tvecs):
        Ri, _ = cv2.Rodrigues(np.asarray(rv, np.float64))
        R2 = Ri @ Rf.T
        Rs.append(R2)
        ts.append(s * (R2 @ (c - tf) + np.asarray(t, np.float64)))
    return Xn * s, np.array(Rs), np.array(ts)


def yaw_deg(R):
    """Rotazione attorno all'asse verticale della testa vista dalla camera, in gradi."""
    return float(np.degrees(np.arctan2(R[0, 2], R[2, 2])))


def write_splat(path, xyz, scales, quats, rgb, alpha):
    """Formato .splat del viewer (32 byte per gaussiana: posizione, scala lineare, RGBA,
    quaternione wxyz in byte), prima le grandi e opache. Nessuno specchio: il riferimento
    e' quello vero della persona."""
    xyz = np.asarray(xyz, np.float32)
    scales = np.asarray(scales, np.float32)
    q = np.asarray(quats, np.float64)
    q = q / np.linalg.norm(q, axis=1, keepdims=True)
    rgb = np.clip(np.asarray(rgb, np.float64), 0, 1)
    alpha = np.clip(np.asarray(alpha, np.float64).reshape(-1), 0, 1)
    order = np.argsort(-(scales.prod(1) * alpha))
    rec = np.zeros(len(xyz), dtype=[("p", "<f4", 3), ("s", "<f4", 3), ("c", "u1", 4), ("r", "u1", 4)])
    rec["p"] = xyz[order]
    rec["s"] = scales[order]
    rec["c"] = np.round(np.concatenate([rgb, alpha[:, None]], 1)[order] * 255).astype(np.uint8)
    rec["r"] = np.clip(np.round(q[order] * 128 + 128), 0, 255).astype(np.uint8)
    rec.tofile(path)
    return len(xyz)


def read_splat(path):
    rec = np.fromfile(path, dtype=[("p", "<f4", 3), ("s", "<f4", 3), ("c", "u1", 4), ("r", "u1", 4)])
    q = (rec["r"].astype(np.float64) - 128) / 128
    q /= np.linalg.norm(q, axis=1, keepdims=True) + 1e-12
    return rec["p"].astype(np.float64), rec["s"].astype(np.float64), q, rec["c"][:, :3] / 255.0, rec["c"][:, 3] / 255.0


def align_poses(Rs_src, ts_src, Rs_dst, ts_dst):
    """Porta pose stimate in un altro riferimento (VGGT: scala e origine arbitrarie) nel riferimento
    di altre pose (bundle adjustment sui punti del viso, in metri). Solo il riferimento globale viene
    dalle pose di arrivo: ogni posa resta quella della sorgente. Ritorna (Rs, ts, gradi di scarto per fotogramma)."""
    Rs_src, Rs_dst = np.asarray(Rs_src, np.float64), np.asarray(Rs_dst, np.float64)
    ts_src, ts_dst = np.asarray(ts_src, np.float64), np.asarray(ts_dst, np.float64)
    # R_dst ~= R_src Q: Q e' la media corda delle R_src^T R_dst
    U, _, Vt = np.linalg.svd(np.einsum("kji,kjl->il", Rs_src, Rs_dst))
    Q = U @ np.diag([1, 1, np.sign(np.linalg.det(U @ Vt))]) @ Vt
    C_src = -np.einsum("kji,kj->ki", Rs_src, ts_src) @ Q  # centri ruotati nel riferimento d'arrivo
    C_dst = -np.einsum("kji,kj->ki", Rs_dst, ts_dst)
    a, b = C_src - C_src.mean(0), C_dst - C_dst.mean(0)
    s = float((a * b).sum() / max((a * a).sum(), 1e-12))
    C = s * a + C_dst.mean(0)
    R = Rs_src @ Q
    t = -np.einsum("kij,kj->ki", R, C)
    diff = np.degrees(np.arccos(np.clip((np.einsum("kij,kij->k", R, Rs_dst) - 1) / 2, -1, 1)))
    return R, t, diff
