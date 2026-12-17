# Distilla le viste di dome.py in uno splat con le camere esatte (gsplat, venv di head3d sul PC), poi lo porta
# nel riferimento dei modelli di lab head3d: metri (stessa distanza fra gli angoli degli occhi del predefinito),
# assi della camera frontale (x destra, y giu', z verso la nuca), origine al centro dei punti del viso.
import sys, os, json, math, argparse, numpy as np, torch, torch.nn.functional as F, cv2
ap = argparse.ArgumentParser()
ap.add_argument("dome"); ap.add_argument("--code", required=True, help="cartella con head3d_geom.py, head3d_worker.py, face_landmarker.task")
ap.add_argument("--ref-landmarks", required=True, help="landmarks.json del predefinito: da li' la scala in metri")
ap.add_argument("--iters", type=int, default=20000); ap.add_argument("--out", required=True)
a = ap.parse_args()
sys.path.insert(0, a.code)
import head3d_geom as HG
from head3d_worker import render as srender
dev = "cuda"; torch.manual_seed(0); np.random.seed(0)
M = json.load(open(os.path.join(a.dome, "cams.json")))
V = M["views"]
def load(v):
    im = cv2.cvtColor(cv2.imread(os.path.join(a.dome, v["file"]), cv2.IMREAD_UNCHANGED), cv2.COLOR_BGRA2RGBA)
    return torch.tensor(im, device=dev).float() / 255
IMG = [load(v) for v in V]
VM = [torch.tensor(np.linalg.inv(np.array(v["c2w"])), dtype=torch.float32, device=dev) for v in V]
KK = [torch.tensor(v["K"], dtype=torch.float32, device=dev) for v in V]
H = W = IMG[0].shape[0]
GREY = torch.tensor([0.5, 0.5, 0.5], device=dev)
# 1) punti iniziali: scafo visivo dalle maschere (camere esatte, quindi lo scafo e' giusto per costruzione)
half = (M.get("box_warp") or 1.0) / 2
P = (torch.rand(400000, 3, device=dev) * 2 - 1) * half
inside = torch.zeros(len(P), device=dev); seen = torch.zeros(len(P), device=dev)
for im, vm, K in zip(IMG, VM, KK):
    X = P @ vm[:3, :3].T + vm[:3, 3]
    uv = X @ K.T; uv = uv[:, :2] / uv[:, 2:3]
    ok = (uv[:, 0] >= 0) & (uv[:, 0] < W - 1) & (uv[:, 1] >= 0) & (uv[:, 1] < H - 1) & (X[:, 2] > 0)
    u, v_ = uv[:, 0].long().clamp(0, W - 1), uv[:, 1].long().clamp(0, H - 1)
    seen += ok.float(); inside += (ok & (im[v_, u, 3] > 0.5)).float()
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
ref = min(range(len(V)), key=lambda k: abs(V[k]["yaw"]) + abs(V[k]["pitch"]))
Pn = P.cpu().numpy()
w2c = np.linalg.inv(np.array(V[ref]["c2w"])); X = Pn @ w2c[:3, :3].T + w2c[:3, 3]; uv = X @ np.array(V[ref]["K"]).T
uv = np.clip((uv[:, :2] / uv[:, 2:]).astype(int), 0, W - 1)
init_rgb = imgs[ref][uv[:, 1], uv[:, 0]] / 255.0
raw = os.path.join(a.out, "raw.npz")
if os.path.exists(raw):  # addestramento gia' fatto: si riparte dall'esportazione
    R_ = np.load(raw); xyz, sc, qw, rgb, op = (R_[k] for k in ("xyz", "sc", "qw", "rgb", "op"))
else:
  params, _ = train(imgs, labs, Ks, Rs, ts, Pn, init_rgb, vox, float(half), a.iters, ref, False, sh_degree=0)
  with torch.no_grad():
    xyz = params["means"].cpu().numpy().reshape(-1, 3); sc = np.exp(params["scales"].cpu().numpy()).reshape(-1, 3); qw = params["quats"].cpu().numpy().reshape(-1, 4)
    qw = qw / np.linalg.norm(qw, axis=1, keepdims=True)
    rgb = np.clip(params["sh0"].cpu().numpy().reshape(len(xyz), -1)[:, :3] * HG.C0 + 0.5, 0, 1); op = (1 / (1 + np.exp(-params["opacities"].cpu().numpy()))).reshape(-1)
  os.makedirs(a.out, exist_ok=True); np.savez(raw, xyz=xyz, sc=sc, qw=qw, rgb=rgb, op=op)
model_w = (xyz, sc, qw, rgb, op)
os.makedirs(a.out, exist_ok=True)
ps = []
for k in range(0, len(V), 7):  # fedelta' della distillazione sulle stesse camere
    im, _ = srender(model_w, Rs[k], ts[k], None, W, H, bg=(0.5, 0.5, 0.5), K=Ks[k])
    tgt = (IMG[k][..., :3] * IMG[k][..., 3:] + (1 - IMG[k][..., 3:]) * GREY).cpu().numpy()
    ps.append(float(-10 * np.log10(((im / 255.0 - tgt) ** 2).mean())))
print("splat", len(xyz), "PSNR viste mediano", round(float(np.median(ps)), 2), "min", round(min(ps), 2), flush=True)
for c in M["cols"]:  # stesse camere delle colonne di PanoHead diretto
    w2c = np.linalg.inv(np.array(c["c2w"]))
    im, _ = srender(model_w, w2c[:3, :3], w2c[:3, 3], None, W, H, bg=(0.5, 0.5, 0.5), K=np.array(c["K"]))
    cv2.imwrite(os.path.join(a.out, c["file"]), cv2.cvtColor(im, cv2.COLOR_RGB2BGR))
# 3) punti del viso: MediaPipe sulle viste quasi frontali, triangolati con le camere esatte
import mediapipe as mp
from mediapipe.tasks.python import vision, BaseOptions
det = vision.FaceLandmarker.create_from_options(vision.FaceLandmarkerOptions(base_options=BaseOptions(model_asset_path=os.path.join(a.code, "face_landmarker.task")), num_faces=1))
rows = []
for k, v in enumerate(V):
    if abs(v["yaw"]) > 23 or abs(v["pitch"]) > 10: continue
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
f0 = min(V, key=lambda v: abs(v["yaw"]) + abs(v["pitch"]))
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
