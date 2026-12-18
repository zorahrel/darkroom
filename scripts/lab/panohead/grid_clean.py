# Pulizia della maschera delle viste del giro (scontornatura, il viso non si tocca):
# 1) solo la regione principale dell'alpha, separata per erosione: via i pezzi staccati anche se un filo sottile
#    li lega al busto (pelle davanti al naso a -90);
# 2) colori della fascia semitrasparente presi SOLO dall'interno (media pesata a scale crescenti): sotto l'alpha
#    parziale PanoHead lascia un colore biancastro, e un inpaint che guarda anche fuori lo trascina in una riga grigia.
import os, sys, glob, json, numpy as np, cv2
from PIL import Image
d = sys.argv[1]
tighten = "--no-tighten" not in sys.argv
g = json.load(open(os.path.join(d, "grid.json")))
stats = {"viste": 0, "con_pezzi_tolti": 0}
for f in sorted(glob.glob(os.path.join(d, "views", "*.webp"))):
    im = np.array(Image.open(f).convert("RGBA"))
    rgb, a = im[..., :3].astype(np.float32), im[..., 3].astype(np.float32) / 255
    solid = (a > 0.35).astype(np.uint8)
    core = cv2.erode(solid, np.ones((15, 15), np.uint8))
    n, lab, st, _ = cv2.connectedComponentsWithStats(core, 8)
    if n > 1:
        main = (lab == 1 + int(np.argmax(st[1:, cv2.CC_STAT_AREA]))).astype(np.uint8)
        region = cv2.dilate(main, np.ones((31, 31), np.uint8)) & cv2.dilate(solid, np.ones((5, 5), np.uint8))
        region = cv2.dilate(region, np.ones((5, 5), np.uint8))
        dropped = int(((solid > 0) & (region == 0)).sum())
        if dropped > 50: stats["con_pezzi_tolti"] += 1
        a = a * cv2.GaussianBlur(region.astype(np.float32), (5, 5), 0)
    if tighten:
        a = np.clip((a - 0.12) / 0.88, 0, 1)
    known = (a > 0.97).astype(np.float32)
    fill, done = rgb.copy(), known.copy()
    for s in (2, 4, 8, 16, 32):
        den = cv2.GaussianBlur(known, (0, 0), s)
        num = cv2.GaussianBlur(rgb * known[..., None], (0, 0), s)
        ok = (den > 1e-3) & (done == 0)
        fill[ok] = num[ok] / den[ok][:, None]
        done[ok] = 1
    rgb = np.where(known[..., None] > 0, rgb, fill)
    out = Image.fromarray(np.dstack([np.clip(rgb, 0, 255).astype(np.uint8), (a * 255).astype(np.uint8)]), "RGBA")
    out.save(f, "WEBP", quality=90, method=4)
    out.resize((g["low_size"], g["low_size"]), Image.LANCZOS).save(os.path.join(d, "low", os.path.basename(f)), "WEBP", quality=70, method=4)
    stats["viste"] += 1
g["matte"] = "grid_clean.py: regione principale separata per erosione, colori del bordo solo dall'interno"
json.dump(g, open(os.path.join(d, "grid.json"), "w"), indent=1)
print("CLEAN", json.dumps(stats), flush=True)
