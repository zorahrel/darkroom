"""Identità delle foto profilo: ArcFace contro le foto vere e geometria dai landmark 106.
  misura.py --buio            calibra quanto la luce a banda abbassa ArcFace su foto VERE
  misura.py IMG [IMG ...]     ArcFace (ancora intera / senza le sorgenti FaceFusion) + scarti % di geometria
"""
import os, sys, sqlite3, numpy as np, cv2, warnings; warnings.filterwarnings("ignore")
from insightface.app import FaceAnalysis
P = os.path.expanduser("~/Darkroom/projects/profilo")
app = FaceAnalysis(name="buffalo_l", providers=["CPUExecutionProvider"]); app.prepare(ctx_id=-1, det_size=(640, 640))
def face(img):
    fs = app.get(img); return max(fs, key=lambda f: (f.bbox[2]-f.bbox[0])*(f.bbox[3]-f.bbox[1])) if fs else None
def unit(v): return v / np.linalg.norm(v)
vere = [r[0] for r in sqlite3.connect(f"{P}/photos.db").execute("SELECT file FROM reference_pick")]
IMG = {f: cv2.imread(f"{P}/data/refs/{f}") for f in vere}
F = {f: face(i) for f, i in IMG.items()}; F = {f: x for f, x in F.items() if x is not None}
ancora = unit(np.mean([x.normed_embedding for x in F.values()], 0))
# senza le due sorgenti di FaceFusion (e felpa-mano-0, quasi la stessa foto di felpa-mano-1): niente misura circolare
SORG = {"io-felpa-mano-1.png", "io-libreria-48.jpg", "io-felpa-mano-0.jpeg"}
ancora_ex = unit(np.mean([x.normed_embedding for k, x in F.items() if k not in SORG], 0))

def geo(f):
    """Rapporti in unità di distanza fra gli occhi, nel riferimento con gli occhi orizzontali."""
    L = f.landmark_2d_106.astype(float); k = f.kps.astype(float)
    eL, eR = k[0], k[1]; d = np.linalg.norm(eR - eL); a = np.arctan2(*(eR - eL)[::-1])
    Rm = np.array([[np.cos(-a), -np.sin(-a)], [np.sin(-a), np.cos(-a)]])
    T = lambda Q: (Q - (eL + eR) / 2) @ Rm.T / d
    A, K = T(L), T(k)
    my = (K[3, 1] + K[4, 1]) / 2
    c = A[0:33]
    def x_at(s, y): s = s[np.argsort(s[:, 1])]; return np.interp(y, s[:, 1], s[:, 0])
    brow = np.mean(A[list(range(43, 52)) + list(range(97, 106)), 1])
    return dict(mascella=x_at(c[c[:, 0] > 0], my) - x_at(c[c[:, 0] < 0], my),  # larghezza alla linea della bocca
                viso=A[0, 1] - brow,                                          # sopracciglia → mento (la fronte non ha landmark)
                naso=np.ptp(A[72:87, 0]),                                     # ali del naso
                naso_bocca=my - A[80, 1],                                     # base del naso → linea della bocca
                bocca=np.linalg.norm(K[4] - K[3]),
                yaw=float(f.pose[1]), pitch=float(f.pose[0]))
KEYS = ["mascella", "viso", "naso", "naso_bocca", "bocca"]
FRONT = [f for f in ["io-felpa-mano-1.png", "io-libreria-48.jpg", "io-selfie-rasato-orecchino.jpg",
                     "io-rasato-2023-06-23-m01.jpg", "io-libreria-5.jpg", "io-tre-quarti-2026-11-15.jpg"]
         if f in F and abs(F[f].pose[1]) <= 27]
G = {f: geo(F[f]) for f in FRONT}
media = {k: np.mean([g[k] for g in G.values()]) for k in KEYS}

if sys.argv[1:2] == ["--buio"]:
    for f in ["io-felpa-mano-1.png", "io-libreria-48.jpg", "io-libreria-5.jpg", "io-rasato-2023-06-23-m01.jpg", "io-libreria-23.jpg", "io-muro-dorato-7bc8b538.png"]:
        a = unit(np.mean([x.normed_embedding for k, x in F.items() if k != f], 0))
        img = IMG[f].astype(np.float32); k = F[f].kps; d = np.linalg.norm(k[1] - k[0]); ey = (k[0][1] + k[1][1]) / 2
        y = np.arange(img.shape[0])[:, None, None]
        band = np.clip(1 - (np.abs(y - ey) - 0.25 * d) / (0.15 * d), 0, 1)
        out = np.clip(band * img * [0.55, 0.85, 1.05] + (1 - band) * img * [0.32, 0.20, 0.16], 0, 255).astype(np.uint8)
        g = face(out)
        print(f"{f:32s} vera {float(F[f].normed_embedding @ a):.3f}  a banda {float(g.normed_embedding @ a) if g else float('nan'):.3f}")
        if f == "io-libreria-5.jpg": cv2.imwrite("buio-esempio.jpg", cv2.resize(out, None, fx=0.4, fy=0.4))
    sys.exit(0)

print("vere frontali-ish:", ", ".join(FRONT))
print("media:", " ".join(f"{k}={v:.3f}" for k, v in media.items()))
print("spread vere %:", " ".join(f"{k}={100*(min(g[k] for g in G.values())/media[k]-1):+.0f}/{100*(max(g[k] for g in G.values())/media[k]-1):+.0f}" for k in KEYS))
for p in sys.argv[1:]:
    f = face(cv2.imread(p))
    if f is None: print(f"{os.path.basename(p)}: nessun viso"); continue
    g = geo(f)
    print(f"{os.path.basename(p):16s} arc {float(f.normed_embedding @ ancora):.3f} ex {float(f.normed_embedding @ ancora_ex):.3f}  "
          + " ".join(f"{k[:6]}{100*(g[k]/media[k]-1):+.0f}" for k in KEYS) + f"  yaw{g['yaw']:+.0f} pitch{g['pitch']:+.0f}")
