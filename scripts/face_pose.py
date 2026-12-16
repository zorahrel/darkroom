"""Ottica di una foto rispetto al modello 3D: posa (R, t) e focale, dai 478 punti MediaPipe.

  <python> scripts/face_pose.py IMG LANDMARKS3D.json

Per ogni focale di una griglia (14-200 mm equivalenti) risolve la posa con solvePnP contro i
punti corrispondenti del modello e tiene l'errore di riproiezione minimo. Su un viso la
prospettiva pesa poco: la curva errore/focale e' piatta, quindi la focale si dichiara stimata
solo se il minimo sta dentro la griglia e la curva risale da tutte e due le parti.
Stampa JSON: {ok, f_px, f35, R, t, rms_px, iod_px, w, h, reason}.
"""
import json, os, sys
import numpy as np
import cv2

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from face_landmarks import detector, landmarks  # noqa: E402

DIAG35 = 43.2666  # diagonale del fotogramma 24x36: la focale equivalente si misura su questa


def pnp(P3, p2, f, w, h):
    K = np.array([[f, 0, w / 2], [0, f, h / 2], [0, 0, 1]], dtype=np.float64)
    ok, rvec, tvec = cv2.solvePnP(P3, p2, K, None, flags=cv2.SOLVEPNP_EPNP)
    if ok:
        ok, rvec, tvec = cv2.solvePnP(P3, p2, K, None, rvec, tvec, True, flags=cv2.SOLVEPNP_ITERATIVE)
    if not ok:
        return None
    proj, _ = cv2.projectPoints(P3, rvec, tvec, K, None)
    err = np.sqrt(np.mean(np.sum((proj.reshape(-1, 2) - p2) ** 2, 1)))
    return float(err), rvec, tvec


def estimate(lm2d, lm3d, w, h):
    keep = [i for i, p in enumerate(lm3d) if p is not None]
    P3 = np.array([lm3d[i] for i in keep], dtype=np.float64)
    p2 = np.array([lm2d[i] for i in keep], dtype=np.float64)
    diag = float(np.hypot(w, h))
    to_px = lambda f35: f35 / DIAG35 * diag
    grid = np.geomspace(14, 200, 36)
    curve = [(f35, pnp(P3, p2, to_px(f35), w, h)) for f35 in grid]
    curve = [(f, r) for f, r in curve if r is not None]
    i = int(np.argmin([r[0] for _, r in curve]))
    # rifinitura attorno al minimo
    lo, hi = curve[max(i - 1, 0)][0], curve[min(i + 1, len(curve) - 1)][0]
    fine = [(f35, pnp(P3, p2, to_px(f35), w, h)) for f35 in np.geomspace(lo, hi, 15)]
    fine = [(f, r) for f, r in fine if r is not None]
    f35, (rms, rvec, tvec) = min(fine, key=lambda x: x[1][0])
    iod = float(np.linalg.norm(np.array(lm2d[468]) - np.array(lm2d[473])))
    errs = [r[0] for _, r in curve]
    rise_lo, rise_hi = errs[0] / rms, errs[-1] / rms
    reason = None
    if i <= 1 or i >= len(curve) - 2:
        reason = "minimo sul bordo della griglia di focali"
    elif min(rise_lo, rise_hi) < 1.03:
        reason = "curva errore/focale piatta"
    elif rms > 0.08 * iod:
        reason = "errore di riproiezione alto"
    R, _ = cv2.Rodrigues(rvec)
    return {
        "ok": reason is None, "reason": reason, "f35": float(f35), "f_px": float(to_px(f35)),
        "R": R.reshape(-1).tolist(), "t": tvec.reshape(-1).tolist(), "rms_px": rms, "iod_px": iod,
        "w": w, "h": h, "rise": [float(rise_lo), float(rise_hi)],
    }


if __name__ == "__main__":
    img, lmfile = sys.argv[1], sys.argv[2]
    found = landmarks(detector(), img)
    if found is None:
        print(json.dumps({"ok": False, "reason": "viso non trovato"}))
        sys.exit(0)
    w, h, lm = found
    print(json.dumps(estimate(lm, json.load(open(lmfile))["points"], w, h)))
