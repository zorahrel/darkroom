# Confronto equo: per ogni foto vera, la camera di ciascun modello che da' la stessa posa MISURATA (stesso stimatore).
import sys, os, json, math, numpy as np, torch, cv2
ROOT = r"C:\Users\zorah\panohead"
sys.path.insert(0, ROOT)
from meter import Meter
mode = sys.argv[1]  # sanity | ph | def
OUT = os.path.join(ROOT, "fair", mode); os.makedirs(OUT, exist_ok=True)
meter = Meter()
COLS = ["17-girato-dx-45-giu-12.jpg", "18-girato-dx-15.jpg", "06-frontale.jpg", "22-girato-sx-30.jpg",
        "11-girato-sx-45-giu-12.jpg", "08-su-20.jpg", "20-giu-20.jpg"]
lab = dict(json.load(open(ROOT + r"\crop\dataset.json"))["labels"])
A = json.load(open(ROOT + r"\angles.json"))["scan_angles"]

if mode == "sanity":  # lo stimatore rifatto deve ridare gli angoli scritti sulla tavola
    rows = []
    for n in COLS:
        y, p, how = meter.pose(cv2.imread(os.path.join(ROOT, "scan", "frames", n)))
        rows.append({"foto": n, "tavola": A[n], "rimisurata": [y, p], "come": how})
        print(n, "tavola", [round(x, 1) for x in A[n]], "rimisurata", round(y, 1), round(p, 1), how, flush=True)
    json.dump(rows, open(os.path.join(OUT, "sanity.json"), "w"), indent=1)
    sys.exit()

if mode == "ph":
    sys.path.insert(0, ROOT + r"\PanoHead"); os.chdir(ROOT + r"\PanoHead")
    import dnnlib, legacy
    from camera_utils import LookAtPoseSampler
    dev = "cuda"
    with dnnlib.util.open_url("models/easy-khair-180-gpc0.8-trans10-025000.pkl") as f:
        G = legacy.load_network_pkl(f)["G_ema"].requires_grad_(False).to(dev)
    K = torch.tensor([[4.2647, 0, 0.5], [0, 4.2647, 0.5], [0, 0, 1]], device=dev)
    sy, sp = json.load(open(ROOT + r"\angles.json"))["sy"], json.load(open(ROOT + r"\angles.json"))["sp"]
    def cam(yaw, pitch):
        p = LookAtPoseSampler.sample(math.pi / 2 + sy * math.radians(yaw), math.pi / 2 + sp * math.radians(pitch),
                                     torch.tensor([0, 0, 0.0], device=dev), radius=2.7, device=dev)
        return torch.cat([p.reshape(-1, 16), K.reshape(-1, 9)], 1)
    zs = np.random.RandomState(123).randn(10000, G.z_dim)
    with torch.no_grad():  # delta_c dal G di partenza, come in ph_inv.py
        dc = G.t_mapping(torch.from_numpy(zs.mean(0, keepdims=True)).to(dev), cam(0, 0), truncation_psi=1.0, truncation_cutoff=None, update_emas=False).squeeze(1)
    src = os.path.join(ROOT, "out", os.environ.get("FAIR_SRC", "inv2b-multivista"))
    G.load_state_dict(torch.load(os.path.join(src, "G.pt"), map_location=dev)); G.eval()
    w = torch.tensor(np.load(os.path.join(src, "w.npz"))["w"], device=dev)
    def render(y, p):
        c = cam(y, p); c[:, 3] += dc[:, 0]; c[:, 7] += dc[:, 1]; c[:, 11] += dc[:, 2]
        with torch.no_grad():
            img = G.synthesis(w, c=c, noise_mode="const")["image"]
        return ((img[0].permute(1, 2, 0) + 1) * 127.5).clamp(0, 255).byte().cpu().numpy()
else:
    sys.path.append(r"C:\Users\zorah\head3d\venv\Lib\site-packages")  # gsplat (stesso torch 2.4.1+cu124, py3.10)
    sys.path.insert(0, r"C:\Users\zorah\head3d\jobs\f5-p3dmm-1\code")
    import head3d_geom as HG
    from head3d_worker import render as srender, head_frame
    D = ROOT + r"\def"
    model = HG.read_splat(os.path.join(D, "3d-scan-20261208-studio.splat"))
    R0, cc, fh = head_frame(json.load(open(os.path.join(D, "3d-scan-20261208-studio-landmarks.json")))["points"])
    size = 512; f = size * 50 / 36.0; aim = cc + R0[2] * 0.55 * fh; d = f * 1.85 * fh / size
    def render(yaw, pitch):  # come def_render.py
        a, b = math.radians(-yaw), math.radians(-pitch)
        Ry = np.array([[math.cos(a), 0, math.sin(a)], [0, 1, 0], [-math.sin(a), 0, math.cos(a)]])
        Rx = np.array([[1, 0, 0], [0, math.cos(b), -math.sin(b)], [0, math.sin(b), math.cos(b)]])
        R = Rx @ Ry @ R0
        return srender(model, R, -R @ aim + np.array([0, 0, d]), f, size, size, bg=(0.5, 0.5, 0.5))[0]

def measure(y, p):
    img = render(y, p)
    my, mp, how = meter.pose(cv2.cvtColor(img, cv2.COLOR_RGB2BGR))
    return img, my, mp, how

# 1) taratura: yaw comandato -100..100 a pitch fisso, solo misure con dlib (dove lo stimatore aggancia davvero)
def refine(ty, tp, x0, tol=3.0):
    """Newton con jacobiano MISURATO sul modello (differenze finite di 4 gradi): niente mappe intermedie."""
    x, best, J = np.array(x0, float), None, None
    for it in range(10):
        img, my, mp, how = measure(*x)
        if my is None:
            x = x * 0.85; J = None; continue
        m = np.array([my, mp]); e = np.array([ty, tp]) - m; err = float(np.abs(e).max())
        if best is None or err < best[0]: best = (err, x.copy(), img, my, mp, how)
        if err <= tol: break
        if J is None or it % 3 == 2:
            J = np.zeros((2, 2))
            for i in range(2):
                dx = np.zeros(2); dx[i] = 4.0
                _, y2, p2, _ = measure(*(x + dx))
                if y2 is None:
                    dx[i] = -4.0; _, y2, p2, _ = measure(*(x + dx))
                J[:, i] = (np.array([y2, p2]) - m) / dx[i] if y2 is not None else ([1.0, 0] if i == 0 else [0, 1.0])
        x = x + np.clip(np.linalg.lstsq(J, e, rcond=None)[0], -20, 20)
    return best
f0 = refine(0.0, 0.0, (0.0, 0.0))
p0 = float(f0[1][1])
sweep = []
for y in range(-100, 101, 2):
    _, my, mp, how = measure(y, p0)
    sweep.append([y, my, mp, how])
json.dump({"p0": p0, "sweep": sweep}, open(os.path.join(OUT, "sweep.json"), "w"))
ok = [(c, my) for c, my, mp, how in sweep if how == "dlib"]
c_ok = np.array([c for c, _ in ok], float); m_ok = np.array([m for _, m in ok], float)
i0 = int(np.argmin(np.abs(c_ok)))
lo = i0
while lo > 0 and m_ok[lo - 1] < m_ok[lo] and c_ok[lo] - c_ok[lo - 1] <= 4: lo -= 1
hi = i0
while hi < len(c_ok) - 1 and m_ok[hi + 1] > m_ok[hi] and c_ok[hi + 1] - c_ok[hi] <= 4: hi += 1
cm, mm = c_ok[lo:hi + 1], m_ok[lo:hi + 1]
print(f"taratura: pitch comandato {p0:+.1f}; stimatore agganciato da yaw misurato {mm[0]:+.1f} a {mm[-1]:+.1f} (comando {cm[0]:+.0f}..{cm[-1]:+.0f})", flush=True)
def cmd_for(t):  # dentro la portata: interpolazione; fuori: retta degli ultimi 10 gradi misurati
    if mm[0] <= t <= mm[-1]: return float(np.interp(t, mm, cm))
    k = slice(-6, None) if t > mm[-1] else slice(0, 6)
    a, b = np.polyfit(mm[k], cm[k], 1)
    return float(a * t + b)
# 2) le 7 colonne
cols = []
for n in COLS:
    ty, tp = A[n]
    b = refine(ty, tp, (cmd_for(ty), p0 + tp))
    if b is None:
        cols.append({"foto": n, "obiettivo": [ty, tp], "esito": "stimatore senza viso"}); print(n, "NESSUNA MISURA", flush=True); continue
    err, x, img, my, mp, how = b
    cv2.imwrite(os.path.join(OUT, "col-" + n.replace(".jpg", ".png")), cv2.cvtColor(img, cv2.COLOR_RGB2BGR))
    cols.append({"foto": n, "obiettivo": [ty, tp], "comando": x.tolist(), "misurata": [my, mp], "errore_max": err, "come": how})
    print(f"{n:30s} obiettivo {ty:+6.1f} {tp:+6.1f}  comando {x[0]:+6.1f} {x[1]:+6.1f}  misurata {my:+6.1f} {mp:+6.1f}  err {err:.1f} {how}", flush=True)
json.dump(cols, open(os.path.join(OUT, "cols.json"), "w"), indent=1)
# 3) giro da -60 a +60 misurati e ritorno, ogni fotogramma rimisurato
n = 270
tgt = [-60 * math.cos(2 * math.pi * k / n) for k in range(n)]
frames, meas = [], []
for t in tgt:
    img, my, mp, how = measure(cmd_for(t), p0)
    frames.append(img); meas.append([t, my, mp, how])
np.save(os.path.join(OUT, "giro.npy"), np.stack(frames))
json.dump({"p0": p0, "misure": meas}, open(os.path.join(OUT, "giro.json"), "w"))
e = [abs(m[1] - m[0]) for m in meas if m[3] == "dlib"]
print("giro: misurati con dlib", len(e), "su", n, "err yaw mediano", round(float(np.median(e)), 1), "max", round(float(max(e)), 1),
      "entro 3 gradi", sum(v <= 3 for v in e), flush=True)
