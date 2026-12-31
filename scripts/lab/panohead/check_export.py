# Rende il .splat ESPORTATO (riferimento dei modelli, quello che legge il visore) col giro di lab head3d:
# separa un errore dell'esportazione da un difetto che si vede solo nel visore.
import sys, os, json, numpy as np, cv2
sys.path.insert(0, sys.argv[1])
import head3d_geom as HG
from head3d_worker import render, turntable_views
d, out = sys.argv[2], sys.argv[3]
model = HG.read_splat(os.path.join(d, "model.splat"))
pts = json.load(open(os.path.join(d, "landmarks.json")))["points"]
tiles = []
YAWS = [-90, -40, 0, 40, 90, 180]
for (R, t, f), y in zip(turntable_views(pts, YAWS, 512), YAWS):
    im, _ = render(model, R, t, f, 512, 512, bg=(0.5, 0.5, 0.5))
    tiles.append(im)
cv2.imwrite(out, cv2.cvtColor(np.hstack(tiles), cv2.COLOR_RGB2BGR))
xyz = np.asarray(model[0]); c = np.asarray(pts).mean(0)
r = np.linalg.norm(xyz - c, axis=1)
print("splat", len(xyz), "distanza dal centro dei punti: mediana", round(float(np.median(r)), 3), "p99", round(float(np.percentile(r, 99)), 3), "max", round(float(r.max()), 3), "m")
