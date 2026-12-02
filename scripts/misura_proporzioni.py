"""Proporzioni del viso di Attilio contro le foto profilo generate (landmark 2d106 di insightface).

  misura_proporzioni.py IMG [IMG ...]        una riga per immagine: misure FUORI dall'intervallo delle vere e le peggiori
  misura_proporzioni.py --dettaglio IMG ...  anche la tabella misura -> scarto
  misura_proporzioni.py --vere               le foto vere usate e media/intervallo di ogni misura
  misura_proporzioni.py --banda              quanto la luce a banda delle generate sposta ogni misura sulle foto vere
  misura_proporzioni.py --sovrapponi DIR IMG contorni medi veri (verde) e generati (rosso) + ritaglio affiancato

Perché esiste: ArcFace dice «quanto somiglia», non «cosa è diverso». Qui ogni tratto è un numero
in unità di distanza fra i centri degli occhi (IOD), confrontato con la variabilità naturale delle
foto vere frontali, così un «non sono io» diventa «naso +18%, labbro superiore -30%».

Convenzioni: sistema ruotato con gli occhi orizzontali, origine fra gli occhi, y verso il basso.
_l / _r = lato SINISTRO / DESTRO NELLA FOTO (il sinistro nella foto è il suo occhio destro).
Altezza del viso = sopracciglia -> mento: l'attaccatura dei capelli non ha landmark.
Le misure con suffisso «deg» sono angoli in gradi, quelle in «iod» posizioni assolute: per
entrambe lo scarto è una differenza, non una percentuale.
"""
import os, re, sys, warnings
import numpy as np, cv2
warnings.filterwarnings("ignore")

P = os.path.expanduser("~/Darkroom/projects/profilo")
REFS = f"{P}/data/refs"
# fogli composti: ritagli delle foto singole (doppioni) con scritte e cerchi sopra
SCARTA = re.compile(r"^io-(viso-4in1|occhio-|occhi-|occhio-e-sopracciglio-|cheatsheet|identita-nei|unica|due-foto|"
                    r"tre-foto|rasati-tre|scelte|tavola-rasato|volti-)")
# Giudicati a vista il 2026-12-02 sul foglio delle frontali: il detector non vede occhiali né barba.
# Le lenti da miope rimpiccioliscono occhi e sopracciglia dietro il vetro e il ponte copre la radice del naso.
OCCHIALI = {"io-rasato-2023-06-23-m01.jpg", "io-rasato-2023-06-23-p08.jpg", "io-rasato-2025-03-08-m08.jpg",
            "io-rasato-2025-03-08-m15.jpg", "io-rasato-2025-03-08-m19.jpg", "io-selfie-barba-vicino.jpg"}
# La barba piena sposta il contorno di mascella e mento e copre il labbro superiore.
BARBA = {"io-libreria-29.jpg", "io-selfie-barba-vicino.jpg"}
# Sorriso, smorfia, bocca aperta: cambiano larghezza della bocca e spessore delle labbra.
ESPRESSIONE = {"io-libreria-54.jpg", "io-rasato-2025-03-08-m08.jpg", "io-rasato-2025-03-08-m15.jpg",
               "io-rasato-2025-03-08-m19.jpg"}
GRUPPI = {"occhi": OCCHIALI, "contorno": OCCHIALI | BARBA, "mento": BARBA, "naso": OCCHIALI, "narici": set(),
          "bocca": ESPRESSIONE | BARBA, "terzi": OCCHIALI | BARBA, "simmetria": OCCHIALI | BARBA}

# Indici 2d106 (verificati a vista su io-rasato-2023-06-23-p08, tmp-lab/proporzioni/indici106.jpg)
CL = [1, 9, 10, 11, 12, 13, 14, 15, 16, 2, 3, 4, 5, 6, 7, 8]          # contorno sinistro nella foto, dall'alto
CR = [17, 25, 26, 27, 28, 29, 30, 31, 32, 18, 19, 20, 21, 22, 23, 24]  # contorno destro, dall'alto
CHIN = 0
EYE_L = dict(out=35, inn=39, top=40, bot=33, poly=[35, 41, 40, 42, 39, 37, 33, 36])
EYE_R = dict(out=93, inn=89, top=94, bot=87, poly=[89, 95, 94, 96, 93, 91, 87, 90])
BROW_L = dict(low=[43, 44, 45, 47, 46], up=[48, 49, 51, 50], mid_low=45, poly=[43, 44, 45, 47, 46, 50, 51, 49, 48])
BROW_R = dict(low=[97, 98, 99, 100, 101], up=[102, 103, 104, 105], mid_low=99, poly=[97, 98, 99, 100, 101, 105, 104, 103, 102])
NOSE_ROOT, NOSE_BASE, ALA_L, ALA_R = 72, 80, 77, 83
MOUTH_L, MOUTH_R, LIP_TOP, LIP_UP_IN, LIP_LOW_IN, LIP_BOT = 52, 61, 71, 62, 60, 53
LIPS_OUT = [52, 64, 63, 71, 67, 68, 61, 58, 59, 53, 56, 55]
LIPS_IN = [65, 66, 62, 70, 69, 57, 60, 54]
NOSE_LINES = [[72, 73, 74, 86, 80], [75, 76, 77, 78, 79, 80, 85, 84, 83, 82, 81]]
CONTOUR = CL + [CHIN] + CR[::-1]

# nome -> (gruppo, tipo, descrizione). tipo "rel" = scarto %, "abs" = differenza nelle unità della misura
MEASURES = {
    "face_w_cheek":  ("contorno", "rel", "larghezza viso agli zigomi (max sotto gli occhi)"),
    "face_h":        ("terzi", "rel", "altezza viso sopracciglia->mento"),
    "face_ratio":    ("terzi", "rel", "larghezza zigomi / altezza sopracciglia->mento"),
    "jaw_w":         ("mento", "rel", "larghezza mascella alla linea della bocca"),
    "chin_w":        ("mento", "rel", "larghezza al mento (60% fra bocca e mento)"),
    "chin_h":        ("mento", "rel", "bocca->mento"),
    "chin_taper":    ("mento", "rel", "mento/mascella: quanto si stringe"),
    "chin_angle_deg": ("mento", "abs", "angolo della punta del mento (piccolo = appuntito)"),
    "eye_w_l":       ("occhi", "rel", "larghezza occhio sx foto"),
    "eye_w_r":       ("occhi", "rel", "larghezza occhio dx foto"),
    "eye_h_l":       ("occhi", "rel", "apertura occhio sx foto"),
    "eye_h_r":       ("occhi", "rel", "apertura occhio dx foto"),
    "eye_open_l":    ("occhi", "rel", "apertura/larghezza sx"),
    "eye_open_r":    ("occhi", "rel", "apertura/larghezza dx"),
    "inner_canthal": ("occhi", "rel", "distanza angoli interni"),
    "outer_canthal": ("occhi", "rel", "distanza angoli esterni"),
    "eye_tilt_deg":  ("occhi", "abs", "inclinazione occhi (+ = angolo esterno più alto)"),
    "brow_eye_l":    ("occhi", "rel", "sopracciglio->palpebra sx"),
    "brow_eye_r":    ("occhi", "rel", "sopracciglio->palpebra dx"),
    "brow_len_l":    ("occhi", "rel", "lunghezza sopracciglio sx"),
    "brow_len_r":    ("occhi", "rel", "lunghezza sopracciglio dx"),
    "brow_arch":     ("occhi", "rel", "arco sopracciglia (freccia/lunghezza, media)"),
    "brow_thick":    ("occhi", "rel", "spessore sopracciglia (media)"),
    "nose_len":      ("naso", "rel", "naso radice->base"),
    "nose_w":        ("narici", "rel", "larghezza alle ali del naso"),
    "philtrum":      ("bocca", "rel", "base naso->labbro superiore"),
    "mouth_w":       ("bocca", "rel", "larghezza bocca"),
    "lip_up":        ("bocca", "rel", "spessore labbro superiore"),
    "lip_low":       ("bocca", "rel", "spessore labbro inferiore"),
    "third_mid":     ("terzi", "rel", "terzo medio: sopracciglia->base naso / altezza"),
    "third_low":     ("terzi", "rel", "terzo basso: base naso->mento / altezza"),
    "mouth_pos":     ("terzi", "rel", "bocca nel terzo basso: naso->bocca / naso->mento"),
    "eyes_pos":      ("terzi", "rel", "occhi sotto le sopracciglia / altezza"),
    "sym_eye_w":     ("simmetria", "rel", "occhio sx/dx larghezza"),
    "sym_brow_deg":  ("simmetria", "abs", "dislivello sopracciglia (gradi)"),
    "sym_mouth_deg": ("simmetria", "abs", "inclinazione della bocca (gradi)"),
    "sym_nose_iod":  ("simmetria", "abs", "naso fuori asse (IOD, + = verso dx foto)"),
    "sym_chin_iod":  ("simmetria", "abs", "mento fuori asse (IOD)"),
}

# Misurate con --banda il 2026-12-02: sulla stessa foto vera la luce a banda delle generate sposta
# queste misure del 26-33% (bocca e arco delle sopracciglia finiscono al buio), le altre di 1-8%.
# Sulle generate a banda si mostrano ma non contano come FUORI.
LUCE = {"brow_arch", "philtrum", "lip_up", "lip_low"}

_app = None
def app():
    global _app
    if _app is None:
        from insightface.app import FaceAnalysis
        _app = FaceAnalysis(name="buffalo_l", providers=["CPUExecutionProvider"],
                            allowed_modules=["detection", "landmark_2d_106", "landmark_3d_68", "recognition"])
        _app.prepare(ctx_id=-1, det_size=(640, 640))
    return _app

def face(img):
    fs = app().get(img)
    return max(fs, key=lambda f: (f.bbox[2] - f.bbox[0]) * (f.bbox[3] - f.bbox[1])) if fs else None

def frame(f):
    """Centri degli occhi (media degli angoli), scala IOD, rotazione che li rende orizzontali."""
    L = f.landmark_2d_106.astype(float)
    eL = (L[EYE_L["out"]] + L[EYE_L["inn"]]) / 2; eR = (L[EYE_R["out"]] + L[EYE_R["inn"]]) / 2
    d = np.linalg.norm(eR - eL); a = np.arctan2(*(eR - eL)[::-1]); mid = (eL + eR) / 2
    Rm = np.array([[np.cos(-a), -np.sin(-a)], [np.sin(-a), np.cos(-a)]])
    return (L - mid) @ Rm.T / d, (mid, a, d)

def x_at(side, y):
    s = side[np.argsort(side[:, 1])]; return float(np.interp(y, s[:, 1], s[:, 0]))

def ang(v): return float(np.degrees(np.arctan2(-v[1], v[0])))  # y in basso: + = verso l'alto

def geo(A):
    cl, cr = A[CL], A[CR]
    w_at = lambda y: x_at(cr, y) - x_at(cl, y)
    chin = A[CHIN]; nb = A[NOSE_BASE]
    mouth_y = (A[LIP_UP_IN, 1] + A[LIP_LOW_IN, 1]) / 2
    brow_y = np.mean(A[BROW_L["low"] + BROW_L["up"] + BROW_R["low"] + BROW_R["up"], 1])
    H = chin[1] - brow_y
    ys = np.linspace(0.0, nb[1], 12)
    m = {}
    m["face_w_cheek"] = max(w_at(y) for y in ys)
    m["face_h"] = H
    m["face_ratio"] = m["face_w_cheek"] / H
    m["jaw_w"] = w_at(mouth_y)
    m["chin_w"] = w_at(mouth_y + 0.6 * (chin[1] - mouth_y))
    m["chin_h"] = chin[1] - mouth_y
    m["chin_taper"] = m["chin_w"] / m["jaw_w"]
    v1, v2 = A[7] - chin, A[23] - chin
    m["chin_angle_deg"] = float(np.degrees(np.arccos(v1 @ v2 / np.linalg.norm(v1) / np.linalg.norm(v2))))
    tilts = []
    for s, E, B in (("l", EYE_L, BROW_L), ("r", EYE_R, BROW_R)):
        w = np.linalg.norm(A[E["out"]] - A[E["inn"]]); h = A[E["bot"], 1] - A[E["top"], 1]
        m[f"eye_w_{s}"], m[f"eye_h_{s}"], m[f"eye_open_{s}"] = w, h, h / w
        v = A[E["out"]] - A[E["inn"]]
        tilts.append(ang(v * [1 if s == "r" else -1, 1]))  # specchia l'occhio sinistro: + = esterno più alto
        m[f"brow_eye_{s}"] = A[E["top"], 1] - A[B["mid_low"], 1]
        low, up = A[B["low"]], A[B["up"]]
        ends = [low[0], low[-1]]
        m[f"brow_len_{s}"] = np.linalg.norm(ends[1] - ends[0])
        # linea mediana del sopracciglio: bordo superiore interpolato sulle x del bordo inferiore
        upi = up[np.argsort(up[:, 0])]
        mid = np.c_[low[:, 0], (low[:, 1] + np.interp(low[:, 0], upi[:, 0], upi[:, 1])) / 2]
        chord = mid[-1] - mid[0]; n = np.array([-chord[1], chord[0]]) / np.linalg.norm(chord)
        m.setdefault("_arch", []).append(np.max(np.abs((mid - mid[0]) @ n)) / np.linalg.norm(chord))
        m.setdefault("_thick", []).append(np.mean(low[:, 1] - np.interp(low[:, 0], upi[:, 0], upi[:, 1])))
    m["brow_arch"] = float(np.mean(m.pop("_arch"))); m["brow_thick"] = float(np.mean(m.pop("_thick")))
    m["eye_tilt_deg"] = float(np.mean(tilts))
    m["inner_canthal"] = np.linalg.norm(A[EYE_R["inn"]] - A[EYE_L["inn"]])
    m["outer_canthal"] = np.linalg.norm(A[EYE_R["out"]] - A[EYE_L["out"]])
    m["nose_len"] = nb[1] - A[NOSE_ROOT, 1]
    m["nose_w"] = abs(A[ALA_R, 0] - A[ALA_L, 0])
    m["philtrum"] = A[LIP_TOP, 1] - nb[1]
    m["mouth_w"] = np.linalg.norm(A[MOUTH_R] - A[MOUTH_L])
    m["lip_up"] = A[LIP_UP_IN, 1] - A[LIP_TOP, 1]
    m["lip_low"] = A[LIP_BOT, 1] - A[LIP_LOW_IN, 1]
    m["third_mid"] = (nb[1] - brow_y) / H
    m["third_low"] = (chin[1] - nb[1]) / H
    m["mouth_pos"] = (mouth_y - nb[1]) / (chin[1] - nb[1])
    m["eyes_pos"] = (0 - brow_y) / H
    m["sym_eye_w"] = m["eye_w_l"] / m["eye_w_r"]
    m["sym_brow_deg"] = ang(A[BROW_R["mid_low"]] - A[BROW_L["mid_low"]])
    m["sym_mouth_deg"] = ang(A[MOUTH_R] - A[MOUTH_L])
    m["sym_nose_iod"] = float(nb[0])
    m["sym_chin_iod"] = float(chin[0])
    return {k: float(v) for k, v in m.items()}

def load(path, img=None):
    img = cv2.imread(path) if img is None else img
    f = face(img) if img is not None else None
    if f is None: return None
    A, fr = frame(f)
    return dict(A=A, fr=fr, g=geo(A), yaw=float(f.pose[1]), pitch=float(f.pose[0]), emb=f.normed_embedding, img=img, kps=f.kps)

def references():
    out = {}
    for fn in sorted(os.listdir(REFS)):
        if not fn.startswith("io-") or "face-sheet" in fn or SCARTA.match(fn): continue
        img = cv2.imread(f"{REFS}/{fn}")
        if img is None: continue
        fs = app().get(img)
        if not fs: continue
        w = lambda f: f.bbox[2] - f.bbox[0]
        big = max(fs, key=w)
        # più di un volto grande = foglio composto (doppioni delle foto singole), si scarta
        if sum(w(f) > 0.5 * w(big) for f in fs) > 1: continue
        if abs(big.pose[1]) >= 15 or abs(big.pose[0]) >= 15: continue
        A, fr = frame(big)
        out[fn] = dict(A=A, fr=fr, g=geo(A), yaw=float(big.pose[1]), pitch=float(big.pose[0]), emb=big.normed_embedding, img=img, kps=big.kps)
    return out

def stats(R):
    S = {}
    for k, (grp, typ, _) in MEASURES.items():
        vals = [r["g"][k] for fn, r in R.items() if fn not in GRUPPI[grp]]
        occh = [r["g"][k] for fn, r in R.items() if fn in OCCHIALI]
        mu = float(np.mean(vals)); lo, hi = float(min(vals)), float(max(vals))
        spread = (hi - lo) / abs(mu) if typ == "rel" else hi - lo
        # rumorosa: le vere stesse variano più del 35% (o più di 8 gradi / 0.15 IOD) -> non giudica niente
        noisy = len(vals) < 3 or (spread > 0.35 if typ == "rel" else spread > (8 if k.endswith("deg") else 0.15))
        S[k] = dict(mean=mu, lo=lo, hi=hi, n=len(vals), sd=float(np.std(vals)), noisy=noisy,
                    occh=float(np.mean(occh)) if occh else float("nan"))
    return S

def delta(k, v, s):
    return 100 * (v / s["mean"] - 1) if MEASURES[k][1] == "rel" else v - s["mean"]

def fmt_d(k, d): return f"{d:+.0f}%" if MEASURES[k][1] == "rel" else (f"{d:+.1f}°" if k.endswith("deg") else f"{d:+.2f}")

def judge(g, S):
    rows = []
    for k, s in S.items():
        v = g[k]; d = delta(k, v, s)
        out = v < s["lo"] or v > s["hi"]
        # quanto è fuori oltre il bordo dell'intervallo, in punti % del viso: per gli angoli 1° = 2 punti,
        # per le posizioni 0.01 IOD = 1 punto (in deviazioni standard vincerebbero le misure con 5 vere strette)
        out_by = max(s["lo"] - v, v - s["hi"], 0)
        excess = 100 * out_by / abs(s["mean"]) if MEASURES[k][1] == "rel" else out_by * (2 if k.endswith("deg") else 100)
        rows.append(dict(k=k, v=v, d=d, out=out and not s["noisy"] and k not in LUCE, raw_out=out,
                         noisy=s["noisy"] or k in LUCE, excess=excess))
    return rows

def mean_shape(R):
    """Forma media vera: ogni regione dalla sua popolazione pulita (niente occhiali sugli occhi, ecc.)."""
    reg = {"contorno": CL + CR + [CHIN], "occhi": EYE_L["poly"] + EYE_R["poly"] + BROW_L["poly"] + BROW_R["poly"],
           "naso": sum(NOSE_LINES, []), "bocca": LIPS_OUT + LIPS_IN}
    M = np.mean([r["A"] for r in R.values()], 0)
    excl = {"contorno": BARBA, "occhi": OCCHIALI, "naso": OCCHIALI, "bocca": ESPRESSIONE | BARBA}
    for g, idx in reg.items():
        M[idx] = np.mean([r["A"][idx] for fn, r in R.items() if fn not in excl[g]], 0)
    return M

def to_img(A, fr):
    mid, a, d = fr; Rm = np.array([[np.cos(a), -np.sin(a)], [np.sin(a), np.cos(a)]])
    return A * d @ Rm.T + mid

def draw(img, P, col, th):
    for poly, closed in [(CONTOUR, False), (EYE_L["poly"], True), (EYE_R["poly"], True), (BROW_L["poly"], True),
                         (BROW_R["poly"], True), (LIPS_OUT, True), (LIPS_IN, True)] + [(l, False) for l in NOSE_LINES]:
        cv2.polylines(img, [np.round(P[poly]).astype(np.int32)], closed, col, th, cv2.LINE_AA)

def overlay(out_dir, path, gen, R, S):
    os.makedirs(out_dir, exist_ok=True); name = os.path.splitext(os.path.basename(path))[0]
    M = mean_shape(R)
    img = gen["img"].copy(); mid, a, d = gen["fr"]
    # ritaglio attorno al viso, ingrandito perché il viso nelle generate è piccolo
    box = to_img(np.array([[-1.6, -1.9], [1.6, 2.6]]), (mid, 0, d)).astype(int)
    x0, y0 = np.maximum(box[0], 0); x1, y1 = np.minimum(box[1], [img.shape[1], img.shape[0]])
    s = 900 / (y1 - y0)
    def crop(im): return cv2.resize(im[y0:y1, x0:x1], None, fx=s, fy=s, interpolation=cv2.INTER_CUBIC)
    shift = lambda P: (P - [x0, y0]) * s
    big = crop(img)
    draw(big, shift(to_img(gen["A"], gen["fr"])), (40, 40, 255), 2)
    draw(big, shift(to_img(M, gen["fr"])), (60, 230, 60), 2)
    # foto vera di riferimento portata con una similitudine sugli occhi nella stessa cornice della generata
    ref = min((fn for fn in R if fn not in OCCHIALI | BARBA | ESPRESSIONE), key=lambda fn: abs(R[fn]["yaw"]) + abs(R[fn]["pitch"]))
    r = R[ref]; rm, ra, rd = r["fr"]
    sc = d / rd; th = a - ra
    Mx = np.array([[sc * np.cos(th), -sc * np.sin(th)], [sc * np.sin(th), sc * np.cos(th)]])
    T = np.c_[Mx, mid - Mx @ rm]
    warped = cv2.warpAffine(r["img"], T, (img.shape[1], img.shape[0]), flags=cv2.INTER_CUBIC)
    rc = crop(warped); draw(rc, shift(to_img(M, gen["fr"])), (60, 230, 60), 2)
    gc = crop(gen["img"])
    for im, t in ((rc, f"vera {ref[3:22]} (media verde)"), (gc, name), (big, f"{name}: verde=vero, rosso=generato")):
        cv2.putText(im, t, (10, 28), 0, 0.75, (0, 255, 255), 2, cv2.LINE_AA)
    cv2.imwrite(f"{out_dir}/{name}-sovrapposto.jpg", big)
    cv2.imwrite(f"{out_dir}/{name}-affiancato.jpg", np.hstack([rc, gc, big]))
    return [f"{out_dir}/{name}-sovrapposto.jpg", f"{out_dir}/{name}-affiancato.jpg"]

def band(img, kps):
    """La luce a banda delle generate (come in misura_identita.py): occhi accesi, resto quasi nero."""
    im = img.astype(np.float32); d = np.linalg.norm(kps[1] - kps[0]); ey = (kps[0][1] + kps[1][1]) / 2
    y = np.arange(im.shape[0])[:, None, None]
    b = np.clip(1 - (np.abs(y - ey) - 0.25 * d) / (0.15 * d), 0, 1)
    return np.clip(b * im * [0.55, 0.85, 1.05] + (1 - b) * im * [0.32, 0.20, 0.16], 0, 255).astype(np.uint8)

def main(argv):
    detail = "--dettaglio" in argv; argv = [a for a in argv if a != "--dettaglio"]
    R = references(); S = stats(R)
    anchor = np.mean([r["emb"] for r in R.values()], 0); anchor /= np.linalg.norm(anchor)
    if argv[:1] == ["--vere"]:
        for fn, r in R.items():
            tags = ",".join(t for t, z in (("occhiali", OCCHIALI), ("barba", BARBA), ("espressione", ESPRESSIONE)) if fn in z)
            print(f"{fn:34s} yaw {r['yaw']:+5.1f} pitch {r['pitch']:+5.1f} {tags}")
        print(f"{'misura':16s} {'n':>2s} {'media':>7s} {'min':>7s} {'max':>7s} {'spread':>7s} {'occhiali':>8s}")
        for k, s in S.items():
            sp = (s["hi"] - s["lo"]) / abs(s["mean"]) * 100 if MEASURES[k][1] == "rel" else s["hi"] - s["lo"]
            print(f"{k:16s} {s['n']:2d} {s['mean']:7.3f} {s['lo']:7.3f} {s['hi']:7.3f} {sp:6.1f}{'%' if MEASURES[k][1]=='rel' else ' '}"
                  f" {s['occh']:8.3f}{'  RUMOROSA' if s['noisy'] else ''}")
        return 0
    if argv[:1] == ["--banda"]:
        clean = [fn for fn in R if fn not in OCCHIALI]
        D = {k: [] for k in MEASURES}
        for fn in clean:
            b = load(fn, band(R[fn]["img"], R[fn]["kps"]))
            if b is None: print(f"{fn}: nessun viso a banda"); continue
            for k in MEASURES: D[k].append(abs(delta(k, b["g"][k], dict(mean=R[fn]["g"][k]))))
        print("spostamento medio dovuto alla luce a banda (stessa foto vera, con e senza banda):")
        print(" ".join(f"{k}={fmt_d(k, np.mean(v))}" for k, v in D.items()))
        return 0
    if argv[:1] == ["--sovrapponi"]:
        out_dir = argv[1]
        for p in argv[2:]:
            g = load(p)
            if g is None: print(f"{p}: nessun viso"); continue
            print("\n".join(overlay(out_dir, p, g, R, S)))
        return 0
    for p in argv:
        g = load(p)
        name = os.path.basename(p)
        if g is None: print(f"{name}: nessun viso"); continue
        rows = judge(g["g"], S)
        bad = sorted([r for r in rows if r["out"]], key=lambda r: -r["excess"])
        warn = " GIRATA: poco affidabile" if abs(g["yaw"]) >= 15 or abs(g["pitch"]) >= 15 else ""
        print(f"{name:14s} yaw {g['yaw']:+4.0f} pitch {g['pitch']:+4.0f}{warn} arc {float(g['emb'] @ anchor):.3f} "
              f"FUORI {len(bad)}/{sum(not r['noisy'] for r in rows)}: " + ", ".join(f"{r['k']} {fmt_d(r['k'], r['d'])}" for r in bad[:6]))
        if detail:
            for r in rows:
                print(f"   {r['k']:16s} {r['v']:7.3f} {fmt_d(r['k'], r['d']):>7s} {'FUORI' if r['out'] else ''}{'(rumorosa)' if S[r['k']]['noisy'] else '(luce)' if r['k'] in LUCE else ''}"
                  f"{' fuori' if r['raw_out'] and not r['out'] else ''}")
    return 0

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]) if sys.argv[1:] else (print(__doc__) or 1))
