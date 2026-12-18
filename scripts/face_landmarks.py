"""Occhi e mento con MediaPipe Face Landmarker, per allineare il modello 3D sulla versione.

  tmp-lab/venv-seg/bin/python scripts/face_landmarks.py IMG [IMG ...]

Stampa un JSON: {path: {w, h, eye_l, eye_r, chin, jaw} | null}. Centri delle iridi (468, 473) e
punta del mento (152) della mesh a 478 punti, in pixel dell'immagine. Un PNG trasparente si
compone su bianco prima del rilevamento: sul nero dell'alpha il viso non si trova.
"""
import json, os, sys, urllib.request
import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL = os.environ.get("DARKROOM_FACE_LANDMARKER") or os.path.join(ROOT, "tmp-lab", "seg", "face_landmarker.task")
URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task"
IRIS_A, IRIS_B, CHIN = 468, 473, 152
# meta' bassa dell'ovale del viso, da un orecchio all'altro passando per il mento (152): dove finisce la testa
JAW = [454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234]


def detector():
    from mediapipe.tasks import python as mpt
    from mediapipe.tasks.python import vision
    if not os.path.exists(MODEL):
        os.makedirs(os.path.dirname(MODEL), exist_ok=True)
        urllib.request.urlretrieve(URL, MODEL)
    opts = vision.FaceLandmarkerOptions(base_options=mpt.BaseOptions(model_asset_path=MODEL), num_faces=1)
    return vision.FaceLandmarker.create_from_options(opts)


def landmarks(det, path):
    """Tutti i 478 punti in pixel, o None."""
    import mediapipe as mp
    im = Image.open(path)
    if im.mode in ("RGBA", "LA", "P"):
        im = im.convert("RGBA")
        # fondo su cui comporre l'alpha: bianco di default; FACE_BG="r,g,b" per comporre come lo mostra chi chiama
        # (il visore: sul bianco i punti dell'occhio lontano di una vista a 45 gradi si spostavano, 133 px fra gli occhi contro 147)
        bg = Image.new("RGBA", im.size, tuple(int(v) for v in os.environ.get("FACE_BG", "255,255,255").split(",")) + (255,))
        im = Image.alpha_composite(bg, im)
    rgb = np.ascontiguousarray(np.asarray(im.convert("RGB")))
    r = det.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
    if not r.face_landmarks:
        return None
    lm = r.face_landmarks[0]
    w, h = im.size
    return w, h, [[q.x * w, q.y * h] for q in lm]


def points(det, path):
    found = landmarks(det, path)
    if found is None:
        return None
    w, h, lm = found
    p = lambda i: lm[i]
    # eye_l = occhio a sinistra nell'immagine: le due immagini si accoppiano senza ambiguita'
    a, b = p(IRIS_A), p(IRIS_B)
    eye_l, eye_r = (a, b) if a[0] < b[0] else (b, a)
    return {"w": w, "h": h, "eye_l": eye_l, "eye_r": eye_r, "chin": p(CHIN), "jaw": [p(i) for i in JAW]}


if __name__ == "__main__":
    det = detector()
    print(json.dumps({p: points(det, p) for p in sys.argv[1:]}))
