"""Pennello correttivo locale: rifà le basse frequenze di piccole zone tenendo (o portando) la grana vera.

Dentro ogni zona l'immagine si divide in basse frequenze (sigma 1.5) e grana. Le basse si rifanno in uno di tre modi:
- (default) interpolazione armonica dal bordo della zona (Laplace): toglie una macchia o una tacca;
- `~E`: per colonna, fra la riga appena sopra e quella appena sotto la zona, con peso della riga sotto t^E
  (t da 0 in cima a 1 in fondo): una luce che sale sfuma verso l'alto invece di finire netta, una fascia di riga
  sbagliata torna ai valori delle righe vicine;
- `#S`: le basse si sfocano a sigma S (abbassa un picco). Vuole `@dx,dy`.
La grana resta quella del posto, oppure con `@dx,dy[,k]` si prende dalla zona spostata di (dx, dy), scalata (k, o
in automatico alla grana dell'anello intorno, con la mediana degli scarti: robusta ai bordi forti). Grana vera,
mai rumore sintetico. Maschera sfumata di 1 px. Le zone si applicano in ordine, ognuna sul risultato della prima.

Zone: 'ellipse:cx,cy,rx,ry', 'poly:x,y;x,y;...', 'box:x0,y0,x1,y1' (estremi inclusi), poi i suffissi.
Nato in tmp-lab/collo-base-v3/heal.py (attacchi della foto profilo).
"""
import json

import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import binary_dilation, gaussian_filter

from .common import load_rgb, lum, save_rgb

SIG = 1.5


def parse_zone(spec, shape):
    """Ritorna (maschera, offset o None, modo, parametro del modo)."""
    h, w = shape
    kind, sep, rest = spec.partition(":")
    if not sep or kind not in ("ellipse", "poly", "box"):
        raise ValueError(f"zona non valida (ellipse:|poly:|box:): {spec!r}")
    mode, param = "harmonic", None
    for ch, name in (("#", "soften"), ("~", "vertical")):
        if ch in rest:
            rest, _, p = rest.partition(ch)
            mode, param = name, float(p)
    geo, _, off = rest.partition("@")
    im = Image.new("L", (w, h), 0)
    d = ImageDraw.Draw(im)
    v = [float(t) for t in geo.replace(";", ",").split(",")]
    if kind == "ellipse":
        cx, cy, rx, ry = v
        d.ellipse([cx - rx, cy - ry, cx + rx, cy + ry], fill=255)
    elif kind == "box":
        x0, y0, x1, y1 = v
        d.rectangle([x0, y0, x1, y1], fill=255)
    else:
        d.polygon(list(zip(v[0::2], v[1::2])), fill=255)
    m = np.asarray(im) > 0
    if not m.any():
        raise ValueError(f"zona vuota: {spec!r}")
    offset = tuple(float(t) for t in off.split(",")) if off else None
    if mode == "soften" and not offset:
        raise ValueError("il modo # vuole @dx,dy: la grana del posto e il picco non si separano")
    return m, offset, mode, param


def harmonic(img, m, iters=800):
    f = img.copy()
    ys, xs = np.nonzero(binary_dilation(m, iterations=2))
    y0, y1, x0, x1 = ys.min() - 1, ys.max() + 2, xs.min() - 1, xs.max() + 2
    sub, mm = f[y0:y1, x0:x1].copy(), m[y0:y1, x0:x1]
    sub[mm] = sub[~mm].mean()
    for _ in range(iters):
        avg = (np.roll(sub, 1, 0) + np.roll(sub, -1, 0) + np.roll(sub, 1, 1) + np.roll(sub, -1, 1)) / 4
        sub[mm] = avg[mm]
    f[y0:y1, x0:x1] = sub
    return f


def vertical(ch, m, ease=1.0):
    """Per colonna: fra le due righe sopra la zona (a) e le due sotto (b), peso di b = t^ease, t = (y - a) / (b - a).
    Le righe d'appoggio si leggono sfocate appena (sigma 0.7) e mediate a due a due: con le basse a sigma 1.5 una
    colonna accanto a una luce forte erediterebbe la luce dalla sfocatura orizzontale e resterebbe chiara."""
    g = gaussian_filter(ch, 0.7)
    f = gaussian_filter(ch, SIG)
    for x in np.nonzero(m.any(0))[0]:
        ys = np.nonzero(m[:, x])[0]
        a, b = ys.min() - 1, ys.max() + 1
        ta, tb = (g[a - 1, x] + g[a, x]) / 2, (g[b, x] + g[b + 1, x]) / 2
        t = (ys - a) / (b - a)
        wb = t ** ease
        f[ys, x] = (1 - wb) * ta + wb * tb
    return f


def heal(src, zones):
    out = src.copy()
    report = []
    for spec in zones:
        m, off, mode, param = parse_zone(spec, src.shape[:2])
        feather = np.clip(gaussian_filter(binary_dilation(m).astype(float), 0.8) * 1.25, 0, 1)
        ring = binary_dilation(m, iterations=6) & ~binary_dilation(m, iterations=2)
        before = out.copy()
        for c in range(3):
            ch = out[..., c]
            low = gaussian_filter(ch, SIG)
            hf = ch - low
            if off:
                dx, dy = int(off[0]), int(off[1])
                hf_src = np.roll(np.roll(hf, -dy, 0), -dx, 1)
                def mad(v):
                    return float(np.median(np.abs(v - np.median(v))))
                k = off[2] if len(off) > 2 else mad(hf[ring]) / max(mad(hf_src[m]), 1e-6)
                hf = np.where(m, hf_src * k, hf)
            if mode == "soften":
                new = gaussian_filter(gaussian_filter(src[..., c], 0.6), param) + hf
            elif mode == "vertical":
                new = vertical(ch, m, param) + hf
            else:
                new = harmonic(low, binary_dilation(m)) + hf
            out[..., c] = ch * (1 - feather) + new * feather
        Lb, Lo = lum(before), lum(out)
        hpo = Lo - gaussian_filter(Lo, 1.0)
        report.append({"zone": spec, "px": int(m.sum()), "lum_before": round(float(Lb[m].mean()), 1),
                       "lum_after": round(float(Lo[m].mean()), 1),
                       "grain_inside_vs_ring": round(float(hpo[m].std() / hpo[ring].std()), 2)})
    return out, report


def add_parser(sub):
    p = sub.add_parser("heal", help="pennello correttivo: basse frequenze rifatte, grana vera (del posto o accanto)",
                       description=__doc__.split("\n\n")[0])
    p.add_argument("image")
    p.add_argument("zones", nargs="+", help="'ellipse:cx,cy,rx,ry', 'poly:x,y;...', 'box:x0,y0,x1,y1' "
                   "+ [@dx,dy[,k]] grana da accanto + [~E] verticale | [#S] sfoca il picco")
    p.add_argument("--out", required=True)
    p.set_defaults(func=run)


def run(a):
    out, rep = heal(load_rgb(a.image), a.zones)
    save_rgb(out, a.out)
    for r in rep:
        print(json.dumps(r))
    return 0
