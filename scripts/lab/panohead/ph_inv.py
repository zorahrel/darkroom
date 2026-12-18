# Inversione PanoHead (W+ poi pivotal tuning) su una o piu' viste, poi render a pose fisse e giro.
# Con una sola vista e' l'algoritmo di projector_withseg.py (stessi iperparametri); con piu' viste
# la stessa perdita e' mediata sulle viste. Camere: etichette di recrop_images.py + delta_c come gen_videos.
import sys, os, json, math, copy, argparse, numpy as np, torch, torch.nn.functional as F, PIL.Image
ROOT = r"C:\Users\zorah\panohead"; REPO = os.environ.get("PH_REPO", ROOT + r"\PanoHead"); PKL = os.environ.get("PH_PKL", "models/easy-khair-180-gpc0.8-trans10-025000.pkl")
sys.path.insert(0, REPO); os.chdir(REPO)
import dnnlib, legacy, imageio
from camera_utils import LookAtPoseSampler
ap = argparse.ArgumentParser()
ap.add_argument("--views", required=True); ap.add_argument("--tag", required=True)
ap.add_argument("--steps", type=int, default=500); ap.add_argument("--pti", type=int, default=500)
ap.add_argument("--info", action="store_true")
ap.add_argument("--eye-weight", type=float, default=0.0, help="perdita in piu' sugli occhi (pixel e VGG), nelle due fasi")
a = ap.parse_args()
dev = "cuda"; torch.manual_seed(666); np.random.seed(666)
crop = ROOT + r"\crop"
labels = dict(json.load(open(crop + r"\dataset.json"))["labels"])

def angles(c):
    p = np.array(c[:16], dtype=float).reshape(4, 4)[:3, 3]
    th = math.pi - math.atan2(p[2], p[0]); ph = math.acos(p[1] / np.linalg.norm(p))
    return math.degrees(th - math.pi / 2), math.degrees(ph - math.pi / 2)
ang = {n: angles([float(x) for x in v]) for n, v in labels.items()}
# segni: "girato-sx" = yaw positivo nella scansione, "su" = pitch positivo
sy = 1 if np.mean([ang[n][0] for n in ang if "sx" in n]) > 0 else -1
sp = 1 if np.mean([ang[n][1] for n in ang if n.split("-")[1] == "su"]) > 0 else -1
scan_ang = {n: (sy * h, sp * v) for n, (h, v) in ang.items()}
json.dump({"scan_angles": scan_ang, "sy": sy, "sp": sp}, open(ROOT + r"\angles.json", "w"), indent=1)
if a.info:
    for n, v in sorted(scan_ang.items()): print(f"{n:34s} yaw {v[0]:+6.1f} pitch {v[1]:+6.1f}")
    sys.exit()

with dnnlib.util.open_url(PKL) as f:
    G = legacy.load_network_pkl(f)["G_ema"].requires_grad_(False).to(dev)
G.rendering_kwargs["ray_start"] = 2.35
K = torch.tensor([[4.2647, 0, 0.5], [0, 4.2647, 0.5], [0, 0, 1]], device=dev)
def cam(yaw, pitch):  # gradi, convenzione della scansione
    p = LookAtPoseSampler.sample(math.pi / 2 + sy * math.radians(yaw), math.pi / 2 + sp * math.radians(pitch),
                                 torch.tensor([0, 0, 0.0], device=dev), radius=2.7, device=dev)
    return torch.cat([p.reshape(-1, 16), K.reshape(-1, 9)], 1)
zs = np.random.RandomState(123).randn(10000, G.z_dim)
c0 = cam(0, 0)
with torch.no_grad():
    w_s = G.mapping(torch.from_numpy(zs).to(dev), c0.repeat(10000, 1))[:, :1].cpu().numpy().astype(np.float32)
    dc = G.t_mapping(torch.from_numpy(zs.mean(0, keepdims=True)).to(dev), c0, truncation_psi=1.0, truncation_cutoff=None, update_emas=False).squeeze(1)
w_avg = w_s.mean(0, keepdims=True); w_std = (np.sum((w_s - w_avg) ** 2) / 10000) ** 0.5
def fix(c):
    c = c.clone(); c[:, 3] += dc[:, 0]; c[:, 7] += dc[:, 1]; c[:, 11] += dc[:, 2]; return c

with dnnlib.util.open_url("https://nvlabs-fi-cdn.nvidia.com/stylegan2-ada-pytorch/pretrained/metrics/vgg16.pt") as f:
    vgg = torch.jit.load(f).eval().to(dev)
def feats(img):  # img [-1,1]
    x = (img + 1) * 127.5
    return vgg(F.interpolate(x, size=(256, 256), mode="area"), resize_images=False, return_lpips=True)
names = a.views.split(",")
EYES = {}
if a.eye_weight > 0:  # zone occhi dai 68 punti dlib sul ritaglio: l'iride e' troppo piccola per pesare nella perdita intera
    import dlib, cv2
    det, pred = dlib.get_frontal_face_detector(), dlib.shape_predictor(ROOT + r"\3DDFA_V2\shape_predictor_68_face_landmarks.dat")
    for n in names:
        g = cv2.cvtColor(cv2.imread(os.path.join(crop, n)), cv2.COLOR_BGR2GRAY)
        r = det(g, 1)
        if not r: print("occhi: nessun viso in", n, flush=True); continue
        P = np.array([[q.x, q.y] for q in pred(g, max(r, key=lambda r: r.area())).parts()], float)
        m = np.zeros((512, 512), np.uint8); boxes = []
        for idx in (range(36, 42), range(42, 48)):
            E = P[list(idx)]
            cv2.fillPoly(m, [E.astype(np.int32)], 255)
            c, wdt = E.mean(0), np.ptp(E[:, 0])
            if wdt < 8: continue  # occhio di scorcio: niente ritaglio
            h = int(1.3 * wdt); boxes.append((int(c[0]) - h, int(c[1]) - h, 2 * h))
        m = cv2.GaussianBlur(cv2.dilate(m, np.ones((7, 7), np.uint8)), (7, 7), 0)
        EYES[n] = (torch.tensor(m, device=dev).float()[None, None] / 255, boxes)
    print("occhi:", {n: len(v[1]) for n, v in EYES.items()}, flush=True)
def eye_loss(n, s, tgt):
    if n not in EYES: return 0.0
    m, boxes = EYES[n]
    l = ((tgt - s).square() * m).sum() / (3 * m.sum() + 1e-6)
    for x, y, sz in boxes:
        x0, y0 = max(x, 0), max(y, 0)
        a_ = F.interpolate(s[:, :, y0:y + sz, x0:x + sz], size=(224, 224), mode="bilinear", align_corners=False)
        b_ = F.interpolate(tgt[:, :, y0:y + sz, x0:x + sz], size=(224, 224), mode="bilinear", align_corners=False)
        l = l + 0.5 * (feats(a_) - feats(b_)).square().sum(1).mean()
    return a.eye_weight * l
T = []
for n in names:
    im = np.array(PIL.Image.open(os.path.join(crop, n)).convert("RGB").resize((512, 512), PIL.Image.LANCZOS))
    t = torch.tensor(im.transpose(2, 0, 1), device=dev).float()[None] / 127.5 - 1
    T.append((t, feats(t).detach(), fix(torch.tensor([[float(x) for x in labels[n]]], device=dev))))
print("views", [(n, [round(x, 1) for x in scan_ang[n]]) for n in names], flush=True)

# 1) W+
w_avg_t = torch.tensor(w_avg, device=dev).repeat(1, G.backbone.mapping.num_ws, 1)
w = w_avg_t.clone().requires_grad_(True)
opt = torch.optim.Adam([w], betas=(0.9, 0.999), lr=0.1)
for step in range(a.steps):
    t = step / a.steps
    ns = w_std * 0.05 * max(0.0, 1.0 - t / 0.75) ** 2
    lr = 0.1 * (0.5 - 0.5 * np.cos(min(1.0, (1.0 - t) / 0.25) * np.pi)) * min(1.0, t / 0.05)
    for g in opt.param_groups: g["lr"] = lr
    opt.zero_grad(set_to_none=True)
    noise = torch.randn_like(w) * ns
    tot = 0.0
    for n_, (tgt, ft, c) in zip(names, T):
        s = G.synthesis(w + noise, c=c, noise_mode="const")["image"]
        l = (0.1 * (tgt - s).square().mean() + (ft - feats(s)).square().sum(1).mean() + eye_loss(n_, s, tgt)) / len(T)
        l.backward(); tot += float(l)
    wn = (w - w_avg_t).square().mean(); wn.backward()
    opt.step()
    if step % 100 == 0 or step == a.steps - 1: print(f"w {step} loss {tot:.3f} wnorm {float(wn):.3f}", flush=True)
w = w.detach()
# 2) pivotal tuning
G = copy.deepcopy(G).train().requires_grad_(True)
opt = torch.optim.Adam(G.parameters(), betas=(0.9, 0.999), lr=3e-4)
for step in range(a.pti):
    opt.zero_grad(set_to_none=True); tot = 0.0
    for n_, (tgt, ft, c) in zip(names, T):
        s = G.synthesis(w, c=c, noise_mode="const")["image"]
        l = (0.1 * (tgt - s).square().mean() + (ft - feats(s)).square().sum(1).mean() + eye_loss(n_, s, tgt)) / len(T)
        l.backward(); tot += float(l)
    opt.step()
    if step % 100 == 0 or step == a.pti - 1: print(f"pti {step} loss {tot:.3f}", flush=True)
G.eval().requires_grad_(False)
G.rendering_kwargs["ray_start"] = 2.25  # come gen_videos (valore del pickle)
out = os.path.join(ROOT, "out", a.tag); os.makedirs(out, exist_ok=True)
np.savez(os.path.join(out, "w.npz"), w=w.cpu().numpy())
torch.save(G.state_dict(), os.path.join(out, "G.pt"))  # pesi dopo il PTI, per rendere a pose nuove
def R(yaw, pitch):
    with torch.no_grad():
        img = G.synthesis(w, c=fix(cam(yaw, pitch)), noise_mode="const")["image"]
    return ((img[0].permute(1, 2, 0) + 1) * 127.5).clamp(0, 255).byte().cpu().numpy()
for n, (tgt, _, c) in zip(names, T):  # il fit sulle viste date
    with torch.no_grad(): img = G.synthesis(w, c=c, noise_mode="const")["image"]
    PIL.Image.fromarray(np.hstack([((tgt[0].permute(1, 2, 0) + 1) * 127.5).byte().cpu().numpy(), ((img[0].permute(1, 2, 0) + 1) * 127.5).clamp(0, 255).byte().cpu().numpy()])).save(os.path.join(out, "fit-" + n.replace(".jpg", ".png")))
for y, p in [(-40, 0), (-20, 0), (0, 0), (20, 0), (40, 0), (0, 15), (0, -15)]:
    PIL.Image.fromarray(R(y, p)).save(os.path.join(out, f"pose_y{y:+d}_p{p:+d}.png"))
n = 270
wr = imageio.get_writer(os.path.join(out, "giro.mp4"), fps=30, codec="libx264", quality=8)
for k in range(n):
    wr.append_data(R(-60 * math.cos(2 * math.pi * k / n), 0))
wr.close()
print("DONE", out)
