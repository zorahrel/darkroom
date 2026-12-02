"""Tavole di differenza: una versione generata contro le foto vere, una tavola per zona del viso.

  tavole_differenza.py --prepara GEN.png                  landmark di GEN e delle foto vere in cache (insightface, lento)
  tavole_differenza.py --tavole GEN.png OUT_DIR [--verdetti FILE.json]
                                                          disegna tavola-00 (panoramica) .. tavola-10 dalla cache

Perché esiste: misura_proporzioni.py dice «brow_thick -14%», ma per scegliere cosa correggere serve
vedere la zona: il ritaglio della generata accanto a tre foto vere portate sugli stessi occhi alla
stessa scala (similitudine sui centri degli occhi), più la sovrapposizione dei contorni.
Misure, intervalli e flag RUMOROSA/LUCE sono quelli di misura_proporzioni.py, con una correzione:
le foto vere specchiate (vedi MIRRORED) vengono raddrizzate, così sinistro e destro tornano coerenti.

--verdetti: JSON {"1": {"verdict": "...", "light": "..."}, ...} con i giudizi scritti a vista; senza,
ogni tavola porta un verdetto automatico dalle misure.
"""
import os, sys, json, pickle, warnings
import numpy as np, cv2
from PIL import Image, ImageDraw, ImageFont
warnings.filterwarnings("ignore")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import misura_proporzioni as mp

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE_DIR = os.path.join(ROOT, "tmp-lab", "tavole")
FONT = "/System/Library/Fonts/Supplemental/Arial.ttf"
FONT_B = "/System/Library/Fonts/Supplemental/Arial Bold.ttf"

# Foto vere specchiate (selfie allo specchio o fotocamera frontale col mirror acceso), giudicate a vista il
# 2026-12-02 sul neo in rilievo del lato dell'orecchino (io-identita-nei.png: a DESTRA nella foto non
# specchiata, come in rasato-2025-03-08, muro-dorato-7bc8 e selfie-a461). Qui il neo sta a sinistra.
# muro-dorato-211a porta due orecchini e il neo non si vede: resta com'è.
MIRRORED = {"io-rasato-2023-06-23-m01.jpg", "io-rasato-2023-06-23-p08.jpg",  # specchio, telefono in mano
            "io-muro-dorato-2ed11381.png", "io-libreria-54.jpg", "io-libreria-29.jpg"}

# Quanto la luce a banda sposta ogni misura sulla stessa foto vera (misura_proporzioni.py --banda, 2026-12-02).
# Uno scarto oltre l'intervallo più piccolo di questo è dentro l'errore della luce, non un tratto diverso.
BAND_SHIFT = dict(face_w_cheek=3, face_h=5, face_ratio=2, jaw_w=4, chin_w=6, chin_h=6, chin_taper=3, chin_angle_deg=2.0,
                  eye_w_l=5, eye_w_r=3, eye_h_l=5, eye_h_r=5, eye_open_l=4, eye_open_r=5, inner_canthal=3, outer_canthal=1,
                  eye_tilt_deg=1.0, brow_eye_l=5, brow_eye_r=8, brow_len_l=7, brow_len_r=6, brow_arch=28, brow_thick=8,
                  nose_len=8, nose_w=4, philtrum=29, mouth_w=5, lip_up=33, lip_low=26, third_mid=4, third_low=4, mouth_pos=4,
                  eyes_pos=6, sym_eye_w=3, sym_brow_deg=0.4, sym_mouth_deg=1.4, sym_nose_iod=0.02, sym_chin_iod=0.02)

# Nomi brevi in italiano per le tabelle (le descrizioni lunghe stanno in mp.MEASURES).
LABEL = dict(face_w_cheek="larghezza agli zigomi", face_h="altezza sopracciglia→mento", face_ratio="larghezza / altezza",
             jaw_w="mascella alla linea della bocca", third_mid="terzo medio (soprac.→base naso)", third_low="terzo basso (base naso→mento)",
             chin_w="larghezza del mento", chin_h="bocca→mento", chin_taper="mento / mascella (quanto si stringe)",
             chin_angle_deg="angolo della punta del mento", mouth_pos="bocca nel terzo basso", sym_chin_iod="mento fuori asse",
             brow_eye_l="soprac.→palpebra, sx foto", brow_eye_r="soprac.→palpebra, dx foto", brow_len_l="lunghezza soprac. sx foto",
             brow_len_r="lunghezza soprac. dx foto", brow_arch="arco delle sopracciglia", brow_thick="spessore delle sopracciglia",
             sym_brow_deg="dislivello sx/dx (gradi)", eyes_pos="occhi sotto le soprac. / altezza",
             eye_w_l="larghezza occhio sx foto", eye_w_r="larghezza occhio dx foto", eye_h_l="apertura occhio sx foto",
             eye_h_r="apertura occhio dx foto", eye_open_l="apertura/larghezza sx", eye_open_r="apertura/larghezza dx",
             inner_canthal="distanza angoli interni", outer_canthal="distanza angoli esterni", eye_tilt_deg="inclinazione (+ = esterno su)",
             sym_eye_w="occhio sx / dx", nose_len="lunghezza radice→base", nose_w="larghezza alle ali", sym_nose_iod="naso fuori asse",
             philtrum="base naso→labbro (filtro)", mouth_w="larghezza bocca", lip_up="labbro superiore", lip_low="labbro inferiore",
             sym_mouth_deg="inclinazione bocca (gradi)")

# Zone: box in unità IOD (origine fra gli occhi, y in basso), misure, contorni da disegnare, foto vere scelte a vista.
# Le vere seguono le esclusioni di misura_proporzioni (occhiali sugli occhi, barba sul mento, sorriso sulla bocca)
# e, dove si può, vengono da sessioni diverse.
C3 = ["io-muro-dorato-211acd0e.png", "io-selfie-a461b8b5.png", "io-libreria-54.jpg"]
ZONES = [
    dict(n=1, name="Contorno del viso e mascella", boxes=[(-1.45, -0.75, 1.45, 2.15)], polys="contour",
         measures=["face_w_cheek", "face_h", "face_ratio", "jaw_w", "third_mid", "third_low"], refs=C3),
    dict(n=2, name="Mento", boxes=[(-0.95, 0.8, 0.95, 2.1)], polys="contour+lips",
         measures=["chin_w", "chin_h", "chin_taper", "chin_angle_deg", "mouth_pos", "sym_chin_iod"],
         refs=["io-muro-dorato-211acd0e.png", "io-muro-dorato-7bc8b538.png", "io-selfie-a461b8b5.png"]),
    dict(n=3, name="Sopracciglia", boxes=[(-1.15, -0.62, 1.15, 0.22)], polys="brows+eyes",
         measures=["brow_eye_l", "brow_eye_r", "brow_len_l", "brow_len_r", "brow_arch", "brow_thick", "sym_brow_deg", "eyes_pos"],
         refs=["io-muro-dorato-211acd0e.png", "io-selfie-a461b8b5.png", "io-libreria-54.jpg"]),
    dict(n=4, name="Occhi: forma, apertura, palpebre", boxes=[(-0.95, -0.3, 0.95, 0.28)], polys="eyes",
         measures=["eye_w_l", "eye_w_r", "eye_h_l", "eye_h_r", "eye_open_l", "eye_open_r", "inner_canthal", "outer_canthal",
                   "eye_tilt_deg", "sym_eye_w"],
         refs=["io-muro-dorato-211acd0e.png", "io-muro-dorato-7bc8b538.png", "io-selfie-a461b8b5.png"]),
    dict(n=5, name="Iride: colore", iris=True, measures=[], refs=[]),
    dict(n=6, name="Naso", boxes=[(-0.62, -0.25, 0.62, 1.0)], polys="nose",
         measures=["nose_len", "nose_w", "sym_nose_iod", "third_mid"], refs=C3),
    dict(n=7, name="Bocca e labbra", boxes=[(-0.72, 0.7, 0.72, 1.45)], polys="lips",
         measures=["mouth_w", "lip_up", "lip_low", "philtrum", "mouth_pos", "sym_mouth_deg"],
         refs=["io-muro-dorato-211acd0e.png", "io-muro-dorato-7bc8b538.png", "io-rasato-2023-06-23-m01.jpg"]),
    dict(n=8, name="Fronte, attaccatura e capelli", boxes=[(-1.7, -2.45, 1.7, 0.2)], polys="brows",
         measures=["eyes_pos"], refs=["io-muro-dorato-211acd0e.png", "io-libreria-54.jpg", "io-rasato-2025-03-08-m08.jpg"]),
    dict(n=9, name="Orecchie e orecchino", boxes=[(-1.6, -0.5, -0.75, 1.0), (0.75, -0.5, 1.6, 1.0)], polys="none",
         measures=[], refs=["io-muro-dorato-7bc8b538.png", "io-selfie-a461b8b5.png", "io-libreria-54.jpg"]),
    dict(n=10, name="Pelle: nei, barba, texture", boxes=[(-1.25, -0.05, 1.25, 1.95)], polys="moles",
         measures=[], refs=["io-rasato-2025-03-08-m08.jpg", "io-selfie-a461b8b5.png", "io-muro-dorato-7bc8b538.png"]),
]
ZONE_COLORS = [(255, 80, 80), (255, 170, 40), (250, 230, 60), (120, 230, 90), (60, 220, 220), (80, 150, 255),
               (200, 110, 255), (255, 120, 200), (170, 255, 200), (255, 255, 255)]

# I 4 nei veri (io-identita-nei.png), nel sistema IOD della foto NON specchiata. Il n.1 misurato su
# muro-dorato-7bc8 e selfie-a461 (x 0.93, y 0.63-0.73); gli altri tre stimati dal foglio, a occhio.
MOLES = [(1, (0.93, 0.70), "neo in rilievo ~3 mm (misurato)"), (2, (0.36, 0.52), "puntino marrone (stima)"),
         (3, (0.78, 0.30), "puntino rossastro (stima)"), (4, (-0.88, 1.15), "neo scuro ~2 mm (stima)")]
NEI_SHEET = "io-identita-nei.png"
NEI_TILES = [(40, 1670, 640, 2268), (680, 1670, 1280, 2268), (1320, 1670, 1920, 2268), (1960, 1670, 2560, 2268)]

# Macro dell'iride: centro (frazione di larghezza/altezza) e raggio dell'iride (frazione della larghezza),
# presi a vista su una griglia il 2026-12-02.
IRIS_MACROS = [("io-occhio-01-2025-04-26.jpg", 0.600, 0.508, 0.290), ("io-occhio-02-2025-04-26.jpg", 0.589, 0.450, 0.200),
               ("io-occhio-07-2023-12-03.jpg", 0.596, 0.617, 0.098)]
IRIS_R_IOD = 0.093  # iride ~11.7 mm su IOD ~63 mm

def cache_path(gen):
    return os.path.join(CACHE_DIR, os.path.splitext(os.path.basename(gen))[0] + "-landmark.pkl")

def slim(r):
    return {k: r[k] for k in ("A", "fr", "g", "yaw", "pitch", "kps")}

def prepare(gen):
    """Un solo passaggio insightface (il Mac va in swap): tutto ciò che serve dopo finisce in cache."""
    R = mp.references()
    g = mp.load(gen)
    if g is None: raise SystemExit(f"{gen}: nessun viso")
    os.makedirs(CACHE_DIR, exist_ok=True)
    with open(cache_path(gen), "wb") as fh:
        pickle.dump(dict(gen=slim(g), refs={fn: slim(r) for fn, r in R.items()}), fh)
    print(f"{cache_path(gen)}: {len(R)} vere + {os.path.basename(gen)}")

# ---------- specchio ----------

def mirror_perm(R):
    """Permutazione dei 106 punti sotto lo specchio, dalla forma media (assegnamento ottimo, non vicino più vicino:
    con i punti fitti degli occhi il più vicino ne prende due uguali)."""
    from scipy.optimize import linear_sum_assignment
    M = np.mean([r["A"] for fn, r in R.items() if fn not in MIRRORED], 0)
    cost = np.linalg.norm((M * [-1, 1])[:, None] - M[None], axis=2)
    _, P = linear_sum_assignment(cost)
    return P

def unmirror(R):
    """Riporta le foto specchiate nell'orientamento vero: landmark specchiati e rinumerati, misure ricalcolate."""
    P = mirror_perm(R)
    ok = bool(np.all(P[P] == np.arange(len(P))))
    out = {}
    for fn, r in R.items():
        if fn in MIRRORED:
            A = np.empty_like(r["A"]); A[P] = r["A"] * [-1, 1]
            mid, a, d = r["fr"]
            out[fn] = dict(r, A=A, g=mp.geo(A), mirrored=True, fr=(mid, a, d))
        else:
            out[fn] = dict(r, mirrored=False)
    return out, ok

# ---------- geometria ----------

def warp(img, fr, box, s):
    """Ritaglio del box (unità IOD nel sistema degli occhi) a s pixel per IOD."""
    mid, a, d = fr
    c, sn = np.cos(-a), np.sin(-a)
    M = (s / d) * np.array([[c, -sn], [sn, c]])
    t = -M @ mid - s * np.array(box[:2])
    W, H = int(round((box[2] - box[0]) * s)), int(round((box[3] - box[1]) * s))
    src = img
    k = d / s
    if k > 1.6:  # rimpicciolimento forte: prima un resize a media (warpAffine non fa INTER_AREA)
        src = cv2.resize(img, None, fx=1 / k * 1.25, fy=1 / k * 1.25, interpolation=cv2.INTER_AREA)
        sc = src.shape[1] / img.shape[1]
        M = M / sc
    return cv2.warpAffine(src, np.c_[M, t], (W, H), flags=cv2.INTER_CUBIC, borderValue=(24, 24, 24))

def to_panel(P, box, s): return (P - np.array(box[:2])) * s

POLYS = {
    "contour": [(mp.CONTOUR, False)],
    "lips": [(mp.LIPS_OUT, True), (mp.LIPS_IN, True)],
    "brows": [(mp.BROW_L["poly"], True), (mp.BROW_R["poly"], True)],
    "eyes": [(mp.EYE_L["poly"], True), (mp.EYE_R["poly"], True)],
    "nose": [(l, False) for l in mp.NOSE_LINES],
    "moles": [],
    "none": [],
}
def polys_for(key):
    out = []
    for k in key.split("+"): out += POLYS[k]
    return out

def draw_polys(img, P, key, col, th):
    for idx, closed in polys_for(key):
        cv2.polylines(img, [np.round(P[idx] * 4).astype(np.int32)], closed, col, th, cv2.LINE_AA, shift=2)

# ---------- testo ----------

_fonts = {}
def font(sz, bold=False):
    k = (sz, bold)
    if k not in _fonts: _fonts[k] = ImageFont.truetype(FONT_B if bold else FONT, sz)
    return _fonts[k]

def wrap(d, text, f, width):
    lines = []
    for para in text.split("\n"):
        cur = ""
        for w in para.split(" "):
            t = (cur + " " + w).strip()
            if d.textlength(t, font=f) <= width: cur = t
            else: lines.append(cur); cur = w
        lines.append(cur)
    return lines

def bgr2pil(im): return Image.fromarray(cv2.cvtColor(im, cv2.COLOR_BGR2RGB))

# ---------- misure ----------

def stats_fixed(R):
    S = mp.stats(R)
    return S

def fmt_v(k, v): return f"{v:+.2f}" if k.endswith("iod") else (f"{v:.1f}°" if k.endswith("deg") else f"{v:.3f}")

def row_status(k, v, s, light_zone):
    d = mp.delta(k, v, s)
    typ = mp.MEASURES[k][1]
    out_by = max(s["lo"] - v, v - s["hi"], 0)
    out_pct = 100 * out_by / abs(s["mean"]) if typ == "rel" else out_by
    shift = BAND_SHIFT.get(k, 0)
    if s["noisy"] and out_pct > 2 * shift:
        # le vere variano molto, ma la generata sta oltre anche la più estrema: questo conta
        st, sev = (f"FUORI di {out_pct:.0f}% oltre la più estrema (vere molto variabili)" if typ == "rel"
                   else f"FUORI di {out_pct:.2g} oltre la più estrema (vere molto variabili)"), 2
    elif s["noisy"]: st, sev = "le vere variano troppo: non giudica", 0
    elif k in mp.LUCE: st, sev = "falsata dalla luce a banda: non giudica", 0
    elif out_by == 0: st, sev = "nei limiti", 0
    elif out_pct <= shift: st, sev = f"appena fuori, dentro l'errore della luce (±{shift:g}{'%' if typ == 'rel' else ''})", 1
    else: st, sev = f"FUORI di {out_pct:.0f}% oltre il bordo" if typ == "rel" else f"FUORI di {out_pct:.2g} oltre il bordo", 2
    return dict(k=k, v=v, d=d, st=st, sev=sev, out_pct=out_pct)

def auto_verdict(rows):
    bad = [r for r in rows if r["sev"] == 2]
    if not rows: return "Nessuna misura per questa zona: giudizio solo a vista."
    if not bad: return "Nei limiti delle foto vere su tutte le misure che giudicano."
    words = []
    for r in sorted(bad, key=lambda r: -r["out_pct"])[:3]:
        verso = "più" if r["d"] > 0 else "meno"
        words.append(f"{LABEL[r['k']]} {verso} ({mp.fmt_d(r['k'], r['d'])})")
    return "Diverso: " + ", ".join(words) + "."

# ---------- tavole ----------

W = 1900
BG = (18, 18, 20)

def grid_layout(aspect, n, max_h):
    best = None
    for cols in (5, 3, 2):
        rows = -(-n // cols)
        pw = (W - 40 - (cols - 1) * 12) / cols
        ph = pw / aspect
        tot = rows * (ph + 34) + (rows - 1) * 12
        sc = min(1.0, max_h / tot)
        area = (pw * sc) * (ph * sc)
        if best is None or area > best[0]: best = (area, cols, rows, int(pw * sc), int(ph * sc))
    return best[1:]

HEAD = ["misura (unità: distanza fra gli occhi)", "v783", "foto vere min–max (n)", "scarto", "esito"]

def compose(title, subtitle, panels, table_rows, verdict, light, footer=None, extra_row=None, max_h=1300, head=HEAD):
    """panels: lista di (immagine BGR, etichetta). Tutti dello stesso formato."""
    aspect = panels[0][0].shape[1] / panels[0][0].shape[0]
    cols, rows, pw, ph = grid_layout(aspect, len(panels), max_h)
    head_h = 118
    grid_h = rows * (ph + 34) + (rows - 1) * 12
    extra_h = 0
    if extra_row is not None:
        ex_imgs, ex_title = extra_row
        ew = (W - 40 - (len(ex_imgs) - 1) * 12) // len(ex_imgs)
        eh = int(ew * ex_imgs[0][0].shape[0] / ex_imgs[0][0].shape[1])
        extra_h = 44 + eh + 34
    tmp = ImageDraw.Draw(Image.new("RGB", (10, 10)))
    vlines = wrap(tmp, verdict, font(30, True), W - 80)
    llines = wrap(tmp, light, font(23), W - 80) if light else []
    flines = wrap(tmp, footer, font(20), W - 80) if footer else []
    table_h = (46 + 33 * len(table_rows)) if table_rows else 0
    H = head_h + grid_h + extra_h + 26 + table_h + 20 + 40 * len(vlines) + 31 * len(llines) + 26 * len(flines) + 40
    canvas = Image.new("RGB", (W, int(H)), BG); d = ImageDraw.Draw(canvas)
    d.text((20, 18), title, font=font(46, True), fill=(245, 245, 245))
    d.text((20, 74), subtitle, font=font(23), fill=(170, 170, 175))
    x0 = (W - (cols * pw + (cols - 1) * 12)) // 2
    for i, (im, lab) in enumerate(panels):
        r, c = divmod(i, cols)
        x, y = x0 + c * (pw + 12), head_h + r * (ph + 34 + 12)
        canvas.paste(bgr2pil(cv2.resize(im, (pw, ph), interpolation=cv2.INTER_AREA if im.shape[1] > pw else cv2.INTER_CUBIC)), (x, y))
        d.text((x, y + ph + 5), lab, font=font(22, i == 0), fill=(255, 210, 90) if i == 0 else (215, 215, 220))
    y = head_h + grid_h
    if extra_row is not None:
        d.text((20, y + 10), ex_title, font=font(25, True), fill=(235, 235, 235)); y += 44
        for i, (im, lab) in enumerate(ex_imgs):
            x = 20 + i * (ew + 12)
            canvas.paste(bgr2pil(cv2.resize(im, (ew, eh), interpolation=cv2.INTER_AREA)), (x, y))
            d.text((x, y + eh + 5), lab, font=font(21), fill=(215, 215, 220))
        y += eh + 34
    y += 26
    if table_rows:
        cx = [20, 520, 700, 1000, 1150]
        for c, t in zip(cx, head):
            d.text((c, y), t, font=font(22, True), fill=(160, 160, 170))
        y += 36
        for r in table_rows:
            col = {0: (210, 210, 215), 1: (240, 200, 110), 2: (255, 110, 100)}[r["sev"]]
            vals = [r["label"], r["vtxt"], r["rtxt"], r["dtxt"], r["st"]]
            for c, t in zip(cx, vals): d.text((c, y), t, font=font(24, c in (20,) and r["sev"] == 2), fill=col)
            y += 33
        y += 10
    for l in vlines: d.text((20, y), l, font=font(30, True), fill=(255, 255, 255)); y += 40
    for l in llines: d.text((20, y), l, font=font(23), fill=(140, 200, 255)); y += 31
    for l in flines: d.text((20, y + 6), l, font=font(20), fill=(140, 140, 150)); y += 26
    return canvas

def table(zone, g, S):
    rows = []
    for k in zone["measures"]:
        s = S[k]; r = row_status(k, g[k], s, False)
        r.update(label=LABEL[k], vtxt=fmt_v(k, g[k]), rtxt=f"{fmt_v(k, s['lo'])} – {fmt_v(k, s['hi'])} ({s['n']})",
                 dtxt=mp.fmt_d(k, r["d"]))
        rows.append(r)
    return rows

class Ctx:
    def __init__(s, gen_path, cache):
        C = pickle.load(open(cache, "rb"))
        s.R, s.mirror_ok = unmirror(C["refs"])
        s.S = stats_fixed(s.R)
        s.M = mp.mean_shape(s.R) if s.mirror_ok else mp.mean_shape({k: v for k, v in s.R.items() if not v["mirrored"]})
        s.gen = C["gen"]; s.gen_img = cv2.imread(gen_path); s.name = os.path.splitext(os.path.basename(gen_path))[0]
        s._imgs = {}
    def img(s, fn):
        if fn not in s._imgs: s._imgs[fn] = cv2.imread(os.path.join(mp.REFS, fn))
        return s._imgs[fn]
    def crop_ref(s, fn, box, sc):
        r = s.R[fn]
        if not r["mirrored"]: return warp(s.img(fn), r["fr"], box, sc)
        # specchiata: si ritaglia il box speculare e si ribalta, così il lato dell'orecchino torna a destra
        mb = (-box[2], box[1], -box[0], box[3])
        return cv2.flip(warp(s.img(fn), r["fr"], mb, sc), 1)

def ref_label(ctx, fn):
    r = ctx.R[fn]
    return f"vera · {fn[3:].rsplit('.', 1)[0][:24]}{' (raddrizzata)' if r['mirrored'] else ''}"

def zone_panels(ctx, z, ppi):
    boxes = z["boxes"]; refs = [f for f in z["refs"] if f in ctx.R]
    def multi(fn_crop):
        parts = [fn_crop(b) for b in boxes]
        if len(parts) == 1: return parts[0]
        sep = np.full((parts[0].shape[0], 40, 3), 18, np.uint8)
        return np.hstack([parts[0], sep, parts[1]])
    gen_c = multi(lambda b: warp(ctx.gen_img, ctx.gen["fr"], b, ppi))
    ref_c = [multi(lambda b, fn=fn: ctx.crop_ref(fn, b, ppi)) for fn in refs]
    panels = [(gen_c, ctx.name)] + [(c, ref_label(ctx, fn)) for c, fn in zip(ref_c, refs)]
    # sovrapposizione: 50% generata + 50% media delle tre vere (in grigi), contorni rosso = generata, verde = forma media vera
    gray = lambda im: cv2.cvtColor(cv2.cvtColor(im, cv2.COLOR_BGR2GRAY), cv2.COLOR_GRAY2BGR).astype(np.float32)
    mean_ref = np.mean([gray(c) for c in ref_c], 0)
    def norm(im):  # stessa luminosità media: la generata è molto più scura delle vere
        m = im.mean(); return np.clip(im * (110 / max(m, 1)), 0, 255)
    ov = (0.5 * norm(gray(gen_c)) + 0.5 * norm(mean_ref)).astype(np.uint8)
    if z["polys"] == "moles":
        ov = brighten(gen_c)
        for b_i, b in enumerate(boxes):
            for n, (mx, my), _ in MOLES:
                p = to_panel(np.array([mx, my]), b, ppi)
                cv2.circle(ov, tuple(np.round(p).astype(int)), int(0.08 * ppi), (60, 230, 60), 5, cv2.LINE_AA)
                cv2.putText(ov, str(n), tuple((p + [0.1 * ppi, -0.07 * ppi]).astype(int)), 0, 2.2, (60, 230, 60), 5, cv2.LINE_AA)
        panels.append((ov, f"{ctx.name} schiarita · cerchi verdi = dove stanno i nei veri"))
        return panels
    xoff = 0
    for b in boxes:
        w = int(round((b[2] - b[0]) * ppi))
        sub = ov[:, xoff:xoff + w]
        draw_polys(sub, to_panel(ctx.M, b, ppi), z["polys"], (60, 220, 60), 3)
        draw_polys(sub, to_panel(ctx.gen["A"], b, ppi), z["polys"], (60, 60, 255), 3)
        xoff += w + 40
    panels.append((ov, "sovrapposizione · rosso = v783, verde = media vere"))
    panels.append((brighten(gen_c), f"{ctx.name} schiarita (solo per vedere le ombre)"))
    return panels

def brighten(im):
    """La generata ha la luce a banda: sotto gli occhi è quasi nera. Schiarita per guardarci dentro, non per misurare."""
    lab = cv2.cvtColor(im, cv2.COLOR_BGR2LAB)
    L = lab[..., 0].astype(np.float32) / 255
    lab[..., 0] = np.clip(255 * L ** 0.45, 0, 255).astype(np.uint8)
    lab[..., 0] = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(4, 4)).apply(lab[..., 0])
    return cv2.cvtColor(lab, cv2.COLOR_LAB2BGR)

def find_iris(crop, c0, r):
    """Il landmark del centro occhio non sta sempre sull'iride: si cerca il disco più scuro nei dintorni."""
    g = cv2.GaussianBlur(cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY), (0, 0), r * 0.15).astype(np.float32)
    yy, xx = np.mgrid[0:g.shape[0], 0:g.shape[1]]
    best = None
    for dy in np.linspace(-0.5 * r, 0.5 * r, 11):
        for dx in np.linspace(-0.7 * r, 0.7 * r, 15):
            m = np.hypot(xx - c0[0] - dx, yy - c0[1] - dy) < 0.85 * r
            v = g[m].mean()
            if best is None or v < best[0]: best = (v, (c0[0] + dx, c0[1] + dy))
    return best[1]

def iris_colour(img, c, r):
    """Mediana Lab dell'anello dell'iride (fra pupilla e bordo), senza riflessi né pupilla."""
    h, w = img.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w]
    rr = np.hypot(xx - c[0], yy - c[1])
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB).astype(np.float32)
    L = lab[..., 0] * 100 / 255; a = lab[..., 1] - 128; b = lab[..., 2] - 128
    m = (rr > 0.45 * r) & (rr < 0.88 * r) & (L > 12) & (L < 85)
    if m.sum() < 30: return None
    Lm, am, bm = float(np.median(L[m])), float(np.median(a[m])), float(np.median(b[m]))
    return dict(L=Lm, a=am, b=bm, C=float(np.hypot(am, bm)), h=float(np.degrees(np.arctan2(bm, am))), n=int(m.sum()))

def lab_to_bgr(c):
    lab = np.uint8([[[c["L"] * 255 / 100, c["a"] + 128, c["b"] + 128]]])
    return cv2.cvtColor(lab, cv2.COLOR_LAB2BGR)[0, 0].tolist()

def hue_word(c):
    h = c["h"]
    if c["C"] < 8: return "quasi grigio: luce fredda, tinta non giudicabile"
    return "verde" if h > 100 else "verde-oliva" if h > 85 else "nocciola-oliva" if h > 72 else "nocciola-ambra" if h > 60 else "ambra-marrone"

def iris_board(ctx, verdict, light):
    S = 700
    panels, cols = [], []
    A = ctx.gen["A"]; mid, a, d = ctx.gen["fr"]
    for idx, side in ((38, "occhio sx foto"), (88, "occhio dx foto")):
        box = (A[idx][0] - 0.22, A[idx][1] - 0.22, A[idx][0] + 0.22, A[idx][1] + 0.22)
        crop = warp(ctx.gen_img, ctx.gen["fr"], box, S / 0.44)
        rr = IRIS_R_IOD * S / 0.44; cc = find_iris(crop, (S / 2, S / 2), rr)
        col = iris_colour(crop, cc, rr); cols.append((f"{ctx.name} {side}", col))
        vis = crop.copy(); cv2.circle(vis, (int(cc[0]), int(cc[1])), int(rr * 0.45), (255, 255, 255), 1, cv2.LINE_AA)
        cv2.circle(vis, (int(cc[0]), int(cc[1])), int(rr * 0.88), (255, 255, 255), 1, cv2.LINE_AA)
        panels.append((vis, f"{ctx.name} · {side} (ingrandito)"))
    for fn, fx, fy, fr in IRIS_MACROS:
        im = ctx.img(fn); h, w = im.shape[:2]; r = fr * w; c = (fx * w, fy * h)
        half = 1.7 * r
        x0, y0 = int(c[0] - half), int(c[1] - half)
        pad = cv2.copyMakeBorder(im, int(half), int(half), int(half), int(half), cv2.BORDER_CONSTANT, value=(24, 24, 24))
        crop = pad[y0 + int(half): y0 + int(half) + int(2 * half), x0 + int(half): x0 + int(half) + int(2 * half)]
        crop = cv2.resize(crop, (S, S), interpolation=cv2.INTER_AREA)
        k = S / (2 * half); cc = (S / 2, S / 2); rr = r * k
        col = iris_colour(crop, cc, rr); cols.append((f"vera {fn[3:12]}", col))
        vis = crop.copy(); cv2.circle(vis, (int(cc[0]), int(cc[1])), int(rr * 0.45), (255, 255, 255), 1, cv2.LINE_AA)
        cv2.circle(vis, (int(cc[0]), int(cc[1])), int(rr * 0.88), (255, 255, 255), 1, cv2.LINE_AA)
        panels.append((vis, f"vera · macro {fn[3:12]}"))
    # sesto pannello: campioni del colore mediano dell'anello
    sw = np.full((S, S, 3), 24, np.uint8); n = len(cols); hh = S // n
    for i, (lab, c) in enumerate(cols):
        if c: sw[i * hh + 6:(i + 1) * hh - 6, 10:S // 2] = lab_to_bgr(c)
        cv2.putText(sw, lab.replace("occhio ", ""), (S // 2 + 14, i * hh + hh // 2 + 10), 0, 0.95, (220, 220, 220), 2, cv2.LINE_AA)
    panels.append((sw, "colore mediano dell'anello (vedi tabella)"))
    rows = []
    for lab, c in cols:
        if not c: continue
        rows.append(dict(label=lab, vtxt=f"L {c['L']:.0f}", rtxt=f"croma {c['C']:.0f} · tinta {c['h']:.0f}°",
                         dtxt="", st=hue_word(c), sev=0))
    img = compose(f"5 · Iride: colore", f"{ctx.name} ingrandita sull'iride accanto alle macro vere io-occhio-01/02/07 · "
                  f"anello bianco = zona misurata (fra pupilla e bordo, senza riflessi)",
                  panels, rows, verdict, light, footer="Colonne: luminosità L (0-100), croma = quanto è saturo, tinta in gradi "
                  "(60 ambra-marrone, 75 nocciola, 90 oliva, 110 verde). Ogni foto ha il suo bilanciamento del bianco: "
                  "la tinta si confronta a grandi linee, la croma è più affidabile.",
                  head=["campione", "luminosità", "croma · tinta", "", "colore a parole"])
    return img, cols

def zone_board(ctx, z, verdict, light):
    boxes = z["boxes"]
    tot_w = sum(b[2] - b[0] for b in boxes)
    ppi = 1300 / tot_w if tot_w < 2.0 else 900 / tot_w  # abbastanza pixel per non perdere dettaglio al resize
    panels = zone_panels(ctx, z, ppi)
    rows = table(z, ctx.gen["g"], ctx.S)
    extra = None
    if z["n"] == 10:
        sheet = ctx.img(NEI_SHEET)
        if sheet is not None:
            tiles = [sheet[y0:y1, x0:x1] for x0, y0, x1, y1 in NEI_TILES]
            extra = ([(t, f"{n} · {lab}") for t, (n, _, lab) in zip(tiles, MOLES)],
                     "I 4 nei veri da vicino (io-identita-nei.png, foto vera rasato)")
    sub = (f"{ctx.name} a sinistra · 3 foto vere frontali allineate sugli occhi alla stessa scala · "
           f"poi la sovrapposizione")
    return compose(f"{z['n']} · {z['name']}", sub, panels, rows, verdict or auto_verdict(rows), light, extra_row=extra), rows

def overview(ctx, verdicts):
    """Panoramica: ogni zona disegnata sulla sua forma (non un rettangolo), con il numero a margine e una linea
    che lo collega; a destra la legenda con il verdetto breve."""
    S = 1500; img = cv2.resize(ctx.gen_img, (S, S), interpolation=cv2.INTER_CUBIC)
    k = S / ctx.gen_img.shape[1]
    mid, a, d = ctx.gen["fr"]
    Rm = np.array([[np.cos(a), -np.sin(a)], [np.sin(a), np.cos(a)]])
    to_img = lambda p: (np.asarray(p, float) * d @ Rm.T + mid) * k
    A = ctx.gen["A"]; u = d * k  # pixel per IOD nella panoramica
    pil = bgr2pil(brighten(img)); dr = ImageDraw.Draw(pil)
    line = lambda idx, col, closed=False, w=4: dr.line([tuple(p) for p in to_img(A[idx + ([idx[0]] if closed else [])])], fill=col, width=w, joint="curve")
    def ell(c, rx, ry, col, w=4):
        c = to_img(c); dr.ellipse([c[0] - rx * u, c[1] - ry * u, c[0] + rx * u, c[1] + ry * u], outline=col, width=w)
    col = dict(zip([z["n"] for z in ZONES], ZONE_COLORS))
    line(mp.CL[4:] + [mp.CHIN] + mp.CR[::-1][:-4], col[1])
    line(mp.CL[12:] + [mp.CHIN] + mp.CR[::-1][:4], col[2], w=8)
    line(mp.BROW_L["poly"], col[3], True); line(mp.BROW_R["poly"], col[3], True)
    line(mp.EYE_L["poly"], col[4], True); line(mp.EYE_R["poly"], col[4], True)
    for idx in (38, 88): ell(A[idx], IRIS_R_IOD * 0.9, IRIS_R_IOD * 0.9, col[5], 3)
    for l in mp.NOSE_LINES: line(l, col[6])
    line(mp.LIPS_OUT, col[7], True)
    q = to_img([[-1.05, -2.2], [1.05, -0.62]]); dr.rounded_rectangle([*q[0], *q[1]], 30, outline=col[8], width=4)
    for sx in (-1, 1): ell([sx * 1.16, 0.22], 0.2, 0.42, col[9])
    for n, (mx, my), _ in MOLES: ell([mx, my], 0.07, 0.07, col[10], 4)
    # numeri a margine: sinistra e destra, collegati alla forma
    targets = {1: A[mp.CL[11]], 2: A[mp.CHIN], 3: A[49], 4: A[mp.EYE_L["out"]], 5: A[88], 6: A[mp.ALA_R], 7: A[mp.MOUTH_R],
               8: np.array([-0.7, -1.6]), 9: np.array([-1.3, 0.35]), 10: np.array(MOLES[0][1])}
    sides = {"l": [8, 3, 4, 9, 1], "r": [5, 6, 10, 7, 2]}
    for side, ns in sides.items():
        pts = sorted(((to_img(targets[n]), n) for n in ns), key=lambda t: t[0][1])
        last = -1e9
        for p, n in pts:
            y = max(p[1] - 22, last + 62); last = y
            x = 24 if side == "l" else S - 24 - 64
            hook = (x + 64, y + 22) if side == "l" else (x, y + 22)
            dr.line([hook, tuple(p)], fill=col[n], width=3)
            dr.rounded_rectangle([x, y, x + 64, y + 44], 9, fill=col[n])
            dr.text((x + 32, y + 22), str(n), font=font(32, True), fill=(10, 10, 10), anchor="mm")
    canvas = Image.new("RGB", (W + 100, S + 150), BG); d2 = ImageDraw.Draw(canvas)
    d2.text((20, 18), f"Differenze {ctx.name} · foto vere — le zone", font=font(46, True), fill=(245, 245, 245))
    d2.text((20, 76), f"{ctx.name} schiarita per vedere le zone al buio · ogni numero è una tavola: "
            "sfoglia le versioni con le frecce (v1 = zona 1 … v10 = zona 10)", font=font(23), fill=(170, 170, 175))
    canvas.paste(pil, (20, 130))
    x0, y = S + 50, 140
    for z in ZONES:
        c = col[z["n"]]
        d2.rounded_rectangle([x0, y, x0 + 44, y + 34], 6, fill=c)
        d2.text((x0 + 22, y + 17), str(z["n"]), font=font(24, True), fill=(10, 10, 10), anchor="mm")
        d2.text((x0 + 56, y + 2), z["name"], font=font(24, True), fill=(240, 240, 240))
        y += 38
        v = verdicts.get(str(z["n"]), {}).get("short", "")
        for l in wrap(d2, v, font(21), W + 100 - x0 - 72):
            d2.text((x0 + 56, y), l, font=font(21), fill=(190, 190, 195)); y += 26
        y += 16
    return canvas

def boards(gen, out_dir, verdicts_path=None):
    cache = cache_path(gen)
    if not os.path.exists(cache): raise SystemExit(f"manca {cache}: prima --prepara {gen}")
    verdicts = json.load(open(verdicts_path)) if verdicts_path else {}
    ctx = Ctx(gen, cache)
    os.makedirs(out_dir, exist_ok=True)
    print(f"specchio: permutazione {'ok' if ctx.mirror_ok else 'NON involutiva, forma media senza le specchiate'}; "
          f"raddrizzate: {', '.join(sorted(f for f in ctx.R if ctx.R[f]['mirrored']))}")
    summary = {}
    for z in ZONES:
        v = verdicts.get(str(z["n"]), {})
        if z.get("iris"):
            img, cols = iris_board(ctx, v.get("verdict", "Colore dell'iride: confronto a vista e per croma/tinta."), v.get("light", ""))
            summary[z["n"]] = [(lab, c) for lab, c in cols]
        else:
            img, rows = zone_board(ctx, z, v.get("verdict"), v.get("light", ""))
            summary[z["n"]] = [(r["k"], round(r["d"], 1), r["sev"]) for r in rows]
        p = os.path.join(out_dir, f"tavola-{z['n']:02d}.png"); img.save(p, optimize=True)
        print(p, img.size)
    ov = overview(ctx, verdicts); p = os.path.join(out_dir, "tavola-00.png"); ov.save(p, optimize=True); print(p, ov.size)
    for n, s in summary.items(): print(n, s)

if __name__ == "__main__":
    a = sys.argv[1:]
    if a[:1] == ["--prepara"]: prepare(a[1])
    elif a[:1] == ["--tavole"]:
        vp = a[a.index("--verdetti") + 1] if "--verdetti" in a else None
        boards(a[1], a[2], vp)
    else: print(__doc__); sys.exit(1)
