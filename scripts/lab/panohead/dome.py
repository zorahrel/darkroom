# Rende PanoHead (dopo l'inversione) da una cupola di camere note, fondo uniforme, con maschera:
# e' il materiale per distillarlo in uno splat (distill.py) con le camere esatte, senza stimare pose.
import sys, os, json, math, argparse, numpy as np, torch, torch.nn.functional as F, PIL.Image
ROOT = r"C:\Users\zorah\panohead"
sys.path.insert(0, ROOT + r"\PanoHead"); os.chdir(ROOT + r"\PanoHead")
import dnnlib, legacy
from camera_utils import LookAtPoseSampler
ap = argparse.ArgumentParser()
ap.add_argument("--src", required=True); ap.add_argument("--out", required=True)
ap.add_argument("--cols", default="", help="cols.json di fair.py: camere delle colonne della tavola")
ap.add_argument("--nape", action="store_true", help="anche un giro dietro la testa")
a = ap.parse_args()
dev = "cuda"
with dnnlib.util.open_url("models/easy-khair-180-gpc0.8-trans10-025000.pkl") as f:
    G = legacy.load_network_pkl(f)["G_ema"].requires_grad_(False).to(dev)
A = json.load(open(ROOT + r"\angles.json")); sy, sp = A["sy"], A["sp"]
K01 = torch.tensor([[4.2647, 0, 0.5], [0, 4.2647, 0.5], [0, 0, 1]], device=dev)
def cam_cmd(yaw, pitch):  # comando come ph_inv/fair (pitch passa da arccos(1-2v/pi): non e' l'angolo vero)
    p = LookAtPoseSampler.sample(math.pi / 2 + sy * math.radians(yaw), math.pi / 2 + sp * math.radians(pitch),
                                 torch.tensor([0, 0, 0.0], device=dev), radius=2.7, device=dev)
    return torch.cat([p.reshape(-1, 16), K01.reshape(-1, 9)], 1)
def cam_true(yaw, pitch):  # angoli veri della camera: si inverte phi = arccos(1 - 2v/pi)
    phi = math.pi / 2 + sp * math.radians(pitch)
    v = math.pi * (1 - math.cos(phi)) / 2
    p = LookAtPoseSampler.sample(math.pi / 2 + sy * math.radians(yaw), v, torch.tensor([0, 0, 0.0], device=dev), radius=2.7, device=dev)
    return torch.cat([p.reshape(-1, 16), K01.reshape(-1, 9)], 1)
zs = np.random.RandomState(123).randn(10000, G.z_dim)
with torch.no_grad():
    dc = G.t_mapping(torch.from_numpy(zs.mean(0, keepdims=True)).to(dev), cam_cmd(0, 0), truncation_psi=1.0, truncation_cutoff=None, update_emas=False).squeeze(1)
G.load_state_dict(torch.load(os.path.join(a.src, "G.pt"), map_location=dev)); G.eval()
w = torch.tensor(np.load(os.path.join(a.src, "w.npz"))["w"], device=dev)
if G.bcg_synthesis is not None:  # fondo spento: il fondo 2D di PanoHead non e' testa, nello splat diventerebbe nebbia
    R = G.superresolution.input_resolution
    G.bcg_synthesis.forward = lambda *x, **k: torch.zeros(1, 32, R, R, device=dev)
def shot(c, path):
    c = c.clone(); c[:, 3] += dc[:, 0]; c[:, 7] += dc[:, 1]; c[:, 11] += dc[:, 2]
    with torch.no_grad():
        o = G.synthesis(w, c=c, noise_mode="const")
    img = ((o["image"][0].permute(1, 2, 0) + 1) * 127.5).clamp(0, 255)
    m = o["image_mask"].float()
    m = m / 255 if m.max() > 1.5 else m
    m = F.interpolate(m.reshape(1, 1, *m.shape[-2:]), size=img.shape[:2], mode="bilinear", align_corners=False)[0, 0].clamp(0, 1)
    rgba = torch.cat([img, (m * 255)[..., None]], -1).byte().cpu().numpy()
    PIL.Image.fromarray(rgba, "RGBA").save(path)
    S = img.shape[0]
    return {"c2w": c[0, :16].reshape(4, 4).tolist(), "K": [[4.2647 * S, 0, 0.5 * S], [0, 4.2647 * S, 0.5 * S], [0, 0, 1]]}
os.makedirs(a.out, exist_ok=True)
views = [(y, p) for p in range(-25, 31, 5) for y in np.arange(-90, 90.1, 7.5)]
if a.nape:
    views += [(y, p) for p in (0, 15) for y in range(100, 261, 10)]
meta = []
for k, (y, p) in enumerate(views):
    n = f"v{k:03d}.png"
    meta.append({"file": n, "yaw": float(y), "pitch": float(p), **shot(cam_true(float(y), float(p)), os.path.join(a.out, n))})
cols = []
if a.cols:
    for c in json.load(open(a.cols)):
        if "comando" not in c: continue
        n = "col-" + c["foto"].replace(".jpg", ".png")
        cols.append({"file": n, "foto": c["foto"], "misurata": c["misurata"], **shot(cam_cmd(*c["comando"]), os.path.join(a.out, n))})
json.dump({"views": meta, "cols": cols, "box_warp": G.rendering_kwargs.get("box_warp")}, open(os.path.join(a.out, "cams.json"), "w"))
print("DOME", len(meta), "viste,", len(cols), "colonne", flush=True)
