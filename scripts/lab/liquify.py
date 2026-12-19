"""Fluidifica di un contorno: sposta un bordo (es. il lato di un collo) da dov'e' a dove deve stare.

Deformazione geometrica pura e solo orizzontale, riga per riga: nessun pixel disegnato, la luce di bordo
e la grana viaggiano con la pelle. Il bordo vero si misura dai pixel (salto di luminanza piu' forte vicino
alla guida «current»), cosi' il risultato cade sul «target» anche se la guida e' tracciata a mano.
Dentro il soggetto lo spostamento svanisce su --inner-radius px (compressione dolce); fuori svanisce su
|spostamento| + --outer-pad px, e si ferma prima del cielo: i pixel chiari dietro (cielo) non si muovono.
Dove lo sfondo scuro viene stirato perde grana: quella che manca si rimette, misurata, solo li'.

--outer-mode carry: lo sfondo (es. la maglia) non si stira, viaggia rigido col bordo fino a una cucitura per
riga, scelta (programmazione dinamica) fra --carry-band e --carry-band + --outer-pad px fuori dal bordo nuovo,
dove l'immagine spostata somiglia di piu' all'originale e sempre oltre il bordo vecchio. Di la' dalla cucitura
resta l'originale. La trama (sopra sigma --split-sigma) cambia di netto sulla cucitura, le sfumature si
dissolvono su pochi px: nessun pixel stirato, nessun fantasma di un bordo forte (il cielo) spostato a meta'. --inner-band tiene rigida anche la luce di bordo dentro la pelle, cosi' la
compressione cade nella pelle piu' interna invece di assottigliare il bordo.

--inner-target: secondo contorno, dove deve cadere il lato pelle della luce di bordo. Serve quando il bordo esterno
si sposta piu' del lato pelle (es. una base che si stringe senza che il collo rientri): la luce fra i due si
comprime linearmente, la cresta (--inner-band px verso la pelle) resta rigida, poi lo spostamento del lato pelle
svanisce su --inner-radius.

Generalizza tmp-lab/profile-rim/liquify/liquify.py.
"""
import json
import os

import numpy as np
from scipy.ndimage import gaussian_filter, gaussian_filter1d, map_coordinates

from .common import load_rgb, lum, save_rgb


def parse_points(text):
    """'x,y x,y ...' oppure un file JSON con [[x,y], ...]: array Nx2 ordinato per y."""
    if os.path.isfile(text):
        pts = json.load(open(text))
    else:
        pts = [[float(v) for v in p.split(",")] for p in text.replace(";", " ").split()]
    a = np.array(pts, float)
    if a.ndim != 2 or a.shape[1] != 2 or len(a) < 2:
        raise ValueError(f"servono almeno due punti x,y: {text!r}")
    return a[np.argsort(a[:, 1])]


def _inward(side):
    if side not in ("left", "right"):
        raise ValueError(f"--side deve essere left o right, non {side!r}")
    # left = bordo sinistro del soggetto: il soggetto sta a destra, dentro = +x
    return 1.0 if side == "left" else -1.0


def measure_edge(L, ys, guide_x, side, window=8, rows=2, sigma=1.2, frac=0.3, min_grad=1.5, dark=110.0, sky=False):
    """Bordo vero per riga: il salto scuro-fuori / chiaro-dentro PIU' ESTERNO entro +-window dalla guida.

    Si prende il picco di gradiente piu' esterno che vale almeno `frac` del piu' forte: una luce di bordo
    con una cresta interna piu' chiara ha il contorno sul suo lato esterno, non sulla cresta. Un salto con
    fuori il cielo (piu' chiaro di `dark`) non e' un bordo su fondo scuro: la riga resta NaN.
    Sub-pixel (parabola sul picco). Ritorna un array float, NaN dove non c'e' bordo.
    """
    s = _inward(side)
    h, w = L.shape
    out = np.full(len(ys), np.nan)
    for k, y in enumerate(ys):
        y = int(y)
        p = gaussian_filter1d(L[max(y - rows, 0):min(y + rows + 1, h)].mean(0), sigma)
        g = s * (np.roll(p, -1) - np.roll(p, 1)) / 2  # >0 dove e' piu' chiaro verso dentro
        x0 = int(max(round(guide_x[k] - window), 6))
        x1 = int(min(round(guide_x[k] + window), w - 7))
        xs = np.arange(x0, x1 + 1)
        gx = g[xs]
        peaks = [i for i in range(1, len(xs) - 1) if gx[i] >= gx[i - 1] and gx[i] >= gx[i + 1]]
        peaks = [i for i in peaks if gx[i] >= min_grad and p[xs[i] - int(s * 4)] < dark]
        if not peaks and sky:
            # cielo dietro (sky=True): il bordo e' il salto pelle scura / cielo chiaro, polarita' opposta
            gn = -gx
            cand = [i for i in range(1, len(xs) - 1) if gn[i] >= gn[i - 1] and gn[i] >= gn[i + 1]
                    and gn[i] >= min_grad and p[xs[i] - int(s * 4)] >= dark]
            if cand:
                out[k] = float(xs[max(cand, key=lambda j: gn[j])])
            continue
        if not peaks:
            continue
        top = max(gx[i] for i in peaks)
        peaks = [i for i in peaks if gx[i] >= frac * top]
        i = min(peaks, key=lambda j: s * xs[j])  # il piu' esterno
        x = float(xs[i])
        if 0 < i < len(xs) - 1:
            a, b, c = g[xs[i] - 1], g[xs[i]], g[xs[i] + 1]
            den = a - 2 * b + c
            if den < 0:
                x += float(np.clip(0.5 * (a - c) / den, -0.5, 0.5))
        out[k] = x
    return out


def measure_light_inner(L, ys, edge, side, search=30, rows=1, sigma=1.0, skin=(10, 28), min_contrast=4.0):
    """Lato pelle della luce di bordo per riga: dal bordo verso dentro il picco della luce entro `search` px;
    il lato pelle e' dove la luminanza, scendendo dal picco verso dentro, passa la meta' fra il picco e la pelle
    (mediana fra skin[0] e skin[1] px oltre il picco). Sub-pixel (interpolazione lineare). NaN dove non c'e'
    una luce piu' chiara della pelle di almeno `min_contrast`."""
    s = int(_inward(side))
    h, w = L.shape
    out = np.full(len(ys), np.nan)
    for k, y in enumerate(ys):
        if not np.isfinite(edge[k]):
            continue
        y = int(y)
        p = gaussian_filter1d(L[max(y - rows, 0):min(y + rows + 1, h)].mean(0), sigma)
        xs = int(round(edge[k])) + s * np.arange(search + 1)
        xs = xs[(xs >= 1) & (xs < w - 1)]
        if not xs.size:
            continue
        xp = int(xs[int(np.argmax(p[xs]))])
        a, b = sorted((xp + s * skin[0], xp + s * skin[1]))
        seg = p[max(a, 0):min(b + 1, w)]
        if not seg.size:
            continue
        sk = float(np.median(seg))
        if p[xp] - sk < min_contrast:
            continue
        thr = sk + 0.5 * (p[xp] - sk)
        x = xp
        while 0 < x + s < w - 1 and p[x + s] > thr:
            x += s
        v0, v1 = p[x], p[x + s]
        out[k] = x + s * float(np.clip((v0 - thr) / max(v0 - v1, 1e-6), 0, 1))
    return out


def _fill_nan(v):
    v = v.copy()
    bad = np.isnan(v)
    if bad.all():
        raise ValueError("nessun bordo trovato vicino alla guida: controlla --current e --side")
    if bad.any():
        idx = np.arange(len(v))
        v[bad] = np.interp(idx[bad], idx[~bad], v[~bad])
    return v


def _despike(raw, tol=3.0):
    """Una riga che salta sulla cresta interna (o su un pelo della maglia) non e' il contorno:
    fuori di piu' di `tol` px dalla mediana delle 7 vicine diventa NaN. Ritorna (mediana, pulito)."""
    med = np.array([np.nanmedian(raw[max(k - 3, 0):k + 4]) if np.isfinite(raw[max(k - 3, 0):k + 4]).any()
                    else np.nan for k in range(len(raw))])
    clean = np.where(np.abs(raw - med) <= tol, raw, np.nan)
    return med, clean


def plan_stroke(L, side, current, target, max_shift=None, window=8, fill_gaps=False, inner_target=None,
                inner_blend=6, inner_compress="crest"):
    """Righe toccate, bordo misurato (liscio), bordo d'arrivo e spostamento per riga.

    inner_target (Nx2, opzionale): dove deve cadere il lato pelle della luce di bordo. Si misura il lato pelle
    attuale (measure_light_inner) e se ne ricava lo spostamento d_in per riga; agli estremi dell'intervallo del
    target il peso inner_w sfuma a 0 su `inner_blend` righe, cosi' il passaggio al modo senza lato pelle non fa
    gradini fra righe vicine."""
    y0, y1 = int(round(max(current[0, 1], target[0, 1]))), int(round(min(current[-1, 1], target[-1, 1])))
    ys = np.arange(y0, y1 + 1)
    guide = np.interp(ys, current[:, 1], current[:, 0])
    tgt = np.interp(ys, target[:, 1], target[:, 0])
    raw = measure_edge(L, ys, guide, side, window, sky=fill_gaps)
    med, clean = _despike(raw)
    edge = gaussian_filter1d(_fill_nan(np.where(np.isnan(raw), med, clean)), 1.5, mode="nearest")
    s = _inward(side)
    d = tgt - edge
    d = np.where(s * d > 0, d, 0.0)  # solo verso dentro: un bordo gia' oltre il target non si tocca
    if not fill_gaps:
        d[np.isnan(raw)] = 0.0  # riga senza bordo su fondo scuro (es. cielo dietro): non si sposta
    if max_shift is not None:
        d = np.clip(d, -max_shift, max_shift)
    d[0] = d[-1] = 0.0  # le estremita' della guida restano ferme
    d = gaussian_filter1d(d, 1.5, mode="constant")
    plan = {"ys": ys, "guide": guide, "raw": raw, "edge": edge, "target": tgt, "d": d}
    if inner_target is not None:
        kraw = measure_light_inner(L, ys, edge, side)
        if np.isnan(kraw).all():
            raise ValueError("--inner-target: nessuna luce di bordo trovata dentro il bordo")
        kmed, kclean = _despike(kraw)
        inner = gaussian_filter1d(_fill_nan(np.where(np.isnan(kraw), kmed, kclean)), 1.5, mode="nearest")
        iy0, iy1 = inner_target[0, 1], inner_target[-1, 1]
        kt = np.interp(ys, inner_target[:, 1], inner_target[:, 0])
        t = np.clip(np.minimum(ys - iy0, iy1 - ys) / max(inner_blend, 1), 0, 1)
        wgt = np.where((ys >= iy0) & (ys <= iy1), t * t * (3 - 2 * t), 0.0) * (np.abs(d) >= 0.05)
        d_in = gaussian_filter1d(kt - inner, 1.5, mode="nearest")
        wn = s * (inner + d_in - (edge + d))  # larghezza della luce dopo, dal bordo nuovo al lato pelle nuovo
        bad = (wgt > 0) & (wn < 2)
        if bad.any():
            raise ValueError(f"--inner-target a meno di 2 px dal bordo nuovo alle righe {ys[bad].tolist()[:8]}")
        plan.update(inner_raw=kraw, inner=inner, inner_target=kt, d_in=d_in, inner_w=wgt, inner_wn=wn)
        if inner_compress == "light":
            plan["inner_map"] = {int(k): _light_map(L[int(ys[k])], edge[k], inner[k], wn[k], d[k], s)
                                 for k in np.nonzero(wgt > 0)[0]}
    return plan


def _light_map(row, e, k, wn, d, s, omin=0.3, sigma=3.0, sub=4):
    """Compressione pesata dalla luce: la striscia sorgente [e, k] (largh. w0) va in wn px d'uscita, e ogni tratto
    cede spazio in proporzione a quanto e' scuro rispetto al resto della striscia (il piu' chiaro resta quasi
    rigido, nessun tratto sotto omin della sua larghezza). La luce si legge sfocata a `sigma` px: con la luce
    a piena risoluzione cederebbero i fianchi di una cresta e la cresta diventerebbe un filo (misurato sulla
    base del collo della foto profilo: prominenza massima della cresta 53 con sigma 1, 40 con sigma 3).
    La sfocatura resta dentro la striscia (bordi ripetuti): presa sulla riga intera mescolerebbe il fondo scuro
    nel filo chiaro sul bordo esterno, che allora cederebbe come un tratto scuro e diventerebbe un filo sottile.
    Ritorna (u d'uscita, spostamento) campionati."""
    w0 = s * (k - e)
    n = max(int(np.ceil(w0)), 2) * sub
    us = np.linspace(0, w0, n + 1)
    lv = gaussian_filter1d(np.interp(e + s * us, np.arange(len(row)), row), sigma * n / w0, mode="nearest")
    st = (lv - lv.min()) / max(lv.max() - lv.min(), 1e-6)
    soft = 1 - (st[1:] + st[:-1]) / 2
    seg = np.diff(us)

    def total(lam):
        return np.maximum(seg * (1 - lam * soft), seg * omin).sum()

    lo, hi = -5.0, 50.0
    if total(hi) > wn:  # nemmeno al massimo basta: compressione uniforme
        o = seg * wn / w0
    else:
        for _ in range(60):
            mid = (lo + hi) / 2
            lo, hi = (mid, hi) if total(mid) > wn else (lo, mid)
        o = np.maximum(seg * (1 - hi * soft), seg * omin)
        o *= wn / o.sum()
    uo = np.concatenate([[0.0], np.cumsum(o)])
    return uo, d + s * (uo - us)


def _inner_kernel(u, inner_radius, inner_band):
    return np.clip(1 - np.maximum(u - inner_band, 0) / inner_radius, 0, 1)


def _inner_disp(u, d, inner_radius, inner_band, d_in=None, wn=None, wgt=0.0, band_map=None):
    """Spostamento dentro il soggetto, u >= 0 px dal bordo nuovo. Senza lato pelle: rigido per inner_band px,
    poi svanisce su inner_radius. Con lato pelle (d_in = suo spostamento, wn = sua distanza dal bordo nuovo):
    la luce fra bordo e lato pelle si comprime linearmente, gli ultimi inner_band px verso la pelle (la cresta)
    restano rigidi e non si assottigliano (oppure, con band_map, come dice _light_map), poi d_in svanisce su
    inner_radius. wgt sfuma fra i due modi (la media di due mappe monotone resta monotona)."""
    base = d * _inner_kernel(u, inner_radius, inner_band)
    if d_in is None or wgt <= 0:
        return base
    if band_map is not None:
        band = np.interp(u, *band_map)
    else:
        b = min(inner_band, 0.5 * wn)
        band = d + (d_in - d) * np.clip(u / (wn - b), 0, 1)
    fade = d_in * np.clip(1 - np.maximum(u - wn, 0) / inner_radius, 0, 1)
    return wgt * np.where(u <= wn, band, fade) + (1 - wgt) * base


def _row_radius(protect, y, tt, s, inner_radius, inner_band):
    """Con --protect: la compressione dentro il soggetto si spegne 1 px prima del primo pixel protetto della riga
    (es. il viso sopra la mascella), cosi' quei pixel non si muovono mai."""
    if protect is None:
        return inner_radius
    xs = np.nonzero(protect[y])[0]
    u = s * (xs - tt)
    u = u[u >= 0]
    if not u.size:
        return inner_radius
    return float(max(min(inner_radius, u.min() - inner_band - 1.0), 0.5))


def _inner_args(plan, k):
    if "d_in" not in plan or plan["inner_w"][k] <= 0:
        return {}
    return {"d_in": plan["d_in"][k], "wn": plan["inner_wn"][k], "wgt": plan["inner_w"][k],
            "band_map": plan.get("inner_map", {}).get(int(k))}


def _check_monotone(D, plan, side):
    # dentro il soggetto la mappa all'indietro x -> x - D deve restare crescente, o la luce si ripiega su se stessa
    s = _inward(side)
    x = np.arange(D.shape[1], dtype=float)
    for k, y in enumerate(plan["ys"]):
        inside = s * (x - (plan["edge"][k] + plan["d"][k])) >= 0
        r = (x - D[int(y)])[inside]
        if np.any(np.diff(r) <= 0):
            raise ValueError(f"lato {side}, riga {int(y)}: la luce si ripiega, --inner-target troppo lontano dal bordo")


def displacement_carry(L, plan, side, inner_radius=70.0, outer_pad=40.0, carry_band=6.0, inner_band=0.0,
                       split_sigma=5.0, ramp=5, sky_lum=120.0, protect=None):
    """Modo carry. Ritorna (Dc, S, W): Dc spostamento (dentro: compressione nella pelle; fuori: rigido), S = 1 dove
    la trama e' quella spostata (lato del soggetto rispetto alla cucitura), W = peso delle sfumature spostate
    (1 -> 0 su +-ramp px intorno alla cucitura). Oltre la cucitura l'immagine resta quella originale.
    La cucitura per riga (programmazione dinamica) passa dove trama e sfumature spostate somigliano alle
    originali, e sempre oltre il bordo vecchio: il vecchio contorno non puo' restare come riga."""
    s = _inward(side)
    h, w = L.shape
    ys, d, edge = plan["ys"], plan["d"], plan["edge"]
    tt = edge + d
    x = np.arange(w, dtype=float)
    Dc, S, W = np.zeros((h, w)), np.zeros((h, w)), np.zeros((h, w))
    low = gaussian_filter(L, split_sigma)
    H = L - low
    rows = [k for k in range(len(ys)) if abs(d[k]) >= 0.05]
    if not rows:
        return Dc, S, W
    # finestra della cucitura: da carry_band oltre il bordo nuovo a carry_band + outer_pad
    near = tt[rows] - s * carry_band
    lo = np.floor(near - outer_pad if s > 0 else near).astype(int)
    span = int(np.ceil(outer_pad)) + 1
    INF = 1e9
    cost = np.full((len(rows), span), INF)
    for i, k in enumerate(rows):
        y = int(ys[k])
        xs = lo[i] + np.arange(span)
        ok = (xs >= ramp + 2) & (xs < w - ramp - 2) & (s * (xs - edge[k]) <= -(3 + ramp))
        hs = np.interp(xs - d[k], x, H[y]); hs_m = np.interp(xs - 1 - d[k], x, H[y])
        c = np.abs(H[y, np.clip(xs, 0, w - 1)] - hs) + np.abs(H[y, np.clip(xs - 1, 0, w - 1)] - hs_m)
        # sfumature: la dissolvenza copre +-ramp px, li' spostata e originale devono coincidere
        lw = np.abs(low[y] - np.interp(x - d[k], x, low[y]))
        cl = np.convolve(lw, np.ones(2 * ramp + 1), "same")
        c = c + 0.5 * cl[np.clip(xs, 0, w - 1)]
        # il tratto di sorgente che viene spostato non deve contenere cielo: un contorno chiaro/scuro diagonale
        # (la spalla contro il cielo) spostato in orizzontale farebbe un gradino dove incontra l'originale
        src_far = xs - d[k]
        ex = int(round(edge[k]))
        cs = np.maximum.accumulate(L[y, ex::-1]) if s > 0 else np.maximum.accumulate(L[y, ex:])
        reach = np.clip(np.abs(src_far - ex).astype(int), 0, len(cs) - 1)
        c = c + np.where(cs[reach] > sky_lum, 1e5, 0.0)
        cost[i, ok] = c[ok]
    acc = cost.copy()
    back = np.zeros_like(cost, dtype=int)
    for i in range(1, len(rows)):
        off = lo[i] - lo[i - 1]
        for j in range(span):
            best, arg = INF, 0
            for dj in range(-2, 3):  # la cucitura si sposta di al piu' 2 px fra righe vicine
                jp = j + off + dj
                if 0 <= jp < span and acc[i - 1, jp] < best:
                    best, arg = acc[i - 1, jp], jp
            acc[i, j] = cost[i, j] + best
            back[i, j] = arg
    if not np.isfinite(acc[-1]).any() or acc[-1].min() >= INF:
        raise ValueError("nessuna cucitura possibile: allarga --outer-pad")
    seam = np.zeros(len(rows), int)
    seam[-1] = int(np.argmin(acc[-1]))
    for i in range(len(rows) - 1, 0, -1):
        seam[i - 1] = back[i, seam[i]]
    for i, k in enumerate(rows):
        y = int(ys[k])
        u = s * (x - tt[k])  # >0 dentro il soggetto
        xs = lo[i] + seam[i]
        v = s * (x - xs)     # >=0 dal lato del soggetto rispetto alla cucitura
        ir = _row_radius(protect, y, tt[k], s, inner_radius, inner_band)
        Dc[y] = np.where(u >= 0, _inner_disp(u, d[k], ir, inner_band, **_inner_args(plan, k)),
                         d[k] * np.where(v >= -ramp, 1.0, 0.0))
        # trama: dissolvenza corta (+-2 px) invece del taglio netto, che lungo la cucitura lascerebbe un filo
        th = np.clip((v + 2) / 4, 0, 1)
        S[y] = np.where(u >= 0, 1.0, th * th * (3 - 2 * th)) * (np.abs(Dc[y]) > 1e-6)
        t = np.clip((v + ramp) / (2 * ramp), 0, 1)
        W[y] = np.where(u >= 0, 1.0, t * t * (3 - 2 * t)) * (np.abs(Dc[y]) > 1e-6)
    return Dc, S, W


def displacement(L, plan, side, inner_radius=70.0, outer_pad=25.0, sky_lum=120.0, sky_margin=4.0, inner_band=0.0,
                 protect=None):
    """Campo D (spostamento orizzontale, mappa all'indietro: out(x) = src(x - D))."""
    s = _inward(side)
    h, w = L.shape
    ys, d, edge = plan["ys"], plan["d"], plan["edge"]
    tt = edge + d
    # quanto puo' allungarsi fuori: |d| + pad, ma mai fino al cielo (pixel chiari dietro il bordo)
    Ls = np.abs(d) + outer_pad
    for k, y in enumerate(ys):
        if abs(d[k]) < 0.05:
            continue
        xe = int(np.floor(edge[k] - s * 2))
        lo, hi = (max(xe - 60, 0), xe) if s > 0 else (xe, min(xe + 60, w - 1))
        seg = L[int(y), lo:hi + 1]
        bright = np.nonzero(seg > sky_lum)[0]
        if bright.size:
            sky_x = lo + (bright.max() if s > 0 else bright.min())
            room = abs(tt[k] - sky_x) - sky_margin
            Ls[k] = min(Ls[k], max(abs(d[k]) + 2.0, room))
    D = np.zeros((h, w))
    x = np.arange(w, dtype=float)
    for k, y in enumerate(ys):
        if abs(d[k]) < 0.05:
            continue
        u = s * (x - tt[k])  # >0 dentro il soggetto
        ir = _row_radius(protect, int(y), tt[k], s, inner_radius, inner_band)
        D[int(y)] = np.where(u >= 0, _inner_disp(u, d[k], ir, inner_band, **_inner_args(plan, k)),
                             d[k] * np.clip(1 + u / Ls[k], 0, 1))
    return D


def _remap(img, D, moved):
    h, w = D.shape
    yy, xx = np.mgrid[0:h, 0:w].astype(float)
    out = img.copy()
    coords = [yy[moved], xx[moved] - D[moved]]
    for ch in range(img.shape[2]):
        out[..., ch][moved] = map_coordinates(img[..., ch], coords, order=3, mode="nearest")
    return out


def warp_carry(src, Dc, S, W, split_sigma=5.0):
    """Trama: spostata dove S, originale altrove (taglio netto sulla cucitura). Sfumature: dissolvenza W."""
    moved = (S > 0) | (W > 0)
    low = np.stack([gaussian_filter(src[..., c], split_sigma) for c in range(src.shape[2])], -1)
    high = src - low
    lo_m, hi_m = _remap(low, Dc, moved), _remap(high, Dc, moved)
    out = src.copy()
    o = W[..., None] * lo_m + (1 - W[..., None]) * low + S[..., None] * hi_m + (1 - S[..., None]) * high
    out[moved] = o[moved]
    return out


def warp(src, D, grain="auto", grain_max_lum=40.0, grain_cap=2.0, seed=1132):
    h, w = D.shape
    yy, xx = np.mgrid[0:h, 0:w].astype(float)
    moved = np.abs(D) > 1e-3
    out = src.copy()
    coords = [yy[moved], xx[moved] - D[moved]]
    for ch in range(src.shape[2]):
        out[..., ch][moved] = map_coordinates(src[..., ch], coords, order=3, mode="nearest")
    if grain == "0" or grain == 0:
        return out, 0, None
    # stirato = la mappa all'indietro avanza meno di 1 px per px d'uscita
    stretched = moved & ((1 - np.gradient(D, axis=1)) < 0.98)
    if not stretched.any():
        return out, 0, None
    Ls, Lo = lum(src), lum(out)
    var_s = gaussian_filter((Ls - gaussian_filter(Ls, 1.0)) ** 2, 3)
    var_o = gaussian_filter((Lo - gaussian_filter(Lo, 1.0)) ** 2, 3)
    var_sw = np.zeros_like(var_s)
    var_sw[moved] = map_coordinates(var_s, coords, order=1, mode="nearest")
    need = np.sqrt(np.clip(var_sw - var_o, 0, None))
    zone = stretched & (Lo < grain_max_lum)
    kept = float(np.sqrt(var_o[zone].mean() / max(var_sw[zone].mean(), 1e-9))) if zone.any() else 1.0
    # sotto il 15% di grana persa il rumore aggiunto fa piu' danno (puntini chiari, «linee sottili») del calo
    if grain == "auto" and kept >= 0.85:
        return out, 0, kept
    if grain != "auto":
        need = np.full_like(need, float(grain))
    amp = np.clip(need, 0, grain_cap) * stretched * (Lo < grain_max_lum)
    rng = np.random.default_rng(seed)
    n = gaussian_filter(rng.normal(0, 1, (h, w)), 0.8)
    n /= n.std()
    out = out + (n * amp)[..., None]
    return out, int((amp > 0).sum()), kept


def liquify(src, strokes, inner_radius=70.0, outer_pad=25.0, max_shift=None, grain="auto", window=8,
            outer_mode="stretch", carry_band=6.0, inner_band=0.0, split_sigma=5.0, inner_blend=6, inner_compress="crest",
            protect=None, whole_px=False):
    """strokes: [(side, current Nx2, target Nx2[, inner_target Nx2 o None])]. Ritorna (immagine float, report)."""
    L = lum(src)
    D = np.zeros(L.shape)
    Sm, Wm = np.zeros(L.shape), np.zeros(L.shape)
    plans = []
    carry = outer_mode == "carry"
    for stroke in strokes:
        side, cur, tgt = stroke[:3]
        inner_tgt = stroke[3] if len(stroke) > 3 else None
        plan = plan_stroke(L, side, cur, tgt, max_shift, window, fill_gaps=carry, inner_target=inner_tgt,
                           inner_blend=inner_blend, inner_compress=inner_compress)
        if whole_px:
            # spostamento intero per riga: la trama portata dal bordo si copia, non si ricampiona (mezzo pixel
            # di bicubica attenua la grana in orizzontale e la direzione della grana sale)
            plan["d"] = np.round(plan["d"])
        if carry:
            Dk, Sk, Wk = displacement_carry(L, plan, side, inner_radius, outer_pad, carry_band, inner_band, split_sigma,
                                            protect=protect)
            Sm += Sk
            Wm += Wk
        else:
            Dk = displacement(L, plan, side, inner_radius, outer_pad, inner_band=inner_band, protect=protect)
        if "d_in" in plan:
            _check_monotone(Dk, plan, side)
        if np.any((np.abs(D) > 1e-3) & (np.abs(Dk) > 1e-3)):
            raise ValueError("due tratti si sovrappongono: riduci --inner-radius")
        D += Dk
        plans.append((side, plan))
    if carry:
        out, grain_px, kept = warp_carry(src, D, Sm, Wm, split_sigma), 0, None
        D = D * Wm  # per il report: lo spostamento che si vede davvero
    else:
        out, grain_px, kept = warp(src, D, grain)
    if protect is not None:
        out[protect] = src[protect]  # i pixel protetti restano quelli d'origine, per costruzione
    out = np.clip(np.round(out), 0, 255)
    Lo = lum(out)
    report = {"grain_px": grain_px, "grain_kept": None if kept is None else round(kept, 3),
              "max_row_step_of_shift": round(float(np.abs(np.diff(D, axis=0)).max()), 2), "sides": []}
    for side, p in plans:
        # verifica: bordo cercato a +-5 px dal target, abbastanza per vedere un errore oltre i 3 px
        got = measure_edge(Lo, p["ys"], p["target"], side, min(window, 5), sky=carry)
        _, got_c = _despike(got)
        spikes = [int(y) for y, g, c in zip(p["ys"], got, got_c) if np.isfinite(g) and np.isnan(c)]
        ok = np.isfinite(got_c)
        steps_c = np.abs(np.diff(got_c))  # solo fra righe vicine entrambe misurate
        steps_c = steps_c[np.isfinite(steps_c)]
        steps = np.abs(np.diff(got[~np.isnan(got)]))
        extra = {}
        if "d_in" in p:
            on = p["inner_w"] > 0
            got_in = measure_light_inner(Lo, p["ys"], np.where(np.isfinite(got_c), got_c, p["edge"] + p["d"]), side)
            want = p["inner"] + p["d_in"] * p["inner_w"]
            err = np.abs(got_in - want)[on & np.isfinite(got_in)]
            extra = {"inner_rows": [int(p["ys"][on][0]), int(p["ys"][on][-1])],
                     "max_err_inner": round(float(err.max()), 2) if err.size else None,
                     "inner_table": [{"y": int(y), "inner": round(float(i), 1), "inner_target": round(float(t), 1),
                                      "d_in": round(float(di), 1), "w": round(float(ww), 2), "got": round(float(g), 1)}
                                     for y, i, t, di, ww, g in zip(p["ys"], p["inner"], p["inner_target"], p["d_in"],
                                                                   p["inner_w"], got_in) if ww > 0]}
        report["sides"].append({
            "side": side,
            **extra,
            "rows": [int(p["ys"][0]), int(p["ys"][-1])],
            "max_shift": round(float(np.abs(p["d"]).max()), 2),
            "max_err_vs_target": round(float(np.nanmax(np.abs(got - p["target"]))), 2),
            "max_row_step": round(float(steps.max()), 2) if steps.size else None,
            "max_row_step_before": round(float(np.nanmax(np.abs(np.diff(p["raw"])))), 2),
            "spike_rows": spikes,  # righe misurate fuori di >3 px dalle 7 vicine: un pelo, non il contorno
            "max_err_vs_target_despiked": round(float(np.max(np.abs(got_c[ok] - p["target"][ok]))), 2),
            "max_row_step_despiked": round(float(steps_c.max()), 2) if steps_c.size else None,
            "table": [{"y": int(y), "current": round(float(r), 1), "target": round(float(t), 1),
                       "shift": round(float(dd), 1), "got": round(float(g), 1)}
                      for y, r, t, dd, g in zip(p["ys"], p["raw"], p["target"], p["d"], got)],
        })
    return out, report


def add_parser(sub):
    p = sub.add_parser("liquify", help="fluidifica un bordo dal contorno attuale al target (warp puro)",
                       description=__doc__.split("\n\n")[0])
    p.add_argument("image")
    p.add_argument("--side", action="append", required=True, choices=["left", "right"],
                   help="lato del soggetto di cui e' il bordo (left = soggetto a destra del bordo). Ripetibile")
    p.add_argument("--current", action="append", required=True,
                   help="contorno attuale, guida: 'x,y x,y ...' o file JSON [[x,y],...]. Uno per --side")
    p.add_argument("--target", action="append", required=True, help="contorno voluto, stesso formato")
    p.add_argument("--inner-radius", type=float, default=70.0, help="px dentro il soggetto su cui svanisce (70)")
    p.add_argument("--outer-pad", type=float, default=25.0, help="px oltre lo spostamento su cui svanisce fuori (25)")
    p.add_argument("--max-shift", type=float, help="tetto allo spostamento per riga, px")
    p.add_argument("--window", type=int, default=8, help="px intorno alla guida in cui cercare il bordo vero (8)")
    p.add_argument("--outer-mode", choices=["stretch", "carry"], default="stretch",
                   help="stretch: lo sfondo accanto al bordo si stira; carry: viaggia col bordo, trama mai stirata")
    p.add_argument("--carry-band", type=float, default=6.0, help="carry: px fuori dal bordo spostati rigidi (6)")
    p.add_argument("--inner-band", type=float, default=0.0,
                   help="px dentro il bordo spostati rigidi (luce di bordo intatta), poi --inner-radius (0)")
    p.add_argument("--inner-target", action="append", default=[], metavar="SIDE:POINTS",
                   help="dove deve cadere il lato pelle della luce di bordo, es. left:inner.json: la luce fra bordo "
                        "e lato pelle si comprime, gli ultimi --inner-band px (la cresta) restano rigidi. Ripetibile")
    p.add_argument("--inner-blend", type=int, default=6,
                   help="righe su cui, ai capi di --inner-target, si torna al modo senza lato pelle (6)")
    p.add_argument("--inner-compress", choices=["crest", "light"], default="crest",
                   help="con --inner-target: crest = compressione lineare, cresta di --inner-band px rigida; "
                        "light = ogni tratto della luce cede spazio quanto e' scuro (il chiaro resta rigido)")
    p.add_argument("--split-sigma", type=float, default=5.0, help="carry: sigma fra sfumature e trama (5)")
    p.add_argument("--grain", default="auto", help="grana sullo sfondo stirato: auto (misurata), 0, o ampiezza")
    p.add_argument("--protect", help="maschera PNG (bianco = mai spostato, es. il viso sopra la mascella): la "
                        "compressione dentro il soggetto si spegne 1 px prima")
    p.add_argument("--whole-px", action="store_true",
                   help="spostamento arrotondato al pixel per riga: la trama portata non viene ricampionata")
    p.add_argument("--report", help="JSON con il contorno per riga: attuale, target, spostamento, ottenuto")
    p.add_argument("--out", required=True)
    p.set_defaults(func=run)


def run(a):
    if not (len(a.side) == len(a.current) == len(a.target)):
        raise SystemExit("servono tanti --current e --target quanti --side")
    inner = {}
    for spec in a.inner_target:
        side, _, pts = spec.partition(":")
        if side not in a.side or not pts:
            raise SystemExit(f"--inner-target vuole SIDE:POINTS con SIDE fra i --side dati, non {spec!r}")
        inner[side] = parse_points(pts)
    strokes = [(s, parse_points(c), parse_points(t), inner.get(s)) for s, c, t in zip(a.side, a.current, a.target)]
    src = load_rgb(a.image)
    protect = None
    if a.protect:
        from PIL import Image
        protect = np.asarray(Image.open(a.protect).convert("L")) > 127
    out, rep = liquify(src, strokes, a.inner_radius, a.outer_pad, a.max_shift, a.grain, a.window,
                       a.outer_mode, a.carry_band, a.inner_band, a.split_sigma, a.inner_blend, a.inner_compress, protect, a.whole_px)
    save_rgb(out, a.out)
    if a.report:
        json.dump(rep, open(a.report, "w"), indent=1)
    summary = {"out": a.out, "grain_px": rep["grain_px"], "grain_kept": rep["grain_kept"],
               "max_row_step_of_shift": rep["max_row_step_of_shift"],
               "sides": [{k: v for k, v in s.items() if k not in ("table", "inner_table")} for s in rep["sides"]]}
    print(json.dumps(summary))
    return 0
