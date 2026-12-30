"""Picchi chiari e tacche scure di 1-2 px dentro una zona: un pixel che si stacca di oltre --lim (luminanza) da
entrambi i vicini a +-2, sullo stesso lato, in orizzontale o in verticale, prende la media RGB di quei due vicini.

Serve dopo una ricomposizione: un granello di grana chiaro portato accanto al contorno (una fibra contro il cielo)
o una tacca al contatto si legge come un puntino bianco o nero. Le altre righe e colonne non si toccano: la grana
resta quella vera. Solo dentro --zone; fuori, l'immagine identica.
Nato in tmp-lab/collo-1044/despike.py (contatto collo-stoffa), seconda volta in tmp-lab/ann43 (spalle)."""
import json

import numpy as np

from .common import load_rgb, lum, save_rgb, zone_mask


def despike(img, zone, lim=12.0, passes=2):
    """Ritorna (immagine corretta, lista di (y, x, scarto))."""
    a = img.astype(np.float64).copy()
    fixed = []
    for _ in range(passes):
        L = lum(a)
        hit = np.zeros(L.shape, bool)
        cand = []
        for ax in (1, 0):
            prev = np.roll(L, 2, axis=ax)
            nxt = np.roll(L, -2, axis=ax)
            dl, dr = L - prev, L - nxt
            m = ((dl > lim) & (dr > lim)) | ((dl < -lim) & (dr < -lim))
            # niente vicini rubati dall'altro lato dell'immagine
            if ax == 1:
                m[:, :2] = m[:, -2:] = False
            else:
                m[:2] = m[-2:] = False
            m &= zone & ~hit
            hit |= m
            cand.append((ax, m, np.minimum(np.abs(dl), np.abs(dr))))
        if not hit.any():
            break
        new = a.copy()
        for ax, m, d in cand:
            ys, xs = np.nonzero(m)
            if ax == 1:
                new[ys, xs] = (a[ys, xs - 2] + a[ys, xs + 2]) / 2
            else:
                new[ys, xs] = (a[ys - 2, xs] + a[ys + 2, xs]) / 2
            fixed += [(int(y), int(x), round(float(d[y, x]), 1)) for y, x in zip(ys, xs)]
        a = new
    return a, fixed


def add_parser(sub):
    p = sub.add_parser("despike", help="puntini chiari e tacche scure di 1-2 px in una zona: media dei vicini a +-2",
                       description=__doc__.split("\n\n")[0])
    p.add_argument("image")
    p.add_argument("--zone", required=True, help="bbox x0,y0,x1,y1 o maschera PNG (bianco = si corregge)")
    p.add_argument("--lim", type=float, default=12.0, help="scarto minimo da entrambi i vicini, luminanza (12)")
    p.add_argument("--out", required=True)
    p.set_defaults(func=run)


def run(a):
    img = load_rgb(a.image)
    zone = zone_mask(a.zone, img.shape[:2])
    out, fixed = despike(img, zone, a.lim)
    save_rgb(out, a.out)
    print(json.dumps({"fixed": len(fixed), "examples": fixed[:20]}))
    return 0
