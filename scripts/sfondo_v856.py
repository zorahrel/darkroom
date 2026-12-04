"""Sfondo nuovo per la foto profilo (v856 e sorelle): solo dove non c'è Attilio, 0 crediti.

  tmp-lab/venv-seg/bin/python scripts/sfondo_v856.py maschera IMG       confidenza persona (MediaPipe) -> tmp-lab/sfondo/
  python3 scripts/sfondo_v856.py varianti IMG                          A «chiazze lisciate», B «sfumatura centrata»
  python3 scripts/sfondo_v856.py campiona IMG REF TAG [--simmetrico] [--contorno]
  python3 scripts/sfondo_v856.py lineare IMG TAG REF1 [REF2] [--inclinazione=0.5]
                                                                       gradiente lineare verticale da studio
  python3 scripts/sfondo_v856.py profilo IMG...                        fondo ai lati: alto/occhi/spalle/basso
                                                                       fondo con la luce del fondo di REF
  python3 scripts/sfondo_v856.py confronto IMG1..IMGn LAB1..LABn OUT TITOLO PIEDE
  python3 scripts/sfondo_v856.py scheda IMG A B OUT                    IMG | A | B, intera e un angolo a contrasto alto

Perché così: Attilio ha approvato «liscio le chiazze e aggiungo una grana fine uniforme, solo dove non ci sei
tu». Il fondo di v849 è un azzurro con chiazze a bassa frequenza (il «smarmellato» dei generatori); lo si
sostituisce con un fondo liscio e una grana come quella della pelle in ombra.

I ricci: MediaPipe lavora a 256 px e non vede i singoli capelli, quindi dà solo una mappa di massima
(sicuramente persona / sicuramente fondo / fascia incerta). Nella fascia la quota di fondo di ogni pixel si
stima dal colore: il pixel sta sulla retta fra il colore locale dei capelli F e quello del fondo B, e la sua
posizione su quella retta è la trasparenza. Il fondo nuovo entra con la stessa quota
(out = I + w·(B_nuovo − B_vecchio)), così fra i ricci passa come passava il vecchio, senza aloni.
Dove w = 0 i byte restano quelli di partenza.
"""
import os, sys, json
import numpy as np, cv2

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORK = os.path.join(ROOT, "tmp-lab", "sfondo")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

def name(p): return os.path.splitext(os.path.basename(p))[0]

# ---------- maschera (venv-seg) ----------

def maschera(img_path):
    """Confidenza «persona» = 1 − confidenza della classe fondo, media di due passate (foto intera e ritaglio
    attorno alla testa, come segmenta_persona.segment), salvata a 16 bit."""
    import mediapipe as mp
    from mediapipe.tasks import python as mpt
    from mediapipe.tasks.python import vision
    import segmenta_persona as sp
    sp.segmenter()  # scarica il modello se manca
    seg = vision.ImageSegmenter.create_from_options(vision.ImageSegmenterOptions(
        base_options=mpt.BaseOptions(model_asset_path=sp.MODEL), output_confidence_masks=True, output_category_mask=True))
    img = cv2.imread(img_path); H, W = img.shape[:2]
    def person(bgr):
        r = seg.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB))))
        return 1.0 - r.confidence_masks[0].numpy_view().reshape(bgr.shape[:2]).astype(np.float32)
    full = person(img)
    ys, xs = np.nonzero(full > 0.5)
    y0, y1, x0, x1 = 0, H, max(xs.min() - 60, 0), min(xs.max() + 60, W)
    out = full.copy()
    out[y0:y1, x0:x1] = np.maximum(full[y0:y1, x0:x1], person(np.ascontiguousarray(img[y0:y1, x0:x1])))
    os.makedirs(WORK, exist_ok=True)
    cv2.imwrite(os.path.join(WORK, f"persona-{name(img_path)}.png"), (out * 65535).round().astype(np.uint16))
    print(os.path.join(WORK, f"persona-{name(img_path)}.png"))

# ---------- varianti ----------

def lab(bgr):   # float: L 0-100, a/b in ±127
    return cv2.cvtColor(bgr.astype(np.float32) / 255, cv2.COLOR_BGR2LAB)

def bgr(L):
    return cv2.cvtColor(L.astype(np.float32), cv2.COLOR_LAB2BGR) * 255

def nconv(img, m, sigma):
    """Convoluzione normalizzata: media gaussiana dei soli pixel con m > 0, estesa nei buchi."""
    m = m.astype(np.float32)
    num = cv2.GaussianBlur(img * (m[..., None] if img.ndim == 3 else m), (0, 0), sigma)
    den = cv2.GaussianBlur(m, (0, 0), sigma)
    den = np.maximum(den, 1e-6)
    return num / (den[..., None] if img.ndim == 3 else den)

def fill(img, m, sigmas=(4, 12, 40, 120, 300)):
    """Media locale dei pixel validi, dalla scala più fine che ne trova abbastanza: vale anche nei buchi grandi."""
    m = m.astype(np.float32); out = np.zeros_like(img); got = np.zeros(m.shape, np.float32)
    for s in sigmas:
        den = cv2.GaussianBlur(m, (0, 0), s)
        val = nconv(img, m, s)
        take = (den > 0.15) & (got == 0)
        out[take] = val[take]; got[take] = 1
    rest = got == 0
    out[rest] = nconv(img, m, sigmas[-1])[rest]
    return out

def trimap(img_path):
    p = cv2.imread(os.path.join(WORK, f"persona-{name(img_path)}.png"), cv2.IMREAD_UNCHANGED).astype(np.float32) / 65535
    # margini tarati su 1254 px; su un'immagine più piccola (l'avatar IG di kkasnoreal è 150 px) scalano con lei,
    # altrimenti 41 px di margine si mangiano tutto il fondo chiaro dietro le spalle
    k = lambda n: max(3, int(round(n * min(1.0, max(p.shape) / 1254))) | 1)
    core = cv2.erode((p > 0.5).astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k(31), k(31)))) > 0
    near = cv2.dilate((p > 0.15).astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k(41), k(41)))) > 0
    return core, ~near   # sicuramente persona, sicuramente fondo

def background_share(I, core, sure_bg, grow_from=None):
    """w = quota di fondo per pixel: 0 sulla persona sicura, 1 sul fondo sicuro; nella fascia, quanto il pixel
    somiglia al fondo vecchio lì (estrapolato dal fondo sicuro): un keying per differenza contro un fondo
    noto. Ricci in controluce (azzurri più chiari e saturi) e capelli scuri se ne staccano di 8+ ΔE e restano;
    il fondo con la sua grana (~1-3 ΔE dal liscio) passa. La proiezione sulla retta capelli→fondo falliva qui:
    il controluce rende i capelli dello stesso azzurro del fondo e w restava 0, cioè un alone di fondo vecchio."""
    B = fill(I, sure_bg, (6, 15, 40, 120, 300))
    band = ~core & ~sure_bg
    # Il fondo vecchio si schiarisce stringendo la sagoma (il bagliore di v841 la abbraccia): la stima dal fondo
    # sicuro resta indietro e accanto a mandibola e collo il fondo vecchio restava, come un alone ciano. Il fondo
    # noto cresce allora verso la sagoma a piccoli passi, solo su pixel lisci come il fondo (deviazione di L in
    # 7x7 sotto 0,8: il fondo sta a 0,4-0,5, i ricci e i loro fili in controluce molto sopra) e vicini alla stima
    # aggiornata; così segue il gradiente del bagliore senza mangiare il controluce dei capelli.
    L = I[..., 0]; mu = cv2.blur(L, (7, 7))
    smooth = np.sqrt(np.maximum(cv2.blur(L * L, (7, 7)) - mu * mu, 0)) < 0.8
    # Solo da grow_from in giù (mandibola, collo, spalle: lì il bordo è liscio e c'era l'alone); sopra, fra i
    # ricci, la crescita si mangiava i fili più sottili. grow_from=None: keying di prima, senza crescita.
    valid = sure_bg.copy()
    if grow_from is not None: smooth[:grow_from] = False
    for _ in range(12 if grow_from is not None else 0):
        dE = np.sqrt(((I - B) ** 2).sum(-1))
        grow = band & smooth & ~valid & (dE < 4.0)
        if grow.sum() < 50: break
        valid |= grow
        den = cv2.GaussianBlur(valid.astype(np.float32), (0, 0), 5); near = den > 0.15
        B[near] = nconv(I, valid, 5)[near]   # solo la scala fine: lontano dalla sagoma la stima non cambia
    dE = np.sqrt(((I - B) ** 2).sum(-1))
    w = np.clip(1 - (dE - 2.5) / 6.0, 0, 1)
    out = np.zeros(I.shape[:2], np.float32); out[sure_bg] = 1; out[band] = w[band]
    out[core] = 0
    if grow_from is not None:
        # Sotto i capelli il fondo vecchio accanto alla sagoma può essere più scuro della stima (ombra della
        # mandibola, dentro il cerchietto destro): stessa tinta, 7-8 punti di L in meno. Lì, solo per i pixel più
        # scuri della stima, la luminosità pesa un terzo. Il controluce ciano su collo e spalle è più chiaro del
        # fondo e resta col keying pieno; la persona sicura non si tocca (una prova che la toccava cambiava la pelle
        # del collo in controluce).
        dE2 = np.sqrt(((I[..., 0] - B[..., 0]) / 3) ** 2 + ((I[..., 1:] - B[..., 1:]) ** 2).sum(-1))
        w2 = np.clip(1 - (dE2 - 2.5) / 6.0, 0, 1)
        b2 = band & (I[..., 0] <= B[..., 0] + 3); b2[:grow_from] = False
        out[b2] = np.maximum(out[b2], w2[b2])
    return out, B

def grain_std(I):
    """Ampiezza della grana: deviazione dell'alta frequenza (I − sfocata 1,5 px) sulla pelle in ombra del collo."""
    L = lab(I)[..., 0]; hp = L - cv2.GaussianBlur(L, (0, 0), 1.5)
    return float(np.std(hp[930:990, 560:700]))

def grain(shape, target, seed):
    """Grana fine: rumore gaussiano appena ammorbidito, tarato perché la sua alta frequenza abbia la deviazione
    della pelle; un terzo dell'ampiezza anche sul colore, come una pellicola, non come un rumore digitale."""
    rng = np.random.default_rng(seed)
    n = cv2.GaussianBlur(rng.standard_normal(shape[:2]).astype(np.float32), (0, 0), 0.6)
    hp = n - cv2.GaussianBlur(n, (0, 0), 1.5); n *= target / hp.std()
    c = [cv2.GaussianBlur(rng.standard_normal(shape[:2]).astype(np.float32), (0, 0), 0.9) for _ in range(2)]
    return np.dstack([n, c[0] * target * 0.33, c[1] * target * 0.33])

def landmarks_centre():
    """Centro della sfumatura: a metà fra mento e attaccatura (fronte), in x al centro del viso (landmark di v849)."""
    import tavole_differenza as td, misura_proporzioni as mp
    C = __import__("pickle").load(open(td.cache_path("v849.png"), "rb"))
    A, fr = C["gen"]["A"], C["gen"]["fr"]
    P = td.iod_to_img(A, fr)
    chin = P[mp.CHIN]; brow = P[mp.BROW_L["up"] + mp.BROW_R["up"]].mean(0)
    forehead_y = brow[1] - 0.55 * fr[2]   # attaccatura dei capelli ~0,55 IOD sopra le sopracciglia
    return np.array([float(P[[35, 39, 89, 93]][:, 0].mean()), (chin[1] + forehead_y) / 2])

def varianti(img_path):
    I8 = cv2.imread(img_path); I = lab(I8)
    core, sure_bg = trimap(img_path)
    w, Bloc = background_share(I, core, sure_bg)
    H, W = w.shape
    # residuo del fondo vecchio (chiazze fini e rumore): sparisce del tutto lontano dalla persona, resta nella fascia
    dist = cv2.distanceTransform((sure_bg).astype(np.uint8), cv2.DIST_L2, 5)
    s = np.clip(dist / 30, 0, 1)
    g = grain(I.shape, grain_std(I8), 849)
    info = dict(grana_std=round(grain_std(I8), 3))
    # A: l'andamento del fondo di oggi, senza chiazze (scala > 45 px)
    smooth = fill(I, sure_bg, (45, 120, 300))
    # B: radiale centrata, profilo e colore presi dal fondo di oggi
    c = landmarks_centre(); yy, xx = np.mgrid[:H, :W].astype(np.float32)
    r = np.hypot(xx - c[0], yy - c[1])
    Ls, rs = smooth[..., 0][sure_bg], r[sure_bg]
    Lmax = float(np.percentile(Ls, 99.5)); Lmin = float(np.percentile(smooth[..., 0][sure_bg & ((yy < 160) & ((xx < 160) | (xx > W - 160)))], 10))
    best = None
    for R in np.arange(300, 1200, 20):
        for pw in (1.5, 2.0, 2.5, 3.0):
            pred = Lmin + (Lmax - Lmin) * np.exp(-(rs / R) ** pw)
            e = float(np.mean((pred - Ls) ** 2))
            if best is None or e < best[0]: best = (e, R, pw)
    _, R, pw = best
    # angoli in alto più scuri di oggi: si stringe il bagliore finché i due angoli in alto non scendono sotto
    # la luminosità che hanno su v849 (centro mai più chiaro del punto più chiaro di oggi)
    corners = [(60, 60), (W - 60, 60)]
    Lc_old = min(float(smooth[y, x, 0]) for x, y in corners)
    while True:
        prof = np.exp(-(r / R) ** pw)
        Lb = Lmin * 0.85 + (Lmax - Lmin * 0.85) * prof
        if max(float(Lb[y, x]) for x, y in corners) <= Lc_old - 1.0 or R < 300: break
        R -= 10
    # colore: croma come funzione della luminosità (retta sul fondo di oggi), tinta HSV ~200° come il feed
    C = np.hypot(smooth[..., 1], smooth[..., 2])[sure_bg]
    k, q = np.polyfit(Ls, C, 1)
    hue_lab = target_lab_hue(200.0, float(np.median(Ls)), float(np.median(C)))
    Cb = np.clip(k * Lb + q, 0, None)
    newB = np.dstack([Lb, Cb * np.cos(hue_lab), Cb * np.sin(hue_lab)]).astype(np.float32)
    info.update(centro=[round(float(v)) for v in c], R=float(R), esponente=pw, L_max=round(Lmax, 2), L_angoli=round(Lmin, 2),
                tinta_lab_B=round(float(np.degrees(hue_lab)), 1))
    outs = {}
    for tag, Bn in (("A", smooth), ("B", newB)):
        Bn = Bn + g
        out = I + w[..., None] * (Bn - Bloc) - (w * s)[..., None] * (I - Bloc)
        o8 = np.clip(np.round(bgr(out)), 0, 255).astype(np.uint8)
        o8[w == 0] = I8[w == 0]
        p = os.path.join(WORK, f"{name(img_path)}-sfondo-{tag}.png"); cv2.imwrite(p, o8); outs[tag] = p
        d = np.abs(o8.astype(int) - I8.astype(int)).max(2)
        info[tag] = dict(file=p, diff_fuori_fondo_max=int(d[w == 0].max()), px_cambiati=int((d > 0).sum()),
                         px_persona_sicura_cambiati=int((d[core] > 0).sum()), **hue_stats(o8, sure_bg))
    info["v_partenza"] = hue_stats(I8, sure_bg)
    np.save(os.path.join(WORK, f"w-{name(img_path)}.npy"), w)
    print(json.dumps(info))

def target_lab_hue(hsv_deg, L, C):
    """Angolo in Lab (a, b) del colore con tinta HSV hsv_deg, alla luminosità e croma tipiche del fondo."""
    best = None
    for t in np.linspace(-np.pi, np.pi, 721):
        px = bgr(np.array([[[L, C * np.cos(t), C * np.sin(t)]]], np.float32))
        h = cv2.cvtColor(np.clip(px, 0, 255).astype(np.uint8), cv2.COLOR_BGR2HSV_FULL)[0, 0, 0].astype(float) * 360 / 256
        e = abs((h - hsv_deg + 180) % 360 - 180)
        if best is None or e < best[0]: best = (e, t)
    return best[1]

def hue_stats(o8, m):
    hsv = cv2.cvtColor(o8, cv2.COLOR_BGR2HSV_FULL).astype(np.float32)
    h = hsv[..., 0][m] * 360 / 256; v = hsv[..., 2][m]
    ang = np.angle(np.mean(np.exp(1j * np.radians(h))))
    L = lab(o8)[..., 0][m]
    return dict(tinta_hsv=round(float(np.degrees(ang)) % 360, 1), L_p1=round(float(np.percentile(L, 1)), 1),
                L_p99=round(float(np.percentile(L, 99)), 1))

# ---------- fondo campionato da un'altra immagine (C «come la G», D «come v773») ----------

def anchors(img_path):
    """Due quote della sagoma per allineare le luci in verticale: cima della testa e linea delle spalle
    (sotto la riga più stretta, il collo, la prima in cui la persona occupa più del 60% della larghezza;
    i ricci da soli arrivano al 55%)."""
    p = cv2.imread(os.path.join(WORK, f"persona-{name(img_path)}.png"), cv2.IMREAD_UNCHANGED) > 32767
    rows = p.sum(1) / p.shape[1]; H = p.shape[0]
    top = int(np.flatnonzero(rows > 0.005)[0])
    a, b = top + int(0.15 * H), int(0.9 * H); neck = a + int(np.argmin(rows[a:b]))
    wide = neck + np.flatnonzero(rows[neck:] > 0.6)
    return top, int(wide[0]) if len(wide) else H - 1, H

def ref_field(ref_path, shape, symmetric=True, target_path=None, ny=64, nd=32):
    """La luce di fondo della reference come funzione di (altezza, distanza dal centro), in coordinate
    normalizzate: mediana Lab per riga e per fascia di distanza, sui soli pixel di fondo sicuro, i due lati
    insieme (ritratto frontale; la G ha la luce da sinistra e la giacca copre l'angolo in basso a destra).
    Dietro la persona ogni riga prende il valore del fondo più vicino al bordo: così il bagliore che nella
    reference abbraccia la sagoma abbraccia la sagoma di questa foto. Un trasferimento diretto del campo
    (prima prova) riportava nel fondo la sagoma della persona della reference."""
    R = lab(cv2.imread(ref_path)); _, m = trimap(ref_path)
    H0, W0 = m.shape; yy, xx = np.mgrid[:H0, :W0]
    iy = np.minimum((yy / H0 * ny).astype(int), ny - 1)
    dn = np.abs(xx / W0 - 0.5) if symmetric else xx / W0
    idd = np.minimum((dn / (0.5 if symmetric else 1.0) * nd).astype(int), nd - 1)
    grid = np.full((ny, nd, 3), np.nan, np.float32)
    key = iy[m] * nd + idd[m]; vals = R[m]
    order = np.argsort(key); key, vals = key[order], vals[order]
    cuts = np.flatnonzero(np.diff(key)) + 1
    for k, v in zip(np.split(key, cuts), np.split(vals, cuts)):
        if len(k) >= 30: grid[k[0] // nd, k[0] % nd] = np.median(v, 0)
    for r in range(ny):                       # verso il centro: il valore del fondo più vicino al bordo
        ok = np.flatnonzero(~np.isnan(grid[r, :, 0]))
        if len(ok) == 0: continue
        grid[r, :ok[0]] = grid[r, ok[0]]; grid[r, ok[-1] + 1:] = grid[r, ok[-1]]
        for j in range(ok[0], ok[-1]):
            if np.isnan(grid[r, j, 0]): grid[r, j] = grid[r, j - 1]
    rows = np.flatnonzero(~np.isnan(grid[:, 0, 0]))
    for r in range(ny):                       # righe senza fondo (in basso, sotto la giacca): la più vicina
        if np.isnan(grid[r, 0, 0]): grid[r] = grid[rows[np.argmin(np.abs(rows - r))]]
    grid = cv2.GaussianBlur(grid, (0, 0), sigmaX=2.5, sigmaY=1.5, borderType=cv2.BORDER_REPLICATE)
    H, W = shape[:2]; ty, tx = np.mgrid[:H, :W].astype(np.float32)
    td_ = np.abs(tx / W - 0.5) if symmetric else tx / W
    mx = (td_ / (0.5 if symmetric else 1.0) * nd - 0.5).astype(np.float32)
    if target_path:   # la luce segue la sagoma: testa con testa, spalle con spalle (la G è inquadrata più larga)
        t0, t1, _ = anchors(target_path); r0, r1, rH = anchors(ref_path)
        ty = np.interp(ty, [0, t0, t1, H], [0, r0 / rH * H, r1 / rH * H, H]).astype(np.float32)
    my = (ty / H * ny - 0.5).astype(np.float32)
    out = cv2.remap(grid, mx, my, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    return cv2.GaussianBlur(out, (0, 0), 12), m

def profile(L, m):
    """Luminosità del fondo in sei punti (mediana in una finestra 10% del lato, solo fondo), alto→basso."""
    H, W = L.shape; r = {}
    for nm, (u, v) in {"angolo_alto_sx": (.05, .05), "alto_centro": (.5, .03), "lato_sx_meta": (.05, .5),
                       "lato_dx_meta": (.95, .5), "basso_sx": (.05, .9), "basso_dx": (.95, .9)}.items():
        x0, y0 = int(u * W - .05 * W), int(v * H - .05 * H)
        win = (slice(max(y0, 0), max(y0, 0) + int(.1 * H)), slice(max(x0, 0), max(x0, 0) + int(.1 * W)))
        mm = m[win]; r[nm] = round(float(np.median(L[win][mm])), 1) if mm.sum() > 50 else None
    return r

def bg_stats(o8, m):
    return dict(**hue_stats(o8, m), luce=profile(lab(o8)[..., 0], m))

# ---------- gradiente lineare verticale da studio (F, G2, X): come le due reference di Attilio ----------

# Quota degli occhi (media dei due occhi dei 5 punti di insightface buffalo_l, det 640) delle immagini usate:
# serve con la linea delle spalle (anchors) per mettere i profili sulla stessa scala, t = 0 agli occhi, 1 alle
# spalle. v841 e tutte le figlie di v783 hanno la stessa geometria.
EYES = {"v841": 560.9, "g-keive-ex-pectativa": 533.4, "stile-x-01-pinterest-blu-notte": 1033.0,
        "kkasnoreal-avatar": 66.0}   # 150 px, troppo piccola per insightface: letta a vista sulla griglia, pupille

def eye_y(path):
    n = name(path)
    if n not in EYES: sys.exit(f"quota occhi di {n} non misurata: aggiungila a EYES (insightface, kps 0-1)")
    return EYES[n]

def to_t(path, y):
    e = eye_y(path); sh = anchors(path)[1]
    return (np.asarray(y, float) - e) / (sh - e)

def linear_profile(path, side=0.3, nbin=120):
    """Profilo verticale del fondo, riga per riga: mediana Lab dei soli pixel di fondo sicuro nelle colonne
    laterali (x < 30% o > 70%; la persona esclusa dalla segmentazione), per i due lati insieme e per ciascuno.
    Restituisce t (quota normalizzata occhi→spalle) e i profili; le fasce senza fondo prendono la più vicina."""
    R = lab(cv2.imread(path)); _, m = trimap(path)
    H, W = m.shape; xs = np.arange(W) / W
    cols = {"sx": xs < side, "dx": xs > 1 - side}; cols["lati"] = cols["sx"] | cols["dx"]
    edges = np.linspace(0, H, nbin + 1).astype(int); t = to_t(path, (edges[:-1] + edges[1:]) / 2)
    out = {}
    for k, c in cols.items():
        prof = np.full((nbin, 3), np.nan, np.float32)
        for i in range(nbin):
            mm = m[edges[i]:edges[i + 1]] & c[None]
            if mm.sum() >= 40: prof[i] = np.median(R[edges[i]:edges[i + 1]][mm], 0)
        ok = np.flatnonzero(~np.isnan(prof[:, 0]))
        prof = np.stack([np.interp(np.arange(nbin), ok, prof[ok, j]) for j in range(3)], 1)
        # su una reference piccola (avatar IG 150 px) i blocchi JPEG fanno increspature nel profilo, che sulla
        # foto a 1254 px diventano fasce di tinta: si liscia in proporzione
        out[k] = cv2.GaussianBlur(prof[:, None, :], (1, 0), sigmaX=0.1, sigmaY=2.0 * max(1.0, 600 / H),
                                  borderType=cv2.BORDER_REPLICATE)[:, 0, :]
    return t, out

def linear_field(img_path, refs, tilt=0.0):
    """Fondo nuovo = gradiente lineare verticale: ogni riga della foto prende, alla stessa quota t, il colore
    medio del fondo delle reference (media in Lab se sono due), uguale su tutta la riga: nessun centro, nessun
    alone attorno alla testa. tilt > 0 aggiunge la differenza sinistra/destra delle reference (la G è più chiara
    a sinistra) come pendenza orizzontale lineare, per la frazione indicata."""
    H, W = cv2.imread(img_path).shape[:2]; ty = to_t(img_path, np.arange(H) + 0.5)
    base = np.zeros((H, 3), np.float32); slope = np.zeros((H, 3), np.float32)
    for r in refs:
        t, pr = linear_profile(r)
        f = lambda p: np.stack([np.interp(ty, t, p[:, j]) for j in range(3)], 1)
        base += f(pr["lati"]) / len(refs); slope += (f(pr["sx"]) - f(pr["dx"])) / 2 / len(refs)
    x = 1 - 2 * (np.arange(W) + 0.5) / W          # +1 a sinistra, -1 a destra
    return (base[:, None, :] + tilt * slope[:, None, :] * x[None, :, None]).astype(np.float32)

def report_points(path, m=None, o8=None):
    """Tinta/saturazione/luminosità (HSV, mediana) del fondo nelle colonne laterali a quattro quote: alto
    (3% dell'altezza), occhi, spalle, basso (l'ultima fascia con fondo laterale)."""
    im = cv2.imread(path) if o8 is None else o8
    if m is None: _, m = trimap(path)
    H, W = m.shape; xs = np.arange(W) / W; side = (xs < 0.3) | (xs > 0.7)
    hsv = cv2.cvtColor(im, cv2.COLOR_BGR2HSV_FULL).astype(np.float32)
    def at(y):
        h = max(4, H // 150); r = slice(max(y - h, 0), y + h); mm = m[r] & side[None]
        if mm.sum() < 20: return None
        p = hsv[r][mm]; ang = np.degrees(np.angle(np.mean(np.exp(1j * np.radians(p[:, 0] * 360 / 256))))) % 360
        return dict(tinta=round(float(ang)), sat=round(float(np.median(p[:, 1]) / 255), 2), luce=int(np.median(p[:, 2])))
    rows = np.flatnonzero((m & side[None]).sum(1) >= 20)
    return dict(alto=at(int(0.03 * H)), occhi=at(int(eye_y(path))), spalle=at(anchors(path)[1]),
                basso=at(int(rows[-1]) - H // 150))

def lineare(img_path, tag, refs, tilt=0.0):
    I8 = cv2.imread(img_path); I = lab(I8)
    core, sure_bg = trimap(img_path)
    e = eye_y(img_path); g0 = int(e + 0.25 * (anchors(img_path)[1] - e))
    # la quota di fondo per pixel non dipende dalla reference: si calcola una volta per foto (è la parte lenta,
    # e col Mac carico un giro intero sfora i due minuti)
    cache = os.path.join(WORK, f"quota-fondo-{name(img_path)}-{int(os.path.getmtime(img_path))}-{g0}.npz")
    if os.path.exists(cache): z = np.load(cache); w, Bloc = z["w"], z["B"]
    else: w, Bloc = background_share(I, core, sure_bg, g0); np.savez(cache, w=w, B=Bloc)
    Bn = linear_field(img_path, refs, tilt)
    s = np.clip(cv2.distanceTransform(sure_bg.astype(np.uint8), cv2.DIST_L2, 5) / 30, 0, 1)
    gs = grain_std(I8); Bn = Bn + grain(I.shape, gs, 841)
    out = I + w[..., None] * (Bn - Bloc) - (w * s)[..., None] * (I - Bloc)
    o8 = np.clip(np.round(bgr(out)), 0, 255).astype(np.uint8)
    o8[w == 0] = I8[w == 0]
    p = os.path.join(WORK, f"{name(img_path)}-sfondo-{tag}.png"); cv2.imwrite(p, o8)
    d = np.abs(o8.astype(int) - I8.astype(int)).max(2)
    print(json.dumps(dict(file=p, refs=[name(r) for r in refs], inclinazione=tilt, grana_std=round(gs, 3), crescita_da_riga=g0,
                          diff_persona_max=int(d[w == 0].max()), px_persona=int((w == 0).sum()),
                          px_cambiati_dentro_maschera_persona=int(((d > 0) & core).sum()),
                          px_cambiati=int((d > 0).sum()), nuovo=report_points(img_path, sure_bg, o8),
                          partenza=report_points(img_path, sure_bg),
                          reference={name(r): report_points(r) for r in refs})))

def campiona(img_path, ref_path, tag, symmetric, rim_hue=False):
    I8 = cv2.imread(img_path); I = lab(I8)
    core, sure_bg = trimap(img_path)
    w, Bloc = background_share(I, core, sure_bg)
    Bn, _ = ref_field(ref_path, I.shape, symmetric, img_path)
    info0 = dict(sagoma_foto=anchors(img_path)[:2], sagoma_ref=anchors(ref_path)[:2])
    s = np.clip(cv2.distanceTransform(sure_bg.astype(np.uint8), cv2.DIST_L2, 5) / 30, 0, 1)
    gs = grain_std(I8); Bn = Bn + grain(I.shape, gs, 841)
    out = I + w[..., None] * (Bn - Bloc) - (w * s)[..., None] * (I - Bloc)
    info = dict(grana_std=round(gs, 3), simmetrico=symmetric, **info0)
    if rim_hue:
        out, n = rim_to_blue(out, I, w, core, Bn)
        info["px_contorno_ritinti"] = n
    o8 = np.clip(np.round(bgr(out)), 0, 255).astype(np.uint8)
    keep = (w == 0) if not rim_hue else (w == 0) & ~RIM
    o8[keep] = I8[keep]
    p = os.path.join(WORK, f"{name(img_path)}-sfondo-{tag}.png"); cv2.imwrite(p, o8)
    d = np.abs(o8.astype(int) - I8.astype(int)).max(2)
    rm = cv2.imread(ref_path); _, rbg = trimap(ref_path)
    info.update(file=p, diff_persona_max=int(d[core & ~RIM].max()) if rim_hue else int(d[w == 0].max()),
                px_cambiati=int((d > 0).sum()), nuovo=bg_stats(o8, sure_bg), partenza=bg_stats(I8, sure_bg),
                reference=bg_stats(rm, rbg))
    print(json.dumps(info))

RIM = None

def rim_to_blue(out, I, w, core, Bn):
    """Il controluce ciano sui ricci e sulle spalle, solo nella fascia di contorno: ruota a e b verso la
    tinta del fondo nuovo lì accanto, croma e luminosità invariate. Fascia = persona entro 40 px dal fondo
    e pixel più saturi della media (il controluce), la pelle e la maglia scura non si toccano."""
    global RIM
    persona = w < 1
    dist = cv2.distanceTransform(persona.astype(np.uint8), cv2.DIST_L2, 5)
    C = np.hypot(out[..., 1], out[..., 2]); h = np.arctan2(out[..., 2], out[..., 1])
    hb = np.arctan2(Bn[..., 2], Bn[..., 1])
    hue_old = np.degrees(np.arctan2(I[..., 2], I[..., 1]))
    cyan = (hue_old > -160) & (hue_old < -90) & (np.hypot(I[..., 1], I[..., 2]) > 6)
    band = persona & (dist < 40) & cyan
    t = np.clip(1 - dist / 40, 0, 1) * np.clip((C - 6) / 6, 0, 1) * band
    t = cv2.GaussianBlur(t.astype(np.float32), (0, 0), 2) * band
    h2 = h + t * ((hb - h + np.pi) % (2 * np.pi) - np.pi)
    res = out.copy()
    res[..., 1] = np.where(band, C * np.cos(h2), out[..., 1])
    res[..., 2] = np.where(band, C * np.sin(h2), out[..., 2])
    RIM = band & (t > 0.002)
    return res, int(RIM.sum())

# ---------- scheda ----------

def contrast(img, box, gain=6.0):
    """Ritaglio a contrasto alto: la luminosità attorno alla sua media locale (sfocata 60 px) moltiplicata,
    così le chiazze a bassa frequenza diventano evidenti; la grana fine resta piccola."""
    x0, y0, x1, y1 = box; c = lab(img[y0:y1, x0:x1])
    L = c[..., 0]; L2 = cv2.GaussianBlur(L, (0, 0), 3)
    m = float(L2.mean()); out = np.clip((L2 - m) * gain + 50, 0, 100)
    return cv2.cvtColor(np.uint8(out * 2.55), cv2.COLOR_GRAY2BGR)

def scheda(base, a, b, out_path, title, foot):
    from PIL import Image, ImageDraw
    import tavole_differenza as td, schede_differenza as sd
    ims = [cv2.imread(p) for p in (base, a, b)]
    labs = [f"{name(base)}", "A · chiazze lisciate", "B · sfumatura centrata"]
    cw = 520; W_ = 3 * cw + 4 * 13; box = (0, 0, 380, 380)
    img = Image.new("RGB", (W_, 90 + cw + 20 + cw + 90), sd.BG); d = ImageDraw.Draw(img)
    for sz in range(48, 33, -2):
        if d.textlength(title, font=sd.fu(sz)) <= W_ - 40: break
    d.text((20, 45), title, font=sd.fu(sz), fill=(255, 255, 255), anchor="lm")
    for i, (im, lab_) in enumerate(zip(ims, labs)):
        x = 13 + i * (cw + 13)
        img.paste(td.bgr2pil(cv2.resize(im, (cw, cw), interpolation=cv2.INTER_AREA)), (x, 90))
        img.paste(td.bgr2pil(cv2.resize(contrast(im, box), (cw, cw), interpolation=cv2.INTER_CUBIC)), (x, 90 + cw + 20))
        for y, t in ((90, lab_), (90 + cw + 20, "angolo in alto a sinistra, contrasto ×6")):
            ft = td.font(26, True); bb = d.textbbox((x + 12, y + 10), t, font=ft)
            d.rounded_rectangle([bb[0] - 8, bb[1] - 6, bb[2] + 8, bb[3] + 6], 8, fill=(0, 0, 0)); d.text((x + 12, y + 10), t, font=ft, fill=(255, 255, 255))
    for fs in range(24, 14, -1):
        if d.textlength(foot, font=td.font(fs)) <= W_ - 40: break
    d.text((20, img.height - 45), foot, font=td.font(fs), fill=(185, 185, 190), anchor="lm")
    img.save(out_path, quality=92); print(out_path, img.size)

def confronto(paths, labels, out_path, title, foot):
    """N immagini affiancate alla stessa altezza (la G resta 4:5, intera) e sotto l'angolo in alto a sinistra
    (30% del lato corto) a contrasto ×6, dove si vedono chiazze e banding."""
    from PIL import Image, ImageDraw
    import tavole_differenza as td, schede_differenza as sd
    ims = [cv2.imread(p) for p in paths]; ch = 600; gap = 13
    ws = [int(round(im.shape[1] * ch / im.shape[0])) for im in ims]
    W_ = sum(ws) + gap * (len(ims) + 1); cc = 380
    img = Image.new("RGB", (W_, 90 + ch + 20 + cc + 90), sd.BG); d = ImageDraw.Draw(img)
    for sz in range(48, 29, -2):
        if d.textlength(title, font=sd.fu(sz)) <= W_ - 40: break
    d.text((20, 45), title, font=sd.fu(sz), fill=(255, 255, 255), anchor="lm")
    x = gap
    for im, w_, lab_ in zip(ims, ws, labels):
        img.paste(td.bgr2pil(cv2.resize(im, (w_, ch), interpolation=cv2.INTER_AREA)), (x, 90))
        k = int(0.3 * min(im.shape[:2]))
        img.paste(td.bgr2pil(cv2.resize(contrast(im, (0, 0, k, k)), (cc, cc), interpolation=cv2.INTER_CUBIC)), (x, 90 + ch + 20))
        for y, t in ((90, lab_), (90 + ch + 20, "angolo, contrasto ×6")):
            ft = td.font(24, True); bb = d.textbbox((x + 12, y + 10), t, font=ft)
            d.rounded_rectangle([bb[0] - 8, bb[1] - 6, bb[2] + 8, bb[3] + 6], 8, fill=(0, 0, 0)); d.text((x + 12, y + 10), t, font=ft, fill=(255, 255, 255))
        x += w_ + gap
    for fs in range(24, 13, -1):
        if d.textlength(foot, font=td.font(fs)) <= W_ - 40: break
    d.text((20, img.height - 45), foot, font=td.font(fs), fill=(185, 185, 190), anchor="lm")
    img.save(out_path, quality=92); print(out_path, img.size)

def affianca(paths, labels, out_path, title, ch=900, crop_h=None):
    """Immagini affiancate alla stessa altezza con etichette grandi (per Attilio, che le guarda in Darkroom).
    crop_h: tiene solo la parte alta (frazione), per le anteprime del profilo IG."""
    from PIL import Image, ImageDraw
    import tavole_differenza as td, schede_differenza as sd
    ims = [cv2.imread(p) for p in paths]
    if crop_h: ims = [im[:int(crop_h * im.shape[0])] for im in ims]
    gap = 16; ws = [int(round(im.shape[1] * ch / im.shape[0])) for im in ims]; W_ = sum(ws) + gap * (len(ims) + 1)
    img = Image.new("RGB", (W_, 110 + ch + gap), sd.BG); d = ImageDraw.Draw(img)
    for sz in range(56, 29, -2):
        if d.textlength(title, font=sd.fu(sz)) <= W_ - 40: break
    d.text((20, 55), title, font=sd.fu(sz), fill=(255, 255, 255), anchor="lm")
    x = gap; ft = td.font(44, True)
    for im, w_, lab_ in zip(ims, ws, labels):
        img.paste(td.bgr2pil(cv2.resize(im, (w_, ch), interpolation=cv2.INTER_AREA if im.shape[0] > ch else cv2.INTER_CUBIC)), (x, 110))
        bb = d.textbbox((x + 18, 110 + 16), lab_, font=ft)
        d.rounded_rectangle([bb[0] - 10, bb[1] - 8, bb[2] + 10, bb[3] + 8], 10, fill=(0, 0, 0)); d.text((x + 18, 110 + 16), lab_, font=ft, fill=(255, 255, 255))
        x += w_ + gap
    img.save(out_path); print(out_path, img.size)

if __name__ == "__main__":
    a = sys.argv[1:]
    if not a: print(__doc__); sys.exit(1)
    if a[0] == "maschera": maschera(a[1])
    elif a[0] == "varianti": varianti(a[1])
    elif a[0] == "campiona": campiona(a[1], a[2], a[3], "--simmetrico" in a, "--contorno" in a)
    elif a[0] == "lineare":
        tl = [float(x.split("=")[1]) for x in a if x.startswith("--inclinazione=")]
        lineare(a[1], a[2], [x for x in a[3:] if not x.startswith("--")], tl[0] if tl else 0.0)
    elif a[0] == "profilo": print(json.dumps({name(x): report_points(x) for x in a[1:]}))
    elif a[0] == "affianca":   # affianca OUT TITOLO [--alto F] IMG ETICHETTA IMG ETICHETTA ...
        r = a[3:]; ch_ = None
        if r[0] == "--alto": ch_ = float(r[1]); r = r[2:]
        affianca(r[0::2], r[1::2], a[1], a[2], crop_h=ch_)
    elif a[0] == "confronto": n = (len(a) - 4) // 2; confronto(a[1:1 + n], a[1 + n:1 + 2 * n], a[-3], a[-2], a[-1])
    elif a[0] == "scheda": scheda(a[1], a[2], a[3], a[4], a[5], a[6] if len(a) > 6 else "")
