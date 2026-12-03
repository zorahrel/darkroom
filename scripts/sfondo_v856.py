"""Sfondo nuovo per la foto profilo (v856 e sorelle): solo dove non c'è Attilio, 0 crediti.

  tmp-lab/venv-seg/bin/python scripts/sfondo_v856.py maschera IMG       confidenza persona (MediaPipe) -> tmp-lab/sfondo/
  python3 scripts/sfondo_v856.py varianti IMG                          A «chiazze lisciate», B «sfumatura centrata»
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
    core = cv2.erode((p > 0.5).astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (31, 31))) > 0
    near = cv2.dilate((p > 0.15).astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (41, 41))) > 0
    return core, ~near   # sicuramente persona, sicuramente fondo

def background_share(I, core, sure_bg):
    """w = quota di fondo per pixel: 0 sulla persona sicura, 1 sul fondo sicuro; nella fascia, quanto il pixel
    somiglia al fondo vecchio lì (estrapolato dal fondo sicuro): un keying per differenza contro un fondo
    noto. Ricci in controluce (azzurri più chiari e saturi) e capelli scuri se ne staccano di 8+ ΔE e restano;
    il fondo con la sua grana (~1-3 ΔE dal liscio) passa. La proiezione sulla retta capelli→fondo falliva qui:
    il controluce rende i capelli dello stesso azzurro del fondo e w restava 0, cioè un alone di fondo vecchio."""
    B = fill(I, sure_bg, (6, 15, 40, 120, 300))
    dE = np.sqrt(((I - B) ** 2).sum(-1))
    w = np.clip(1 - (dE - 2.5) / 6.0, 0, 1)
    band = ~core & ~sure_bg
    out = np.zeros(I.shape[:2], np.float32); out[sure_bg] = 1; out[band] = w[band]
    out[core] = 0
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

if __name__ == "__main__":
    a = sys.argv[1:]
    if not a: print(__doc__); sys.exit(1)
    if a[0] == "maschera": maschera(a[1])
    elif a[0] == "varianti": varianti(a[1])
    elif a[0] == "scheda": scheda(a[1], a[2], a[3], a[4], a[5], a[6] if len(a) > 6 else "")
