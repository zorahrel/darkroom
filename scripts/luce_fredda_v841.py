"""Banda di luce sul viso da oro-arancio a bianco più neutro, come nelle due reference di Attilio (la G e il
ragazzo blu notte), più una grana da pellicola uniforme su tutta l'immagine. Passaggio locale, 0 crediti,
solo colore: approvato da Attilio («ok» alla proposta).

  python3 scripts/luce_fredda_v841.py misura [IMG...]       pelle nella banda: tinta/sat/luce (HSV) e Lab
  python3 scripts/luce_fredda_v841.py applica K             persona di v841 ricolorata (K = intensità, 1 = fino
                                                            alla media delle reference) sui tre fondi F, G2, X
  python3 scripts/luce_fredda_v841.py applica K --fondo TAG=N   la stessa persona di v864-866 su un altro fondo
                                                            (la versione N, es. K=867); scrive solo quello

Perché così:
- Nelle reference la pelle in luce non è grigia: ha la stessa tinta (18-25°) ma metà della saturazione
  (0,30-0,39 contro 0,57). Si spostano solo a e b in Lab, di una quantità costante (la differenza fra le
  mediane), pesata dalla luce: la texture resta, la luminosità L resta identica, quindi forma e tratti non
  possono muoversi di un pixel.
- Il peso nasce dalla luminosità della pelle stessa (sfocata 4 px): 0 nell'ombra, 1 dentro la banda, con il
  passaggio morbido che la luce ha già. L'ombra non cambia tinta.
- L'iride è esclusa (cerchio sui punti degli occhi, sfumato): resta del suo colore.
- La grana si tara sulle reference portate alla stessa scala del viso (distanza fra gli occhi) e si misura
  come deviazione dell'alta frequenza in una zona liscia di fondo.
"""
import os, sys, json
import numpy as np, cv2

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
import sfondo_v856 as sf

P = os.path.expanduser("~/Darkroom/projects/profilo/data")
WORK = os.path.join(ROOT, "tmp-lab", "luce")
BASE = P + "/generations/1/v841.png"
REFS = {"g-keive-ex-pectativa": P + "/refs/g-keive-ex-pectativa.jpg",
        "stile-x-01-pinterest-blu-notte": P + "/refs/stile-x-01-pinterest-blu-notte.jpg"}
FONDI = {"F": (861, P + "/generations/1/v861.png"), "G2": (862, P + "/generations/1/v862.png"),
         "X": (863, P + "/generations/1/v863.png")}
# Occhi (punti 0-1 di insightface buffalo_l, det 640): v841 e le sue figlie hanno la stessa geometria.
EYES = {"v841": ((519.0, 565.1), (745.8, 556.7)),
        "g-keive-ex-pectativa": ((601.2, 528.2), (787.0, 538.7)),
        "stile-x-01-pinterest-blu-notte": ((835.8, 1020.8), (1207.9, 1045.1))}
# Orecchini di v841 (x0, y0, x1, y1): il sinistro è il riquadro aggiunto in v841, il destro quello di v783.
EARRINGS = ((329, 655, 422, 813), (830, 640, 920, 780))
# Zona liscia di fondo dove si misura la grana (frazioni di larghezza/altezza): in alto a sinistra in tutte.
FLAT = {"v841": (0.03, 0.03, 0.18, 0.18), "g-keive-ex-pectativa": (0.03, 0.03, 0.2, 0.15),
        "stile-x-01-pinterest-blu-notte": (0.03, 0.03, 0.2, 0.12)}


def name(p): return os.path.splitext(os.path.basename(p))[0]


def eyes(n): return EYES[n if n in EYES else "v841"]


def iod(n):
    (lx, ly), (rx, ry) = eyes(n); return float(np.hypot(rx - lx, ry - ly))


def band_mask(n, im):
    """Pelle illuminata nella banda: fascia all'altezza degli occhi, occhi esclusi, la metà più luminosa."""
    (lx, ly), (rx, ry) = eyes(n); d = iod(n); ey = (ly + ry) / 2
    H, W = im.shape[:2]; yy, xx = np.mgrid[:H, :W]
    reg = (xx > lx - 0.55 * d) & (xx < rx + 0.55 * d) & (yy > ey - 0.30 * d) & (yy < ey + 0.22 * d)
    for ex, ey_ in ((lx, ly), (rx, ry)):
        reg &= ((xx - ex) / (0.30 * d)) ** 2 + ((yy - ey_) / (0.17 * d)) ** 2 > 1
    L = sf.lab(im)[..., 0]
    return reg & (L >= np.percentile(L[reg], 50))


def skin_stats(im, m):
    hsv = cv2.cvtColor(im, cv2.COLOR_BGR2HSV_FULL).astype(np.float32); lab = sf.lab(im)
    ang = np.degrees(np.angle(np.mean(np.exp(1j * np.radians(hsv[..., 0][m] * 360 / 256))))) % 360
    return dict(tinta=round(float(ang)), sat=round(float(np.median(hsv[..., 1][m]) / 255), 2),
                luce=int(np.median(hsv[..., 2][m])), L=round(float(np.median(lab[..., 0][m])), 1),
                a=round(float(np.median(lab[..., 1][m])), 1), b=round(float(np.median(lab[..., 2][m])), 1))


def grain_level(im, n):
    """Deviazione dell'alta frequenza di L (I − sfocata 1,5 px) nella zona liscia, alla scala del viso di v841."""
    s = iod("v841") / iod(n)
    if abs(s - 1) > 0.01: im = cv2.resize(im, None, fx=s, fy=s, interpolation=cv2.INTER_AREA if s < 1 else cv2.INTER_CUBIC)
    H, W = im.shape[:2]; u0, v0, u1, v1 = FLAT[n if n in FLAT else "v841"]
    L = sf.lab(im[int(v0 * H):int(v1 * H), int(u0 * W):int(u1 * W)])[..., 0]
    return float(np.std(L - cv2.GaussianBlur(L, (0, 0), 1.5)))


def iris_protect(shape, n="v841"):
    """1 fuori dall'iride, 0 dentro: cerchio di raggio 0,105 IOD (iride ~11,7 mm su ~63 mm fra le pupille,
    più il bordo), sfumato su 0,03 IOD."""
    H, W = shape[:2]; yy, xx = np.mgrid[:H, :W]; d = iod(n); out = np.ones((H, W), np.float32)
    for ex, ey in eyes(n):
        r = np.hypot(xx - ex, yy - ey)
        out = np.minimum(out, np.clip((r - 0.105 * d) / (0.03 * d), 0, 1))
    return out


def light_weight(I, n="v841"):
    """Peso della luce calda: dalla luminosità della pelle sfocata 4 px, 0 sotto L 38 (ombra) e 1 sopra L 55
    (banda), dentro un ovale del viso sfumato (fuori, i riflessi su capelli e spalle non si toccano)."""
    L = cv2.GaussianBlur(I[..., 0], (0, 0), 4)
    t = np.clip((L - 38) / (55 - 38), 0, 1); w = t * t * (3 - 2 * t)
    (lx, ly), (rx, ry) = eyes(n); d = iod(n); cx, cy = (lx + rx) / 2, (ly + ry) / 2
    H, W = I.shape[:2]; yy, xx = np.mgrid[:H, :W]
    r = np.sqrt(((xx - cx) / (1.25 * d)) ** 2 + ((yy - cy) / (1.0 * d)) ** 2)
    face = np.clip((1.15 - r) / 0.15, 0, 1)
    keep = np.ones((H, W), np.float32)            # orecchini identici: la luce tocca il cerchietto sinistro
    for x0, y0, x1, y1 in EARRINGS:
        box = np.zeros((H, W), np.uint8); box[y0:y1, x0:x1] = 1
        keep = np.minimum(keep, np.clip(cv2.distanceTransform(1 - box, cv2.DIST_L2, 5) / 8, 0, 1))
    return (w * face * keep * iris_protect(I.shape, n)).astype(np.float32)


def misura(paths):
    out = {}
    for p in paths:
        im = cv2.imread(p); n = name(p)
        out[n] = dict(banda=skin_stats(im, band_mask(n, im)), grana=round(grain_level(im, n), 3))
    print(json.dumps(out)); return out


def applica(k, extra=None):
    os.makedirs(WORK, exist_ok=True)
    O8 = cv2.imread(BASE); I = sf.lab(O8); m = band_mask("v841", O8)
    ref = [skin_stats(cv2.imread(p), band_mask(n, cv2.imread(p))) for n, p in REFS.items()]
    before = skin_stats(O8, m)
    da = k * (np.mean([r["a"] for r in ref]) - before["a"]); db = k * (np.mean([r["b"] for r in ref]) - before["b"])
    w = light_weight(I)
    # solo dove tutti e tre i fondi hanno ancora i byte di v841 (la persona): vicino al viso c'è anche fondo
    # vecchio nella luce, e ricolorarlo per incollarlo riportava il ciano sopra il fondo nuovo
    same = np.ones(O8.shape[:2], bool)
    fondi = dict(FONDI)
    if extra: fondi[extra[0]] = (extra[1], P + f"/generations/1/v{extra[1]}.png")
    for _, path in fondi.values(): same &= np.abs(cv2.imread(path).astype(int) - O8.astype(int)).max(2) == 0
    w[~same] = 0
    J = I.copy(); J[..., 1] += w * da; J[..., 2] += w * db
    R8 = np.clip(np.round(sf.bgr(J)), 0, 255).astype(np.uint8)
    R8[w == 0] = O8[w == 0]                       # fuori dalla luce calda i byte restano quelli di v841
    touched = np.abs(R8.astype(int) - O8.astype(int)).max(2) > 0
    # controllo occhi prima della grana: L identica (niente spostamenti), iride ferma
    Lr = sf.lab(R8)[..., 0]; Lo = I[..., 0]
    (lx, ly), (rx, ry) = eyes("v841"); d = iod("v841"); H, W = O8.shape[:2]; yy, xx = np.mgrid[:H, :W]
    eyebox = np.zeros((H, W), bool)
    for ex, ey in ((lx, ly), (rx, ry)): eyebox |= (np.abs(xx - ex) < 0.35 * d) & (np.abs(yy - ey) < 0.2 * d)
    iris = iris_protect(O8.shape) == 0
    Ra = sf.lab(R8)
    eye_check = dict(dL_max_occhi=round(float(np.abs(Lr - Lo)[eyebox].max()), 2),
                     dL_medio_occhi=round(float(np.abs(Lr - Lo)[eyebox].mean()), 3),
                     dab_max_iride=round(float(np.sqrt(((Ra[..., 1:] - I[..., 1:]) ** 2).sum(-1))[iris].max()), 2),
                     px_iride_cambiati=int(touched[iris].sum()))
    # grana: fino alla media delle reference, sopra quella che c'è già nel fondo
    g_ref = [grain_level(cv2.imread(p), n) for n, p in REFS.items()]
    out = dict(k=k, shift_ab=[round(float(da), 2), round(float(db), 2)], banda_prima=before,
               banda_dopo=skin_stats(R8, m), reference={n: r for n, r in zip(REFS, ref)},
               occhi=eye_check, grana_reference={n: round(g, 3) for n, g in zip(REFS, g_ref)}, fondi={})
    # con un fondo in più la maschera resta l'intersezione di tutti: la persona è la stessa di v864-866
    for tag, (vn, path) in (fondi.items() if not extra else [(extra[0], fondi[extra[0]])]):
        V8 = cv2.imread(path)
        bad = int((np.abs(V8.astype(int) - O8.astype(int)).max(2)[touched] > 0).sum())
        C8 = V8.copy(); C8[touched] = R8[touched]
        g0 = grain_level(C8, "v841"); add = float(np.sqrt(max(np.mean(g_ref) ** 2 - g0 ** 2, 0)))
        G = sf.lab(C8) + sf.grain(C8.shape, add, 864)
        F8 = np.clip(np.round(sf.bgr(G)), 0, 255).astype(np.uint8)
        p = os.path.join(WORK, f"v{vn}-luce-k{int(round(k * 100))}.png"); cv2.imwrite(p, F8)
        out["fondi"][tag] = dict(file=p, parent=vn, px_ricolorati_fuori_persona=bad, grana_prima=round(g0, 3),
                                 grana_aggiunta=round(add, 3), grana_dopo=round(grain_level(F8, "v841"), 3),
                                 banda_finale=skin_stats(F8, m))
    tail = f"-{extra[0]}" if extra else ""
    print(json.dumps(out)); json.dump(out, open(os.path.join(WORK, f"luce-k{int(round(k * 100))}{tail}.json"), "w"))


if __name__ == "__main__":
    a = sys.argv[1:]
    if a[0] == "misura": misura(a[1:] or [BASE, *REFS.values()])
    elif a[0] == "applica":
        ex = None
        if "--fondo" in a: t, v = a[a.index("--fondo") + 1].split("="); ex = (t, int(v))
        applica(float(a[1]) if len(a) > 1 and a[1] != "--fondo" else 1.0, ex)
