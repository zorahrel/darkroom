"""Composito soggetto su fondo e light wrap 2D dal fondo nuovo.

Da profile-rim/lightwrap/comp.py, comp2.py e fondo-v841/comp*.py: si tiene il nucleo che
ritorna in tutti (holdout sfocato, finestra dalla distanza dal bordo, screen), non le maschere a mano.
"""
import numpy as np
from scipy.ndimage import distance_transform_edt as edt, gaussian_filter

from .common import load_alpha, load_rgb, save_rgb


def _smoothstep(t, a, b):
    x = np.clip((t - a) / (b - a), 0, 1)
    return x * x * (3 - 2 * x)


def backdrop(fg, alpha, bg):
    return alpha[..., None] * fg + (1 - alpha[..., None]) * bg


def lightwrap(fg, alpha, bg, sigma=13.0, width=10.0, gain=0.6):
    """Il fondo sfocato dietro la sagoma entra nel bordo del soggetto (screen), entro `width` px."""
    inside = alpha > 0.5
    depth = edt(inside)  # distanza dal bordo, dentro (0 fuori)
    wrap = np.stack([gaussian_filter(bg[..., c] * (1 - alpha), sigma) for c in range(3)], -1)
    # anche i pixel semitrasparenti del bordo (alpha <= 0.5) prendono luce piena: lasciati spenti, fra il fondo
    # chiaro e l'interno illuminato restavano un filo scuro di 1 px lungo il contorno (revisione 21 profilo)
    win = (1 - _smoothstep(depth, 0, width)) * (alpha > 0)
    k = np.clip(gain * wrap / 255 * win[..., None], 0, 1)
    lit = 255 * (1 - (1 - fg / 255) * (1 - k))
    return backdrop(lit, alpha, bg)


def _load(a):
    fg, alpha, bg = load_rgb(a.fg), load_alpha(a.alpha), load_rgb(a.bg)
    if not (fg.shape == bg.shape and fg.shape[:2] == alpha.shape):
        raise SystemExit(f"dimensioni diverse: fg {fg.shape} alpha {alpha.shape} bg {bg.shape}")
    return fg, alpha, bg


def add_parser(sub):
    for name, desc in (("backdrop", "composito soggetto su fondo nuovo"),
                       ("lightwrap", "light wrap 2D dal fondo nuovo + composito")):
        p = sub.add_parser(name, help=desc, description=desc)
        p.add_argument("--fg", required=True, help="primo piano (meglio se decontaminato con matte)")
        p.add_argument("--alpha", required=True, help="alpha del soggetto")
        p.add_argument("--bg", required=True, help="fondo nuovo, stesse dimensioni")
        p.add_argument("--out", required=True)
        if name == "lightwrap":
            p.add_argument("--sigma", type=float, default=13.0, help="sfocatura del fondo (default 13)")
            p.add_argument("--width", type=float, default=10.0, help="profondita' del wrap in px (default 10)")
            p.add_argument("--gain", type=float, default=0.6, help="forza dello screen (default 0.6)")
        p.set_defaults(func=run, op=name)


def run(a):
    fg, alpha, bg = _load(a)
    out = lightwrap(fg, alpha, bg, a.sigma, a.width, a.gain) if a.op == "lightwrap" else backdrop(fg, alpha, bg)
    save_rgb(out, a.out)
    print(a.out)
    return 0
