"""Correzioni chirurgiche su v783 (foto profilo): orecchino sinistro, lobo destro, collo e colletto.

  correzioni_v783.py prepara                  ritagli da dare al modello, maschere, ritagli delle foto vere
  correzioni_v783.py componi ZONA CAND OUT    rimette il ritaglio corretto su v783 solo dentro la maschera
  correzioni_v783.py unisci OUT FILE...       più zone già composte su v783, insieme (maschere disgiunte)
  correzioni_v783.py misura IMG [IMG ...]     collo (larghezza, mento→colletto) come le tavole, in IOD
  correzioni_v783.py orecchio ZONA IMG OUT    ritaglio dell'orecchio con la griglia IOD, per leggere lobo e orecchino
  correzioni_v783.py scheda ZONA DOPO OUT TITOLO [PIEDE]   prima/dopo nello stile di schede_differenza.py
  correzioni_v783.py tutte OUT SCHEDA...      le schede una sotto l'altra, larghe 1200
  correzioni_v783.py vero OUT_DIR             orecchini e collo di v783 accanto alle foto vere (collo / mascella)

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
# Le io-muro-dorato-*.png sono generate con AI (Attilio, 2026-12-03), non foto sue: escluse ovunque, anche se
# la cache dei landmark o reference_pick le contengono ancora. Profilo: JPEG chiamato .png, 1440×2560, senza EXIF.
NOT_REAL = ("muro-dorato",)
def is_real(fn): return not any(t in fn for t in NOT_REAL)
# CORREZIONI_WORK: cartella di un altro giro (es. tmp-lab/profile-rim/earring-928), stessi nomi dei file dentro
WORK = os.path.expanduser(os.environ.get("CORREZIONI_WORK", os.path.join(ROOT, "tmp-lab", "correzioni-v783")))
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
                               (322, 740)]),
    # giro 1, scartato da Attilio: lobo stirato in giù e più rosato
    "lobo-dx": dict(n=8, crop=EAR_R_CROP, box=(1.02, 0.55, 0.95),
                    poly=[(858, 648), (906, 640), (938, 662), (962, 720), (960, 805), (912, 822), (866, 800),
                          (858, 720)]),
    # giro 2, famiglia a: solo l'orecchino. Il bordo alto segue il fondo del lobo (y≈690) a 4 px sotto, con
    # una sfumatura corta: il lobo resta quello di v783 pixel per pixel.
    "orecchino-dx": dict(n=8, crop=EAR_R_CROP, box=(1.02, 0.6, 0.95), feather=10,
                         poly=[(862, 706), (874, 698), (886, 696), (898, 694), (906, 686), (912, 674), (936, 670),
                               (956, 700), (960, 800), (930, 826), (880, 826), (858, 800), (854, 740)]),
    # giro 2, famiglia b: conca inferiore e lobo insieme, sfumatura larga perché la forma cambia. A sinistra
    # scende sul bordo della mascella fino a x≈822: il vecchio orecchino arriva a x≈857 e, con la maschera
    # ferma lì, il suo riflesso azzurro restava a metà sfumatura come un fantasma.
    "orecchio-dx": dict(n=8, crop=EAR_R_CROP, box=(1.02, 0.55, 0.95), feather=30,
                        poly=[(858, 626), (908, 614), (948, 638), (966, 720), (964, 812), (912, 834), (840, 812),
                              (822, 750), (830, 700), (852, 670)]),
    # su v928 (CORREZIONI_BASE): cerchietto destro uguale al sinistro (~27x41 px, filo 4-5), intero sotto il lobo
    # e davanti alla mascella. Dentro: fondo del lobo (foro), vecchio cerchietto, bordo della mascella fino a x 850;
    # il neo a (843, 753) resta fuori. Sfumatura corta: lobo e pelle attorno restano quelli di v928.
    "orecchino-dx-928": dict(n=8, crop=EAR_R_CROP, box=(1.02, 0.6, 0.95), feather=5,
                             poly=[(852, 682), (868, 674), (884, 670), (900, 672), (910, 682), (916, 700), (916, 728),
                                   (904, 744), (880, 748), (858, 742), (850, 720)]),
    # passi a zone da v968 verso la finale (annotazione di Attilio v928-1796510824579, tmp-lab/profile-rim/final-968).
    # Ritagli 384 px (il modello lavora a 2,7x); holes: ellissi (cx, cy, rx, ry) sempre fuori dalla maschera, gli
    # orecchini di v968. Z1 orecchio sinistro: contorno, cappuccio bianco in cima, macchie chiare sul lobo
    "orecchio-sx-968": dict(n=1, crop=(170, 400, 554, 784), box=(-1.02, 0.4, 0.95), feather=8,
                            poly=[(320, 498), (350, 488), (378, 494), (393, 512), (394, 560), (392, 610), (395, 650),
                                  (394, 676), (372, 682), (366, 700), (348, 700), (336, 670), (326, 620), (318, 560)],
                            holes=[(390, 708, 20, 29)]),
    # Z2 fascia di controluce sulla mascella sinistra, fra orecchio e guancia: via i brillantini, luce tenuta
    "mascella-sx-968": dict(n=2, crop=(240, 470, 624, 854), box=(-0.8, 0.6, 0.95), feather=8,
                            poly=[(398, 598), (425, 596), (442, 625), (450, 690), (450, 760), (430, 775), (405, 765),
                                  (398, 720), (396, 650)],
                            holes=[(390, 708, 20, 29)]),
    # Z3 orecchio destro: pasta pallida fuori dal bordo, chiazze sul lobo; l'orecchino di v968 resta fuori
    "orecchio-dx-968": dict(n=3, crop=(740, 430, 1124, 814), box=(1.02, 0.4, 0.95), feather=8,
                            poly=[(878, 500), (905, 492), (932, 496), (952, 518), (956, 580), (950, 640), (936, 676),
                                  (912, 692), (896, 686), (884, 650), (880, 600), (876, 540)],
                            holes=[(885, 706, 19, 28)]),
    # Z4 contorno della guancia destra all'altezza dell'orecchino (tacca a forbice); neo a (843, 753) fuori. In basso la
    # maschera si allarga a sinistra: il contorno lì è a x 860, e una sfumatura sopra il bordo lascerebbe due bordi
    "guancia-dx-968": dict(n=4, crop=(690, 510, 1074, 894), box=(1.0, 0.7, 0.95), feather=6,
                           poly=[(862, 600), (884, 600), (888, 650), (890, 700), (892, 760), (880, 820), (832, 820),
                                 (842, 782), (857, 752), (860, 700), (860, 650)],
                           # qui l'ovale è quello del cerchietto (x 873-898, y 683-726) più 2 px: il bordo della
                           # mascella sotto l'orecchino (x 873, y 727-770) è proprio la tacca da rifare
                           holes=[(886, 705, 14, 23)], hole_feather=2),
    # Z5 attacco del collo a sinistra (bozzo lucido, stacco col colletto) e il fianco basso del collo più esile; il profilo
    # alto della spalla (x < 400, y < 945) resta fuori: il modello lo sposta di qualche pixel e al bordo restava uno scalino
    "collo-sx-968": dict(n=5, crop=(200, 790, 584, 1174), box=(-0.9, 1.6, 1.0), feather=10,
                         poly=[(412, 896), (440, 896), (462, 915), (470, 960), (468, 1030), (440, 1048), (405, 1034),
                               (388, 990), (396, 952)]),
    # Z6, Z7 spalle: fascia da 16 px sopra a 50 sotto il contorno della maglia di v968 (scansione per colonne),
    # fino al bordo del fotogramma
    "spalla-sx-968": dict(n=6, crop=(0, 742, 512, 1254), box=(-1.8, 2.2, 1.6), feather=10, poly=None,
                          band=[(-4, 1137), (0, 1134), (20, 1125), (40, 1113), (60, 1104), (80, 1094), (100, 1084),
                                (120, 1070), (140, 1063), (160, 1056), (180, 1048), (200, 1037), (220, 1030), (240, 1019),
                                (260, 1008), (280, 1000), (300, 990), (320, 984), (340, 969), (360, 950), (380, 935),
                                (400, 926), (410, 923)]),
    "spalla-dx-968": dict(n=7, crop=(742, 742, 1254, 1254), box=(1.8, 2.2, 1.6), feather=10, poly=None,
                          band=[(872, 919), (880, 923), (900, 937), (920, 949), (940, 959), (960, 967), (980, 975),
                                (1000, 983), (1020, 992), (1040, 999), (1060, 1007), (1080, 1015), (1100, 1023),
                                (1120, 1031), (1140, 1040), (1160, 1049), (1180, 1057), (1200, 1067), (1220, 1076),
                                (1240, 1087), (1258, 1097)]),
    # fianco basso destro del collo più esile (8-15 px), sotto la mandibola invariato
    "collo-dx-968": dict(n=8, crop=(680, 760, 1064, 1144), box=(0.9, 1.6, 1.0), feather=10,
                         poly=[(842, 902), (872, 904), (890, 935), (894, 1000), (882, 1042), (850, 1044), (834, 990),
                               (836, 930)]),
    # giro 1, scartato da Attilio: aveva abbassato lo scollo
    "collo": dict(n=7, crop=(250, 654, 1050, 1254), box=(0.0, 1.69, 2.2), poly=None),
    # giro 2: solo i fianchi del collo, sopra la linea del colletto di v783
    "collo-lati": dict(n=7, crop=(250, 654, 1050, 1254), box=(0.0, 1.69, 2.2), poly=None),
    # giro 3: orecchini piccoli (huggie) su entrambi i lati, partendo da v783; il destro copre anche il
    # cerchio grande di v783, che va tolto
    "huggie-dx": dict(n=8, crop=EAR_R_CROP, box=(1.02, 0.55, 0.95), feather=14,
                      poly=[(850, 640), (905, 628), (938, 648), (950, 700), (940, 742), (900, 754), (858, 744),
                            (846, 700)]),
    "huggie-sx": dict(n=9, crop=(134, 464, 646, 976), box=(-1.02, 0.55, 0.95),
                      poly=[(332, 655), (395, 655), (412, 690), (424, 745), (420, 805), (380, 822), (338, 800),
                            (322, 740)]),
    # giro 3: fianchi più larghi e attacco mandibola-collo compreso, sfumatura larga contro i bozzi
    "collo-fianchi": dict(n=7, crop=(250, 654, 1050, 1254), box=(0.0, 1.69, 2.2), poly=None, feather=30),
    # giro 3, seconda prova: a 0,25 sotto il mento il collo di v783 è chiuso dal colletto ai lati, non dalla pelle
    # (segmentatore: vestiti 213 px | pelle 251 | vestiti 188). Allargarlo senza toccare il colletto non cambia
    # niente; qui l'apertura della maglia si allarga ai lati, il davanti (x 570-730) resta di v783.
    "collo-apertura": dict(n=7, crop=(250, 654, 1050, 1254), box=(0.0, 1.69, 2.2), poly=None, feather=30,
                           keep_shirt=True),
    # giro 4: con le sole bande laterali restavano due cuciture verticali sulla pelle (centro del collo di v783,
    # fianchi del modello) e uno scalino nel colletto dove si incontrano. Qui cambia tutto il collo, colletto
    # compreso fino a 75 px sotto la sua linea, ma dove sia v783 sia il candidato sono maglia restano i pixel di
    # v783: il davanti dello scollo resta quello di v783 se il modello non lo sposta (si verifica con `misura`,
    # mento→colletto deve restare 0,52)
    "collo-scollo": dict(n=7, crop=(250, 654, 1050, 1254), box=(0.0, 1.69, 2.2), poly=None, feather=30,
                         keep_shirt=True),
    # giro 5, sopra v849: sopracciglia (schede ①②), nei (③④), occhi (⑥). Maschere dai landmark del viso
    # (face_polys); sopracciglia e occhi si toccano senza sovrapporsi, così si possono unire
    "sopracciglia": dict(n=1, crop=(350, 380, 920, 760), box=(0.0, -0.22, 2.0), poly=None, feather=10, face=True),
    "nei": dict(n=3, crop=(360, 560, 984, 1028), box=(0.12, 0.72, 2.3), poly=None, feather=12, face=True),
    "occhi": dict(n=6, crop=(350, 380, 920, 760), box=(0.0, 0.0, 2.0), poly=None, feather=10, face=True),
    # giro 5b: v852 aveva calato le palpebre (apertura 0,36→0,31, sotto le foto vere 0,32-0,36). Qui cambia
    # solo l'iride: cerchio dell'iride di v849 tagliato dall'apertura dell'occhio (landmark), sfumatura corta
    "iridi": dict(n=6, crop=(350, 380, 920, 760), box=(0.0, 0.0, 2.0), poly=None, feather=3, face=True),
}
NECK_BANDS = ((350, 510), (790, 950))
# nei: dove metterli, in pixel di v849 (= v783 nel viso). Destro: media di libreria-29 e rasato-p08
# (td.MOLE_REAL); sinistro: media di libreria-29 e libreria-54 (td.MOLE_LEFT_SMALL), quello grande di v849 è a (455, 746)
MOLE_R, MOLE_L_NEW, MOLE_L_OLD = (871, 754), (472, 728), (455, 746)
# iridi di v849: centro da td.find_iris (pixel), raggio visibile ~20 px misurato a vista sull'ingrandimento
IRIS_C, IRIS_R = ((513.0, 563.8), (749.5, 556.6)), 20
NECK_BANDS_WIDE = ((310, 570), (730, 990))  # x dei due fianchi: il centro del collo e il davanti dello scollo restano fuori

# CORREZIONI_BASE: l'immagine su cui si ricompone (default v783). Giro 4: v841 = v783 + orecchino sinistro
# approvato; il collo si rifà sopra di lei e fuori maschera deve restare identica a lei.
BASE = os.path.expanduser(os.environ.get("CORREZIONI_BASE", V783))
def v783(): return cv2.imread(BASE)

def cache():
    return pickle.load(open(CACHE, "rb"))

def neck_poly(jaw_gap=14):
    """Sotto la mascella, giù fino al bordo: collo, scollo e l'attacco delle spalle. La linea in alto
    segue il contorno dei landmark spostato di 14 px verso il basso, così mento e mascella restano fuori."""
    g = cache()["gen"]; P = td.iod_to_img(g["A"], g["fr"])
    left = [P[i] for i in mp.CL if P[i][1] > 840]; right = [P[i] for i in mp.CR if P[i][1] > 840]
    jaw = sorted(left, key=lambda p: p[0]) + [P[mp.CHIN]] + sorted(right, key=lambda p: p[0])
    top = [(float(x), float(y) + jaw_gap) for x, y in jaw]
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

def face_polys(z):
    """Poligoni delle zone del viso dai landmark (pixel di v783/v849).
    Sopracciglia: dal bordo alto alzato di 45 px (spazio per alzarle) a 12 px sotto il bordo basso, così il
    sopracciglio vecchio sta tutto dove la maschera è piena e non ne resta l'ombra. Occhi: da 13 px sotto il
    sopracciglio (subito sotto la maschera delle sopracciglia: comprende la piega della palpebra) a 14 px sotto
    la palpebra inferiore. Nei: due cerchi, il destro dove va il neo nuovo, il sinistro attorno al neo vecchio
    e al posto nuovo."""
    P = td.iod_to_img(cache()["gen"]["A"], cache()["gen"]["fr"])
    out = []
    if z == "nei":
        circ = lambda c, r: [(int(c[0] + r * np.cos(t)), int(c[1] + r * np.sin(t))) for t in np.linspace(0, 2 * np.pi, 40)]
        return [circ(MOLE_R, 34), circ(((MOLE_L_NEW[0] + MOLE_L_OLD[0]) / 2, (MOLE_L_NEW[1] + MOLE_L_OLD[1]) / 2), 40)]
    for B, E in ((mp.BROW_L, mp.EYE_L), (mp.BROW_R, mp.EYE_R)):
        low = P[B["low"]]; low = low[np.argsort(low[:, 0])]; up = P[B["up"]]; up = up[np.argsort(up[:, 0])]
        if z == "sopracciglia":
            x0, x1 = min(low[0, 0], up[0, 0]) - 30, max(low[-1, 0], up[-1, 0]) + 30
            xs = np.linspace(x0, x1, 24)
            top = np.interp(xs, up[:, 0], up[:, 1]) - 45
            bot = np.interp(xs, low[:, 0], low[:, 1]) + 12
        else:
            eye = P[E["poly"]]; x0, x1 = eye[:, 0].min() - 25, eye[:, 0].max() + 25
            xs = np.linspace(x0, x1, 24)
            top = np.interp(xs, low[:, 0], low[:, 1]) + 13
            lower = eye[eye[:, 1] >= np.median(eye[:, 1])]; lower = lower[np.argsort(lower[:, 0])]
            bot = np.interp(xs, np.r_[eye[:, 0].min(), lower[:, 0], eye[:, 0].max()],
                            np.r_[eye[eye[:, 0].argmin(), 1], lower[:, 1], eye[eye[:, 0].argmax(), 1]]) + 14
        out.append([(int(x), int(y)) for x, y in zip(xs, top)] + [(int(x), int(y)) for x, y in zip(xs[::-1], bot[::-1])])
    return out

def hard_mask(z, shape=(1254, 1254), no_holes=False):
    """255 dove la zona può cambiare, 0 altrove (esatto: fuori da qui i pixel restano quelli di v783)."""
    hard = np.zeros(shape, np.uint8)
    if z == "iridi":
        P = td.iod_to_img(cache()["gen"]["A"], cache()["gen"]["fr"])
        for c, E in zip(IRIS_C, (mp.EYE_L, mp.EYE_R)):
            disc = np.zeros(shape, np.uint8); cv2.circle(disc, (int(round(c[0])), int(round(c[1]))), IRIS_R + 1, 255, -1)
            eye = np.zeros(shape, np.uint8); cv2.fillPoly(eye, [np.round(P[E["poly"]]).astype(np.int32)], 255)
            eye = cv2.erode(eye, np.ones((5, 5), np.uint8))  # due pixel dentro il bordo: la linea delle ciglia resta fuori
            hard |= disc & eye
        return hard
    if ZONES[z].get("face"):
        for poly in face_polys(z): cv2.fillPoly(hard, [np.array(poly, np.int32)], 255)
        if z == "occhi": hard[hard_mask("sopracciglia", shape) > 0] = 0
        # il fondo dell'orecchino destro scende fino a y 727 a x 874-890, a ridosso del neo: resta fuori
        if z == "nei": hard[:736, 860:910] = 0
        return hard
    if ZONES[z].get("band"):
        # fascia attorno a un contorno (x, y): da 16 px sopra a 50 sotto
        b = ZONES[z]["band"]
        cv2.fillPoly(hard, [np.array([(x, y - 16) for x, y in b] + [(x, y + 50) for x, y in b[::-1]], np.int32)], 255)
    if ZONES[z]["poly"]: cv2.fillPoly(hard, [np.array(ZONES[z]["poly"], np.int32)], 255)
    if not no_holes:
        for cx, cy, rx, ry in ZONES[z].get("holes", []): cv2.ellipse(hard, (cx, cy), (rx, ry), 0, 0, 360, 0, -1)
    if ZONES[z]["poly"] or ZONES[z].get("band"): return hard
    cv2.fillPoly(hard, [np.array(neck_poly(6 if z == "collo-fianchi" else 14), np.int32)], 255)
    if z in ("collo-lati", "collo-fianchi", "collo-apertura"):
        bands, extra = {"collo-lati": (NECK_BANDS, 8), "collo-fianchi": (NECK_BANDS_WIDE, 20),
                        "collo-apertura": (NECK_BANDS_WIDE, 75)}[z]
        # ogni fianco scende fino alla quota del colletto sul suo lato interno: allargare il collo sposta per
        # forza l'attacco della maglia ai lati, ma il davanti dello scollo (fra le due bande) resta di v783
        cl = collar_line(); keep = np.zeros(shape, bool); rows = np.arange(shape[0])[:, None]
        for (x0, x1), inner in zip(bands, (bands[0][1], bands[1][0])):
            keep[:, x0:x1] = (rows <= cl[inner] + extra)
        hard[~keep] = 0
    if z == "collo-scollo":
        cl = collar_line(); rows = np.arange(shape[0])[:, None]
        hard[~(rows <= cl[None, :] + 75)] = 0
        hard[:, :NECK_BANDS_WIDE[0][0]] = 0; hard[:, NECK_BANDS_WIDE[1][1]:] = 0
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
    hf = ZONES[z].get("hole_feather")
    if hf:
        # attorno ai buchi (gli orecchini) la sfumatura è corta: con quella del poligono resterebbe accanto al
        # cerchietto una striscia del bordo vecchio, proprio dove il modello lo ha spostato
        a = alpha_outer(z, shape) * np.clip(cv2.distanceTransform(hard, cv2.DIST_L2, 5) / hf, 0, 1)
    a[hard == 0] = 0
    return a

def alpha_outer(z, shape):
    """La sfumatura del solo contorno esterno (buchi esclusi), come in alpha."""
    FEATHER = ZONES[z].get("feather", globals()["FEATHER"])
    hard = hard_mask(z, shape, no_holes=True)
    pad = cv2.copyMakeBorder(hard, FEATHER, FEATHER, FEATHER, FEATHER, cv2.BORDER_REPLICATE)
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (FEATHER + 1, FEATHER + 1))
    a = cv2.GaussianBlur(cv2.erode(pad, k).astype(np.float32) / 255, (0, 0), FEATHER / 3.2)[FEATHER:-FEATHER, FEATHER:-FEATHER]
    return np.clip((a - 0.02) / 0.96, 0, 1)

def load_ctx(gen=None, cache_file=None):
    """Ctx di tavole_differenza senza le foto che non sono di Attilio (NOT_REAL): RA, R e le statistiche
    ricalcolate, così ctx.valid() e le medie non le vedono più."""
    ctx = td.Ctx(gen or V783, cache_file or CACHE)
    ctx.RA = {k: v for k, v in ctx.RA.items() if is_real(k)}
    ctx.R = {k: v for k, v in ctx.R.items() if is_real(k)}
    ctx.S = mp.stats(ctx.RA); ctx.M = mp.mean_shape(ctx.R)
    return ctx

def prepara():
    os.makedirs(WORK, exist_ok=True)
    im = v783(); s = cache()["gen"]["fr"][2]
    over = im.copy()
    for z in (sys.argv[2:] or ZONES):
        Z = ZONES[z]; x0, y0, x1, y1 = Z["crop"]
        cv2.imwrite(os.path.join(WORK, f"crop-{z}.png"), im[y0:y1, x0:x1])
        a = alpha(z); cv2.imwrite(os.path.join(WORK, f"mask-{z}.png"), (a * 255).round().astype(np.uint8))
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

def shirt_both(cand, orig):
    """1 dove sia l'originale sia il candidato sono maglia nera: lì restano i pixel dell'originale. Il modello
    rende il nero più cupo e senza la trama della maglia, e schiarendo la foto si vedono chiazze rettangolari
    lungo il bordo della maschera; così cambia solo dove la pelle prende il posto della maglia o viceversa.
    Soglie sulla L di Lab (0-100) sfocata: maglia ~0,8, pelle del collo in ombra 2,5-6."""
    Lab = lambda im: cv2.cvtColor(np.clip(im, 0, 255).astype(np.float32) / 255, cv2.COLOR_BGR2LAB)[..., 0]
    w = lambda im: np.clip((2.2 - cv2.GaussianBlur(Lab(im), (0, 0), 2)) / 0.8, 0, 1)
    return cv2.GaussianBlur(w(cand) * w(orig), (0, 0), 3)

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
    if ZONES[z].get("keep_shirt"): A = A * (1 - shirt_both(al, orig))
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
        ctx = load_ctx(dst, lc); td._neck.clear()
        r = neck_ratio(ctx, None)
        print(json.dumps(dict(img=p, collo_mascella={str(dy): None if r[dy] is None else [round(r[dy]["ratio"], 3), round(r[dy]["w"], 3)]
                                                      for dy in NECK_LEVELS}, mascella=round(r["jaw"], 3))))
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
    ctx = load_ctx()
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

# ---------- giro 3: collo in rapporto alla mascella, orecchini contro le foto vere ----------

# Collo / mascella: misurabili solo rasato-p08 e rasato-m01 fra le frontali (libreria-54: barba e colletto
# bianco, la sagoma non trova il collo; felpa-mano-1: mano sul mento e testa girata di 26°). libreria-5 e
# selfie-rasato-orecchino sono girate di 20-30°: la rotazione accorcia mascella e collo quasi allo stesso
# modo, quindi entrano nell'intervallo largo, non in quello stretto.
NECK_REFS = ["io-rasato-2023-06-23-p08.jpg", "io-rasato-2023-06-23-m01.jpg", "io-libreria-5.jpg",
             "io-selfie-rasato-orecchino.jpg", "io-felpa-mano-1.png", "io-libreria-54.jpg"]
NECK_FRONTAL = NECK_REFS[:2]
NECK_LEVELS = (0.10, 0.25)  # IOD sotto il mento: subito sotto la mandibola e a metà del collo visibile di v783

def neck_at(ctx, key, dy):
    """Larghezza del collo (IOD) dy sotto il mento: il tratto di pelle del corpo che contiene l'asse."""
    m = ctx.mask(key)
    if m is None: return None
    A = ctx.A(key); chin = A[mp.CHIN]
    row = m[td.yrow(ctx, chin[1] + dy)]; cx = int(round((chin[0] - ctx.MBOX[0]) * ctx.MS))
    body = np.nonzero(row == 2)[0]
    if len(body) == 0: return None
    x0 = body[np.argmin(np.abs(body - cx))]
    if abs(x0 - cx) > 0.4 * ctx.MS: return None
    lo = hi = x0
    while lo > 0 and row[lo - 1] == 2: lo -= 1
    while hi < len(row) - 1 and row[hi + 1] == 2: hi += 1
    to_x = lambda px: px / ctx.MS + ctx.MBOX[0]
    return dict(w=(hi - lo) / ctx.MS, l=to_x(lo), r=to_x(hi), y=chin[1] + dy)

def gonion(A, side):
    """Angolo della mandibola: il punto del contorno più lontano dalla corda fra il primo punto del
    contorno (all'altezza dell'orecchio) e il mento."""
    c = A[mp.CL if side == "l" else mp.CR]; top, ch = c[0], A[mp.CHIN]
    v = ch - top; n = np.array([-v[1], v[0]]) / np.linalg.norm(v)
    return c[int(np.argmax(np.abs((c - top) @ n)))]

def neck_ratio(ctx, key):
    """Collo / mascella all'angolo (distanza orizzontale fra i due gonion dei landmark). Nelle foto vere
    il collo scende quasi dritto (−3/−10% fra 0,10 e 0,35 sotto il mento), in v783 rientra (−28%)."""
    gl, gr = gonion(ctx.A(key), "l"), gonion(ctx.A(key), "r")
    jaw = float(gr[0] - gl[0]); out = dict(jaw=jaw, gl=gl, gr=gr)
    for dy in NECK_LEVELS:
        n = neck_at(ctx, key, dy)
        out[dy] = None if n is None or n["w"] < 0.5 * jaw else dict(n, ratio=n["w"] / jaw)
    return out

def ratio_table(ctx, keys):
    rows = {}
    for k in keys:
        r = neck_ratio(ctx, k)
        rows[k] = {dy: (None if r[dy] is None else round(r[dy]["ratio"], 3)) for dy in NECK_LEVELS}
    return rows

# foto girate: centro (x, y) dell'orecchino in pixel della foto raddrizzata e lato del ritaglio, letti a vista
EAR_PX = {"io-selfie-rasato-orecchino.jpg": {"r": (706, 981, 330)}}

def ear_box(ctx, key, side, w=0.8):
    """Riquadro dell'orecchio (IOD) attorno al contorno del viso all'altezza del lobo."""
    A = ctx.A(key); c = A[mp.CL if side == "l" else mp.CR]
    x = mp.x_at(c, 0.5) + (-0.12 if side == "l" else 0.12)
    return (x - w / 2, 0.6 - w * 0.55, x + w / 2, 0.6 + w * 0.45)

def panel(im, label, W_, H_):
    im = cv2.resize(im, (W_, H_), interpolation=cv2.INTER_AREA if im.shape[1] > W_ else cv2.INTER_CUBIC)
    p = td.bgr2pil(im); d = ImageDraw.Draw(p); f = td.font(26, True)
    bb = d.textbbox((12, 10), label, font=f); d.rounded_rectangle([bb[0] - 8, bb[1] - 6, bb[2] + 8, bb[3] + 6], 6, fill=(0, 0, 0))
    d.text((12, 10), label, font=f, fill=(255, 255, 255)); return p

def sheet(title, foot, tiles, cols, tw, th):
    import schede_differenza as sd
    rows_ = (len(tiles) + cols - 1) // cols; W_ = cols * tw + (cols + 1) * 10
    img = Image.new("RGB", (W_, 90 + rows_ * (th + 10) + 70), sd.BG); d = ImageDraw.Draw(img)
    d.text((20, 45), title, font=sd.fu(40), fill=(255, 255, 255), anchor="lm")
    for i, t in enumerate(tiles): img.paste(t, (10 + (i % cols) * (tw + 10), 90 + (i // cols) * (th + 10)))
    yb = 90 + rows_ * (th + 10) + 30
    for fs in range(24, 14, -1):
        if d.textlength(foot, font=td.font(fs)) <= W_ - 40: break
    d.text((20, yb), foot, font=td.font(fs), fill=(185, 185, 190), anchor="lm")
    return img

def vero(gen, out_dir, refs_ear=("io-selfie-rasato-orecchino.jpg", "io-felpa-mano-1.png", "io-rasato-2023-06-23-p08.jpg",
                                 "io-rasato-2023-06-23-m01.jpg"),
         tag="v783"):
    """Schede «vero contro generata»: orecchini (entrambi i lati, alla stessa scala IOD) e collo con le
    larghezze ai due livelli e il rapporto con la mascella."""
    ctx = load_ctx(gen)
    os.makedirs(out_dir, exist_ok=True)
    s = 900; tiles = []
    for side, lab in (("r", "destro"), ("l", "sinistro")):
        tiles.append(panel(td.brighten(ctx.crop_gen(ear_box(ctx, None, side), s)), f"{tag} · orecchio {lab} (schiarito)", 380, 420))
        for fn in refs_ear:
            if fn in EAR_PX:  # girata: il riquadro dai landmark cade sugli occhiali, si ritaglia a mano
                if side not in EAR_PX[fn]:
                    tiles.append(panel(np.full((420, 380, 3), 24, np.uint8), f"{td.short(fn)[:14]} · {lab}: girato", 380, 420)); continue
                x, y, h = EAR_PX[fn][side]; im = ctx.img(fn)
                tiles.append(panel(im[y - h // 2:y + h // 2, x - h * 19 // 40:x + h * 19 // 40], f"{td.short(fn)[:14]} · {lab} (più vicina)", 380, 420))
                continue
            tiles.append(panel(ctx.crop_ref(fn, ear_box(ctx, fn, side), s), f"{td.short(fn)[:20]} · {lab}", 380, 420))
    ear = sheet("Orecchini: le tue foto contro " + tag + ", stessa scala (distanza fra gli occhi)",
                "Riga sopra: orecchio destro nella foto, riga sotto: sinistro · foto specchiate raddrizzate · "
                "dove l'orecchio è girato o coperto il riquadro mostra la guancia", tiles, 1 + len(refs_ear), 380, 420)
    ear.save(os.path.join(out_dir, f"vero-orecchini-{tag}.jpg"), quality=90)
    box = (-1.5, 0.9, 1.5, 2.86); s2 = 400 / (box[2] - box[0]); tiles = []
    keys = [None] + NECK_REFS
    R = {k: neck_ratio(ctx, k) for k in keys}
    for k in keys:
        im = (td.brighten(ctx.crop_gen(box, s2)) if k is None else ctx.crop_ref(k, box, s2)).copy()
        P = lambda q: tuple(int(round(v)) for v in ((np.asarray(q, float) - np.array(box[:2])) * s2))
        gl, gr = R[k]["gl"], R[k]["gr"]; gy = (gl[1] + gr[1]) / 2
        cv2.line(im, P((gl[0], gy)), P((gr[0], gy)), (0, 140, 255), 3, cv2.LINE_AA)
        for dy in NECK_LEVELS:
            n = R[k][dy]
            if n: cv2.line(im, P((n["l"], n["y"])), P((n["r"], n["y"])), (0, 230, 255), 3, cv2.LINE_AA)
        r = [R[k][dy]["ratio"] if R[k][dy] else None for dy in NECK_LEVELS]
        lab = f"{tag if k is None else td.short(k)[:16]} · " + " / ".join("—" if v is None else f"{v:.2f}" for v in r)
        tiles.append(panel(im, lab, 400, int(400 * (box[3] - box[1]) / (box[2] - box[0]))))
    real = [R[k][NECK_LEVELS[1]]["ratio"] for k in NECK_FRONTAL if R[k][NECK_LEVELS[1]]]
    wide = [R[k][NECK_LEVELS[1]]["ratio"] for k in NECK_REFS if R[k][NECK_LEVELS[1]]]
    th = int(400 * (box[3] - box[1]) / (box[2] - box[0]))
    neck = sheet(f"Collo / mascella: {tag} contro le tue foto",
                 f"Arancio = mascella all'angolo · giallo = collo 0,10 e 0,25 sotto il mento · numeri = collo/mascella · "
                 f"a metà collo: frontali {min(real):.2f}-{max(real):.2f}, con le girate {min(wide):.2f}-{max(wide):.2f}", tiles, 4, 400, th)
    neck.save(os.path.join(out_dir, f"vero-collo-{tag}.jpg"), quality=90)
    print(json.dumps({("v" if k is None else k): {str(dy): (None if R[k][dy] is None else [round(R[k][dy]["ratio"], 3), round(R[k][dy]["w"], 3)])
                       for dy in NECK_LEVELS} | {"jaw": round(R[k]["jaw"], 3)} for k in keys}))

def scheda3(z, after, real, real_lab, out_path, title, foot="", after_lab=None, view=None, n=None):
    """Prima/dopo con la foto vera accanto: v783 | corretta | tua foto. Le prime due nello stesso
    ritaglio IOD; la vera nel suo (stessa scala IOD se è frontale, ritaglio a mano se è girata)."""
    import schede_differenza as sd
    ctx = load_ctx(); box = sd.box_at(*ZONES[z]["box"]); neck = z.startswith("collo")
    W_, H_ = 1600, 1000; CW_ = 520; TOP, BOT = sd.TOP, sd.BOT; CH_ = BOT - TOP
    # ritaglio largo quanto la colonna: stessa altezza, larghezza ridotta attorno al centro
    bw = (box[3] - box[1]) * CW_ / CH_; cx = (box[0] + box[2]) / 2; b3 = (cx - bw / 2, box[1], cx + bw / 2, box[3])
    if view or neck:
        # view: riquadro IOD scelto a mano (giro 5: un sopracciglio, un neo, un occhio per scheda).
        # Il collo è largo 1,6-2,1 IOD: in una colonna alta e stretta i fianchi restano fuori, e i fianchi sono
        # proprio ciò che si confronta. Colonna larga 2,8 IOD, dalla bocca al bordo basso della foto
        b3 = view or (-1.4, 0.75, 1.4, 2.86); bw = b3[2] - b3[0]
        CH_ = round(CW_ * (b3[3] - b3[1]) / bw); H_ = TOP + CH_ + (1000 - BOT); BOT = TOP + CH_
    img = Image.new("RGB", (W_, H_), sd.BG); d = ImageDraw.Draw(img)
    sc = CW_ / bw
    look = (lambda im: td.brighten(im)) if neck else (lambda im: sd.mild(im, 0.62))
    cols = [look(td.warp(v783(), ctx.gen["fr"], b3, sc)), look(td.warp(cv2.imread(after), ctx.gen["fr"], b3, sc))]
    if isinstance(real, tuple):
        fn, (x, y, h) = real; im = ctx.img(fn); cols.append(im[y - h * CH_ // CW_ // 2:y + h * CH_ // CW_ // 2, x - h // 2:x + h // 2])
    else:
        rb = b3 if (neck or view) else ear_box(ctx, real, "r" if cx > 0 else "l", bw)
        cols.append(ctx.crop_ref(real, (rb[0], rb[1], rb[2], rb[1] + bw * CH_ / CW_), sc))
    labs = [f"{os.path.splitext(os.path.basename(BASE))[0]} (prima)", after_lab or f"{os.path.splitext(os.path.basename(after))[0]} (dopo)", real_lab]
    for i, (c, lab) in enumerate(zip(cols, labs)):
        x0 = 10 + i * (CW_ + 15)
        img.paste(td.bgr2pil(cv2.resize(c, (CW_, CH_), interpolation=cv2.INTER_AREA)), (x0, TOP))
        ft = td.font(28, True); bb = d.textbbox((x0 + 14, TOP + 12), lab, font=ft)
        d.rounded_rectangle([bb[0] - 8, bb[1] - 6, bb[2] + 8, bb[3] + 6], 8, fill=(0, 0, 0))
        d.text((x0 + 14, TOP + 12), lab, font=ft, fill=(255, 255, 255))
    # la zona cambiata, cerchiata su prima e dopo
    mid, ang, dd = ctx.gen["fr"]; Rm = np.array([[np.cos(-ang), -np.sin(-ang)], [np.sin(-ang), np.cos(-ang)]])
    for outline in zone_outlines(z):
        P = ((np.asarray(outline, float) - mid) @ Rm.T / dd - np.array(b3[:2])) * sc
        c0 = P.mean(0)
        if not (0 <= c0[0] <= CW_ and 0 <= c0[1] <= CH_): continue  # l'altra metà della zona, fuori dal riquadro
        for i in range(2):
            x0 = 10 + i * (CW_ + 15); xs = np.clip(P[:, 0], 8, CW_ - 8) + x0; ys = np.clip(P[:, 1], 8, CH_ - 8) + TOP
            e = [xs.min() - 6, ys.min() - 6, xs.max() + 6, ys.max() + 6]
            d.ellipse(e, outline=sd.INK, width=11); d.ellipse(e, outline=sd.HL, width=7)
    t = f"{td.circ(n or ZONES[z]['n'])} {title}"
    for sz in range(54, 39, -2):
        if d.textlength(t, font=sd.fu(sz)) <= W_ - 48: break
    if d.textlength(t, font=sd.fu(sz)) > W_ - 48: raise SystemExit(f"titolo troppo lungo: {t}")
    d.text((24, TOP / 2), t, font=sd.fu(sz), fill=(255, 255, 255), anchor="lm")
    for fs in range(24, 15, -1):
        if d.textlength(foot, font=td.font(fs)) <= W_ - 48: break
    d.text((24, (BOT + H_) / 2), foot, font=td.font(fs), fill=(185, 185, 190), anchor="lm")
    img.save(out_path, quality=92); print(out_path)

def fascia(before, after, out_path, title, foot, band=(380, 420, 890, 650)):
    """Prima/dopo della fascia degli occhi, una sopra l'altra a tutta larghezza: si confrontano palpebre,
    apertura e iride alla stessa scala, senza ellissi sopra."""
    import schede_differenza as sd
    x0, y0, x1, y1 = band; W_ = 1600; sc = (W_ - 40) / (x1 - x0); h = int((y1 - y0) * sc)
    img = Image.new("RGB", (W_, 90 + 2 * (h + 20) + 70), sd.BG); d = ImageDraw.Draw(img)
    for sz in range(48, 33, -2):
        if d.textlength(title, font=sd.fu(sz)) <= W_ - 48: break
    d.text((24, 45), title, font=sd.fu(sz), fill=(255, 255, 255), anchor="lm")
    for i, (f, lab) in enumerate(((before, "prima"), (after, "dopo"))):
        c = cv2.resize(cv2.imread(f)[y0:y1, x0:x1], (W_ - 40, h), interpolation=cv2.INTER_CUBIC)
        y = 90 + i * (h + 20); img.paste(td.bgr2pil(c), (20, y))
        t = f"{os.path.splitext(os.path.basename(f))[0]} ({lab})"; ft = td.font(30, True); bb = d.textbbox((36, y + 14), t, font=ft)
        d.rounded_rectangle([bb[0] - 8, bb[1] - 6, bb[2] + 8, bb[3] + 6], 8, fill=(0, 0, 0)); d.text((36, y + 14), t, font=ft, fill=(255, 255, 255))
    for fs in range(24, 15, -1):
        if d.textlength(foot, font=td.font(fs)) <= W_ - 48: break
    d.text((24, img.height - 35), foot, font=td.font(fs), fill=(185, 185, 190), anchor="lm")
    img.save(out_path, quality=92); print(out_path, img.size)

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
    elif cmd == "vero": vero(V783, a[1])
    else: print(__doc__); sys.exit(1)
