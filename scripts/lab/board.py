"""Tavola di revisione di una zona: immagini affiancate a piu' ingrandimenti, schiarita e passa-alto.

Riassume i ~30 board.py e i gate.py di tmp-lab (collo-spalla, lightwrap, fondo-v841, v1131).
"""
import argparse
import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import gaussian_filter

from .common import load_rgb, lum, parse_box

BG = (20, 20, 20)
HEAD = 22


def _variant(crop, mode, gain, sigma):
    if mode == "normale":
        return crop
    if mode == "schiarita":
        return crop * gain
    # passa-alto della luminanza centrato a 128, amplificato x4 per vederlo
    L = lum(crop)
    hp = (L - gaussian_filter(L, sigma)) * 4 + 128
    return np.repeat(hp[..., None], 3, -1)


def build_board(images, labels, boxes, scales, gain=None, sigma=None):
    modes = ["normale"] + (["schiarita"] if gain else []) + (["passa-alto"] if sigma else [])
    arrs = [load_rgb(p) for p in images]
    rows = []
    for box in boxes:
        x0, y0, x1, y1 = box
        for mode in modes:
            for s in scales:
                tiles = []
                for arr, lab in zip(arrs, labels):
                    crop = _variant(arr[y0:y1, x0:x1], mode, gain, sigma)
                    im = Image.fromarray(np.clip(crop, 0, 255).astype(np.uint8))
                    if s != 1:
                        im = im.resize((im.width * s, im.height * s), Image.NEAREST)
                    t = Image.new("RGB", (im.width, im.height + HEAD), BG)
                    t.paste(im, (0, HEAD))
                    tag = "" if mode == "normale" else (f" x{gain:g}" if mode == "schiarita" else f" hp s{sigma:g}")
                    ImageDraw.Draw(t).text((6, 5), f"{lab} {s}x{tag}  {x0},{y0}-{x1},{y1}", fill=(235, 235, 235))
                    tiles.append(t)
                row = Image.new("RGB", (sum(t.width for t in tiles) + 8 * (len(tiles) - 1), tiles[0].height), BG)
                x = 0
                for t in tiles:
                    row.paste(t, (x, 0))
                    x += t.width + 8
                rows.append(row)
    out = Image.new("RGB", (max(r.width for r in rows), sum(r.height for r in rows) + 8 * (len(rows) - 1)), BG)
    y = 0
    for r in rows:
        out.paste(r, (0, y))
        y += r.height + 8
    return out


def add_parser(sub):
    p = sub.add_parser("board", help="tavola di revisione di una o piu' zone (PNG)",
                       description="Affianca candidato e reference sulle zone date, a piu' ingrandimenti, "
                                   "con righe schiarite e passa-alto opzionali.")
    p.add_argument("images", nargs="+", help="immagini da affiancare (candidato prima, poi le reference)")
    p.add_argument("--label", action="append", help="etichetta per immagine, nello stesso ordine (default: nome file)")
    p.add_argument("--box", action="append", required=True, help="zona x0,y0,x1,y1 (ripetibile)")
    p.add_argument("--scales", default="1,2,3", help="ingrandimenti separati da virgola (default 1,2,3)")
    p.add_argument("--gain", type=float, help="aggiunge righe schiarite xK")
    p.add_argument("--highpass", type=float, metavar="SIGMA", help="aggiunge righe passa-alto con questo sigma")
    p.add_argument("--out", required=True, help="PNG di uscita")
    p.set_defaults(func=run)


def run(a):
    import os
    labels = a.label or [os.path.splitext(os.path.basename(p))[0] for p in a.images]
    if len(labels) != len(a.images):
        raise SystemExit("servono tante --label quante immagini")
    board = build_board(a.images, labels, [parse_box(b) for b in a.box],
                        [int(s) for s in a.scales.split(",")], a.gain, a.highpass)
    board.save(a.out)
    print(f"{a.out} {board.width}x{board.height}")
    return 0
