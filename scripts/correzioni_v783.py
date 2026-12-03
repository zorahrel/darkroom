"""Correzioni chirurgiche su v783 (foto profilo): orecchino sinistro, lobo destro, collo e colletto.

  correzioni_v783.py prepara                  ritagli da dare al modello, maschere, ritagli delle foto vere
  correzioni_v783.py componi ZONA CAND OUT    rimette il ritaglio corretto su v783 solo dentro la maschera
  correzioni_v783.py unisci OUT FILE...       più zone già composte su v783, insieme (maschere disgiunte)
  correzioni_v783.py misura IMG [IMG ...]     collo (larghezza, mento→colletto) come le tavole, in IOD
  correzioni_v783.py orecchio ZONA IMG OUT    ritaglio dell'orecchio con la griglia IOD, per leggere lobo e orecchino
  correzioni_v783.py scheda ZONA DOPO OUT TITOLO [PIEDE]   prima/dopo nello stile di schede_differenza.py
  correzioni_v783.py tutte OUT SCHEDA...      le schede una sotto l'altra, larghe 1200

Perché esiste: Attilio vuole cambiate solo tre zone di v783 e tutto il resto identico al pixel. Un
modello di edit ritocca sempre un po' tutto (colore, grana, mezzo pixel di spostamento), quindi gli si
dà un ritaglio della zona e si rimette sull'originale solo ciò che sta dentro una maschera sfumata:
fuori dalla maschera i pixel sono quelli di v783, e `componi` lo verifica (diff massimo = 0).
Prima di incollare il ritaglio viene riallineato (ECC sulle parti fuori zona) e il suo colore
raccordato a v783 lungo il bordo, così la sfumatura non lascia cuciture.

Le misure del collo usano lo stesso codice delle schede (tavole_differenza.neck) con i landmark di
v783: la maschera del collo sta sotto la mascella, quindi i punti del viso non cambiano.
"""
import os, sys, json, pickle, shutil, subprocess, warnings
import numpy as np, cv2
from PIL import Image, ImageDraw
warnings.filterwarnings("ignore")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import misura_proporzioni as mp
import tavole_differenza as td

ROOT = td.ROOT
V783 = os.path.expanduser("~/Darkroom/projects/profilo/data/generations/1/v783.png")
REAL = "io-muro-dorato-7bc8b538.png"   # l'unica evidenziata con un orecchino per lato e il collo scoperto
WORK = os.path.join(ROOT, "tmp-lab", "correzioni-v783")
CACHE = td.cache_path(V783)
SEG_PY = os.path.join(ROOT, "tmp-lab", "venv-seg", "bin", "python")
FEATHER = 22  # px: la maschera sale da 0 a 1 in questa fascia, tutta DENTRO la zona

# Zone in pixel di v783 (1254×1254), lette sulla foto e sui landmark (iod 239 px, ~3,8 px/mm).
# crop: il ritaglio che vede il modello (con il contesto per luce e grana); poly: dove può cambiare
# (None: una maschera calcolata, vedi hard_mask); box: il riquadro della scheda, in IOD (centro x, y, larghezza).
EAR_R_CROP = (644, 464, 1156, 976)
ZONES = {
    "orecchino-sx": dict(n=9, crop=(134, 464, 646, 976), box=(-1.02, 0.55, 0.95),
                         poly=[(332, 655), (395, 655), (412, 690), (424, 745), (420, 805), (380, 822), (338, 800),
                               (322, 740)],
                         real_box=(-1.75, -0.05, -0.15, 1.55)),
    # giro 1, scartato da Attilio: lobo stirato in giù e più rosato
    "lobo-dx": dict(n=8, crop=EAR_R_CROP, box=(1.02, 0.55, 0.95),
                    poly=[(858, 648), (906, 640), (938, 662), (962, 720), (960, 805), (912, 822), (866, 800),
                          (858, 720)],
                    real_box=(0.35, -0.05, 1.95, 1.55)),
    # giro 2, famiglia a: solo l'orecchino. Il bordo alto segue il fondo del lobo (y≈690) a 4 px sotto, con
    # una sfumatura corta: il lobo resta quello di v783 pixel per pixel.
    "orecchino-dx": dict(n=8, crop=EAR_R_CROP, box=(1.02, 0.6, 0.95), feather=10,
                         poly=[(862, 706), (874, 698), (886, 696), (898, 694), (906, 686), (912, 674), (936, 670),
                               (956, 700), (960, 800), (930, 826), (880, 826), (858, 800), (854, 740)],
                         real_box=(0.35, -0.05, 1.95, 1.55)),
    # giro 2, famiglia b: conca inferiore e lobo insieme, sfumatura larga perché la forma cambia. A sinistra
    # scende sul bordo della mascella fino a x≈822: il vecchio orecchino arriva a x≈857 e, con la maschera
    # ferma lì, il suo riflesso azzurro restava a metà sfumatura come un fantasma.
    "orecchio-dx": dict(n=8, crop=EAR_R_CROP, box=(1.02, 0.55, 0.95), feather=30,
                        poly=[(858, 626), (908, 614), (948, 638), (966, 720), (964, 812), (912, 834), (840, 812),
                              (822, 750), (830, 700), (852, 670)],
                        real_box=(0.35, -0.05, 1.95, 1.55)),
    # giro 1, scartato da Attilio: aveva abbassato lo scollo
    "collo": dict(n=7, crop=(250, 654, 1050, 1254), box=(0.0, 1.69, 2.2), poly=None, real_box=(-1.7, 0.8, 1.7, 3.35)),
    # giro 2: solo i fianchi del collo, sopra la linea del colletto di v783
    "collo-lati": dict(n=7, crop=(250, 654, 1050, 1254), box=(0.0, 1.69, 2.2), poly=None, real_box=(-1.7, 0.8, 1.7, 3.35)),
}
NECK_BANDS = ((350, 510), (790, 950))  # x dei due fianchi: il centro del collo e il davanti dello scollo restano fuori

def v783(): return cv2.imread(V783)

def cache():
    return pickle.load(open(CACHE, "rb"))

def neck_poly():
    """Sotto la mascella, giù fino al bordo: collo, scollo e l'attacco delle spalle. La linea in alto
    segue il contorno dei landmark spostato di 14 px verso il basso, così mento e mascella restano fuori."""
    g = cache()["gen"]; P = td.iod_to_img(g["A"], g["fr"])
    left = [P[i] for i in mp.CL if P[i][1] > 840]; right = [P[i] for i in mp.CR if P[i][1] > 840]
    jaw = sorted(left, key=lambda p: p[0]) + [P[mp.CHIN]] + sorted(right, key=lambda p: p[0])
    top = [(float(x), float(y) + 14) for x, y in jaw]
    x0, x1 = top[0][0], top[-1][0]
    pts = [(x0 - 55, top[0][1] + 10)] + top + [(x1 + 55, top[-1][1] + 10), (x1 + 120, 1000), (1030, 1100),
                                                (1030, 1254), (270, 1254), (270, 1100), (x0 - 115, 1000)]
    return [(int(round(x)), int(round(y))) for x, y in pts]

def collar_line():
    """Per ogni colonna, l'ultima riga di pelle del collo nella sagoma di v783 (dove comincia la maglia).
    Fuori dal collo vale il bordo più vicino: lì la maglia sta già alla stessa quota."""
    m = cv2.imread(os.path.join(td.SEG_DIR, "v783.png"), cv2.IMREAD_UNCHANGED)
    rows = np.arange(m.shape[0])[:, None]
    body = (m == 2) & (rows > 900)
    has = body.any(0); last = np.where(has, m.shape[0] - 1 - np.argmax(body[::-1], 0), -1)
    xs = np.nonzero(has)[0]
    return np.interp(np.arange(m.shape[1]), xs, last[xs])

def hard_mask(z, shape=(1254, 1254)):
    """255 dove la zona può cambiare, 0 altrove (esatto: fuori da qui i pixel restano quelli di v783)."""
    hard = np.zeros(shape, np.uint8)
    if ZONES[z]["poly"]: cv2.fillPoly(hard, [np.array(ZONES[z]["poly"], np.int32)], 255); return hard
    cv2.fillPoly(hard, [np.array(neck_poly(), np.int32)], 255)
    if z == "collo-lati":
        # ogni fianco scende fino alla quota del colletto sul suo lato interno: allargare il collo sposta per
        # forza l'attacco della maglia ai lati, ma il davanti dello scollo (fra le due bande) resta di v783
        cl = collar_line(); keep = np.zeros(shape, bool); rows = np.arange(shape[0])[:, None]
        for (x0, x1), inner in zip(NECK_BANDS, (NECK_BANDS[0][1], NECK_BANDS[1][0])):
            keep[:, x0:x1] = (rows <= cl[inner] + 8)
        hard[~keep] = 0
    return hard

def zone_outlines(z):
    cs, _ = cv2.findContours(hard_mask(z), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    return [c[:, 0, :] for c in cs]

def alpha(z, shape=(1254, 1254)):
    """0 fuori dalla zona (esatto), 1 a FEATHER px dentro, sfumata in mezzo."""
    FEATHER = ZONES[z].get("feather", globals()["FEATHER"])
    hard = hard_mask(z, shape)
    # il bordo dell'immagine non è un bordo della zona: lì la maschera resta piena fino in fondo
    pad = cv2.copyMakeBorder(hard, FEATHER, FEATHER, FEATHER, FEATHER, cv2.BORDER_REPLICATE)
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (FEATHER + 1, FEATHER + 1))
    er = cv2.erode(pad, k).astype(np.float32) / 255
    a = cv2.GaussianBlur(er, (0, 0), FEATHER / 3.2)[FEATHER:-FEATHER, FEATHER:-FEATHER]
    a = np.clip((a - 0.02) / 0.96, 0, 1)
    a[hard == 0] = 0
    return a

def real_crop(z, s):
    rec = cache()["refs"][REAL]
    return td.warp(cv2.imread(os.path.join(mp.REFS, REAL)), rec["fr"], ZONES[z]["real_box"], s)

def prepara():
    os.makedirs(WORK, exist_ok=True)
    im = v783(); s = cache()["gen"]["fr"][2]
    over = im.copy()
    for z in (sys.argv[2:] or ZONES):
        Z = ZONES[z]; x0, y0, x1, y1 = Z["crop"]
        cv2.imwrite(os.path.join(WORK, f"crop-{z}.png"), im[y0:y1, x0:x1])
        a = alpha(z); cv2.imwrite(os.path.join(WORK, f"mask-{z}.png"), (a * 255).round().astype(np.uint8))
        cv2.imwrite(os.path.join(WORK, f"real-{z}.png"), real_crop(z, s))
        over[a > 0] = (0.5 * over[a > 0] + 0.5 * np.array([0, 220, 255])).astype(np.uint8)
        cv2.polylines(over, zone_outlines(z), True, (0, 255, 255), 2)
        cv2.rectangle(over, (x0, y0), (x1, y1), (255, 120, 0), 2)
    cv2.imwrite(os.path.join(WORK, f"zone{'-' + '-'.join(sys.argv[2:]) if sys.argv[2:] else ''}.jpg"), td.brighten(over))
    print(WORK)

def align(cand, orig, keep):
    """Affine che porta il candidato su v783, stimata solo dove il modello NON doveva cambiare niente."""
    a = cv2.cvtColor(orig, cv2.COLOR_BGR2GRAY).astype(np.float32)
    b = cv2.cvtColor(cand, cv2.COLOR_BGR2GRAY).astype(np.float32)
    a, b = cv2.GaussianBlur(a, (0, 0), 1.5), cv2.GaussianBlur(b, (0, 0), 1.5)
    W = np.eye(2, 3, dtype=np.float32)
    try:
        _, W = cv2.findTransformECC(a, b, W, cv2.MOTION_AFFINE,
                                    (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 300, 1e-6), keep.astype(np.uint8) * 255, 5)
    except cv2.error as e:
        print(f"ECC non converge ({str(e)[:60]}): uso l'identità")
    out = cv2.warpAffine(cand, W, (orig.shape[1], orig.shape[0]), flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP,
                         borderMode=cv2.BORDER_REPLICATE)
    return out, W

def colour_match(cand, orig, ring, sigma=28):
    """Il modello sposta di poco colore e luminosità: la differenza misurata sulla corona fuori zona
    viene estesa dentro con una convoluzione normalizzata e sommata al candidato."""
    d = (orig.astype(np.float32) - cand.astype(np.float32)) * ring[..., None]
    num = cv2.GaussianBlur(d, (0, 0), sigma); den = cv2.GaussianBlur(ring.astype(np.float32), (0, 0), sigma)[..., None]
    corr = num / np.maximum(den, 1e-3)
    return np.clip(cand.astype(np.float32) + corr, 0, 255)

def skin_tone(cand, orig, A):
    """Pelle del candidato (dentro la zona) portata a media e contrasto della pelle di v783 nei punti
    dove entrambe hanno pelle, in Lab. Pelle = b* caldo: lo sfondo azzurro e l'orecchino restano come sono."""
    Lc = cv2.cvtColor(np.clip(cand, 0, 255).astype(np.uint8), cv2.COLOR_BGR2LAB).astype(np.float32)
    Lo = cv2.cvtColor(orig, cv2.COLOR_BGR2LAB).astype(np.float32)
    wc = np.clip((Lc[..., 2] - 120) / 10, 0, 1) * (A > 0.5); wo = np.clip((Lo[..., 2] - 120) / 10, 0, 1) * (A > 0.5)
    if wc.sum() < 200 or wo.sum() < 200: return cand
    st = lambda L, w: [(float((L[..., i] * w).sum() / w.sum()),
                        float(np.sqrt(((L[..., i] - (L[..., i] * w).sum() / w.sum()) ** 2 * w).sum() / w.sum()))) for i in range(3)]
    # stesse posizioni nelle due immagini (dove entrambe hanno pelle): si confronta orecchio con orecchio,
    # non il lobo lungo nuovo con quello corto vecchio
    both = wc * wo
    if both.sum() < 200: return cand
    sc, so = st(Lc, both), st(Lo, both)
    out = Lc.copy()
    for i in range(3):
        k = min(max(so[i][1] / max(sc[i][1], 1e-3), 0.6), 1.4)
        out[..., i] = (Lc[..., i] - sc[i][0]) * k + so[i][0]
    out = Lc * (1 - wc[..., None]) + out * wc[..., None]
    return cv2.cvtColor(np.clip(out, 0, 255).astype(np.uint8), cv2.COLOR_LAB2BGR).astype(np.float32)

def componi(z, cand_path, out_path):
    im = v783(); x0, y0, x1, y1 = ZONES[z]["crop"]
    orig = im[y0:y1, x0:x1]
    cand = cv2.imread(cand_path)
    if cand.shape[:2] != orig.shape[:2]: cand = cv2.resize(cand, (orig.shape[1], orig.shape[0]), interpolation=cv2.INTER_AREA)
    A = alpha(z)[y0:y1, x0:x1]
    hard = alpha(z) > 0
    # per l'allineamento: fuori dalla zona con un margine, e non troppo vicino al bordo del ritaglio
    out_zone = cv2.dilate((A > 0).astype(np.uint8), np.ones((41, 41), np.uint8)) == 0
    keep = out_zone.copy(); keep[:12], keep[-12:], keep[:, :12], keep[:, -12:] = False, False, False, False
    al, W = align(cand, orig, keep)
    ring = (cv2.dilate((A > 0).astype(np.uint8), np.ones((71, 71), np.uint8)) > 0) & out_zone
    if ring.sum() < 500: ring = out_zone
    al = colour_match(al, orig, ring.astype(np.float32))
    if ZONES[z].get("tone"): al = skin_tone(al, orig, A)
    res = im.astype(np.float32).copy()
    sub = res[y0:y1, x0:x1]
    sub[:] = orig.astype(np.float32) * (1 - A[..., None]) + al * A[..., None]
    out = np.clip(np.round(res), 0, 255).astype(np.uint8)
    out[~hard] = im[~hard]   # fuori zona: i byte di v783, non un arrotondamento che ci torna sopra
    cv2.imwrite(out_path, out)
    d = np.abs(out.astype(int) - im.astype(int)).max(axis=2)
    res_al = np.abs(al - orig.astype(np.float32)).mean(axis=2)[keep]
    info = dict(zone=z, cand=cand_path, out=out_path, affine=np.round(W, 4).tolist(),
                diff_fuori_max=int(d[~hard].max()), px_fuori=int((~hard).sum()), diff_dentro_max=int(d[hard].max()),
                px_cambiati=int((d > 0).sum()), residuo_allineamento=round(float(res_al.mean()), 2))
    print(json.dumps(info))
    return info

def unisci(out_path, files):
    im = v783(); out = im.copy(); used = np.zeros(im.shape[:2], bool)
    for f in files:
        # la chiave più lunga che combacia: «collo-lati-a.png» è collo-lati, non collo
        z = max((k for k in ZONES if os.path.basename(f).startswith(f"{k}-")), key=len)
        m = alpha(z) > 0
        if (m & used).any(): raise SystemExit(f"maschere sovrapposte: {z}")
        out[m] = cv2.imread(f)[m]; used |= m
    cv2.imwrite(out_path, out)
    d = np.abs(out.astype(int) - im.astype(int)).max(axis=2)
    print(json.dumps(dict(out=out_path, diff_fuori_max=int(d[~used].max()), px_fuori=int((~used).sum()))))

def misura(paths):
    """Collo come in tavole_differenza: sagoma MediaPipe dell'immagine nuova + landmark di v783."""
    names = []
    for p in paths:
        name = "corr-" + os.path.splitext(os.path.basename(p))[0]
        dst = os.path.join(WORK, "misura", name + ".png"); os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copyfile(p, dst); names.append((p, dst, name))
    r = subprocess.run([SEG_PY, os.path.join(ROOT, "scripts", "segmenta_persona.py"), td.SEG_DIR] + [d for _, d, _ in names],
                       capture_output=True, text=True)
    if r.returncode: raise SystemExit(r.stderr[-800:])
    C = cache()
    refs = None
    for p, dst, name in names:
        lc = os.path.join(WORK, "misura", name + "-landmark.pkl")
        pickle.dump(C, open(lc, "wb"))
        ctx = td.Ctx(dst, lc); td._neck.clear()
        n = td.neck_c(ctx, None); edge = False
        if n is None:
            # scollo sotto il bordo della foto: la sagoma finisce in «sfondo» e il colletto non si trova.
            # Si chiama vestito ciò che sta fuori dalla foto: la lunghezza diventa un minimo (≥), la larghezza è vera.
            m = ctx.mask(None).copy()
            inside = td.warp(np.full(ctx.gen_img.shape[:2], 255, np.uint8), ctx.gen["fr"], ctx.MBOX, ctx.MS, nearest=True)
            m[(inside == 0) & (np.arange(m.shape[0])[:, None] > td.yrow(ctx, ctx.gen["A"][mp.CHIN, 1]))] = 4
            ctx._masks[None] = m; td._neck.clear(); n = td.neck_c(ctx, None); edge = n is not None
        if refs is None:
            R = {fn: td.neck_c(ctx, fn) for fn in ctx.valid(mp.BARBA)}
            refs = {k: v for k, v in R.items() if v is not None}
            ws = [v["w"] for v in refs.values()]; ls = [v["length"] for v in refs.values()]
            print(json.dumps(dict(vere=len(refs), w=[round(min(ws), 3), round(max(ws), 3)], length=[round(min(ls), 3), round(max(ls), 3)],
                                  w_mean=round(float(np.mean(ws)), 3), collar_mean=round(float(np.mean([v["collar"][1] for v in refs.values()])), 3))))
        if n is None:
            print(json.dumps(dict(img=p, collo=None))); continue
        print(json.dumps(dict(img=p, w=round(n["w"], 3), length=round(n["length"], 3), collar_y=round(float(n["collar"][1]), 3),
                              w_mm=round(n["w"] * td.MM, 1), length_mm=round(n["length"] * td.MM, 1),
                              colletto="al bordo della foto: lunghezza minima" if edge else "visibile")))

def orecchio(z, path, out_path):
    """Ritaglio dell'orecchio ingrandito ×3 e schiarito, con tacche ogni 0,02 IOD (≈1,3 mm) a sinistra
    e righe ogni 0,1, etichettate in IOD: lobo e orecchino si leggono a vista come nelle schede."""
    g = cache()["gen"]; im = cv2.imread(path)
    cx = -1.02 if z == "orecchino-sx" else 0.98
    box = (cx - 0.35, 0.25, cx + 0.35, 0.95); s = 239 * 3
    c = td.brighten(td.warp(im, g["fr"], box, s))
    for i in range(26, 95, 2):
        y = i / 100; py = int(round((y - box[1]) * s)); major = i % 10 == 0
        cv2.line(c, (0, py), (40 if not major else c.shape[1], py), (0, 255, 255), 2 if major else 1)
        if major or i % 10 == 4:
            cv2.putText(c, f"{y:.2f}", (44, py + 6), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 255, 255), 1, cv2.LINE_AA)
    cv2.imwrite(out_path, c)

# ---------- schede prima/dopo ----------

def scheda(z, after, out_path, title, foot=""):
    """Come schede_differenza.Card: v783 a sinistra, versione corretta a destra, stessa scala e stesso
    ritaglio (sistema degli occhi), la zona cerchiata in giallo, la misura nel titolo."""
    import schede_differenza as sd
    ctx = td.Ctx(V783, CACHE)
    # collo: il riquadro finisce in basso al bordo della foto (2,86 IOD), altrimenti resta una fascia vuota
    box = sd.box_at(*ZONES[z]["box"])
    neck = z.startswith("collo")
    c = sd.Card(ctx, ZONES[z]["n"], title, box, None)
    aft = cv2.imread(after)
    for x, im in ((sd.XL, ctx.gen_img), (sd.XR, aft)):
        crop = td.warp(im, ctx.gen["fr"], box, c.s)
        crop = td.brighten(crop) if neck else sd.mild(crop, 0.62)
        c.img.paste(td.bgr2pil(cv2.resize(crop, (sd.CW, sd.CH))), (x, sd.TOP))
    # la zona: un'ellisse attorno a ogni pezzo della maschera, nello stesso sistema
    fr = ctx.gen["fr"]; mid, ang, d = fr
    Rm = np.array([[np.cos(-ang), -np.sin(-ang)], [np.sin(-ang), np.cos(-ang)]])
    for outline in zone_outlines(z):
        poly = (np.asarray(outline, float) - mid) @ Rm.T / d
        for side in ("g", "r"):
            pts = [c.P(p, side) for p in poly]
            xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
            lo, hi = (sd.XL, sd.XL + sd.CW) if side == "g" else (sd.XR, sd.XR + sd.CW)
            cx_, cy_ = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
            rx, ry = (max(xs) - min(xs)) / 2, (max(ys) - min(ys)) / 2
            rx = min(rx, (hi - lo) / 2 - 12); cx_ = min(max(cx_, lo + rx + 8), hi - rx - 8)
            ry = min(ry, (sd.BOT - sd.TOP) / 2 - 12); cy_ = min(max(cy_, sd.TOP + ry + 8), sd.BOT - ry - 8)
            c.ellipse((cx_, cy_), rx, ry)
    c.labels(gen_lab="v783 (prima)" + (" schiarita" if neck else ""),
             ref_lab=f"{os.path.splitext(os.path.basename(after))[0]} (dopo)" + (" schiarita" if neck else ""))
    img = c.finish(foot)
    img.save(out_path, quality=92)
    print(out_path)

def tutte(out_path, files, width=1200):
    ims = [Image.open(f).convert("RGB") for f in files]
    ims = [im.resize((width, round(im.height * width / im.width)), Image.LANCZOS) for im in ims]
    gap = 12
    out = Image.new("RGB", (width, sum(im.height for im in ims) + gap * (len(ims) - 1)), (16, 16, 18))
    y = 0
    for im in ims: out.paste(im, (0, y)); y += im.height + gap
    out.save(out_path, quality=90); print(out_path, out.size)

if __name__ == "__main__":
    a = sys.argv[1:]
    if not a: print(__doc__); sys.exit(1)
    cmd = a[0]
    if cmd == "prepara": prepara()
    elif cmd == "componi": componi(a[1], a[2], a[3])
    elif cmd == "unisci": unisci(a[1], a[2:])
    elif cmd == "misura": misura(a[1:])
    elif cmd == "orecchio": orecchio(a[1], a[2], a[3])
    elif cmd == "scheda": scheda(a[1], a[2], a[3], a[4], a[5] if len(a) > 5 else "")
    elif cmd == "tutte": tutte(a[1], a[2:])
    else: print(__doc__); sys.exit(1)
