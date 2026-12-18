# Distilla le viste di dome.py in uno splat con le camere esatte (gsplat, venv di head3d sul PC), poi lo porta
# nel riferimento dei modelli di lab head3d: metri (stessa distanza fra gli angoli degli occhi del predefinito),
# assi della camera frontale (x destra, y giu', z verso la nuca), origine al centro dei punti del viso.
import sys, os, json, math, argparse, numpy as np, torch, torch.nn.functional as F, cv2
ap = argparse.ArgumentParser()
ap.add_argument("dome"); ap.add_argument("--code", required=True, help="cartella con head3d_geom.py, head3d_worker.py, face_landmarker.task")
ap.add_argument("--ref-landmarks", required=True, help="landmarks.json del predefinito: da li' la scala in metri")
ap.add_argument("--iters", type=int, default=20000); ap.add_argument("--out", required=True)
ap.add_argument("--cap", type=int, default=0, help="MCMC con questo tetto di splat (0 = densificazione di default)")
ap.add_argument("--sh", type=int, default=0, help="grado SH in addestramento (il .splat tiene solo il colore base: si misura quanto si perde)")
ap.add_argument("--opacity-reg", type=float, default=0.0, help="spinta dell'MCMC verso splat trasparenti (0,01 velava i ricci di grigio)")
ap.add_argument("--neck", type=float, default=0.09, help="metri sotto il mento che si tengono (collo fino al colletto); 0 = niente pulizia geometrica")
ap.add_argument("--free-exposure", action="store_true", help="lascia a train() la correzione di esposizione per vista (serve alle foto vere; sulle viste sintetiche di PanoHead fa derivare il colore)")
ap.add_argument("--holdout", type=int, default=10, help="una vista ogni N fuori dall'addestramento, per la misura")
a = ap.parse_args()
sys.path.insert(0, a.code)
import head3d_geom as HG
from head3d_worker import render as srender
dev = "cuda"; torch.manual_seed(0); np.random.seed(0)
M = json.load(open(os.path.join(a.dome, "cams.json")))
V = M["views"]
def load(v):
    im = cv2.cvtColor(cv2.imread(os.path.join(a.dome, v["file"]), cv2.IMREAD_UNCHANGED), cv2.COLOR_BGRA2RGBA)
    return torch.tensor(im).float() / 255
IMG = [load(v) for v in V]
VM = [torch.tensor(np.linalg.inv(np.array(v["c2w"])), dtype=torch.float32, device=dev) for v in V]
KK = [torch.tensor(v["K"], dtype=torch.float32, device=dev) for v in V]
H = W = IMG[0].shape[0]
GREY = torch.tensor([0.5, 0.5, 0.5])
# 1) punti iniziali: scafo visivo dalle maschere (camere esatte, quindi lo scafo e' giusto per costruzione)
half = (M.get("box_warp") or 1.0) / 2
P = (torch.rand(400000, 3, device=dev) * 2 - 1) * half
inside = torch.zeros(len(P), device=dev); seen = torch.zeros(len(P), device=dev)
for im, vm, K, v0 in zip(IMG, VM, KK, V):
    if "zoom" in v0: continue
    X = P @ vm[:3, :3].T + vm[:3, 3]
    uv = X @ K.T; uv = uv[:, :2] / uv[:, 2:3]
    ok = (uv[:, 0] >= 0) & (uv[:, 0] < W - 1) & (uv[:, 1] >= 0) & (uv[:, 1] < H - 1) & (X[:, 2] > 0)
    u, v_ = uv[:, 0].long().clamp(0, W - 1), uv[:, 1].long().clamp(0, H - 1)
    seen += ok.float(); inside += (ok & (im[..., 3].to(dev)[v_, u] > 0.5)).float()
keep = (seen > 0) & (inside >= 0.97 * seen)
P = P[keep][:120000]
print("scafo:", int(keep.sum()), "punti, ne tengo", len(P), flush=True)
vox = (2 * half) / 200
# 2) addestramento: train() di head3d_worker (collaudato), camere esatte e niente correzione di posa.
#    Etichette dalla maschera di PanoHead: 1 testa, 0 fondo, 2 bordo incerto (ciocche sottili: non si giudica).
from head3d_worker import train
imgs, labs, Ks, Rs, ts = [], [], [], [], []
for im, v in zip(IMG, V):
    rgba = (im * 255).byte().cpu().numpy()
    al = rgba[..., 3]
    lab = np.full(al.shape, 2, np.uint8); lab[al > 204] = 1; lab[al < 51] = 0
    imgs.append(np.ascontiguousarray(rgba[..., :3])); labs.append(lab)
    w2c = np.linalg.inv(np.array(v["c2w"])); Rs.append(w2c[:3, :3]); ts.append(w2c[:3, 3]); Ks.append(np.array(v["K"]))
ref = min((k for k in range(len(V)) if "zoom" not in V[k]), key=lambda k: abs(V[k]["yaw"]) + abs(V[k]["pitch"]))
HOLD = [k for k in range(len(V)) if a.holdout and k % a.holdout == 5 and k != ref]
TR = [k for k in range(len(V)) if k not in HOLD]
Pn = P.cpu().numpy()
w2c = np.linalg.inv(np.array(V[ref]["c2w"])); X = Pn @ w2c[:3, :3].T + w2c[:3, 3]; uv = X @ np.array(V[ref]["K"]).T
uv = np.clip((uv[:, :2] / uv[:, 2:]).astype(int), 0, W - 1)
init_rgb = imgs[ref][uv[:, 1], uv[:, 0]] / 255.0
raw = os.path.join(a.out, "raw.npz")
if os.path.exists(raw):  # addestramento gia' fatto: si riparte dall'esportazione
    R_ = np.load(raw); xyz, sc, qw, rgb, op = (R_[k] for k in ("xyz", "sc", "qw", "rgb", "op"))
else:
  sel = lambda L: [L[k] for k in TR]
  kw = dict(strategy="mcmc", cap_max=a.cap, opacity_reg=a.opacity_reg, scale_reg=0.01) if a.cap else {}
  fixed = () if a.free_exposure else tuple(range(len(TR)))  # viste esatte per costruzione: niente posa ne' esposizione da correggere
  params, _ = train(sel(imgs), sel(labs), sel(Ks), sel(Rs), sel(ts), Pn, init_rgb, vox, float(half), a.iters, TR.index(ref), False, sh_degree=a.sh, fixed=fixed, **kw)
  SH = params["shN"].detach() if "shN" in params else None
  os.makedirs(a.out, exist_ok=True)
  torch.save({k: v.detach().cpu() for k, v in params.items()}, os.path.join(a.out, "params.pt"))  # con le SH: per la misura
  with torch.no_grad():
    xyz = params["means"].cpu().numpy().reshape(-1, 3); sc = np.exp(params["scales"].cpu().numpy()).reshape(-1, 3); qw = params["quats"].cpu().numpy().reshape(-1, 4)
    qw = qw / np.linalg.norm(qw, axis=1, keepdims=True)
    rgb = np.clip(params["sh0"].cpu().numpy().reshape(len(xyz), -1)[:, :3] * HG.C0 + 0.5, 0, 1); op = (1 / (1 + np.exp(-params["opacities"].cpu().numpy()))).reshape(-1)
  os.makedirs(a.out, exist_ok=True); np.savez(raw, xyz=xyz, sc=sc, qw=qw, rgb=rgb, op=op)
model_w = (xyz, sc, qw, rgb, op)
os.makedirs(a.out, exist_ok=True)
from gsplat import rasterization
# potatura: (1) scafo, fuori chi cade sul fondo in almeno il 10% delle viste che lo vedono (frammenti sopra la testa,
# sotto il busto); (2) peso di fusione, fuori chi non mette colore in nessuna vista (coperto ovunque). Con l'ordinamento
# esatto di gsplat gli interni non si vedono; il visore ordina per approssimazione e li lascia trasparire sul viso.
def prune_mask(xyz, sc, qw, rgb, op, tau=0.02):  # tau: peso di fusione massimo (pixel equivalenti) sotto cui uno splat non si vede mai
    X = torch.tensor(xyz, dtype=torch.float32, device=dev)
    n_ = len(X); seen = torch.zeros(n_, device=dev); inside = torch.zeros(n_, device=dev); vis = torch.zeros(n_, device=dev)
    T_ = lambda a_: torch.tensor(np.asarray(a_), dtype=torch.float32, device=dev)
    m_ = (T_(xyz), T_(qw), T_(sc), T_(op), T_(rgb))
    for k, v in enumerate(V):
        if "zoom" in v: continue
        w2c = torch.tensor(np.linalg.inv(np.array(v["c2w"])), dtype=torch.float32, device=dev); K = torch.tensor(v["K"], dtype=torch.float32, device=dev)
        Xc = X @ w2c[:3, :3].T + w2c[:3, 3]; uv = Xc @ K.T; uv = uv[:, :2] / uv[:, 2:3]
        ok = (uv[:, 0] >= 0) & (uv[:, 0] < W - 1) & (uv[:, 1] >= 0) & (uv[:, 1] < H - 1) & (Xc[:, 2] > 0)
        u, v_ = uv[:, 0].long().clamp(0, W - 1), uv[:, 1].long().clamp(0, H - 1)
        al = IMG[k][..., 3].to(dev)[v_, u]
        seen += ok.float(); inside += (ok & (al > 0.5)).float()
        col = torch.ones(n_, 3, device=dev, requires_grad=True)  # d(somma del render)/d(colore_i) = peso di fusione di i, sommato sui pixel
        o, _, _ = rasterization(m_[0], m_[1], m_[2], m_[3], col, w2c[None], K[None], W, H, sh_degree=None)
        o.sum().backward()
        vis = torch.maximum(vis, col.grad[:, 0].detach())
    hull = (seen > 0) & (inside >= 0.9 * seen)
    keep = hull & (vis > tau)
    print(f"potatura: {n_} splat, fuori dallo scafo {int((~hull).sum())}, coperti in ogni vista {int((hull & (vis <= tau)).sum())}, restano {int(keep.sum())}", flush=True)
    return keep.cpu().numpy()
P_ = torch.load(os.path.join(a.out, "params.pt")) if os.path.exists(os.path.join(a.out, "params.pt")) else None
def rsh(w2c, K, deg):  # render con le SH di grado deg (0 = solo colore base, quello che tiene il .splat)
    p = {k: v.to(dev) for k, v in P_.items()}
    sh = p["sh0"] if deg == 0 or "shN" not in p else torch.cat([p["sh0"], p["shN"]], 1)
    o, al, _ = rasterization(p["means"], p["quats"] / p["quats"].norm(dim=-1, keepdim=True), torch.exp(p["scales"]), torch.sigmoid(p["opacities"]), sh,
                             torch.tensor(w2c, dtype=torch.float32, device=dev)[None], torch.tensor(K, dtype=torch.float32, device=dev)[None], W, H,
                             sh_degree=int(round((sh.shape[1]) ** 0.5)) - 1)
    return ((o[0] + (1 - al[0]) * GREY.to(dev)).clamp(0, 1) * 255).byte().cpu().numpy()
KEEP = prune_mask(xyz, sc, qw, rgb, op)
xyz, sc, qw, rgb, op = (np.asarray(t_)[KEEP] for t_ in (xyz, sc, qw, rgb, op))
if P_ is not None:
    P_ = {k: v[torch.from_numpy(KEEP)] for k, v in P_.items()}
psnr = lambda x, y: float(-10 * np.log10(((x / 255.0 - y) ** 2).mean()))
tgt_of = lambda k: (IMG[k][..., :3] * IMG[k][..., 3:] + (1 - IMG[k][..., 3:]) * GREY).numpy()
HG.write_splat(os.path.join(a.out, "roundtrip.splat"), xyz, sc, qw, rgb, op)
rt = HG.read_splat(os.path.join(a.out, "roundtrip.splat"))
rep = {}
for nm, ks in (("addestramento", TR[::max(1, len(TR) // 40)]), ("tenute_fuori", HOLD[::max(1, len(HOLD) // 40)])):
    r = {"sh_piena": [], "colore_base": [], "splat_riletto": []}
    for k in ks:
        t = tgt_of(k)
        if P_ is not None:
            r["sh_piena"].append(psnr(rsh(np.r_[np.c_[Rs[k], ts[k]], [[0, 0, 0, 1]]], Ks[k], a.sh), t))
            r["colore_base"].append(psnr(rsh(np.r_[np.c_[Rs[k], ts[k]], [[0, 0, 0, 1]]], Ks[k], 0), t))
        r["splat_riletto"].append(psnr(srender(rt, Rs[k], ts[k], None, W, H, bg=(0.5, 0.5, 0.5), K=Ks[k])[0], t))
    rep[nm] = {kk: round(float(np.median(v)), 2) for kk, v in r.items() if v}
print("splat", len(xyz), "PSNR mediano", json.dumps(rep), flush=True)
json.dump({"splat": len(xyz), "psnr": rep, "sh": a.sh, "cap": a.cap, "iters": a.iters, "viste": len(V), "fuori": len(HOLD)}, open(os.path.join(a.out, "report.json"), "w"), indent=1)
model_w = rt
colrep = []
for c in M["cols"]:  # stesse camere delle colonne di PanoHead diretto: cio' che mostra il visore (.splat) e la SH piena
    w2c = np.linalg.inv(np.array(c["c2w"]))
    im, _ = srender(model_w, w2c[:3, :3], w2c[:3, 3], None, W, H, bg=(0.5, 0.5, 0.5), K=np.array(c["K"]))
    cv2.imwrite(os.path.join(a.out, c["file"]), cv2.cvtColor(im, cv2.COLOR_RGB2BGR))
    d = cv2.cvtColor(cv2.imread(os.path.join(a.dome, c["file"]), cv2.IMREAD_UNCHANGED), cv2.COLOR_BGRA2RGBA) / 255.0
    t = d[..., :3] * d[..., 3:] + (1 - d[..., 3:]) * 0.5
    row = {"foto": c["foto"], "splat": round(psnr(im, t), 2)}
    if P_ is not None and a.sh:
        imh = rsh(w2c, c["K"], a.sh)
        cv2.imwrite(os.path.join(a.out, c["file"].replace("col-", "colsh-")), cv2.cvtColor(imh, cv2.COLOR_RGB2BGR))
        row["sh_piena"] = round(psnr(imh, t), 2)
    colrep.append(row)
print("colonne contro PanoHead diretto (PSNR):", json.dumps(colrep), flush=True)
json.dump(colrep, open(os.path.join(a.out, "colonne.json"), "w"), indent=1)
# 3) punti del viso: MediaPipe sulle viste quasi frontali, triangolati con le camere esatte
import mediapipe as mp
from mediapipe.tasks.python import vision, BaseOptions
det = vision.FaceLandmarker.create_from_options(vision.FaceLandmarkerOptions(base_options=BaseOptions(model_asset_path=os.path.join(a.code, "face_landmarker.task")), num_faces=1))
rows = []
for k, v in enumerate(V):
    if abs(v["yaw"]) > 23 or abs(v["pitch"]) > 10 or "zoom" in v: continue
    frame = (IMG[k][..., :3] * IMG[k][..., 3:] + (1 - IMG[k][..., 3:]) * GREY).mul(255).byte().cpu().numpy()
    r = det.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(frame)))
    if not r.face_landmarks: continue
    uv = np.array([[p.x * W, p.y * H] for p in r.face_landmarks[0]])
    Pm = np.array(v["K"]) @ np.linalg.inv(np.array(v["c2w"]))[:3]
    rows.append((uv, Pm))
X = []
for i in range(478):
    A_ = []
    for uv, Pm in rows:
        A_ += [uv[i, 0] * Pm[2] - Pm[0], uv[i, 1] * Pm[2] - Pm[1]]
    _, _, Vt = np.linalg.svd(np.array(A_)); X.append(Vt[-1][:3] / Vt[-1][3])
X = np.array(X)
err = []
for uv, Pm in rows:
    q = (Pm @ np.c_[X, np.ones(len(X))].T).T; err.append(np.linalg.norm(q[:, :2] / q[:, 2:] - uv, axis=1).mean())
print("punti: viste", len(rows), "errore di riproiezione medio px", round(float(np.mean(err)), 2), flush=True)
# 4) riferimento dei modelli: assi della camera frontale vera (yaw 0 pitch 0), origine al centro dei punti, metri
f0 = min((v for v in V if "zoom" not in v), key=lambda v: abs(v["yaw"]) + abs(v["pitch"]))
Rf = np.linalg.inv(np.array(f0["c2w"]))[:3, :3]
ref = np.array(json.load(open(a.ref_landmarks))["points"])
s = np.linalg.norm(ref[33] - ref[263]) / np.linalg.norm(X[33] - X[263])
c0 = X.mean(0)
T = lambda Y: s * (np.asarray(Y) - c0) @ Rf.T
means = T(xyz)
from scipy.spatial.transform import Rotation as Rot
qr = Rot.from_matrix(Rf) * Rot.from_quat(qw[:, [1, 2, 3, 0]])
quats = qr.as_quat()[:, [3, 0, 1, 2]]
scales = s * sc
Xm = T(X)
# pulizia geometrica nel riferimento del modello (metri, y verso il basso): testa intera, collo fino al colletto,
# niente busto e niente frammenti staccati (componenti connesse su una griglia di 6 mm)
def geo_clean(P, op_, L):
    if a.neck <= 0: return np.ones(len(P), bool)
    chin = L[152]; c_ = L.mean(0)
    axis = np.array([c_[0], chin[2] + 0.045])  # asse del collo: dietro il mento
    below = P[:, 1] > chin[1]
    neck = (P[:, 1] <= chin[1] + a.neck) & (np.hypot(P[:, 0] - axis[0], P[:, 2] - axis[1]) < 0.08)
    keep = ~below | neck
    from scipy import ndimage
    solid = keep & (op_ > 0.05)
    lo = P[keep].min(0); idx = np.floor((P - lo) / 0.006).astype(int)
    grid = np.zeros(idx[keep].max(0) + 1, bool); grid[tuple(idx[solid].T)] = True
    lab, n = ndimage.label(grid, structure=np.ones((3, 3, 3)))
    sizes = np.bincount(lab.ravel()); sizes[0] = 0
    big = sizes >= max(50, 0.02 * sizes.max())
    inside = np.zeros(len(P), bool)
    ok = keep & np.all(idx >= 0, 1) & np.all(idx < np.array(grid.shape), 1)
    inside[ok] = big[lab[tuple(idx[ok].T)]]
    print(f"pulizia: busto {int((~keep).sum())}, staccati {int((keep & ~inside).sum())}, componenti {n}, tenute {int(big.sum())}, restano {int(inside.sum())}", flush=True)
    return inside
GK = geo_clean(means, np.asarray(op), Xm)
means, scales, quats, rgb, op = means[GK], scales[GK], quats[GK], np.asarray(rgb)[GK], np.asarray(op)[GK]
xyz, sc, qw = xyz[GK], sc[GK], qw[GK]
for c in M["cols"]:  # colonne rifatte dopo la pulizia: stessa camera di PanoHead diretto
    w2c = np.linalg.inv(np.array(c["c2w"]))
    im, _ = srender((xyz, sc, qw, rgb, op), w2c[:3, :3], w2c[:3, 3], None, W, H, bg=(0.5, 0.5, 0.5), K=np.array(c["K"]))
    cv2.imwrite(os.path.join(a.out, c["file"]), cv2.cvtColor(im, cv2.COLOR_RGB2BGR))
HG.write_splat(os.path.join(a.out, "model.splat"), means, scales, quats, rgb, op)
Xm = T(X)
json.dump({"points": Xm.tolist(), "center": Xm.mean(0).tolist(), "mirror": False, "units": "m"}, open(os.path.join(a.out, "landmarks.json"), "w"))
# frontale RGBA come lab head3d (stessa camera frontale, 1024 px)
model = (means, scales, quats, rgb, op)
S = 1024; Kf = np.array(f0["K"]) * (S / W); Kf[2, 2] = 1
im, al = srender(model, np.eye(3), -T(np.array(f0["c2w"])[:3, 3]), None, S, S, K=Kf)  # camera frontale vera, nel riferimento del modello
cv2.imwrite(os.path.join(a.out, "frontal.png"), np.dstack([cv2.cvtColor(im, cv2.COLOR_RGB2BGR), (al * 255).astype(np.uint8)]))
# copertura: dove ci sono camere della cupola, con la formula del visore (camera rispetto al centro dei punti)
cams = np.array([T(np.array(v["c2w"])[:3, 3]) for v in V]) - Xm.mean(0)
yaw = np.degrees(np.arctan2(cams[:, 0], -cams[:, 2])); pitch = np.degrees(np.arctan2(-cams[:, 1], np.hypot(cams[:, 0], cams[:, 2])))
json.dump({"yaw": [round(float(yaw.min()), 1), round(float(yaw.max()), 1)], "pitch": [round(float(pitch.min()), 1), round(float(pitch.max()), 1)],
           "views": len(V), "source": "viste sintetiche di PanoHead (inversione con PTI su 7 foto della seduta 08/12); le foto vere arrivano a +-47",
           "note": "gradi della camera rispetto al centro dei punti del viso: yaw = atan2(dx, -dz), pitch = atan2(-dy, |dxz|)"},
          open(os.path.join(a.out, "coverage.json"), "w"))
print("DISTILL", len(means), "splat, scala", round(float(s), 4), "yaw", yaw.min().round(1), yaw.max().round(1), "pitch", pitch.min().round(1), pitch.max().round(1), flush=True)
