# Giro di immagini: PanoHead (dopo l'inversione) reso direttamente su una griglia di imbardata e beccheggio,
# per il visore (tipo "giro di immagini"). Niente distillazione: la trama dei ricci la mette la super-risoluzione
# 2D vista per vista e uno splat non la tiene. Le viste entro +-66 gradi sono misurate con lo stesso stimatore
# delle foto (meter.py: dlib + 3DDFA_V2), cosi' il visore abbina una foto alla vista con la stessa posa MISURATA.
import sys, os, json, math, argparse, numpy as np, torch, torch.nn.functional as F, PIL.Image, cv2
ROOT = r"C:\Users\zorah\panohead"
ap = argparse.ArgumentParser()
ap.add_argument("--src", required=True, help="cartella con G.pt e w.npz di ph_inv.py")
ap.add_argument("--out", required=True)
ap.add_argument("--yaw", default="-180,180,3"); ap.add_argument("--pitch", default="-20,25,5")
ap.add_argument("--size", type=int, default=768); ap.add_argument("--low", type=int, default=192)
ap.add_argument("--measure-within", type=float, default=66.0)
a = ap.parse_args()
sys.path.insert(0, ROOT)
from meter import Meter
sys.path.insert(0, ROOT + r"\PanoHead"); cwd = os.getcwd(); os.chdir(ROOT + r"\PanoHead")
import dnnlib, legacy
from camera_utils import LookAtPoseSampler
dev = "cuda"
with dnnlib.util.open_url("models/easy-khair-180-gpc0.8-trans10-025000.pkl") as f:
    G = legacy.load_network_pkl(f)["G_ema"].requires_grad_(False).to(dev)
os.chdir(cwd)
A = json.load(open(ROOT + r"\angles.json")); sy, sp = A["sy"], A["sp"]
K01 = torch.tensor([[4.2647, 0, 0.5], [0, 4.2647, 0.5], [0, 0, 1]], device=dev)
look = torch.tensor([0, 0, 0.0], device=dev)
def cam_cmd(yaw, pitch):
    p = LookAtPoseSampler.sample(math.pi / 2 + sy * math.radians(yaw), math.pi / 2 + sp * math.radians(pitch), look, radius=2.7, device=dev)
    return torch.cat([p.reshape(-1, 16), K01.reshape(-1, 9)], 1)
def cam_true(yaw, pitch):  # angoli veri della camera: LookAtPoseSampler passa il beccheggio da phi = arccos(1 - 2v/pi)
    phi = math.pi / 2 + sp * math.radians(pitch)
    p = LookAtPoseSampler.sample(math.pi / 2 + sy * math.radians(yaw), math.pi * (1 - math.cos(phi)) / 2, look, radius=2.7, device=dev)
    return torch.cat([p.reshape(-1, 16), K01.reshape(-1, 9)], 1)
zs = np.random.RandomState(123).randn(10000, G.z_dim)
with torch.no_grad():
    dc = G.t_mapping(torch.from_numpy(zs.mean(0, keepdims=True)).to(dev), cam_cmd(0, 0), truncation_psi=1.0, truncation_cutoff=None, update_emas=False).squeeze(1)
G.load_state_dict(torch.load(os.path.join(a.src, "G.pt"), map_location=dev)); G.eval()
w = torch.tensor(np.load(os.path.join(a.src, "w.npz"))["w"], device=dev)
if G.bcg_synthesis is not None:  # fondo 2D spento: nel visore la testa sta sul fondo del visore, con l'alpha
    R_ = G.superresolution.input_resolution
    G.bcg_synthesis.forward = lambda *x, **k: torch.zeros(1, 32, R_, R_, device=dev)
meter = Meter()
rng = lambda s: list(range(int(s.split(",")[0]), int(s.split(",")[1]) + (0 if s.split(",")[0].strip() == "-180" else 1), int(s.split(",")[2])))
yaws, pitches = rng(a.yaw), rng(a.pitch)
os.makedirs(os.path.join(a.out, "views"), exist_ok=True); os.makedirs(os.path.join(a.out, "low"), exist_ok=True)
measured = {}
for i, p in enumerate(pitches):
    for y in yaws:
        c = cam_true(float(y), float(p)); c[:, 3] += dc[:, 0]; c[:, 7] += dc[:, 1]; c[:, 11] += dc[:, 2]
        with torch.no_grad():
            o = G.synthesis(w, c=c, noise_mode="const")
        rgb = ((o["image"][0].permute(1, 2, 0) + 1) * 127.5).clamp(0, 255).byte().cpu().numpy()
        m = o["image_mask"].float(); m = m / 255 if m.max() > 1.5 else m
        m = F.interpolate(m.reshape(1, 1, *m.shape[-2:]), size=rgb.shape[:2], mode="bilinear", align_corners=False)[0, 0].clamp(0, 1)
        al = (m * 255).byte().cpu().numpy()
        name = f"y{y}_p{p}.webp"
        im = PIL.Image.fromarray(np.dstack([rgb, al]), "RGBA")
        im.resize((a.size, a.size), PIL.Image.LANCZOS).save(os.path.join(a.out, "views", name), "WEBP", quality=90, method=4)
        im.resize((a.low, a.low), PIL.Image.LANCZOS).save(os.path.join(a.out, "low", name), "WEBP", quality=70, method=4)
        if abs(y) <= a.measure_within:  # la posa misurata, sul render composto su grigio (come le foto: niente alpha)
            g = (rgb * (al[..., None] / 255.0) + 128 * (1 - al[..., None] / 255.0)).astype(np.uint8)
            my, mp, how = meter.pose(cv2.cvtColor(g, cv2.COLOR_RGB2BGR))
            measured[name] = None if my is None else [round(my, 2), round(mp, 2), how]
    print(f"beccheggio {p}: {len(yaws)} viste", flush=True)
grid = {"type": "image-grid", "version": 1, "size": a.size, "low_size": a.low,
        "yaw": {"min": yaws[0], "max": yaws[-1], "step": yaws[1] - yaws[0], "wrap": yaws[0] == -180},
        "pitch": {"min": pitches[0], "max": pitches[-1], "step": pitches[1] - pitches[0]},
        "views": "views/y{yaw}_p{pitch}.webp", "low": "low/y{yaw}_p{pitch}.webp", "frontal": "views/y0_p0.webp",
        "limits": {"yaw": [-51, 51], "pitch": [-10, 25]},  # fuori il render non e' pulito (a +-60 iride grigia e un frammento): il visore si ferma qui
        "convention": "gradi; yaw positivo = testa girata verso la propria sinistra, pitch positivo = sguardo in su (come scan.json); yaw e pitch della griglia = camera vera di PanoHead",
        "measured": measured, "measured_with": "meter.py: punti dlib + 3DDFA_V2, lo stesso stimatore delle foto in poses.json",
        "source": "PanoHead (pesi CC BY-NC-SA 4.0), inversione con PTI su 7 foto della seduta 08/12, perdita occhi 3 (inv5-occhi-3)"}
json.dump(grid, open(os.path.join(a.out, "grid.json"), "w"), indent=1)
json.dump({"frames": A["scan_angles"], "measured_with": grid["measured_with"]}, open(os.path.join(a.out, "poses.json"), "w"), indent=1)
ok = [v for v in measured.values() if v]
print("GRID", len(yaws) * len(pitches), "viste; misurate", len(ok), "su", len(measured), flush=True)
