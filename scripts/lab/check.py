"""Barra numerica di un ritocco locale contro la sua base.

Generalizza collo-spalla/check.py, seam.py, grainfix.py e i measure.py/gate.py di tmp-lab:
px cambiati fuori dalla zona permessa, salto sulla giuntura, grana dentro/fuori, linee chiare sottili,
diff amplificata. Le soglie arrivano da CLI: senza soglie e' una misura (exit 0).
"""
import argparse
import json
import numpy as np
from scipy.ndimage import binary_dilation, gaussian_filter

from .common import load_rgb, lum, save_rgb, zone_mask


def _jumps(L, mask):
    """Salto medio di luminanza fra pixel adiacenti che toccano la maschera."""
    jx = np.abs(np.diff(L, axis=1))
    jy = np.abs(np.diff(L, axis=0))
    mx = mask[:, :-1] | mask[:, 1:]
    my = mask[:-1, :] | mask[1:, :]
    v = np.concatenate([jx[mx], jy[my]])
    return float(v.mean()) if v.size else 0.0


def _thin_lines(L, mask, min_prom=8.0, max_width=3):
    """Massimi locali chiari per riga, larghi a meta' prominenza <= max_width: le «linee da ritaglio»."""
    Ls = gaussian_filter(L, 0.7)
    h, w = Ls.shape
    out = []
    ys, xs = np.nonzero(mask)
    for y, x in zip(ys, xs):
        if x < 9 or x > w - 10:
            continue
        row = Ls[y]
        if not (row[x] >= row[x - 1] and row[x] > row[x + 1]):
            continue
        prom = row[x] - max(row[x - 8:x].min(), row[x + 1:x + 9].min())
        if prom < min_prom:
            continue
        half = row[x] - prom / 2
        l = x
        while l > x - 12 and row[l] > half:
            l -= 1
        r = x
        while r < x + 12 and row[r] > half:
            r += 1
        if r - l - 1 <= max_width:
            out.append((int(y), int(x), round(float(prom), 1), int(r - l - 1)))
    return out


def measure(base, cand, zone=None, grain_sigma=1.0, ring_px=12):
    if base.shape != cand.shape:
        raise ValueError(f"base {base.shape} e candidato {cand.shape} hanno dimensioni diverse")
    h, w = base.shape[:2]
    allowed = zone if zone is not None else np.ones((h, w), bool)
    chg = np.abs(cand - base).max(-1) > 0
    R = {"changed_total": int(chg.sum()), "changed_outside": int((chg & ~allowed).sum())}
    if chg.any():
        ys, xs = np.nonzero(chg)
        R["changed_bbox"] = [int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())]
    else:
        R["changed_bbox"] = None
        return R
    Lb, Lc = lum(base), lum(cand)
    # giuntura: pixel cambiati che toccano un non cambiato, contro l'anello intorno
    seam = chg & binary_dilation(~chg)
    ring = binary_dilation(chg, iterations=ring_px) & ~binary_dilation(chg, iterations=3)
    R["seam_jump"] = round(_jumps(Lc, seam), 3)
    R["seam_jump_base"] = round(_jumps(Lb, seam), 3)
    ring_jump = _jumps(Lc, ring)
    R["ring_jump"] = round(ring_jump, 3)
    R["seam_ratio"] = round(R["seam_jump"] / ring_jump, 3) if ring_jump > 0 else None
    # grana: std del passa-alto dentro il cambiato contro l'anello, solo su zone lisce
    hp = Lc - gaussian_filter(Lc, grain_sigma)
    smooth = np.hypot(*np.gradient(gaussian_filter(Lc, 2.5))) < 1.5
    inside = chg & smooth & ~seam
    around = ring & smooth
    if inside.sum() > 30 and around.sum() > 30:
        gi, ga = float(hp[inside].std()), float(hp[around].std())
        R["grain_inside"], R["grain_around"] = round(gi, 3), round(ga, 3)
        R["grain_ratio"] = round(gi / ga, 3) if ga > 0 else None
    else:
        R["grain_ratio"] = None
    # linee chiare sottili nate col ritocco (stesse posizioni sulla base escluse)
    tc = _thin_lines(Lc, chg)
    tb = _thin_lines(Lb, chg)
    R["thin_lines"] = len(tc)
    R["thin_lines_base"] = len(tb)
    R["thin_lines_added"] = max(0, len(tc) - len(tb))
    R["thin_examples"] = tc[:12]
    return R


def failures(R, a):
    out = []
    if a.max_outside is not None and R["changed_outside"] > a.max_outside:
        out.append(f"changed_outside {R['changed_outside']} > {a.max_outside}")
    if a.max_seam_ratio is not None and (R.get("seam_ratio") or 0) > a.max_seam_ratio:
        out.append(f"seam_ratio {R['seam_ratio']} > {a.max_seam_ratio}")
    g = R.get("grain_ratio")
    if a.min_grain_ratio is not None and g is not None and g < a.min_grain_ratio:
        out.append(f"grain_ratio {g} < {a.min_grain_ratio}")
    if a.max_grain_ratio is not None and g is not None and g > a.max_grain_ratio:
        out.append(f"grain_ratio {g} > {a.max_grain_ratio}")
    if a.max_thin_lines is not None and R.get("thin_lines_added", 0) > a.max_thin_lines:
        out.append(f"thin_lines_added {R['thin_lines_added']} > {a.max_thin_lines}")
    return out


def add_parser(sub):
    for name, desc in (("check", "barra di un ritocco locale: JSON + exit 1 se una soglia salta"),
                       ("measure", "come check, solo misura (le soglie restano possibili)")):
        p = sub.add_parser(name, help=desc, description=desc)
        p.add_argument("base", help="versione di riferimento (prima del ritocco)")
        p.add_argument("candidate", help="candidato")
        p.add_argument("--zone", help="zona permessa: bbox x0,y0,x1,y1 o maschera PNG (bianco = permesso)")
        p.add_argument("--grain-sigma", type=float, default=1.0, help="sigma del passa-alto per la grana (default 1)")
        p.add_argument("--max-outside", type=int, help="px cambiati ammessi fuori dalla zona")
        p.add_argument("--max-seam-ratio", type=float, help="salto sulla giuntura / salto nell'anello intorno")
        p.add_argument("--min-grain-ratio", type=float, help="grana dentro / fuori minima (chiazze lisce)")
        p.add_argument("--max-grain-ratio", type=float, help="grana dentro / fuori massima")
        p.add_argument("--max-thin-lines", type=int, help="linee chiare sottili aggiunte ammesse")
        p.add_argument("--diff-out", help="PNG della differenza amplificata")
        p.add_argument("--diff-gain", type=float, default=8.0, help="amplificazione della diff (default 8)")
        p.set_defaults(func=run)


def run(a):
    base, cand = load_rgb(a.base), load_rgb(a.candidate)
    zone = zone_mask(a.zone, base.shape[:2]) if a.zone else None
    R = measure(base, cand, zone, a.grain_sigma)
    if a.diff_out:
        save_rgb(np.abs(cand - base) * a.diff_gain, a.diff_out)
    R["failures"] = failures(R, a)
    print(json.dumps(R))
    return 1 if R["failures"] else 0
