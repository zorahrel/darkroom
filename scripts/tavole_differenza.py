"""Tavole di differenza: una versione generata contro le foto vere di Attilio, una tavola per zona del viso.

  tavole_differenza.py --prepara GEN.png         landmark di GEN e delle foto evidenziate in cache (insightface, lento)
  tmp-lab/venv-seg/bin/python scripts/segmenta_persona.py tmp-lab/tavole/seg GEN.png FOTO...
                                                 sagome per collo e attaccatura (venv a parte, vedi quello script)
  tavole_differenza.py --griglia GEN.png OUT BOX FOTO...
                                                 ritagli con la griglia in unità IOD, per leggere a vista nei e orecchie
  tavole_differenza.py --tavole GEN.png OUT_DIR [--verdetti FILE.json]
                                                 tavola-00 (panoramica) .. tavola-12 dalla cache

Perché esiste: misura_proporzioni.py dice «brow_eye -30%», ma per scegliere cosa correggere serve vedere
la zona e il collegamento: la foto vera e la generata affiancate alla stessa scala (similitudine sui centri
degli occhi), una linea fra ogni coppia di punti omologhi e su ognuna cosa manca o cambia sulla generata.

Foto vere: SOLO quelle evidenziate da Attilio (misura_proporzioni.references(solo=True)), già raddrizzate
se specchiate; le misure usano le frontali, le altre si mostrano soltanto. Le macro dell'occhio vengono dal
suo rullino e servono solo per l'iride. Un intervallo con meno di 3 foto valide non si inventa: la tavola
lo dice. I millimetri sono stimati con la distanza fra i centri degli occhi a 63 mm.

--verdetti: JSON {"1": {"short": "...", "verdict": "...", "light": "..."}, ...} scritto a vista; senza,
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
SEG_DIR = os.path.join(CACHE_DIR, "seg")
FONT = "/System/Library/Fonts/Supplemental/Arial.ttf"
FONT_B = "/System/Library/Fonts/Supplemental/Arial Bold.ttf"
FONT_U = "/System/Library/Fonts/Supplemental/Arial Unicode.ttf"  # l'unica Arial con i numeri cerchiati ①-⑳
MM = 63.0        # mm per IOD: stima, distanza fra i centri degli occhi di un uomo adulto
TOL_MM = 1.5     # oltre il bordo delle vere ma entro questo: «al limite» (rumore dei landmark e della luce)
DARK = 14        # mediana dei grigi (0-255) sotto cui un punto della generata originale non si vede
DARK_EDGE = 5    # ... e contrasto (deviazione) sotto cui nemmeno un bordo contro lo sfondo si legge
BRIGHT_EDGE = 12 # contrasto minimo nella versione schiarita perché un punto al buio si legga lo stesso

# Quanto la luce a banda sposta ogni misura sulla stessa foto vera (misura_proporzioni.py --banda, 2026-12-02).
BAND_SHIFT = dict(face_w_cheek=3, face_h=5, face_ratio=2, jaw_w=4, chin_w=6, chin_h=6, chin_taper=3, chin_angle_deg=2.0,
                  eye_w_l=5, eye_w_r=3, eye_h_l=5, eye_h_r=5, eye_open_l=4, eye_open_r=5, inner_canthal=3, outer_canthal=1,
                  eye_tilt_deg=1.0, brow_eye_l=5, brow_eye_r=8, brow_len_l=7, brow_len_r=6, brow_arch=28, brow_thick=8,
                  nose_len=8, nose_w=4, philtrum=29, mouth_w=5, lip_up=33, lip_low=26, third_mid=4, third_low=4, mouth_pos=4,
                  eyes_pos=6, sym_eye_w=3, sym_brow_deg=0.4, sym_mouth_deg=1.4, sym_nose_iod=0.02, sym_chin_iod=0.02,
                  eye_chin=5, nose_pos_e=4, mouth_pos_e=4, jaw_eye_chin=4)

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
             sym_mouth_deg="inclinazione bocca (gradi)", eye_chin="occhi→mento", nose_pos_e="base naso in occhi→mento",
             mouth_pos_e="bocca in occhi→mento", jaw_eye_chin="mascella / (occhi→mento)")

def short(fn): return fn[3:].rsplit(".", 1)[0]

# ---------- cache ----------

def cache_path(gen):
    return os.path.join(CACHE_DIR, os.path.splitext(os.path.basename(gen))[0] + "-landmark.pkl")

def slim(r):
    return {k: r[k] for k in ("A", "fr", "g", "yaw", "pitch", "kps", "bbox", "mirrored", "frontal") if k in r}

def prepare(gen):
    """Un solo passaggio insightface (il Mac va in swap): tutto ciò che serve dopo finisce in cache."""
    R = mp.references(solo=True, tutte=True)
    g = mp.load(gen)
    if g is None: raise SystemExit(f"{gen}: nessun viso")
    os.makedirs(CACHE_DIR, exist_ok=True)
    with open(cache_path(gen), "wb") as fh:
        pickle.dump(dict(gen=slim(g), refs={fn: slim(r) for fn, r in R.items()}), fh)
    print(f"{cache_path(gen)}: {len(R)} vere evidenziate ({sum(r['frontal'] for r in R.values())} frontali) + {os.path.basename(gen)}")

# ---------- geometria ----------

def warp(img, fr, box, s, nearest=False):
    """Ritaglio del box (unità IOD nel sistema degli occhi) a s pixel per IOD."""
    mid, a, d = fr
    c, sn = np.cos(-a), np.sin(-a)
    M = (s / d) * np.array([[c, -sn], [sn, c]])
    t = -M @ mid - s * np.array(box[:2])
    W_, H_ = int(round((box[2] - box[0]) * s)), int(round((box[3] - box[1]) * s))
    src = img
    k = d / s
    if k > 1.6 and not nearest:  # rimpicciolimento forte: prima un resize a media (warpAffine non fa INTER_AREA)
        src = cv2.resize(img, None, fx=1 / k * 1.25, fy=1 / k * 1.25, interpolation=cv2.INTER_AREA)
        M = M / (src.shape[1] / img.shape[1])
    return cv2.warpAffine(src, np.c_[M, t], (W_, H_), flags=cv2.INTER_NEAREST if nearest else cv2.INTER_CUBIC,
                          borderValue=0 if nearest else (24, 24, 24))

def iod_to_img(P, fr):
    mid, a, d = fr; Rm = np.array([[np.cos(a), -np.sin(a)], [np.sin(a), np.cos(a)]])
    return np.asarray(P, float) * d @ Rm.T + mid

def to_panel(P, box, s): return (np.asarray(P, float) - np.array(box[:2])) * s

POLYS = {
    "contour": [(mp.CONTOUR, False)], "lips": [(mp.LIPS_OUT, True), (mp.LIPS_IN, True)],
    "brows": [(mp.BROW_L["poly"], True), (mp.BROW_R["poly"], True)],
    "eyes": [(mp.EYE_L["poly"], True), (mp.EYE_R["poly"], True)],
    "nose": [(l, False) for l in mp.NOSE_LINES], "moles": [], "none": [],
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

def brighten(im):
    """La generata ha la luce a banda: sotto gli occhi è quasi nera. Schiarita per guardarci dentro, non per misurare."""
    lab = cv2.cvtColor(im, cv2.COLOR_BGR2LAB)
    L = lab[..., 0].astype(np.float32) / 255
    lab[..., 0] = np.clip(255 * L ** 0.45, 0, 255).astype(np.uint8)
    lab[..., 0] = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(4, 4)).apply(lab[..., 0])
    return cv2.cvtColor(lab, cv2.COLOR_LAB2BGR)

# ---------- contesto ----------

class Ctx:
    def __init__(s, gen_path, cache):
        C = pickle.load(open(cache, "rb"))
        s.RA = mp.own_only(C["refs"])                         # le evidenziate sue, raddrizzate (anche da cache vecchie)
        s.R = {fn: r for fn, r in s.RA.items() if r["frontal"]}  # quelle che misurano
        s.S = mp.stats(s.RA)
        s.M = mp.mean_shape(s.R)
        s.gen = C["gen"]; s.gen_img = cv2.imread(gen_path); s.name = os.path.splitext(os.path.basename(gen_path))[0]
        s.gen_gray = cv2.cvtColor(s.gen_img, cv2.COLOR_BGR2GRAY)
        s._imgs, s._masks = {}, {}
    def img(s, fn):
        if fn not in s._imgs:
            im = cv2.imread(os.path.join(mp.REFS, fn))
            s._imgs[fn] = cv2.flip(im, 1) if fn in mp.MIRRORED and im is not None else im
        return s._imgs[fn]
    def rec(s, key): return s.gen if key is None else s.RA[key]
    def A(s, key): return s.rec(key)["A"]
    def crop_ref(s, fn, box, sc): return warp(s.img(fn), s.RA[fn]["fr"], box, sc)
    def crop_gen(s, box, sc): return warp(s.gen_img, s.gen["fr"], box, sc)
    MBOX, MS = (-2.4, -3.4, 2.4, 4.4), 160  # classi della sagoma nel sistema degli occhi, 160 px per IOD
    def mask(s, key):
        """Classi della sagoma (segmenta_persona.py) nel sistema IOD standard; None se manca."""
        if key not in s._masks:
            name = s.name if key is None else os.path.splitext(key)[0]
            p = os.path.join(SEG_DIR, name + ".png")
            m = cv2.imread(p, cv2.IMREAD_UNCHANGED) if os.path.exists(p) else None
            s._masks[key] = None if m is None else warp(m, s.rec(key)["fr"], s.MBOX, s.MS, nearest=True)
        return s._masks[key]
    def valid(s, excl): return [fn for fn in s.R if fn not in excl]
    def visible(s, P, edge=False):
        """Si vede nella generata ORIGINALE (non nera, o un bordo con contrasto)? «ok». Solo schiarendola
        compare una struttura? «schiarita»: si misura ma si dice. Neanche schiarita? «no»."""
        c = iod_to_img(P, s.gen["fr"]); r = max(4, int(0.05 * s.gen["fr"][2]))
        x, y = int(c[0]), int(c[1]); sl = (slice(max(0, y - r), y + r), slice(max(0, x - r), x + r))
        g = s.gen_gray[sl]
        if g.size == 0: return "no"
        if float(np.median(g)) >= DARK or (edge and float(g.std()) >= DARK_EDGE): return "ok"
        if not hasattr(s, "_bright"): s._bright = cv2.cvtColor(brighten(s.gen_img), cv2.COLOR_BGR2GRAY)
        return "schiarita" if float(s._bright[sl].std()) >= BRIGHT_EDGE else "no"

def ref_label(ctx, fn):
    r = ctx.RA[fn]
    tag = " (raddrizzata)" if r["mirrored"] else ""
    if not r["frontal"]: tag += " · girata, solo da vedere"
    tag = " (raddr.)" if r["mirrored"] else ""
    if not r["frontal"]: tag += " · girata"
    return f"vera · {short(fn)[:22]}{tag}"

# ---------- punti omologhi ----------

def mouth_y(A): return (A[mp.LIP_UP_IN, 1] + A[mp.LIP_LOW_IN, 1]) / 2
def side_x(A, side, y): return mp.x_at(A[mp.CL if side == "l" else mp.CR], y)

def lm(i): return lambda c, k: c.A(k)[i]
def contour_at(side, yf): return lambda c, k: np.array([side_x(c.A(k), side, yf(c.A(k))), yf(c.A(k))])
def chin_band_y(A): return mouth_y(A) + 0.6 * (A[mp.CHIN, 1] - mouth_y(A))
def brow_end(side, which):
    def f(c, k):
        low = c.A(k)[(mp.BROW_L if side == "l" else mp.BROW_R)["low"]]
        outer = low[np.argmin(low[:, 0])] if side == "l" else low[np.argmax(low[:, 0])]
        inner = low[np.argmax(low[:, 0])] if side == "l" else low[np.argmin(low[:, 0])]
        return outer if which == "out" else inner
    return f
def mouth_mid(c, k): A = c.A(k); return np.array([(A[mp.MOUTH_L, 0] + A[mp.MOUTH_R, 0]) / 2, mouth_y(A)])

def mask_col(c, k, x):
    m = c.mask(k)
    if m is None: return None, None
    xi = int(round((x - c.MBOX[0]) * c.MS)); return m[:, max(0, min(m.shape[1] - 1, xi))], m

def yrow(c, y): return int(round((y - c.MBOX[1]) * c.MS))
def rowy(c, r): return r / c.MS + c.MBOX[1]

def hairline(x):
    """Attaccatura dei capelli sulla colonna x: risalendo dalle sopracciglia, il primo tratto di capelli
    lungo almeno 0.06 IOD sopra pelle del viso."""
    def f(c, k):
        col, m = mask_col(c, k, x)
        if col is None: return None
        A = c.A(k); start = yrow(c, float(np.mean(A[mp.BROW_L["up"] + mp.BROW_R["up"], 1])) - 0.05)
        run = int(0.06 * c.MS)
        for r in range(start, run, -1):
            if col[r] == 1 and np.all(col[r - run:r] == 1) and np.any(col[r + 1:r + 1 + run] == 3):
                return np.array([x, rowy(c, r)])
            if col[r] == 0: return None
        return None
    return f

def neck(c, k):
    """Collo dalla sagoma: per ogni riga sotto il mento, il tratto di pelle del corpo che contiene l'asse.
    Il colletto è la prima riga in cui l'asse diventa vestito; la larghezza si legge 0.2 IOD sotto il mento.
    Torna None se la sagoma non ha collo."""
    m = c.mask(k)
    if m is None: return None
    A = c.A(k); chin = A[mp.CHIN]
    cx = int(round((chin[0] - c.MBOX[0]) * c.MS))
    r0, r1 = yrow(c, chin[1] + 0.08), min(m.shape[0] - 1, yrow(c, chin[1] + 2.4))
    rows, collar = [], None
    for r in range(r0, r1):
        row = m[r]
        body = np.nonzero(row == 2)[0]
        if len(body) == 0:
            if row[cx] == 4: collar = r; break
            continue
        x0 = body[np.argmin(np.abs(body - cx))]
        if abs(x0 - cx) > 0.5 * c.MS: continue
        lo = hi = x0
        while lo > 0 and row[lo - 1] == 2: lo -= 1
        while hi < len(row) - 1 and row[hi + 1] == 2: hi += 1
        if row[cx] == 4 and r > r0 + 0.2 * c.MS: collar = r; break
        rows.append((r, lo, hi)); cx = (lo + hi) // 2
    # sotto 0.3 IOD di collo fra mento e colletto (testa china, mento sul petto) non c'è niente da misurare
    if collar is None or len(rows) < 10 or rowy(c, collar) - chin[1] < 0.3: return None
    top, bot = yrow(c, chin[1] + 0.1), collar - int(0.05 * c.MS)
    inner = [t for t in rows if top <= t[0] <= bot]
    if len(inner) < 5: return None
    # larghezza a 0.2 IOD (~1.3 cm) sotto il mento: più giù lo scollo della maglia e l'ombra ai lati
    # (che il segmentatore chiama «vestiti») mangiano la pelle e il tratto si stringe a U senza che il collo lo faccia
    lev = yrow(c, chin[1] + 0.2)
    narrow = min(inner, key=lambda t: abs(t[0] - lev))
    ys = np.array([rowy(c, t[0]) for t in inner]); xs = np.array([((t[1] + t[2]) / 2) / c.MS + c.MBOX[0] for t in inner])
    slope = np.polyfit(ys, xs, 1)[0]
    to_x = lambda px: px / c.MS + c.MBOX[0]
    return dict(w=(narrow[2] - narrow[1]) / c.MS, y_narrow=rowy(c, narrow[0]), l=np.array([to_x(narrow[1]), rowy(c, narrow[0])]),
                r=np.array([to_x(narrow[2]), rowy(c, narrow[0])]), collar=np.array([to_x(cx), rowy(c, collar)]),
                length=rowy(c, collar) - chin[1], tilt_face=float(np.degrees(np.arctan(slope))),
                tilt_img=float(np.degrees(np.arctan(slope)) + np.degrees(c.rec(k)["fr"][1])),
                axis=(xs, ys))

_neck = {}
def neck_c(c, k):
    if k not in _neck: _neck[k] = neck(c, k)
    return _neck[k]
def neck_pt(which): return lambda c, k: (neck_c(c, k) or {}).get(which)

def L(label, pt, axis, words, excl=frozenset(), edge=False, fmt=None, val=None):
    """val: misura scalare (IOD) da confrontare al posto della coordinata del punto, es. una larghezza;
    il punto serve allora solo per disegnare il collegamento."""
    return dict(label=label, pt=pt, axis=axis, words=words, excl=excl, edge=edge, fmt=fmt, val=val)

def manual(label, real, gen, status, text):
    """Collegamento letto a vista: real = {foto: punto IOD} (la media fa da posizione vera), gen = punto o None."""
    return dict(label=label, manual=True, real=real, gen=gen, status=status, text=text)

UPDOWN = ("più in alto", "più in basso")
OUT_L, OUT_R = ("più in fuori", "più in dentro"), ("più in dentro", "più in fuori")
B, O, E = mp.BARBA, mp.OCCHIALI, mp.ESPRESSIONE

def chin_fmt(d, word, st):
    return f"mento: finisce qui, nel vero {abs(d):.0f} mm {'più giù' if d < 0 else 'più su'}" if st == "diverso" else None

def compute(ctx, Lk):
    if Lk.get("manual"):
        pts = [np.asarray(p, float) for p in Lk["real"].values()]
        m = np.mean(pts, 0) if pts else None
        return dict(Lk, mean=m, n=len(pts), p=None if Lk["gen"] is None else np.asarray(Lk["gen"], float),
                    st=Lk["status"], txt=f"{Lk['label']}: {Lk['text']}", d=None)
    used = ctx.valid(Lk["excl"])
    vals = {fn: Lk["pt"](ctx, fn) for fn in used}
    vals = {fn: v for fn, v in vals.items() if v is not None}
    p = Lk["pt"](ctx, None); n = len(vals); ax = Lk["axis"]
    m = np.mean(list(vals.values()), 0) if vals else None
    out = dict(Lk, mean=m, n=n, p=p, used=sorted(vals), d=None)
    if p is None:
        return dict(out, st="buio", txt=f"{Lk['label']}: su {ctx.name} non misurabile")
    vis = ctx.visible(p, Lk["edge"])
    if vis == "no":
        return dict(out, st="buio", txt=f"{Lk['label']}: non visibile per la luce")
    if n < mp.MIN_N:
        return dict(out, st="pochi", txt=f"{Lk['label']}: solo {n} foto valide, non giudica")
    if Lk.get("val"):
        sc = {fn: Lk["val"](ctx, fn) for fn in vals}; sc = {fn: v for fn, v in sc.items() if v is not None}
        pv = Lk["val"](ctx, None); n = len(sc)
        if pv is None or n < mp.MIN_N:
            return dict(out, st="pochi", n=n, txt=f"{Lk['label']}: solo {n} foto valide, non giudica")
        mv = float(np.mean(list(sc.values()))); lo, hi = min(sc.values()), max(sc.values())
        d = (pv - mv) * MM; out_by = max(lo - pv, pv - hi, 0) * MM
        out["pct"] = 100 * (pv / mv - 1)
    else:
        d = (p[ax] - m[ax]) * MM
        lo = min(v[ax] for v in vals.values()); hi = max(v[ax] for v in vals.values())
        out_by = max(lo - p[ax], p[ax] - hi, 0) * MM
    word = Lk["words"][0] if d < 0 else Lk["words"][1]
    st = "diverso" if out_by > TOL_MM else "limite" if out_by > 0 else "ok"
    txt = (Lk["fmt"] and Lk["fmt"](d, word, st)) or (
        f"{Lk['label']}: {mm(d)} {word}" + (", al limite delle vere" if st == "limite" else "")
        if st != "ok" else f"{Lk['label']}: come nel vero ({smm(d)}, dentro le vere)")
    if vis == "schiarita": txt += " · al buio, letto sulla versione schiarita"
    return dict(out, st=st, txt=txt, d=d, out_by=out_by, vis=vis, word=word)

# ---------- numeri e descrizioni ----------

RANK = {"diverso": 0, "manca": 0, "in più": 0, "limite": 1, "buio": 2, "pochi": 2, "ok": 3}
STATUS_WORD = {"diverso": "conta", "manca": "conta", "in più": "conta", "limite": "al limite",
               "buio": "non giudicabile (luce)", "pochi": "non giudicabile (poche foto)"}
LAST_DIFFS = []  # le righe dell'ultima tavola composta, per il riassunto
DESCR = {}  # zona -> {etichetta: {"v": su v783, "t": nelle tue foto, "q": misura in più}}, da verdetti.json

def mm(x):
    """Millimetri da leggere: sotto 1 mm un decimale (0,4 mm, non «0 mm»), senza segno meno sullo zero."""
    a = abs(x)
    return "0 mm" if a < 0.05 else (f"{a:.1f}".replace(".", ",") if a < 1 else f"{a:.0f}") + " mm"

def smm(x): return ("+" if x > 0 else "−" if x < 0 else "") + mm(x) if abs(x) >= 0.05 else "0 mm"

def circ(n): return chr(0x2460 + n - 1) if 1 <= n <= 20 else f"({n})"

def number_links(links):
    """Prima ciò che va sistemato (conta, al limite), poi i non giudicabili, in fondo gli uguali:
    il numero sulla tavola è la posizione nell'elenco scritto."""
    order = sorted(range(len(links)), key=lambda i: (RANK[links[i]["st"]], i))
    for k, i in enumerate(order, 1): links[i]["num"] = k
    return links

def describe(links, zone):
    """Una riga per collegamento non uguale, nell'ordine dei numeri; gli uguali in una riga sola in fondo."""
    D = DESCR.get(str(zone), {}); rows, same = [], []
    for l in sorted(links, key=lambda l: l["num"]):
        lab = l["label"]; d = D.get(lab, {}); st = l["st"]
        if st == "ok":
            same.append(f"{circ(l['num'])} {lab}" + (f" ({smm(l['d'])})" if l.get("d") is not None else "")); continue
        v = d.get("v") or ("non si vede: è al buio anche nella versione schiarita" if st == "buio" else "—")
        t = d.get("t") or "si vede (anello verde)"
        if st == "buio": q = "non misurabile"
        elif st == "pochi": q = f"solo {l['n']} foto valide"
        elif l.get("manual"): q = d.get("q") or "a vista"
        else:
            q = f"{mm(l['d'])} {l['word']}" + (f" ({d['q']})" if d.get("q") else "")
            q += ", fuori dalle tue foto" if st == "diverso" else ", al bordo delle tue foto"
        head = d.get("name") or lab[:1].upper() + lab[1:]
        rows.append((st, f"{circ(l['num'])} {head}: su v783 {v} · nelle tue foto {t} · {q} · {STATUS_WORD[st]}"))
    if same: rows.append(("ok", "Uguali alle tue: " + ", ".join(same)))
    return rows

ST_COL = {"diverso": (255, 95, 85), "manca": (255, 95, 85), "limite": (240, 190, 80), "ok": (110, 220, 110),
          "pochi": (165, 165, 170), "buio": (140, 175, 220), "in più": (90, 170, 255)}

W = 1900
BG = (18, 18, 20)

def link_panel(ctx, box, ref_fn, links, gen_bright=True, max_h=1150, title=None, ref_img=None, gen_img=None,
               ref_pt=None, gen_pt=None):
    """Vera a sinistra, generata a destra alla stessa scala; nel mezzo un'etichetta per collegamento, con la
    linea che parte dal punto nella vera e arriva al punto omologo sulla generata. Sulla generata l'anello
    verde dice dove sta il punto nel vero (media delle foto valide), il punto colorato dove sta su di lei."""
    GUT = 560
    bw, bh = box[2] - box[0], box[3] - box[1]
    # box larghi e bassi (occhi, sopracciglia): vera sopra e generata sotto, etichette a destra; affiancate
    # verrebbero alte 200 px
    vert = bw / bh > 2.2
    s = (W - 40 - GUT) / bw if vert else min((W - 40 - GUT) / 2 / bw, max_h / bh)
    pw, ph = int(round(bw * s)), int(round(bh * s))
    real = ref_img if ref_img is not None else ctx.crop_ref(ref_fn, box, s)
    gen = gen_img if gen_img is not None else ctx.crop_gen(box, s)
    if gen_bright and gen_img is None: gen = brighten(gen)
    real = cv2.resize(real, (pw, ph)); gen = cv2.resize(gen, (pw, ph))
    tmp = ImageDraw.Draw(Image.new("RGB", (10, 10))); f = font(23, True)
    fu = ImageFont.truetype(FONT_U, 23)
    lab = [wrap(tmp, f"{circ(l['num'])} {l['txt']}" if "num" in l else l["txt"], fu, GUT - 40) for l in links]
    LH = [28 * len(x) + 14 for x in lab]
    head = 44
    imgs_h = 2 * ph + 44 if vert else ph
    Hc = max(imgs_h, sum(LH) + 10 * len(LH)) + head + 10
    cw = pw + GUT if vert else 2 * pw + GUT
    canvas = Image.new("RGB", (cw, Hc), BG); d = ImageDraw.Draw(canvas)
    oy = head + (Hc - head - imgs_h) // 2
    xr, xg = 0, (0 if vert else pw + GUT)
    oyg = oy + ph + 44 if vert else oy
    canvas.paste(bgr2pil(real), (xr, oy)); canvas.paste(bgr2pil(gen), (xg, oyg))
    rt = title or ref_label(ctx, ref_fn); gt = f"{ctx.name}{' schiarita' if gen_bright and gen_img is None else ''}"
    if vert:
        d.text((xr, oy - 34), rt, font=font(24, True), fill=(215, 215, 220))
        d.text((xg, oyg - 34), gt, font=font(24, True), fill=(255, 210, 90))
        d.text((pw + 20, 6), "cosa manca o cambia su " + ctx.name, font=font(24, True), fill=(235, 235, 235))
    else:
        d.text((xr, 6), rt, font=font(24, True), fill=(215, 215, 220))
        d.text((xg, 6), gt, font=font(24, True), fill=(255, 210, 90))
        d.text((pw + 20, 6), "cosa manca o cambia su " + ctx.name, font=font(24, True), fill=(235, 235, 235))
    P = lambda q: tuple((to_panel(q, box, s) + [0, oy]).astype(float))
    def rp(l):
        if l.get("manual"):
            q = l["real"].get(ref_fn) if ref_fn else None
            return None if q is None else (ref_pt(q) if ref_pt else P(q))
        q = l["pt"](ctx, ref_fn) if ref_fn else None
        return None if q is None else P(q)
    def gp(q): return None if q is None else ((lambda t: (t[0] + xg, t[1] + oyg - oy))(gen_pt(q) if gen_pt else P(q)))
    # etichette: in ordine di altezza del punto, senza sovrapporsi
    # box larghi e bassi (occhi, sopracciglia): punti quasi alla stessa altezza, si ordina da sinistra a destra
    ax = 0 if bw / bh > 1.6 else 1
    order = sorted(range(len(links)), key=lambda i: (gp(links[i]["p"]) or gp(links[i]["mean"]) or rp(links[i]) or (0, 0))[ax])
    if vert: order = sorted(range(len(links)), key=lambda i: links[i].get("num", i))  # in colonna: in ordine di numero
    y = head + 6; ys = {}
    want = {i: (gp(links[i]["p"]) or gp(links[i]["mean"]) or rp(links[i]) or (0, head))[1] - LH[i] / 2 for i in order}
    total = sum(LH) + 10 * len(LH)
    y = max(head + 4, min(min(want.values()) if want else head, Hc - total))
    for i in order:
        y = max(y, min(want[i], Hc - sum(LH[j] + 10 for j in order[order.index(i):]))); ys[i] = y; y += LH[i] + 10
    badges = []
    for i in order:
        l = links[i]; col = ST_COL[l["st"]]; ly = ys[i] + LH[i] / 2
        x0, xe = pw + 14, pw + GUT - 14
        x1 = x0 if vert else xe  # dove partono le linee verso la generata: in verticale sta a sinistra, come la foto
        d.rounded_rectangle([x0, ys[i], xe, ys[i] + LH[i]], 8, outline=col, width=2, fill=(28, 28, 32))
        for j, t in enumerate(lab[i]): d.text((x0 + 12, ys[i] + 7 + 28 * j), t, font=fu, fill=col)
        r = rp(l)
        if r is not None:
            d.line([r, (x0, ly)], fill=col, width=2)
            d.ellipse([r[0] - 7, r[1] - 7, r[0] + 7, r[1] + 7], outline=col, width=3)
        g = gp(l["p"]); gm = gp(l["mean"]) if l["mean"] is not None else None
        if l["st"] == "in più" and g is not None:
            d.line([(x1, ly), g], fill=col, width=2); d.ellipse([g[0] - 10, g[1] - 10, g[0] + 10, g[1] + 10], outline=col, width=4)
            badges.append((g, l, col))
            continue
        if gm is not None and l["st"] not in ("pochi",):
            d.ellipse([gm[0] - 11, gm[1] - 11, gm[0] + 11, gm[1] + 11], outline=(60, 230, 60), width=3)
        if g is not None:
            d.line([(x1, ly), g], fill=col, width=2)
            d.ellipse([g[0] - 6, g[1] - 6, g[0] + 6, g[1] + 6], fill=col)
            if gm is not None and np.hypot(g[0] - gm[0], g[1] - gm[1]) > 12 and l["st"] in ("diverso", "limite"):
                d.line([gm, g], fill=(60, 230, 60), width=3)
        elif gm is not None:
            d.line([(x1, ly), gm], fill=col, width=2)
        if l["st"] != "in più" and (g or gm): badges.append((g or gm, l, col))
    for b in badges: badge(d, *b)  # dopo tutte le linee, così nessuna ci passa sopra
    return canvas

def badge(d, at, l, col):
    """Il numero del collegamento accanto al punto su v783, in un dischetto del colore dell'esito."""
    if "num" not in l: return
    x, y = at[0] + 17, at[1] - 17
    d.ellipse([x - 14, y - 14, x + 14, y + 14], fill=col, outline=(10, 10, 10), width=2)
    d.text((x, y), str(l["num"]), font=font(19, True), fill=(10, 10, 10), anchor="mm")

# ---------- misure in tabella ----------

def fmt_v(k, v): return f"{v:+.2f}" if k.endswith("iod") else (f"{v:.1f}°" if k.endswith("deg") else f"{v:.3f}")

def row_status(k, v, s, typ=None, shift=None):
    typ = typ or mp.MEASURES[k][1]
    shift = BAND_SHIFT.get(k, 0) if shift is None else shift
    d = (100 * (v / s["mean"] - 1) if typ == "rel" else v - s["mean"]) if s["n"] else float("nan")
    if s["n"] < mp.MIN_N:
        return dict(k=k, v=v, d=d, st=f"solo {s['n']} foto valide: nessun intervallo", sev=0, out_pct=0)
    out_by = max(s["lo"] - v, v - s["hi"], 0)
    out_pct = 100 * out_by / abs(s["mean"]) if typ == "rel" else out_by
    if s["noisy"] and out_pct > 2 * shift:
        st, sev = (f"FUORI di {out_pct:.0f}% oltre la più estrema (vere molto variabili)" if typ == "rel"
                   else f"FUORI di {out_pct:.2g} oltre la più estrema (vere molto variabili)"), 2
    elif s["noisy"]: st, sev = "le vere variano troppo: non giudica", 0
    elif k in mp.LUCE: st, sev = "falsata dalla luce a banda: non giudica", 0
    elif out_by == 0: st, sev = "nei limiti", 0
    elif out_pct <= shift: st, sev = f"appena fuori, dentro l'errore della luce (±{shift:g}{'%' if typ == 'rel' else ''})", 1
    else: st, sev = f"FUORI di {out_pct:.0f}% oltre il bordo" if typ == "rel" else f"FUORI di {out_pct:.2g} oltre il bordo", 2
    return dict(k=k, v=v, d=d, st=st, sev=sev, out_pct=out_pct)

def fmt_d(k, d, typ=None):
    typ = typ or mp.MEASURES[k][1]
    if d != d: return "—"
    return f"{d:+.0f}%" if typ == "rel" else (f"{d:+.1f}°" if k.endswith("deg") else f"{d:+.2f}")

def rtxt(k, s):
    return f"solo {s['n']} foto" if s["n"] < mp.MIN_N else f"{fmt_v(k, s['lo'])} – {fmt_v(k, s['hi'])} ({s['n']})"

def table(keys, g, S):
    rows = []
    for k in keys:
        s = S[k]; r = row_status(k, g[k], s)
        r.update(label=LABEL[k], vtxt=fmt_v(k, g[k]), rtxt=rtxt(k, s), dtxt=fmt_d(k, r["d"]))
        rows.append(r)
    return rows

def custom_row(k, label, v, vals, typ="rel", shift=5):
    """Riga per una misura che non sta in misura_proporzioni (sagoma, attaccatura): stessa logica."""
    vals = [x for x in vals if x is not None]
    n = len(vals); mu = float(np.mean(vals)) if vals else float("nan")
    few = n < mp.MIN_N
    lo, hi = (min(vals), max(vals)) if not few else (float("nan"), float("nan"))
    spread = 0 if few else ((hi - lo) / abs(mu) if typ == "rel" else hi - lo)
    s = dict(mean=mu, lo=lo, hi=hi, n=n, noisy=few or (spread > 0.35 if typ == "rel" else spread > 8))
    if v is None:
        return dict(k=k, label=label, vtxt="—", rtxt=rtxt(k, s), dtxt="", st="su v783 non misurabile", sev=0, d=float("nan"), out_pct=0)
    r = row_status(k, v, s, typ, shift)
    r.update(label=label, vtxt=fmt_v(k, v), rtxt=rtxt(k, s), dtxt=fmt_d(k, r["d"], typ))
    return r

def auto_verdict(rows):
    bad = [r for r in rows if r["sev"] == 2]
    if not rows: return "Nessuna misura per questa zona: giudizio solo a vista."
    if not bad: return "Nei limiti delle tue foto su tutte le misure che giudicano."
    words = [f"{r['label']} {'più' if r['d'] > 0 else 'meno'} ({r['dtxt']})" for r in sorted(bad, key=lambda r: -r["out_pct"])[:3]]
    return "Diverso: " + ", ".join(words) + "."

# ---------- composizione ----------

def grid_layout(aspect, n, max_h):
    best = None
    for cols in (5, 4, 3, 2):
        rows = -(-n // cols)
        pw = (W - 40 - (cols - 1) * 12) / cols
        ph = pw / aspect
        tot = rows * (ph + 34) + (rows - 1) * 12
        sc = min(1.0, max_h / tot)
        area = (pw * sc) * (ph * sc)
        if best is None or area > best[0]: best = (area, cols, rows, int(pw * sc), int(ph * sc))
    return best[1:]

HEAD = ["misura (unità: distanza fra gli occhi)", "v783", "tue foto min–max (n)", "scarto", "esito"]

def compose(title, subtitle, panels, table_rows, verdict, light, footer=None, extra_row=None, max_h=900, head=HEAD,
            tops=(), grid_title=None, cx=None, diffs=()):
    """tops: immagini PIL a tutta larghezza (collegamenti) sotto il titolo; panels: (BGR, etichetta) stesso formato."""
    tmp = ImageDraw.Draw(Image.new("RGB", (10, 10)))
    vlines = wrap(tmp, verdict, font(30, True), W - 80)
    llines = wrap(tmp, light, font(23), W - 80) if light else []
    flines = wrap(tmp, footer, font(20), W - 80) if footer else []
    head_h = 118
    tops = [t if t.width <= W - 40 else t.resize((W - 40, int(t.height * (W - 40) / t.width))) for t in tops]
    tops_h = sum(t.height + 18 for t in tops)
    if panels:
        aspect = panels[0][0].shape[1] / panels[0][0].shape[0]
        cols, rows, pw, ph = grid_layout(aspect, len(panels), max_h)
        grid_h = 44 + rows * (ph + 34) + (rows - 1) * 12
    else: grid_h = 0
    extra_h = 0
    if extra_row is not None:
        ex_imgs, ex_title = extra_row
        ew = (W - 40 - (len(ex_imgs) - 1) * 12) // len(ex_imgs)
        eh = int(ew * ex_imgs[0][0].shape[0] / ex_imgs[0][0].shape[1])
        extra_h = 44 + eh + 34
    table_h = (46 + 33 * len(table_rows)) if table_rows else 0
    global LAST_DIFFS; LAST_DIFFS = [t for _, t in diffs]
    fd = ImageFont.truetype(FONT_U, 24)
    dlines = [(st, wrap(tmp, t, fd, W - 70)) for st, t in diffs]
    diffs_h = (60 + sum(31 * len(ls) + 12 for _, ls in dlines)) if diffs else 0
    table_h += diffs_h
    H = head_h + 40 * len(vlines) + 31 * len(llines) + 16 + tops_h + grid_h + extra_h + 26 + table_h + 26 * len(flines) + 40
    canvas = Image.new("RGB", (W, int(H)), BG); d = ImageDraw.Draw(canvas)
    d.text((20, 18), title, font=font(46, True), fill=(245, 245, 245))
    d.text((20, 74), subtitle, font=font(23), fill=(170, 170, 175))
    y = head_h
    # il verdetto subito sotto il titolo: chi guarda solo la cima ha già la risposta
    for l in vlines: d.text((20, y), l, font=font(30, True), fill=(255, 255, 255)); y += 40
    for l in llines: d.text((20, y), l, font=font(23), fill=(140, 200, 255)); y += 31
    y += 16
    for t in tops: canvas.paste(t, ((W - t.width) // 2, y)); y += t.height + 18
    if panels:
        d.text((20, y + 8), grid_title or "Le foto alla stessa scala, poi la sovrapposizione (rosso = generata, verde = "
               "forma media delle tue foto)", font=font(23, True), fill=(200, 200, 205)); y += 44
        x0 = (W - (cols * pw + (cols - 1) * 12)) // 2
        for i, (im, lab) in enumerate(panels):
            r, c = divmod(i, cols)
            x, yy = x0 + c * (pw + 12), y + r * (ph + 34 + 12)
            canvas.paste(bgr2pil(cv2.resize(im, (pw, ph), interpolation=cv2.INTER_AREA if im.shape[1] > pw else cv2.INTER_CUBIC)), (x, yy))
            d.text((x, yy + ph + 5), lab, font=font(20, i == 0), fill=(255, 210, 90) if i == 0 else (215, 215, 220))
        y += grid_h - 44
    if extra_row is not None:
        d.text((20, y + 10), ex_title, font=font(25, True), fill=(235, 235, 235)); y += 44
        for i, (im, lab) in enumerate(ex_imgs):
            x = 20 + i * (ew + 12)
            canvas.paste(bgr2pil(cv2.resize(im, (ew, eh), interpolation=cv2.INTER_AREA)), (x, y))
            d.text((x, y + eh + 5), lab, font=font(21), fill=(215, 215, 220))
        y += eh + 34
    y += 26
    if diffs:
        d.text((20, y), "Le differenze, una per una", font=font(30, True), fill=(245, 245, 245)); y += 48
        for st, ls in dlines:
            col = (175, 220, 175) if st == "ok" else ST_COL[st]
            for j, t in enumerate(ls): d.text((20 if j == 0 else 50, y), t, font=fd, fill=col); y += 31
            y += 12
        y += 12
    if table_rows:
        cx = cx or [20, 520, 700, 1000, 1150]
        for c, t in zip(cx, head): d.text((c, y), t, font=font(22, True), fill=(160, 160, 170))
        y += 36
        for r in table_rows:
            col = {0: (210, 210, 215), 1: (240, 200, 110), 2: (255, 110, 100)}[r["sev"]]
            for c, t in zip(cx, [r["label"], r["vtxt"], r["rtxt"], r["dtxt"], r["st"]]):
                d.text((c, y), t, font=font(24, c == cx[0] and r["sev"] == 2), fill=col)
            y += 33
        y += 10
    for l in flines: d.text((20, y + 6), l, font=font(20), fill=(140, 140, 150)); y += 26
    return canvas

# ---------- zone ----------

def lnk_contour(side, y, label, excl=B):
    return L(label, contour_at(side, y), 0, OUT_L if side == "l" else OUT_R, excl, edge=True)

ZONES = [
    dict(n=1, name="Contorno del viso e mascella", boxes=[(-1.45, -0.75, 1.45, 2.15)], polys="contour",
         measures=["face_w_cheek", "face_h", "face_ratio", "jaw_w", "jaw_eye_chin", "eye_chin"],
         refs=["io-muro-dorato-7bc8b538.png", "io-libreria-54.jpg", "io-rasato-2023-06-23-p08.jpg"], link_ref="io-muro-dorato-7bc8b538.png",
         links=[lnk_contour("l", lambda A: 0.45, "zigomo sx"), lnk_contour("r", lambda A: 0.45, "zigomo dx"),
                lnk_contour("l", mouth_y, "mascella sx"), lnk_contour("r", mouth_y, "mascella dx"),
                L("mento", lm(mp.CHIN), 1, UPDOWN, B, edge=True, fmt=chin_fmt)]),
    dict(n=2, name="Mento", boxes=[(-0.95, 0.65, 0.95, 2.1)], polys="contour+lips",
         measures=["chin_w", "chin_h", "chin_taper", "chin_angle_deg", "mouth_pos", "sym_chin_iod"],
         refs=["io-muro-dorato-7bc8b538.png", "io-libreria-54.jpg", "io-rasato-2023-06-23-m01.jpg"], link_ref="io-muro-dorato-7bc8b538.png",
         links=[L("punta del mento", lm(mp.CHIN), 1, UPDOWN, B, edge=True, fmt=chin_fmt),
                L("mento in asse", lm(mp.CHIN), 0, ("spostato a sx", "spostato a dx"), B, edge=True),
                lnk_contour("l", chin_band_y, "mento, lato sx"), lnk_contour("r", chin_band_y, "mento, lato dx")]),
    dict(n=3, name="Sopracciglia", boxes=[(-1.15, -0.62, 1.15, 0.22)], polys="brows+eyes",
         measures=["brow_eye_l", "brow_eye_r", "brow_len_l", "brow_len_r", "brow_arch", "brow_thick", "sym_brow_deg", "eyes_pos"],
         refs=["io-muro-dorato-7bc8b538.png", "io-libreria-54.jpg", "io-libreria-29.jpg"], link_ref="io-muro-dorato-7bc8b538.png",
         links=[L("soprac. sx, testa", brow_end("l", "in"), 1, UPDOWN, O), L("soprac. sx, centro", lm(mp.BROW_L["mid_low"]), 1, UPDOWN, O),
                L("soprac. sx, coda", brow_end("l", "out"), 1, UPDOWN, O),
                L("soprac. dx, testa", brow_end("r", "in"), 1, UPDOWN, O), L("soprac. dx, centro", lm(mp.BROW_R["mid_low"]), 1, UPDOWN, O),
                L("soprac. dx, coda", brow_end("r", "out"), 1, UPDOWN, O)]),
    dict(n=4, name="Occhi: forma, apertura, palpebre", boxes=[(-0.95, -0.3, 0.95, 0.28)], polys="eyes",
         measures=["eye_w_l", "eye_w_r", "eye_h_l", "eye_h_r", "eye_open_l", "eye_open_r", "inner_canthal", "outer_canthal",
                   "eye_tilt_deg", "sym_eye_w"],
         refs=["io-muro-dorato-7bc8b538.png", "io-libreria-54.jpg", "io-libreria-29.jpg"], link_ref="io-muro-dorato-7bc8b538.png",
         links=[L("angolo esterno sx", lm(mp.EYE_L["out"]), 0, OUT_L, O), L("palpebra sup. sx", lm(mp.EYE_L["top"]), 1, UPDOWN, O),
                L("palpebra inf. sx", lm(mp.EYE_L["bot"]), 1, UPDOWN, O), L("angolo interno sx", lm(mp.EYE_L["inn"]), 0, OUT_L, O),
                L("angolo interno dx", lm(mp.EYE_R["inn"]), 0, OUT_R, O), L("palpebra sup. dx", lm(mp.EYE_R["top"]), 1, UPDOWN, O),
                L("palpebra inf. dx", lm(mp.EYE_R["bot"]), 1, UPDOWN, O), L("angolo esterno dx", lm(mp.EYE_R["out"]), 0, OUT_R, O)]),
    dict(n=5, name="Iride: colore", iris=True, measures=[], refs=[]),
    dict(n=6, name="Naso", boxes=[(-0.62, -0.25, 0.62, 1.0)], polys="nose",
         measures=["nose_len", "nose_w", "sym_nose_iod", "nose_pos_e"],
         refs=["io-muro-dorato-7bc8b538.png", "io-libreria-54.jpg", "io-libreria-29.jpg"], link_ref="io-muro-dorato-7bc8b538.png",
         links=[L("base del naso", lm(mp.NOSE_BASE), 1, UPDOWN, B), L("ala sx", lm(mp.ALA_L), 0, OUT_L),
                L("ala dx", lm(mp.ALA_R), 0, OUT_R), L("naso in asse", lm(mp.NOSE_BASE), 0, ("spostato a sx", "spostato a dx"))]),
    dict(n=7, name="Bocca e labbra", boxes=[(-0.72, 0.6, 0.72, 1.45)], polys="lips",
         measures=["mouth_w", "lip_up", "lip_low", "philtrum", "mouth_pos_e", "sym_mouth_deg"],
         refs=["io-muro-dorato-7bc8b538.png", "io-rasato-2023-06-23-m01.jpg", "io-rasato-2023-06-23-p08.jpg"],
         link_ref="io-muro-dorato-7bc8b538.png",
         links=[L("angolo bocca sx", lm(mp.MOUTH_L), 0, OUT_L, E | B), L("bordo labbro sup.", lm(mp.LIP_TOP), 1, UPDOWN, E | B),
                L("linea della bocca", mouth_mid, 1, UPDOWN, E | B), L("bordo labbro inf.", lm(mp.LIP_BOT), 1, UPDOWN, E | B),
                L("angolo bocca dx", lm(mp.MOUTH_R), 0, OUT_R, E | B)]),
    dict(n=8, name="Fronte, attaccatura e capelli", boxes=[(-1.7, -2.45, 1.7, 0.2)], polys="brows",
         measures=["eyes_pos"], refs=["io-muro-dorato-7bc8b538.png", "io-libreria-54.jpg", "io-libreria-29.jpg"],
         link_ref="io-libreria-54.jpg",
         links=[L("inizio capelli, sx", hairline(-0.5), 1, UPDOWN), L("inizio capelli, al centro", hairline(0.0), 1, UPDOWN),
                L("inizio capelli, dx", hairline(0.5), 1, UPDOWN)]),
    dict(n=9, name="Orecchie e orecchino", boxes=[(-1.6, -0.5, -0.75, 1.0), (0.75, -0.5, 1.6, 1.0)], polys="none",
         measures=[], refs=["io-muro-dorato-7bc8b538.png", "io-libreria-5.jpg", "io-felpa-mano-1.png"], link_ref="io-muro-dorato-7bc8b538.png",
         link_box=(-1.75, -0.6, 1.75, 1.15), links=[]),
    dict(n=10, name="Pelle: nei, barba, texture", boxes=[(-1.25, -0.05, 1.25, 1.95)], polys="moles",
         measures=[], refs=["io-muro-dorato-7bc8b538.png", "io-libreria-29.jpg", "io-felpa-mano-1.png"], link_ref="io-libreria-29.jpg",
         link_box=(-1.35, -0.1, 1.35, 1.7), links=[]),
]
ZONE_COLORS = [(255, 80, 80), (255, 170, 40), (250, 230, 60), (120, 230, 90), (60, 220, 220), (80, 150, 255),
               (200, 110, 255), (255, 120, 200), (170, 255, 200), (255, 255, 255), (255, 200, 150), (150, 200, 255)]
EXTRA = [dict(n=11, name="Proporzioni del volto"), dict(n=12, name="Collo")]

# Letti a vista sulle griglie IOD (--griglia) il 2026-12-03, nel sistema della foto raddrizzata.
# Neo in rilievo (il n.1 di Attilio): a DESTRA, al bordo della guancia verso la mascella.
MOLE_REAL = {"io-muro-dorato-7bc8b538.png": (0.96, 0.71), "io-libreria-29.jpg": (0.96, 0.81),
             "io-rasato-2023-06-23-p08.jpg": (0.99, 0.79)}
# La generata ha un neo scuro e grande sulla guancia SINISTRA. Nel vero, su quel lato, c'è solo un puntino
# più in basso vicino alla mascella, visto in rasato-m01 (le altre frontali lì sono in ombra o con la barba).
MOLE_GEN_EXTRA = (-0.77, 0.72)
MOLE_LEFT_REAL = {"io-rasato-2023-06-23-m01.jpg": (-0.96, 0.91)}
# Corretto il 2026-12-03, tolte le muro-dorato (AI, senza nei): sulla guancia sinistra il vero HA un neo piccolo
# (~1 mm), più in alto e più verso il naso di quello di v783/v849. Centro della macchia scura più netta nel
# raggio di 0,05 IOD (fondo sfocato meno pixel), su ritagli allineati sugli occhi; in rasato-m01/p08 la zona
# è sfocata o in ombra e non si distingue.
MOLE_LEFT_SMALL = {"io-libreria-29.jpg": (-0.670, 0.670), "io-libreria-54.jpg": (-0.724, 0.621)}
EARRING_REAL = {"io-muro-dorato-7bc8b538.png": (1.19, 0.77), "io-rasato-2023-06-23-p08.jpg": (1.29, 0.80)}
EARRING_GEN = (1.04, 0.59)
# fondo del lobo; l'altezza delle orecchie rispetto agli occhi cambia molto con l'inclinazione della testa
LOBE_REAL = {"l": {"io-muro-dorato-7bc8b538.png": (-1.12, 0.70)},
             "r": {"io-muro-dorato-7bc8b538.png": (1.16, 0.68), "io-libreria-29.jpg": (1.28, 0.86)}}
LOBE_GEN = {"l": (-1.08, 0.57), "r": (1.05, 0.53)}
# le posizioni lette a vista sulle muro-dorato restano scritte sopra per memoria, ma non contano: sono AI
MOLE_REAL, MOLE_LEFT_REAL, EARRING_REAL = mp.own_only(MOLE_REAL), mp.own_only(MOLE_LEFT_REAL), mp.own_only(EARRING_REAL)
MOLE_LEFT_SMALL = mp.own_only(MOLE_LEFT_SMALL)
LOBE_REAL = {k: mp.own_only(v) for k, v in LOBE_REAL.items()}

IRIS_MACROS = [("io-occhio-01-2025-04-26.jpg", 0.600, 0.508, 0.290), ("io-occhio-02-2025-04-26.jpg", 0.589, 0.450, 0.200),
               ("io-occhio-07-2023-12-03.jpg", 0.596, 0.617, 0.098)]
IRIS_R_IOD = 0.093  # iride ~11.7 mm su IOD ~63 mm

def zone_links(ctx, z):
    if z["n"] == 9:
        out = []
        if EARRING_GEN is not None or EARRING_REAL:
            dy = (EARRING_GEN[1] - np.mean([p[1] for p in EARRING_REAL.values()])) * MM if EARRING_GEN is not None else 0
            out.append(manual("orecchino", EARRING_REAL, EARRING_GEN, "diverso" if abs(dy) > 3 else "ok",
                              f"c'è, sul lato giusto (destro), ma {abs(dy):.0f} mm {'più in alto' if dy < 0 else 'più in basso'}"
                              " (letto a vista)" if EARRING_GEN is not None else "manca"))
        for side, lab in (("l", "lobo sx"), ("r", "lobo dx")):
            if side in LOBE_GEN and LOBE_REAL.get(side):
                pts = LOBE_REAL[side]; m = np.mean(list(pts.values()), 0); dd = (LOBE_GEN[side][1] - m[1]) * MM
                st = "diverso" if abs(dd) > 3 else "ok"
                out.append(manual(lab, pts, LOBE_GEN[side], st,
                                  f"{abs(dd):.0f} mm {'più in basso' if dd > 0 else 'più in alto'} (letto a vista; ~5 mm "
                                  "possono venire dalla testa più china di v783)" if st == "diverso"
                                  else "alla stessa altezza (letto a vista)"))
        return [compute(ctx, l) for l in out]
    if z["n"] == 10:
        out = []
        if MOLE_REAL:
            out.append(manual("neo in rilievo, guancia dx", MOLE_REAL, None, "manca", "manca su v783"))
        if MOLE_GEN_EXTRA is not None:
            out.append(manual("neo scuro, guancia sx", MOLE_LEFT_REAL, MOLE_GEN_EXTRA, "in più",
                              "in più su v783, grande e scuro; nel vero su questa guancia c'è solo un puntino "
                              "1-2 cm più in basso (rasato-m01)"))
        return [compute(ctx, l) for l in out]
    return [compute(ctx, l) for l in z["links"]]

def zone_panels(ctx, z, ppi):
    boxes = z["boxes"]; refs = [f for f in z["refs"] if f in ctx.RA]
    def multi(fn_crop):
        parts = [fn_crop(b) for b in boxes]
        if len(parts) == 1: return parts[0]
        return np.hstack([parts[0], np.full((parts[0].shape[0], 40, 3), 18, np.uint8), parts[1]])
    gen_c = multi(lambda b: ctx.crop_gen(b, ppi))
    ref_c = [multi(lambda b, fn=fn: ctx.crop_ref(fn, b, ppi)) for fn in refs]
    panels = [(gen_c, ctx.name)] + [(c, ref_label(ctx, fn)) for c, fn in zip(ref_c, refs)]
    if z["polys"] in ("moles", "none"):
        panels.append((brighten(gen_c), f"{ctx.name} schiarita"))
        return panels
    gray = lambda im: cv2.cvtColor(cv2.cvtColor(im, cv2.COLOR_BGR2GRAY), cv2.COLOR_GRAY2BGR).astype(np.float32)
    def norm(im): m = im.mean(); return np.clip(im * (110 / max(m, 1)), 0, 255)
    fr = [c for c, fn in zip(ref_c, refs) if ctx.RA[fn]["frontal"]] or ref_c
    ov = (0.5 * norm(gray(gen_c)) + 0.5 * norm(np.mean([gray(c) for c in fr], 0))).astype(np.uint8)
    xoff = 0
    for b in boxes:
        w = int(round((b[2] - b[0]) * ppi)); sub = ov[:, xoff:xoff + w]
        draw_polys(sub, to_panel(ctx.M, b, ppi), z["polys"], (60, 220, 60), 3)
        draw_polys(sub, to_panel(ctx.gen["A"], b, ppi), z["polys"], (60, 60, 255), 3)
        xoff += w + 40
    panels.append((ov, f"rosso {ctx.name}, verde media tue"))
    panels.append((brighten(gen_c), f"{ctx.name} schiarita"))
    return panels

def used_line(ctx, shown, measured, link_ref=None):
    parts = [f"Tue foto mostrate: {', '.join(short(f) for f in shown)}"]
    if link_ref: parts.append(f"nei collegamenti: {short(link_ref)}")
    if measured: parts.append(f"misure su: {', '.join(short(f) for f in sorted(measured))}")
    return " · ".join(parts) + "."

def zone_board(ctx, z, verdict, light):
    boxes = z["boxes"]
    tot_w = sum(b[2] - b[0] for b in boxes)
    ppi = 1300 / tot_w if tot_w < 2.0 else 900 / tot_w
    panels = zone_panels(ctx, z, ppi)
    rows = table(z["measures"], ctx.gen["g"], ctx.S)
    links = number_links(zone_links(ctx, z))
    tops = []
    if links:
        tops.append(link_panel(ctx, z.get("link_box", boxes[0] if len(boxes) == 1 else (-1.7, -0.6, 1.7, 1.1)), z["link_ref"], links))
    measured = set()
    for k in z["measures"]: measured |= set(ctx.S[k]["used"])
    for l in links: measured |= set(l.get("used", [])) | set(l.get("real", {}).keys())
    shown = [f for f in z["refs"] if f in ctx.RA]
    foot = (used_line(ctx, shown, measured, z.get("link_ref") if links else None) +
            " Collegamenti: anello verde = dove sta nel vero (media delle tue foto valide), punto colorato = dove sta su "
            f"{ctx.name}; rosso = diverso, giallo = al limite, verde = come nel vero, grigio = troppo poche foto, "
            f"azzurro = non visibile per la luce, blu = in più su {ctx.name}. mm stimati con gli occhi a 63 mm.")
    sub = f"{ctx.name} contro le foto che hai evidenziato tu, allineate sugli occhi alla stessa scala"
    v = verdict or auto_verdict(rows)
    gt = "Le foto alla stessa scala" if z["polys"] in ("moles", "none") else None
    return compose(f"{z['n']} · {z['name']}", sub, panels, rows, v, light, footer=foot, tops=tops, grid_title=gt,
                   diffs=describe(links, z["n"])), rows, links

# ---------- iride ----------

def find_iris(crop, c0, r):
    g = cv2.GaussianBlur(cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY), (0, 0), r * 0.15).astype(np.float32)
    yy, xx = np.mgrid[0:g.shape[0], 0:g.shape[1]]
    best = None
    for dy in np.linspace(-0.5 * r, 0.5 * r, 11):
        for dx in np.linspace(-0.7 * r, 0.7 * r, 15):
            m = np.hypot(xx - c0[0] - dx, yy - c0[1] - dy) < 0.85 * r
            v = g[m].mean()
            if best is None or v < best[0]: best = (v, (c0[0] + dx, c0[1] + dy))
    return best[1]

def iris_colour(img, c, r, r0=0.45, r1=0.88):
    """Mediana Lab di un anello dell'iride, senza riflessi né pupilla."""
    h, w = img.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w]
    rr = np.hypot(xx - c[0], yy - c[1])
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB).astype(np.float32)
    L_ = lab[..., 0] * 100 / 255; a = lab[..., 1] - 128; b = lab[..., 2] - 128
    m = (rr > r0 * r) & (rr < r1 * r) & (L_ > 12) & (L_ < 85)
    if m.sum() < 30: return None
    Lm, am, bm = float(np.median(L_[m])), float(np.median(a[m])), float(np.median(b[m]))
    return dict(L=Lm, a=am, b=bm, C=float(np.hypot(am, bm)), h=float(np.degrees(np.arctan2(bm, am))), n=int(m.sum()))

def lab_to_bgr(c):
    lab = np.uint8([[[c["L"] * 255 / 100, c["a"] + 128, c["b"] + 128]]])
    return cv2.cvtColor(lab, cv2.COLOR_LAB2BGR)[0, 0].tolist()

def hue_word(c):
    if c is None: return "non misurabile"
    h = c["h"]
    if c["C"] < 8: return "quasi grigio"
    return "verde" if h > 100 else "verde-oliva" if h > 85 else "nocciola-oliva" if h > 72 else "nocciola-ambra" if h > 60 else "ambra-marrone"

def iris_crop_gen(ctx, idx, S):
    A = ctx.gen["A"]
    box = (A[idx][0] - 0.22, A[idx][1] - 0.22, A[idx][0] + 0.22, A[idx][1] + 0.22)
    crop = warp(ctx.gen_img, ctx.gen["fr"], box, S / 0.44)
    rr = IRIS_R_IOD * S / 0.44; cc = find_iris(crop, (S / 2, S / 2), rr)
    return crop, cc, rr

def iris_crop_macro(ctx, fn, fx, fy, fr, S):
    im = ctx.img(fn); h, w = im.shape[:2]; r = fr * w; c = (fx * w, fy * h); half = 1.7 * r
    pad = cv2.copyMakeBorder(im, int(half), int(half), int(half), int(half), cv2.BORDER_CONSTANT, value=(24, 24, 24))
    x0, y0 = int(c[0] - half), int(c[1] - half)
    crop = pad[y0 + int(half): y0 + int(half) + int(2 * half), x0 + int(half): x0 + int(half) + int(2 * half)]
    crop = cv2.resize(crop, (S, S), interpolation=cv2.INTER_AREA)
    return crop, (S / 2, S / 2), r * S / (2 * half)

def ring(vis, cc, rr, a, b):
    for k in (a, b): cv2.circle(vis, (int(cc[0]), int(cc[1])), int(rr * k), (255, 255, 255), 1, cv2.LINE_AA)

def iris_board(ctx, verdict, light):
    S = 700
    panels, cols = [], []
    gen_crops = {}
    for idx, side in ((38, "occhio sx foto"), (88, "occhio dx foto")):
        crop, cc, rr = iris_crop_gen(ctx, idx, S); gen_crops[side] = (crop, cc, rr)
        cols.append((f"{ctx.name} {side}", iris_colour(crop, cc, rr), iris_colour(crop, cc, rr, 0.62, 0.9),
                     iris_colour(crop, cc, rr, 0.38, 0.58)))
        vis = crop.copy(); ring(vis, cc, rr, 0.45, 0.88); panels.append((vis, f"{ctx.name} · {side} (ingrandito)"))
    macros = {}
    for fn, fx, fy, fr in IRIS_MACROS:
        crop, cc, rr = iris_crop_macro(ctx, fn, fx, fy, fr, S); macros[fn] = (crop, cc, rr)
        cols.append((f"vera {fn[3:12]}", iris_colour(crop, cc, rr), iris_colour(crop, cc, rr, 0.62, 0.9),
                     iris_colour(crop, cc, rr, 0.38, 0.58)))
        vis = crop.copy(); ring(vis, cc, rr, 0.45, 0.88); panels.append((vis, f"vera · macro {fn[3:12]}"))
    sw = np.full((S, S, 3), 24, np.uint8); hh = S // len(cols)
    for i, (lab, c, _, _) in enumerate(cols):
        if c: sw[i * hh + 6:(i + 1) * hh - 6, 10:S // 2] = lab_to_bgr(c)
        cv2.putText(sw, lab.replace("occhio ", ""), (S // 2 + 14, i * hh + hh // 2 + 10), 0, 0.95, (220, 220, 220), 2, cv2.LINE_AA)
    panels.append((sw, "colore mediano dell'anello (vedi tabella)"))
    # collegamenti: macro 01 (luce neutra) contro l'occhio sx di v783, anello esterno e anello attorno alla pupilla
    mfn = IRIS_MACROS[0][0]; mc, mcc, mrr = macros[mfn]; gc, gcc, grr = gen_crops["occhio sx foto"]
    real_out, real_in = iris_colour(mc, mcc, mrr, 0.62, 0.9), iris_colour(mc, mcc, mrr, 0.38, 0.58)
    gen_out, gen_in = iris_colour(gc, gcc, grr, 0.62, 0.9), iris_colour(gc, gcc, grr, 0.38, 0.58)
    def lk(label, rc, gcol, rpt, gpt):
        if rc is None or gcol is None:
            return dict(label=label, manual=True, real={mfn: rpt}, gen=gpt, mean=None, p=np.array(gpt), st="buio", n=1,
                        txt=f"{label}: non misurabile")
        dh, dC = gcol["h"] - rc["h"], gcol["C"] - rc["C"]
        diff = abs(dh) > 10 or abs(dC) > 6
        txt = (f"{label}: nel vero {hue_word(rc)} (tinta {rc['h']:.0f}°, croma {rc['C']:.0f}), su {ctx.name} "
               f"{hue_word(gcol)} (tinta {gcol['h']:.0f}°, croma {gcol['C']:.0f})")
        return dict(label=label, manual=True, real={mfn: rpt}, gen=gpt, mean=None, p=np.array(gpt), st="diverso" if diff else "ok",
                    n=1, txt=txt)
    # il pannello lavora in pixel di ritaglio: si passa un box fittizio 0..S e si usano coordinate pixel
    k_r = lambda frac: (mcc[0] + frac * mrr, mcc[1])
    k_g = lambda frac: (gcc[0] + frac * grr, gcc[1])
    links = number_links([lk("anello esterno", real_out, gen_out, k_r(-0.78), k_g(-0.78)),
                          lk("attorno alla pupilla", real_in, gen_in, k_r(0.48), k_g(0.48))])
    top = link_panel(ctx, (0, 0, S, S), mfn, links, gen_bright=False, max_h=640, title=f"vera · macro {short(mfn)}",
                     ref_img=mc, gen_img=gc, ref_pt=None, gen_pt=None)
    rows = []
    for lab, c, co, ci in cols:
        if not c: continue
        rows.append(dict(label=lab, vtxt=f"L {c['L']:.0f}", rtxt=f"croma {c['C']:.0f} · tinta {c['h']:.0f}°",
                         dtxt=hue_word(co), st=f"vicino alla pupilla {hue_word(ci)}", sev=0))
    img = compose("5 · Iride: colore", f"{ctx.name} ingrandita sull'iride accanto alle macro del tuo rullino (io-occhio-01/02/07)",
                  panels, rows, verdict, light, tops=[top],
                  footer="Tue foto: solo le macro io-occhio-01, 02, 07 (dal tuo rullino). Colonne: luminosità L (0-100), croma = "
                  "quanto è saturo, tinta in gradi (60 ambra-marrone, 75 nocciola, 90 oliva, 110 verde); «esterno» = anello verso il "
                  "bordo. Ogni foto ha il suo bilanciamento del bianco: la tinta si confronta a grandi linee, la croma regge di più. "
                  "La macro 02 è sotto luce blu.",
                  head=["campione", "luminosità", "croma · tinta (anello)", "anello esterno", "vicino alla pupilla"],
                  grid_title="Le iridi ingrandite (anello bianco = zona misurata) e il colore mediano",
                  diffs=describe(links, 5),
                  cx=[20, 360, 520, 820, 1060])
    return img, cols

# ---------- 11 proporzioni ----------

def face_lines(ctx, key):
    """Linee orizzontali del viso nel sistema IOD: attaccatura, sopracciglia, occhi, base naso, bocca, mento."""
    A = ctx.A(key)
    h = hairline(0.0)(ctx, key)
    return dict(attaccatura=None if h is None else float(h[1]),
                sopracciglia=float(np.mean(A[mp.BROW_L["low"] + mp.BROW_L["up"] + mp.BROW_R["low"] + mp.BROW_R["up"], 1])),
                occhi=0.0, naso=float(A[mp.NOSE_BASE, 1]), bocca=float(mouth_y(A)), mento=float(A[mp.CHIN, 1]))

def proportions_board(ctx, verdict, light, ref="io-muro-dorato-7bc8b538.png"):
    box = (-1.6, -2.5, 1.6, 2.35)
    keys = ["face_h", "face_w_cheek", "face_ratio", "third_mid", "third_low", "eyes_pos", "mouth_pos",
            "eye_chin", "nose_pos_e", "mouth_pos_e", "jaw_eye_chin"]
    rows = table(keys, ctx.gen["g"], ctx.S)
    gl = face_lines(ctx, None)
    lines = {fn: face_lines(ctx, fn) for fn in ctx.R}
    def fore(l, by):  # fronte visibile: attaccatura -> sopracciglia, rispetto a sopracciglia -> mento
        return None if l["attaccatura"] is None else (l["sopracciglia"] - l["attaccatura"]) / (l["mento"] - l["sopracciglia"])
    def fore_e(l, by):  # attaccatura -> occhi rispetto a occhi -> mento: regge anche con gli occhiali
        return None if l["attaccatura"] is None else (0 - l["attaccatura"]) / l["mento"]
    rows.append(custom_row("fore_e", "attaccatura→occhi / occhi→mento", fore_e(gl, None),
                           [fore_e(lines[fn], fn) for fn in ctx.valid(B)]))
    rows.append(custom_row("fore", "fronte visibile / soprac.→mento", fore(gl, None),
                           [fore(lines[fn], fn) for fn in ctx.valid(O | B)]))
    # collegamenti: le linee orizzontali, ognuna dal vero alla generata
    names = [("attaccatura", "inizio dei capelli", ()), ("sopracciglia", "linea delle sopracciglia", O),
             ("naso", "base del naso", B), ("bocca", "linea della bocca", E | B), ("mento", "mento", B)]
    links = []
    for k, lab, excl in names:
        links.append(compute(ctx, L(lab, (lambda c, key, k=k: None if face_lines(c, key)[k] is None
                                          else np.array([0.0, face_lines(c, key)[k]])), 1, UPDOWN, frozenset(excl),
                                    edge=(k == "mento"), fmt=chin_fmt if k == "mento" else None)))
    links = number_links(links)
    top = link_panel(ctx, box, ref, links, max_h=1300)
    # griglia sopra: linee della foto vera (verde) sulla vera, linee della generata (rosso) + medie vere (verde) sulla generata
    s = 520 / (box[2] - box[0])
    def cols_of(key): A = ctx.A(key); return [side_x(A, "l", 0.45), side_x(A, "r", 0.45)]
    def grid(img, L_own, col, Lmean=None, V_own=(), Vmean=()):
        img = img.copy(); Wd, Hd = img.shape[1], img.shape[0]
        for x in V_own:  # larghezza agli zigomi: le due verticali
            px = int((x - box[0]) * s); cv2.line(img, (px, 0), (px, Hd), col, 2, cv2.LINE_AA)
        for x in Vmean:
            px = int((x - box[0]) * s)
            for y in range(0, Hd, 24): cv2.line(img, (px, y), (px, y + 12), (60, 230, 60), 2)
        for nm, y in L_own.items():
            if y is None: continue
            py = int((y - box[1]) * s); cv2.line(img, (0, py), (Wd, py), col, 2, cv2.LINE_AA)
            cv2.putText(img, nm, (6, py - 6), 0, 0.6, col, 2, cv2.LINE_AA)
        if Lmean:
            for nm, y in Lmean.items():
                if y is None: continue
                py = int((y - box[1]) * s)
                for x in range(0, Wd, 24): cv2.line(img, (x, py), (x + 12, py), (60, 230, 60), 2)
        return img
    mean_l = {k: (float(np.mean([lines[fn][k] for fn in lines if lines[fn][k] is not None]))
                  if any(lines[fn][k] is not None for fn in lines) else None) for k in gl}
    vm = list(np.mean([cols_of(fn) for fn in ctx.valid(B)], 0))
    panels = [(grid(brighten(ctx.crop_gen(box, s)), gl, (60, 60, 255), mean_l, cols_of(None), vm), f"{ctx.name}: rosso suo, verde tratt. tuo")]
    for fn in ["io-muro-dorato-7bc8b538.png", "io-libreria-54.jpg", "io-rasato-2023-06-23-p08.jpg"]:
        if fn in ctx.R: panels.append((grid(ctx.crop_ref(fn, box, s), lines[fn], (60, 230, 60), V_own=cols_of(fn)), ref_label(ctx, fn)))
    measured = set()
    for k in keys: measured |= set(ctx.S[k]["used"])
    foot = (used_line(ctx, [p for p in ["io-muro-dorato-7bc8b538.png", "io-libreria-54.jpg", "io-rasato-2023-06-23-p08.jpg"] if p in ctx.R],
                      measured, ref) + " Le misure dalle sopracciglia perdono le foto con gli occhiali (la lente sposta le sopracciglia) "
            "e con la barba: restano 2 foto e la tavola lo dice. Quelle dalla linea degli occhi (occhi→mento e posizioni lungo "
            "quella altezza) reggono anche con gli occhiali. Attaccatura dalla sagoma (segmentazione MediaPipe).")
    v = verdict or auto_verdict(rows)
    img = compose("11 · Proporzioni del volto", f"altezza e larghezza, terzi, dove stanno occhi, naso e bocca nell'altezza · {ctx.name} contro le tue foto",
                  panels, rows, v, light, footer=foot, tops=[top], max_h=760,
                  grid_title=f"La griglia: linee di ogni foto (verde) e di {ctx.name} (rosso); tratteggio verde = media delle tue foto",
                  diffs=describe(links, 11))
    return img, rows, links

# ---------- 12 collo ----------

def neck_board(ctx, verdict, light, ref="io-muro-dorato-7bc8b538.png"):
    box = (-1.6, 0.2, 1.6, 3.6)
    gN = neck_c(ctx, None)
    valid = ctx.valid(B)
    N = {fn: neck_c(ctx, fn) for fn in valid}
    jaw = lambda key: ctx.rec(key)["g"]["jaw_w"]
    def val(n, key, f): return None if n is None else f(n, key)
    meas = [("neck_w", "collo 1,3 cm sotto il mento (IOD)", lambda n, k: n["w"], "rel", 5),
            ("neck_jaw", "collo / mascella", lambda n, k: n["w"] / jaw(k), "rel", 5),
            ("neck_len", "mento→colletto visibile (IOD)", lambda n, k: n["length"], "rel", 8),
            ("neck_tilt_deg", "collo rispetto al viso (gradi)", lambda n, k: n["tilt_face"], "abs", 2),
            ("neck_img_deg", "collo rispetto alla verticale (gradi)", lambda n, k: n["tilt_img"], "abs", 2)]
    gen_dark = None
    if gN is not None:
        c = iod_to_img([0, (gN["y_narrow"] + ctx.gen["A"][mp.CHIN, 1]) / 2], ctx.gen["fr"]); r = int(0.15 * ctx.gen["fr"][2])
        g = ctx.gen_gray[int(c[1]) - r:int(c[1]) + r, int(c[0]) - r:int(c[0]) + r]; gen_dark = float(np.median(g))
    too_dark = gN is None or (gen_dark is not None and gen_dark < 6)
    rows = []
    for k, lab, f, typ, sh in meas:
        rows.append(custom_row(k, lab, None if too_dark else val(gN, None, f), [val(N[fn], fn, f) for fn in valid], typ, sh))
    links = []
    if not too_dark:
        links = [compute(ctx, L("collo, lato sx", neck_pt("l"), 0, OUT_L, B, edge=True)),
                 compute(ctx, L("collo, lato dx", neck_pt("r"), 0, OUT_R, B, edge=True)),
                 compute(ctx, L("mento", lm(mp.CHIN), 1, UPDOWN, B, edge=True, fmt=chin_fmt)),
                 compute(ctx, L("colletto", neck_pt("collar"), 1, UPDOWN, B, edge=True)),
                 compute(ctx, L("larghezza del collo", lambda c, k: None if neck_c(c, k) is None
                                else (neck_c(c, k)["l"] + neck_c(c, k)["r"]) / 2, 0, ("più stretto", "più largo"), B,
                                edge=True, val=lambda c, k: (neck_c(c, k) or {}).get("w")))]
        links = number_links(links)
    s = 520 / (box[2] - box[0])
    def outline(img, key, col):
        img = img.copy(); n = neck_c(ctx, key)
        if n is None: return img
        xs, ys = n["axis"]
        pts = np.c_[xs, ys]; P = to_panel(pts, box, s).astype(int)
        cv2.polylines(img, [P], False, col, 2, cv2.LINE_AA)
        for q in (n["l"], n["r"], n["collar"]):
            p = to_panel(q, box, s).astype(int); cv2.circle(img, tuple(p), 6, col, 2, cv2.LINE_AA)
        a, b = to_panel(n["l"], box, s).astype(int), to_panel(n["r"], box, s).astype(int)
        cv2.line(img, tuple(a), tuple(b), col, 2, cv2.LINE_AA)
        return img
    def segview(key):
        m = ctx.mask(key)
        if m is None: return np.full((int((box[3] - box[1]) * s), int((box[2] - box[0]) * s), 3), 24, np.uint8)
        sub = m[yrow(ctx, box[1]):yrow(ctx, box[3]), int((box[0] - ctx.MBOX[0]) * ctx.MS):int((box[2] - ctx.MBOX[0]) * ctx.MS)]
        # BGR: sfondo grigio, capelli marrone scuro, pelle del collo azzurra, viso rosa, vestiti blu, altro grigio chiaro
        pal = np.array([[30, 30, 30], [20, 50, 90], [240, 200, 110], [150, 160, 235], [120, 50, 40], [200, 200, 200]], np.uint8)
        return cv2.resize(pal[np.clip(sub, 0, 5)], (int((box[2] - box[0]) * s), int((box[3] - box[1]) * s)), interpolation=cv2.INTER_NEAREST)
    panels = [(outline(brighten(ctx.crop_gen(box, s)), None, (60, 60, 255)), f"{ctx.name} schiarita"),
              (outline(segview(None), None, (60, 60, 255)), f"{ctx.name} · sagoma")]
    for fn in ["io-muro-dorato-7bc8b538.png", "io-libreria-54.jpg", "io-rasato-2023-06-23-m01.jpg"]:
        if fn in ctx.R:
            lab = ref_label(ctx, fn) if neck_c(ctx, fn) is not None else f"{short(fn)}: collo non visibile"
            panels.append((outline(ctx.crop_ref(fn, box, s), fn, (60, 230, 60)), lab))
    if "io-muro-dorato-7bc8b538.png" in ctx.R:
        panels.append((outline(segview("io-muro-dorato-7bc8b538.png"), "io-muro-dorato-7bc8b538.png", (60, 230, 60)), "sagoma · muro-dorato-7bc8"))
    tops = [link_panel(ctx, box, ref, links, max_h=1000)] if links else []
    measured = [fn for fn in valid if N[fn] is not None]
    dark_note = (f"Su {ctx.name} il collo è troppo buio o la sagoma non lo trova: misure non fatte." if too_dark else
                 f"Su {ctx.name} il collo è scuro ma leggibile (mediana dei grigi {gen_dark:.0f}/255): la sagoma lo separa da viso e maglia.")
    foot = (used_line(ctx, [f for f in ["io-muro-dorato-7bc8b538.png", "io-libreria-54.jpg", "io-rasato-2023-06-23-m01.jpg"] if f in ctx.R],
                      measured, ref if links else None) + f" {dark_note} Il collo non ha landmark: sagoma dal segmentatore multiclasse "
            "di MediaPipe (pelle del corpo contro viso e vestiti). Escluse le foto con barba piena (copre l'attacco del collo). "
            "La lunghezza visibile dipende da quanto la testa è inclinata e da dove arriva il colletto: confronto a grandi linee.")
    v = verdict or auto_verdict(rows)
    img = compose("12 · Collo", f"larghezza rispetto a mascella e occhi, lunghezza visibile mento→colletto, inclinazione · {ctx.name} contro le tue foto",
                  panels, rows, v, light, footer=foot, tops=tops, max_h=700,
                  grid_title="Asse e larghezza del collo (rosso v783, verde tue foto) e la sagoma: azzurro = pelle del collo, "
                  "rosa = viso, blu = vestiti", diffs=describe(links, 12))
    return img, rows, links

# ---------- panoramica ----------

ALL_ZONES = lambda: [(z["n"], z["name"]) for z in ZONES] + [(e["n"], e["name"]) for e in EXTRA]

def overview(ctx, verdicts):
    S = 1500; img = cv2.resize(ctx.gen_img, (S, S), interpolation=cv2.INTER_CUBIC)
    k = S / ctx.gen_img.shape[1]
    mid, a, d = ctx.gen["fr"]
    Rm = np.array([[np.cos(a), -np.sin(a)], [np.sin(a), np.cos(a)]])
    to_img = lambda p: (np.asarray(p, float) * d @ Rm.T + mid) * k
    A = ctx.gen["A"]; u = d * k
    pil = bgr2pil(brighten(img)); dr = ImageDraw.Draw(pil)
    line = lambda idx, col, closed=False, w=4: dr.line([tuple(p) for p in to_img(A[idx + ([idx[0]] if closed else [])])], fill=col, width=w, joint="curve")
    def ell(c, rx, ry, col, w=4):
        c = to_img(c); dr.ellipse([c[0] - rx * u, c[1] - ry * u, c[0] + rx * u, c[1] + ry * u], outline=col, width=w)
    col = dict(zip([n for n, _ in ALL_ZONES()], ZONE_COLORS))
    gl = face_lines(ctx, None)
    for nm, y in gl.items():  # 11: le linee orizzontali, sottili, sotto tutto il resto
        if y is None: continue
        p0, p1 = to_img([-1.25, y]), to_img([1.25, y]); dr.line([tuple(p0), tuple(p1)], fill=col[11], width=2)
    line(mp.CL[4:] + [mp.CHIN] + mp.CR[::-1][:-4], col[1])
    line(mp.CL[12:] + [mp.CHIN] + mp.CR[::-1][:4], col[2], w=8)
    line(mp.BROW_L["poly"], col[3], True); line(mp.BROW_R["poly"], col[3], True)
    line(mp.EYE_L["poly"], col[4], True); line(mp.EYE_R["poly"], col[4], True)
    for idx in (38, 88): ell(A[idx], IRIS_R_IOD * 0.9, IRIS_R_IOD * 0.9, col[5], 3)
    for l in mp.NOSE_LINES: line(l, col[6])
    line(mp.LIPS_OUT, col[7], True)
    q = to_img([[-1.05, -2.2], [1.05, -0.62]]); dr.rounded_rectangle([*q[0], *q[1]], 30, outline=col[8], width=4)
    for sx in (-1, 1): ell([sx * 1.16, 0.22], 0.2, 0.42, col[9])
    if MOLE_GEN_EXTRA is not None: ell(MOLE_GEN_EXTRA, 0.07, 0.07, col[10], 4)
    if MOLE_REAL: ell(np.mean(list(MOLE_REAL.values()), 0), 0.07, 0.07, col[10], 4)
    n12 = neck_c(ctx, None)
    if n12 is not None:
        dr.line([tuple(to_img(n12["l"])), tuple(to_img(n12["r"]))], fill=col[12], width=5)
        xs, ys = n12["axis"]; dr.line([tuple(to_img([x, y])) for x, y in zip(xs, ys)], fill=col[12], width=3)
    targets = {1: A[mp.CL[11]], 2: A[mp.CHIN], 3: A[49], 4: A[mp.EYE_L["out"]], 5: A[88], 6: A[mp.ALA_R], 7: A[mp.MOUTH_R],
               8: np.array([-0.7, -1.6]), 9: np.array([-1.3, 0.35]),
               10: np.asarray(MOLE_GEN_EXTRA if MOLE_GEN_EXTRA is not None else [0.93, 0.7], float),
               11: np.array([1.2, gl["naso"]]), 12: (n12["r"] if n12 is not None else A[mp.CHIN] + [0.4, 0.6])}
    sides = {"l": [8, 3, 4, 9, 10, 1], "r": [5, 6, 11, 7, 2, 12]}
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
    canvas = Image.new("RGB", (W + 100, S + 170), BG); d2 = ImageDraw.Draw(canvas)
    d2.text((20, 14), f"Cosa manca a {ctx.name} rispetto alle tue foto", font=font(50, True), fill=(245, 245, 245))
    pick = mp.evidenziate(); lost = sorted(short(f) for f in pick - set(ctx.RA))
    d2.text((20, 78), f"Solo le {len(pick)} foto che hai evidenziato tu ({len(ctx.R)} frontali per le misure) e le macro "
            "dei tuoi occhi · ogni numero è una tavola: sfoglia le versioni con le frecce (v1 = zona 1 … v12 = collo)",
            font=font(23), fill=(170, 170, 175))
    d2.text((20, 110), f"{ctx.name} schiarita per vedere le zone al buio"
            + (f" · non lette: {', '.join(lost)} (il rilevatore vede due volti e la scarta)" if lost else ""),
            font=font(21), fill=(130, 130, 135))
    canvas.paste(pil, (20, 150))
    x0, y = S + 50, 156
    tmp_f = font(20)
    for n, name in ALL_ZONES():
        c = col[n]
        d2.rounded_rectangle([x0, y, x0 + 44, y + 32], 6, fill=c)
        d2.text((x0 + 22, y + 16), str(n), font=font(23, True), fill=(10, 10, 10), anchor="mm")
        d2.text((x0 + 56, y + 2), name, font=font(23, True), fill=(240, 240, 240))
        y += 34
        for l in wrap(d2, verdicts.get(str(n), {}).get("short", ""), tmp_f, W + 100 - x0 - 72):
            d2.text((x0 + 56, y), l, font=tmp_f, fill=(190, 190, 195)); y += 24
        y += 10
    return canvas

# ---------- griglia per letture a vista ----------

def grid_crops(gen, out, box, files):
    ctx = Ctx(gen, cache_path(gen)); os.makedirs(out, exist_ok=True); s = 500
    def g(img, name):
        img = img.copy(); h, w = img.shape[:2]
        for v in np.arange(np.ceil(box[0] * 10) / 10, box[2], 0.1):
            x = int((v - box[0]) * s); strong = abs(v * 2 - round(v * 2)) < 1e-6
            cv2.line(img, (x, 0), (x, h), (0, 255, 255) if strong else (0, 140, 140), 1)
            if strong: cv2.putText(img, f"{v:+.1f}", (x + 3, 18), 0, 0.5, (0, 255, 255), 1)
        for v in np.arange(np.ceil(box[1] * 10) / 10, box[3], 0.1):
            y = int((v - box[1]) * s); strong = abs(v * 2 - round(v * 2)) < 1e-6
            cv2.line(img, (0, y), (w, y), (0, 255, 255) if strong else (0, 140, 140), 1)
            if strong: cv2.putText(img, f"{v:+.1f}", (3, y - 3), 0, 0.5, (0, 255, 255), 1)
        cv2.imwrite(os.path.join(out, name + ".jpg"), img, [cv2.IMWRITE_JPEG_QUALITY, 88])
    g(brighten(ctx.crop_gen(box, s)), ctx.name)
    for fn in files: g(ctx.crop_ref(fn, box, s), short(fn))

# ---------- tutto ----------

def boards(gen, out_dir, verdicts_path=None):
    cache = cache_path(gen)
    if not os.path.exists(cache): raise SystemExit(f"manca {cache}: prima --prepara {gen}")
    verdicts = json.load(open(verdicts_path)) if verdicts_path else {}
    DESCR.clear(); DESCR.update({n: v.get("links", {}) for n, v in verdicts.items()})
    ctx = Ctx(gen, cache)
    os.makedirs(out_dir, exist_ok=True)
    print(f"evidenziate {len(ctx.RA)}, frontali {len(ctx.R)}: {', '.join(short(f) for f in ctx.R)}; "
          f"raddrizzate: {', '.join(short(f) for f in ctx.RA if ctx.RA[f]['mirrored'])}")
    summary, diffs = {}, {}
    for z in ZONES:
        v = verdicts.get(str(z["n"]), {})
        if z.get("iris"):
            img, cols = iris_board(ctx, v.get("verdict", "Colore dell'iride: confronto a vista e per croma/tinta."), v.get("light", ""))
            summary[z["n"]] = [f"{lab}: {hue_word(c)}" for lab, c, _, _ in cols]
        else:
            img, rows, links = zone_board(ctx, z, v.get("verdict"), v.get("light", ""))
            summary[z["n"]] = [l["txt"] for l in links] + [f"{r['label']} {r['dtxt']} {r['st']}" for r in rows if r["sev"]]
        p = os.path.join(out_dir, f"tavola-{z['n']:02d}.png"); img.save(p, optimize=True); print(p, img.size)
        diffs[z["n"]] = LAST_DIFFS
    for e, fn in ((EXTRA[0], proportions_board), (EXTRA[1], neck_board)):
        v = verdicts.get(str(e["n"]), {})
        img, rows, links = fn(ctx, v.get("verdict"), v.get("light", ""))
        summary[e["n"]] = [l["txt"] for l in links] + [f"{r['label']} v{r['vtxt']} vere {r['rtxt']} {r['dtxt']} {r['st']}" for r in rows]
        p = os.path.join(out_dir, f"tavola-{e['n']:02d}.png"); img.save(p, optimize=True); print(p, img.size)
        diffs[e["n"]] = LAST_DIFFS
    ov = overview(ctx, verdicts); p = os.path.join(out_dir, "tavola-00.png"); ov.save(p, optimize=True); print(p, ov.size)
    with open(os.path.join(out_dir, "riassunto.json"), "w") as fh: json.dump(summary, fh, ensure_ascii=False, indent=1)
    with open(os.path.join(out_dir, "differenze.json"), "w") as fh: json.dump(diffs, fh, ensure_ascii=False, indent=1)

if __name__ == "__main__":
    a = sys.argv[1:]
    if a[:1] == ["--prepara"]: prepare(a[1])
    elif a[:1] == ["--tavole"]:
        vp = a[a.index("--verdetti") + 1] if "--verdetti" in a else None
        boards(a[1], a[2], vp)
    elif a[:1] == ["--griglia"]: grid_crops(a[1], a[2], tuple(float(x) for x in a[3].split(",")), a[4:])
    else: print(__doc__); sys.exit(1)
