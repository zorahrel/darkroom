"""Sagoma della persona in classi (capelli, pelle del corpo, pelle del viso, vestiti) per collo e fronte.

  tmp-lab/venv-seg/bin/python scripts/segmenta_persona.py OUT_DIR IMG [IMG ...]

Perché esiste: i 106 landmark di insightface finiscono al mento, e il collo e l'attaccatura dei capelli
non hanno punti. Il segmentatore multiclasse di MediaPipe (selfie_multiclass_256x256) separa la pelle
del collo (corpo) da quella del viso e dai vestiti, e i capelli dalla fronte: le tavole misurano lì.

Gira in un venv del progetto (tmp-lab/venv-seg, `pip install mediapipe`), non in quello di insightface.
Le foto specchiate (misura_proporzioni.MIRRORED) vengono ribaltate come per i landmark, così maschera e
landmark stanno nello stesso orientamento. Esce una PNG a classi (0 sfondo, 1 capelli, 2 pelle del corpo,
3 pelle del viso, 4 vestiti, 5 altro) grande quanto la foto.
"""
import os, sys, urllib.request
import numpy as np, cv2
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from misura_proporzioni import MIRRORED

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL = os.path.join(ROOT, "tmp-lab", "seg", "selfie_multiclass_256x256.tflite")
URL = ("https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/"
       "float32/latest/selfie_multiclass_256x256.tflite")
FACE, BODY = 3, 2

def segmenter():
    from mediapipe.tasks import python as mpt
    from mediapipe.tasks.python import vision
    if not os.path.exists(MODEL):
        os.makedirs(os.path.dirname(MODEL), exist_ok=True); urllib.request.urlretrieve(URL, MODEL)
    opts = vision.ImageSegmenterOptions(base_options=mpt.BaseOptions(model_asset_path=MODEL), output_category_mask=True)
    return vision.ImageSegmenter.create_from_options(opts)

def classes(seg, bgr):
    import mediapipe as mp
    rgb = np.ascontiguousarray(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB))
    r = seg.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
    m = r.category_mask.numpy_view()
    return np.ascontiguousarray(m.reshape(m.shape[:2]))

def segment(seg, img):
    """Due passate: la prima su tutta la foto trova il viso, la seconda su un ritaglio attorno a testa e collo.
    Il modello lavora a 256 px: sulla foto intera il collo sarebbe largo una trentina di pixel."""
    full = classes(seg, img)
    ys, xs = np.nonzero(full == FACE)
    if len(ys) < 50: return full
    h = ys.max() - ys.min(); w = xs.max() - xs.min(); cx = (xs.max() + xs.min()) / 2
    y0, y1 = int(ys.min() - 0.7 * h), int(ys.max() + 1.6 * h)
    x0, x1 = int(cx - 1.6 * w), int(cx + 1.6 * w)
    H, W = img.shape[:2]
    y0, y1, x0, x1 = max(y0, 0), min(y1, H), max(x0, 0), min(x1, W)
    out = full.copy()
    out[y0:y1, x0:x1] = classes(seg, np.ascontiguousarray(img[y0:y1, x0:x1]))
    return out

def main(argv):
    out_dir, paths = argv[0], argv[1:]
    os.makedirs(out_dir, exist_ok=True)
    seg = segmenter()
    for p in paths:
        img = cv2.imread(p)
        if img is None: print(f"{p}: non leggibile"); continue
        name = os.path.basename(p)
        if name in MIRRORED: img = cv2.flip(img, 1)
        m = segment(seg, img)
        cv2.imwrite(os.path.join(out_dir, os.path.splitext(name)[0] + ".png"), m)
        print(f"{name}: viso {int((m == FACE).sum())} px, collo/corpo {int((m == BODY).sum())} px"
              f"{' (raddrizzata)' if name in MIRRORED else ''}")
    return 0

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]) if len(sys.argv) > 2 else (print(__doc__) or 1))
