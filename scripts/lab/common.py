"""Pezzi comuni: lettura immagini, luminanza, zone (bbox o maschera)."""
import numpy as np
from PIL import Image

LUMA = np.array([0.299, 0.587, 0.114])


def load_rgb(path):
    return np.asarray(Image.open(path).convert("RGB")).astype(np.float64)


def save_rgb(arr, path):
    Image.fromarray(np.clip(np.round(arr), 0, 255).astype(np.uint8)).save(path)


def lum(img):
    return img @ LUMA


def parse_box(text):
    """'x0,y0,x1,y1' -> tupla di int (x1,y1 esclusi)."""
    parts = [int(float(v)) for v in text.split(",")]
    if len(parts) != 4 or parts[2] <= parts[0] or parts[3] <= parts[1]:
        raise ValueError(f"bbox non valida: {text!r} (serve x0,y0,x1,y1 con x1>x0, y1>y0)")
    return tuple(parts)


def zone_mask(spec, shape):
    """Zona permessa: una bbox 'x0,y0,x1,y1' oppure il percorso di una maschera (bianco = dentro)."""
    h, w = shape
    if spec is None:
        return np.ones((h, w), bool)
    try:
        x0, y0, x1, y1 = parse_box(spec)
    except ValueError:
        m = np.asarray(Image.open(spec).convert("L"))
        if m.shape != (h, w):
            raise ValueError(f"maschera {spec} {m.shape} diversa dall'immagine {(h, w)}")
        return m > 127
    m = np.zeros((h, w), bool)
    m[max(y0, 0):y1, max(x0, 0):x1] = True
    return m


def load_alpha(path):
    """Alpha in 0..1 da un PNG RGBA (canale alpha) o in scala di grigi."""
    im = Image.open(path)
    if im.mode in ("RGBA", "LA"):
        a = np.asarray(im.convert("RGBA"))[..., 3]
    else:
        a = np.asarray(im.convert("L"))
    return a.astype(np.float64) / 255.0
