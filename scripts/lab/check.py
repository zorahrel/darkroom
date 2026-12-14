"""Barra numerica di un ritocco locale contro la sua base.

Generalizza collo-spalla/check.py, seam.py, grainfix.py e i measure.py/gate.py di tmp-lab:
px cambiati fuori dalla zona permessa, salto sulla giuntura, grana dentro/fuori, linee chiare sottili,
diff amplificata. Le soglie arrivano da CLI: senza soglie e' una misura (exit 0).
"""
import argparse
import json
import numpy as np
from scipy.ndimage import binary_dilation, gaussian_filter, uniform_filter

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


def _grain_anisotropy(L, chg, allowed, Lb=None, win=(25, 20), sigma=2.0, min_cover=0.8, min_energy=0.3):
    """Direzione della grana: max su finestre di max(Ey/Ex, Ex/Ey), energia del gradiente
    del passa-alto (verticale contro orizzontale), solo su pixel cambiati dentro la zona.
    Ferma la grana strisciata da uno spostamento frazionario per riga. (None, None) se non c'e' abbastanza.
    Le finestre dove la grana e' quasi sparita (energia < min_energy della base) non contano:
    li' il rapporto e' rumore di bordo, e la grana persa la ferma gia' grain_ratio."""
    hp = L - gaussian_filter(L, sigma)
    # solo zone lisce (come grain_ratio): bordi e contenuto nuovo non sono grana
    smooth = np.hypot(*np.gradient(gaussian_filter(L, 2.5))) < 1.5
    m = chg & allowed & smooth
    wy = (m[:-1] & m[1:]).astype(float)[:, :-1]
    wx = (m[:, :-1] & m[:, 1:]).astype(float)[:-1]
    dy = (np.diff(hp, axis=0) ** 2)[:, :-1] * wy
    dx = (np.diff(hp, axis=1) ** 2)[:-1] * wx
    if dy.shape[0] < win[0] or dy.shape[1] < win[1]:
        return None, None
    f = lambda a: uniform_filter(a, win, mode="constant")
    cov = f(wy)
    sy, sx = f(dy), f(dx)
    ok = (cov >= min_cover) & (f(wx) >= min_cover) & (sx > 1e-9) & (sy > 1e-9)
    if Lb is not None:
        hb = Lb - gaussian_filter(Lb, sigma)
        eb = f((np.diff(hb, axis=0) ** 2)[:, :-1] * wy) + f((np.diff(hb, axis=1) ** 2)[:-1] * wx)
        ok &= (sy + sx) >= min_energy * eb
    if not ok.any():
        return None, None
    ratio = np.where(ok, np.maximum(sy / np.maximum(sx, 1e-12), sx / np.maximum(sy, 1e-12)), 0)
    i = np.unravel_index(int(ratio.argmax()), ratio.shape)
    y0, x0 = i[0] - win[0] // 2, i[1] - win[1] // 2
    return round(float(ratio[i]), 3), [int(x0), int(y0), int(x0 + win[1]), int(y0 + win[0])]


def _slope_grain(Lb, Lc, chg, allowed, ref, sigma=1.0, gmin=1.5, gmax=9.0, win=(14, 10),
                 min_cover=0.8, base_floor=0.75):
    """Grana sulle zone in PENDENZA (bordi morbidi, luci che salgono), che grain_ratio e anisotropia
    escludono perche' non sono piatte. Finestre di 14x10 px dove >= 80% dei pixel sono cambiati, in zona
    e in pendenza moderata (gradiente a sigma 2,5 fra gmin e gmax, sia in base sia nel candidato: i bordi
    duri hanno troppa curvatura per dire qualcosa). Il passa-alto a sigma 1 toglie da se' il gradiente
    locale (una rampa lineare gli passa senza residuo); l'energia residua della finestra, in rms, si
    divide per la grana delle zone piatte del candidato (`ref`, la stessa di grain_around): 1 = grana come
    il resto, 0,5 = fascia mezza liscia. Le finestre dove gia' la base era piu' liscia di base_floor*ref
    non contano (una rampa che era liscia puo' restarlo). Ritorna (peggior rapporto, finestra bbox) o (None, None)."""
    if not ref or ref <= 0:
        return None, None
    grad = lambda L: np.hypot(*np.gradient(gaussian_filter(L, 2.5)))
    gb, gc = grad(Lb), grad(Lc)
    band = lambda g: (g >= gmin) & (g < gmax)
    m = (chg & allowed & band(gb) & band(gc)).astype(float)
    f = lambda a: uniform_filter(a, win, mode="constant")
    cov = f(m)
    ec = f((Lc - gaussian_filter(Lc, sigma)) ** 2 * m)
    eb = f((Lb - gaussian_filter(Lb, sigma)) ** 2 * m)
    ok = (cov >= min_cover) & (np.sqrt(np.maximum(eb, 0) / np.maximum(cov, 1e-9)) >= base_floor * ref)
    if not ok.any():
        return None, None
    r = np.where(ok, np.sqrt(np.maximum(ec, 0) / np.maximum(cov, 1e-9)) / ref, np.inf)
    i = np.unravel_index(int(r.argmin()), r.shape)
    y0, x0 = i[0] - win[0] // 2, i[1] - win[1] // 2
    return round(float(r[i]), 3), [int(x0), int(y0), int(x0 + win[1]), int(y0 + win[0])]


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
        R["slope_grain_ratio"] = R["slope_grain_ratio_at"] = None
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
    ga, gat = _grain_anisotropy(Lc, chg, allowed, Lb)
    R["grain_anisotropy"], R["grain_anisotropy_at"] = ga, gat
    ref = R.get("grain_around")
    if ref is None:  # nessun anello piatto: la grana di riferimento e' quella piatta del candidato in zona
        flat = allowed & (np.hypot(*np.gradient(gaussian_filter(Lc, 2.5))) < 1.5)
        ref = float(hp[flat].std()) if flat.sum() > 30 else None
    R["slope_grain_ratio"], R["slope_grain_ratio_at"] = _slope_grain(Lb, Lc, chg, allowed, ref)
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
    ga = R.get("grain_anisotropy")
    if a.max_grain_anisotropy is not None and ga is not None and ga > a.max_grain_anisotropy:
        out.append(f"grain_anisotropy {ga} > {a.max_grain_anisotropy} a {R['grain_anisotropy_at']}")
    sg = R.get("slope_grain_ratio")
    if a.min_slope_grain_ratio is not None and sg is not None and sg < a.min_slope_grain_ratio:
        out.append(f"slope_grain_ratio {sg} < {a.min_slope_grain_ratio} a {R['slope_grain_ratio_at']}")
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
        p.add_argument("--max-grain-anisotropy", type=float, default=1.3,
                       help="anisotropia massima della grana nel cambiato, max(Ey/Ex,Ex/Ey) a finestre (default 1.3)")
        p.add_argument("--min-slope-grain-ratio", type=float, default=0.6,
                       help="grana minima nelle zone in pendenza cambiate, contro la grana piatta del candidato (default 0,6)")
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
