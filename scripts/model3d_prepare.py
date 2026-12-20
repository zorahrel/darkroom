"""Prepara il modello 3D (splat FaceLift) per Darkroom, una volta sola:

  <python> scripts/model3d_prepare.py --ply model.ply --npz render_bestfit.npz --out-dir refs/ --name 3d-facelift

- `<name>.splat`: formato compatto (32 byte per gaussiana: posizione, scala, colore RGBA,
  rotazione) letto dal viewer nel browser; da 47 MB di .ply a ~6 MB. Solo il colore base:
  le armoniche sferiche si perdono, per una sovrapposizione in trasparenza bastano.
- `<name>-landmarks.json`: i 478 punti MediaPipe sulla superficie del modello, in coordinate
  del modello, retroproiettati dal render gia' posato (immagine + profondita' + camera).

Lo splat di FaceLift e' allo specchio rispetto alla persona (cosi' l'ha trattato il fit in
tmp-lab/profile-3d): lo specchio x -> -x si applica qui, nei dati, e il browser non ne sa niente.
"""
import argparse, json, os
import numpy as np

C0 = 0.28209479177387814


def load_ply(path):
    raw = open(path, "rb").read()
    i = raw.index(b"end_header\n") + 11
    head = raw[:i].decode().splitlines()
    names = [l.split()[-1] for l in head if l.startswith("property")]
    n = int([l for l in head if l.startswith("element vertex")][0].split()[-1])
    dt = [(k, "u1" if k in ("red", "green", "blue") else "<f4") for k in names]
    return np.frombuffer(raw[i:], dtype=np.dtype(dt), count=n)


def write_splat(v, path, mirror=True):
    xyz = np.stack([v["x"], v["y"], v["z"]], 1).astype(np.float32)
    scale = np.exp(np.stack([v[f"scale_{k}"] for k in range(3)], 1)).astype(np.float32)
    q = np.stack([v[f"rot_{k}"] for k in range(4)], 1).astype(np.float64)
    q /= np.linalg.norm(q, axis=1, keepdims=True)
    if mirror:
        # riflessione S = diag(-1,1,1): posizione x -> -x, rotazione S R S = quaternione (w, x, -y, -z)
        xyz[:, 0] *= -1
        q[:, 2] *= -1
        q[:, 3] *= -1
    rgb = np.clip(0.5 + C0 * np.stack([v[f"f_dc_{k}"] for k in range(3)], 1), 0, 1)
    alpha = 1 / (1 + np.exp(-v["opacity"].astype(np.float64)))
    order = np.argsort(-(scale.prod(1) * alpha))  # prima le grandi e opache, come il formato vuole
    n = len(v)
    rec = np.zeros(n, dtype=[("p", "<f4", 3), ("s", "<f4", 3), ("c", "u1", 4), ("r", "u1", 4)])
    rec["p"] = xyz[order]
    rec["s"] = scale[order]
    rec["c"] = np.round(np.concatenate([rgb, alpha[:, None]], 1)[order] * 255).astype(np.uint8)
    rec["r"] = np.clip(np.round(q[order] * 128 + 128), 0, 255).astype(np.uint8)
    rec.tofile(path)
    return n


def landmarks3d(npz):
    d = np.load(npz)
    dep, acc, lm, R, t, f = d["dep"], d["acc"], d["lm_r"], d["R"], d["t"], float(d["f"])
    h, w = dep.shape
    pts = []
    for u, vv in lm:
        x, y = int(round(u)), int(round(vv))
        win = (slice(max(0, y - 3), y + 4), slice(max(0, x - 3), x + 4))
        ok = acc[win] > 0.6
        if not ok.any():
            pts.append(None)
            continue
        z = float(np.median(dep[win][ok]))
        xc = np.array([(u - w / 2) / f * z, (vv - h / 2) / f * z, z])
        pts.append((R.T @ (xc - t)).tolist())
    good = np.array([p for p in pts if p is not None])
    return {"points": pts, "center": good.mean(0).tolist(), "mirror": True}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--ply", required=True)
    ap.add_argument("--npz", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--name", default="3d-facelift")
    a = ap.parse_args()
    n = write_splat(load_ply(a.ply), os.path.join(a.out_dir, a.name + ".splat"))
    lm = landmarks3d(a.npz)
    json.dump(lm, open(os.path.join(a.out_dir, a.name + "-landmarks.json"), "w"))
    print(json.dumps({"splats": n, "landmarks": sum(p is not None for p in lm["points"]), "center": lm["center"]}))
