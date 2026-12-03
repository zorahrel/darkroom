"""Schede «a colpo d'occhio»: una immagine 1600×1000 per ogni differenza che conta fra una generata e le
foto vere di Attilio.

  schede_differenza.py GEN.png OUT_DIR [1-6]   (prima: tavole_differenza.py --prepara GEN.png e la sagoma)
                                               l'ultimo argomento sceglie le schede (default tutte)

Perché esiste: le tavole di tavole_differenza.py tengono tutto (misure, sovrapposizioni, elenchi), ma
Attilio non le legge: troppo dense, ritagli piccoli, linee sottili. Qui una differenza per immagine: in
alto la frase, sotto due ritagli grandi della stessa zona alla stessa scala (similitudine sugli occhi),
la generata a sinistra e la sua foto vera a destra, un solo colore acceso per evidenziare, in basso la misura.
Numeri, foto valide e posizioni lette a vista vengono da tavole_differenza.py: niente si rimisura qui.
"""
import os, sys, json, warnings
import numpy as np, cv2
from PIL import Image, ImageDraw, ImageFont
warnings.filterwarnings("ignore")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import misura_proporzioni as mp
import tavole_differenza as td

W, H = 1600, 1000
TOP, BOT = 108, 948                    # fascia dei ritagli
CW, CH = 790, BOT - TOP                # un ritaglio: metà larghezza
XL, XR = 0, W - CW
HL = (255, 226, 0)                     # l'unico colore acceso
INK = (10, 10, 10)
BG = (16, 16, 18)
FONT_U = td.FONT_U

GEN = "v783"                           # nome della generata, scritto sulle schede (main lo legge dal file)

def f(sz, bold=True): return td.font(sz, bold)
def fu(sz): return ImageFont.truetype(FONT_U, sz)

# Posizioni lette a vista (griglia IOD, --griglia di tavole_differenza.py) il 2026-12-03.
# Orecchino sinistro: visibile solo in muro-dorato-7bc8 (un orecchino per lato). Nelle altre evidenziate
# l'orecchio sinistro è girato via o coperto (libreria-5, 360-p19, muro-dorato-d24c, selfie-rasato-orecchino),
# o non c'è orecchino (libreria-54, nessuno dei due lati).
LEFT_EARRING_REAL = {"io-muro-dorato-7bc8b538.png": (-1.04, 0.68)}
LEFT_LOBE_GEN = (-1.04, 0.57)

def mild(im, g=0.62):
    """Schiarita quanto basta: solo una curva sulla luminosità, niente contrasto locale."""
    lab = cv2.cvtColor(im, cv2.COLOR_BGR2LAB)
    lab[..., 0] = np.clip(255 * (lab[..., 0].astype(np.float32) / 255) ** g, 0, 255).astype(np.uint8)
    return cv2.cvtColor(lab, cv2.COLOR_LAB2BGR)

def box_at(cx, cy, bw):
    bh = bw * CH / CW
    return (cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2)

class Card:
    def __init__(s, ctx, n, title, box, ref, gen_bright=0.62, strong=False, ref_bright=None):
        s.ctx, s.n, s.title, s.box, s.ref = ctx, n, title, box, ref
        s.s = CW / (box[2] - box[0]) if box is not None else 1.0
        s.img = Image.new("RGB", (W, H), BG); s.d = ImageDraw.Draw(s.img)
        if box is not None and ref is not None:
            g = ctx.crop_gen(box, s.s)
            g = td.brighten(g) if strong else mild(g, gen_bright)
            r = ctx.crop_ref(ref, box, s.s)
            if ref_bright: r = mild(r, ref_bright)
            # fuori dalla foto: fondo della scheda, non il grigio che la schiaritura fa del bordo
            for im, rec, src in ((g, ctx.gen, ctx.gen_img), (r, ctx.RA[ref], ctx.img(ref))):
                inside = td.warp(np.full(src.shape[:2], 255, np.uint8), rec["fr"], box, s.s, nearest=True)
                im[cv2.resize(inside, (im.shape[1], im.shape[0]), interpolation=cv2.INTER_NEAREST) == 0] = BG[::-1]
            s.img.paste(td.bgr2pil(cv2.resize(g, (CW, CH))), (XL, TOP))
            s.img.paste(td.bgr2pil(cv2.resize(r, (CW, CH))), (XR, TOP))
    def P(s, q, side):
        p = (np.asarray(q, float) - np.array(s.box[:2])) * s.s
        return (float(p[0]) + (XL if side == "g" else XR), float(p[1]) + TOP)
    # --- disegno: ogni segno ha un bordo scuro sotto, così il giallo regge su pelle chiara e su sfondo azzurro
    def ellipse(s, c, rx, ry, w=7):
        x, y = c
        s.d.ellipse([x - rx, y - ry, x + rx, y + ry], outline=INK, width=w + 4)
        s.d.ellipse([x - rx, y - ry, x + rx, y + ry], outline=HL, width=w)
    def dashed(s, y, x0, x1, w=6, dash=26, gap=16):
        x = x0
        while x < x1:
            e = min(x + dash, x1)
            s.d.line([(x, y), (e, y)], fill=INK, width=w + 4); s.d.line([(x, y), (e, y)], fill=HL, width=w)
            x += dash + gap
    def arrow(s, x, y0, y1, label, w=7, side="right", at="mid"):
        """Freccia verticale da y0 (generata) a y1 (quota vera), con la misura accanto."""
        sgn = 1 if y1 > y0 else -1; head = 24
        for col, ww in ((INK, w + 4), (HL, w)):
            s.d.line([(x, y0), (x, y1 - sgn * head)], fill=col, width=ww)
        tri = [(x, y1), (x - 17, y1 - sgn * head * 1.3), (x + 17, y1 - sgn * head * 1.3)]
        s.d.polygon(tri, fill=HL, outline=INK)
        if at == "start":  # sotto l'inizio della freccia, lontano dalle linee tratteggiate
            s.tag((x, y0 + sgn * -1 * 0 + 46), label, anchor="mt", sz=48); return
        s.tag(((x + 30) if side == "right" else (x - 30), (y0 + y1) / 2), label, anchor="lm" if side == "right" else "rm", sz=48)
    def hbar(s, xa, xb, y, label, w=7):
        """Larghezza: barra orizzontale con le stanghette alle estremità."""
        for col, ww in ((INK, w + 4), (HL, w)):
            s.d.line([(xa, y), (xb, y)], fill=col, width=ww)
            for x in (xa, xb): s.d.line([(x, y - 22), (x, y + 22)], fill=col, width=ww)
        if label: s.tag(((xa + xb) / 2, y - 46), label, anchor="mm")
    def tag(s, at, text, anchor="lm", sz=40):
        """Scritta nera su fondo giallo: si legge anche ridotta a 800 px."""
        ft = f(sz); bb = s.d.textbbox(at, text, font=ft, anchor=anchor)
        s.d.rounded_rectangle([bb[0] - 10, bb[1] - 7, bb[2] + 10, bb[3] + 7], 8, fill=HL, outline=INK, width=3)
        s.d.text(at, text, font=ft, fill=INK, anchor=anchor)
    def labels(s, gen_lab=None, ref_lab=None):
        for x, t in ((XL, gen_lab or GEN), (XR, ref_lab or f"tua foto · {td.short(s.ref)}")):
            ft = f(32); bb = s.d.textbbox((x + 16, TOP + 14), t, font=ft)
            s.d.rounded_rectangle([bb[0] - 10, bb[1] - 8, bb[2] + 10, bb[3] + 8], 8, fill=(0, 0, 0))
            s.d.text((x + 16, TOP + 14), t, font=ft, fill=(255, 255, 255))
    def finish(s, foot):
        t = f"{td.circ(s.n)} {s.title}"
        for sz in range(56, 43, -2):
            if s.d.textlength(t, font=fu(sz)) <= W - 48: break
        if s.d.textlength(t, font=fu(sz)) > W - 48: raise SystemExit(f"titolo troppo lungo per una riga: {t}")
        s.d.text((24, TOP / 2), t, font=fu(sz), fill=(255, 255, 255), anchor="lm")
        for fs in range(26, 17, -1):
            if s.d.textlength(foot, font=f(fs, False)) <= W - 48: break
        if s.d.textlength(foot, font=f(fs, False)) > W - 48: raise SystemExit(f"riga in basso troppo lunga: {foot}")
        s.d.text((24, (BOT + H) / 2), foot, font=f(fs, False), fill=(185, 185, 190), anchor="lm")
        return s.img

def names(fns):
    """Nomi corti per la riga in basso: «rasato-2023-06-23-m01» diventa «rasato-m01»."""
    return ", ".join(td.short(x).replace("2023-06-23-", "").replace("-7bc8b538", "") for x in sorted(fns))

def closest(ctx, cands, fn_val, target):
    """Fra le foto vere candidate, quella in cui il punto sta più vicino alla quota media: la linea
    tratteggiata cade allora sul tratto vero e non a mezz'aria."""
    ok = [c for c in cands if c in ctx.RA and fn_val(c) is not None]
    return min(ok, key=lambda c: abs(fn_val(c) - target))

# ---------- schede ----------

def per_photo(ctx, l):
    """Scarto generata − foto vera, in mm, foto per foto: con meno di 3 foto si mostrano questi, mai un intervallo."""
    p, ax = l["pt"](ctx, None), l["axis"]
    vals = {fn: l["pt"](ctx, fn) for fn in ctx.valid(l["excl"])}
    return {fn: (p[ax] - v[ax]) * td.MM for fn, v in vals.items() if v is not None}

def updown(d): return "più in basso" if d > 0 else "più in alto"

def brow_card(ctx, n, side, links):
    lab = "sx" if side == "l" else "dx"
    name = "sinistro" if side == "l" else "destro"
    L = {l["label"]: l for l in links}
    head, mid, tail = L[f"soprac. {lab}, testa"], L[f"soprac. {lab}, centro"], L[f"soprac. {lab}, coda"]
    B = mp.BROW_L if side == "l" else mp.BROW_R
    idx = B["mid_low"]
    few = mid["n"] < mp.MIN_N
    if few:
        # poche foto: la quota tratteggiata è quella della foto mostrata (la più vicina a v849, per prudenza)
        pm, ph, pt = per_photo(ctx, mid), per_photo(ctx, head), per_photo(ctx, tail)
        ref = min(pm, key=lambda k: abs(pm[k]))
        quota = float(ctx.A(ref)[idx][1]); dm = pm[ref]
        same = all(d > 0 for d in list(pm.values()) + list(ph.values())) or all(d < 0 for d in list(pm.values()) + list(ph.values()))
        title = (f"Sopracciglio {name}: su {GEN} {updown(dm)} che in tutte le tue {len(pm)} foto" if same
                 else f"Sopracciglio {name}: le tue {len(pm)} foto non sono d'accordo")
    else:
        quota = float(mid["mean"][1])
        ref = closest(ctx, mid["used"], lambda c: float(ctx.A(c)[idx][1]), quota)
        dm = mid["d"]
        lo, hi = sorted([abs(head["d"]), abs(mid["d"])])
        title = f"Sopracciglio {name}: su {GEN} è {lo:.0f}-{hi:.0f} mm {updown(mid['d'])}, senza arco"
    cx = float(ctx.gen["A"][idx][0])
    c = Card(ctx, n, title, box_at(cx, -0.22, 1.05), ref)
    for key, sd in ((None, "g"), (ref, "r")):
        pts = np.array([c.P(p, sd) for p in ctx.A(key)[B["poly"]]])
        ctr = pts.mean(0); rx = (pts[:, 0].max() - pts[:, 0].min()) / 2 + 40; ry = (pts[:, 1].max() - pts[:, 1].min()) / 2 + 34
        c.ellipse(ctr, rx, ry)
    yq = c.P([0, quota], "g")[1]
    c.dashed(yq, XL + 10, XL + CW - 10); c.dashed(yq, XR + 10, XR + CW - 10)
    g = c.P(ctx.gen["A"][idx], "g")
    c.arrow(g[0], g[1], yq, f"{abs(dm):.0f} mm", side="right")
    c.labels()
    if few:
        fmt = lambda D: " e ".join(f"{abs(D[k]):.0f}" for k in sorted(D))
        side_word = lambda D: updown(np.mean(list(D.values()))) if (all(v > 0 for v in D.values()) or all(v < 0 for v in D.values())) else "uno su, uno giù"
        foot = (f"Solo {len(pm)} foto utili ({names(pm)}), nessun intervallo · testa {fmt(ph)} mm e centro {fmt(pm)} mm "
                f"{side_word(pm)}, coda {fmt(pt)} mm {side_word(pt)} · tratteggio = quota nella foto a destra")
    else:
        tl = "coda al posto giusto" if tail["st"] == "ok" else f"coda {td.mm(tail['d'])} {tail['word']}"
        foot = (f"Testa {abs(head['d']):.0f} mm, centro {abs(mid['d']):.0f} mm {updown(mid['d'])}, {tl} · tratteggio = quota media "
                f"nelle tue {mid['n']} foto ({names(mid['used'])})")
    return c.finish(foot)

def mole_card(ctx, n, real_pts, gen_pt, kind):
    if kind == "manca":
        mean = np.mean(list(real_pts.values()), 0)
        # rasato-p08: il neo si vede scuro e netto; in muro-dorato la luce calda lo confonde con la pelle
        ref = "io-rasato-2023-06-23-p08.jpg" if "io-rasato-2023-06-23-p08.jpg" in real_pts else sorted(real_pts)[0]
        c = Card(ctx, n, f"Neo in rilievo sulla guancia destra: nelle tue foto c'è, su {GEN} manca",
                 box_at(mean[0] - 0.1, mean[1] - 0.05, 0.95), ref, strong=True)
        c.ellipse(c.P(real_pts[ref], "r"), 80, 80)
        g = c.P(mean, "g"); c.ellipse(g, 80, 80); c.tag((g[0] - 96, g[1]), "manca", anchor="rm")
        c.tag((c.P(real_pts[ref], "r")[0] - 96, c.P(real_pts[ref], "r")[1]), "il neo", anchor="rm")
        c.labels(gen_lab=f"{GEN} (schiarita)")
        few = f"solo {len(real_pts)} foto · " if len(real_pts) < mp.MIN_N else ""
        foot = (f"{few}Visto a vista in {len(real_pts)} tue foto ({names(real_pts)}), allo stesso punto al bordo della guancia; "
                "nelle altre è girata o in ombra")
        return c.finish(foot)
    # Il vero ha qui un neo piccolo (td.MOLE_LEFT_SMALL): la differenza è grandezza, colore e posto, non la presenza.
    # libreria-54: guancia sinistra frontale, ben illuminata e senza barba fitta
    real = real_pts
    ref = "io-libreria-54.jpg" if "io-libreria-54.jpg" in real else sorted(real)[0]
    mean = np.mean(list(real.values()), 0)
    dx, dy = (gen_pt[0] - mean[0]) * td.MM, (gen_pt[1] - mean[1]) * td.MM
    c = Card(ctx, n, f"Neo guancia sinistra: su {GEN} troppo grande, scuro e basso",
             box_at((gen_pt[0] + mean[0]) / 2 + 0.06, (gen_pt[1] + mean[1]) / 2, 0.8), ref, strong=True, ref_bright=0.7)
    g = c.P(gen_pt, "g"); c.ellipse(g, 62, 62); c.tag((g[0] + 78, g[1] + 40), f"su {GEN}", anchor="lm")
    gm = c.P(mean, "g"); c.ellipse(gm, 34, 34); c.tag((gm[0] + 50, gm[1] - 40), "il tuo è qui", anchor="lm")
    r = c.P(real[ref], "r"); c.ellipse(r, 34, 34); c.tag((r[0] + 50, r[1] - 40), "il tuo neo", anchor="lm")
    rg = c.P(gen_pt, "r"); c.ellipse(rg, 62, 62); c.tag((rg[0] + 78, rg[1] + 40), f"qui {GEN} lo mette", anchor="lm")
    c.labels(gen_lab=f"{GEN} (schiarita)")
    few = f"solo {len(real)} foto · " if len(real) < mp.MIN_N else ""
    foot = (f"{few}Il tuo è un puntino di ~1 mm ({names(real)}); su {GEN} ~3×4 mm a vista, {abs(dy):.0f} mm più in basso e "
            f"{abs(dx):.0f} mm più verso l'orecchio · in rasato-m01/p08 la zona non si distingue")
    return c.finish(foot)

def hair_card(ctx, n, links):
    L = {l["label"]: l for l in links}
    lc, ls = L["inizio capelli, al centro"], L["inizio capelli, sx"]
    # libreria-54: fronte scoperta e ben illuminata; le altre hanno occhiali, barba o la fronte in ombra
    ref = "io-libreria-54.jpg"
    c = Card(ctx, n, f"Capelli: su {GEN} scendono {abs(lc['d']):.0f}-{abs(ls['d']):.0f} mm più in basso sulla fronte",
             box_at(-0.25, -1.15, 2.1), ref)
    pg = [c.P(l["p"], "g") for l in (lc, ls)]
    pr = [c.P(td.hairline(x)(ctx, ref), "r") for x in (0.0, -0.5) if td.hairline(x)(ctx, ref) is not None]
    # le ellissi prima, frecce e misure sopra: altrimenti il bordo dell'ellisse taglia le scritte
    if pr: c.ellipse((np.mean([p[0] for p in pr]), np.mean([p[1] for p in pr])), 210, 80)
    c.ellipse(((pg[0][0] + pg[1][0]) / 2, (pg[0][1] + pg[1][1]) / 2 - 20), 230, 95)
    for l, xx, side in ((lc, 0.0, "right"), (ls, -0.5, "left")):
        yq = c.P([0, float(l["mean"][1])], "g")[1]; g = c.P(l["p"], "g")
        c.dashed(yq, g[0] - 110, g[0] + 110)
        rq = c.P([xx, float(l["mean"][1])], "r"); c.dashed(rq[1], rq[0] - 110, rq[0] + 110)
        c.arrow(g[0], g[1], yq, f"{abs(l['d']):.0f} mm", side=side)
    c.labels()
    v = [fn for fn in lc["used"]]
    foot = (f"Inizio dei capelli dalla sagoma: al centro {abs(lc['d']):.0f} mm, a sinistra {abs(ls['d']):.0f} mm più in basso · "
            f"tratteggio = media di {lc['n']} tue foto ({names(v)})")
    return c.finish(foot)

def iris_card(ctx, n):
    S = 660
    gc, gcc, grr = td.iris_crop_gen(ctx, 38, S)
    fn, fx, fy, fr = td.IRIS_MACROS[0]
    mc, mcc, mrr = td.iris_crop_macro(ctx, fn, fx, fy, fr, S)
    cg, cm = td.iris_colour(gc, gcc, grr), td.iris_colour(mc, mcc, mrr)
    c = Card(ctx, n, f"Iride: su {GEN} è {td.hue_word(cg)}, nelle tue foto {td.hue_word(cm)}", None, None)
    sw = CW - S - 30
    for x0, crop, cc, rr, col, lab in ((XL, gc, gcc, grr, cg, f"{GEN} (occhio sinistro)"),
                                       (XR, mc, mcc, mrr, cm, f"tua foto · {td.short(fn)}")):
        y0 = TOP + (CH - S) // 2 + 20
        c.img.paste(td.bgr2pil(crop), (x0, y0))
        c.ellipse((x0 + cc[0], y0 + cc[1]), rr * 1.02, rr * 1.02)
        rgb = tuple(int(v) for v in td.lab_to_bgr(col)[::-1])
        c.d.rectangle([x0 + S + 20, y0, x0 + S + 20 + sw, y0 + S], fill=rgb, outline=HL, width=6)
        c.d.text((x0 + S + 20 + sw / 2, y0 + S + 26), "colore", font=f(26), fill=(230, 230, 230), anchor="mm")
        ft = f(32); bb = c.d.textbbox((x0 + 16, TOP + 14), lab, font=ft)
        c.d.rounded_rectangle([bb[0] - 10, bb[1] - 8, bb[2] + 10, bb[3] + 8], 8, fill=(0, 0, 0))
        c.d.text((x0 + 16, TOP + 14), lab, font=ft, fill=(255, 255, 255))
    foot = (f"Colore mediano dell'iride: {GEN} tinta {cg['h']:.0f}°, saturazione {cg['C']:.0f} · tua macro (luce neutra) tinta "
            f"{cm['h']:.0f}°, saturazione {cm['C']:.0f} · la luce calda di {GEN} ne spiega una parte")
    return c.finish(foot)

def neck_card(ctx, n):
    valid = ctx.valid(mp.BARBA)
    N = {fn: td.neck_c(ctx, fn) for fn in valid}; N = {k: v for k, v in N.items() if v is not None}
    gN = td.neck_c(ctx, None)
    w_mean = float(np.mean([v["w"] for v in N.values()])); dw = (gN["w"] - w_mean) * td.MM
    col_mean = float(np.mean([v["collar"][1] for v in N.values()]))
    dc = (gN["collar"][1] - col_mean) * td.MM
    ref = closest(ctx, list(N), lambda k: N[k]["collar"][1], col_mean)
    c = Card(ctx, n, f"Collo: su {GEN} è {abs(dw):.0f} mm più stretto e la maglia sale {abs(dc):.0f} mm più in alto",
             box_at(0.0, 2.55, 2.5), ref, strong=True)
    for key, sd, nn in ((None, "g", gN), (ref, "r", N[ref])):
        a, b = c.P(nn["l"], sd), c.P(nn["r"], sd)
        c.hbar(a[0], b[0], a[1], f"{abs(dw):.0f} mm più stretto" if sd == "g" else "")
    yq = c.P([0, col_mean], "g")[1]
    c.dashed(yq, XL + 10, XL + CW - 10); c.dashed(yq, XR + 10, XR + CW - 10)
    g = c.P(gN["collar"], "g"); c.arrow(g[0] + 150, g[1], yq, f"{abs(dc):.0f} mm", side="right")
    c.ellipse(g, 60, 34)
    c.labels(gen_lab=f"{GEN} (schiarita)")
    foot = (f"Sagoma del collo: larghezza 1,3 cm sotto il mento −{abs(100 * (gN['w'] / w_mean - 1)):.0f}% · "
            f"tratteggio = colletto medio nelle tue {len(N)} foto ({names(N)}) · dipende anche dalla maglia")
    return c.finish(foot)

def ear_card(ctx, n):
    ref = "io-muro-dorato-7bc8b538.png"
    er = np.mean(list(td.EARRING_REAL.values()), 0); de = (td.EARRING_GEN[1] - er[1]) * td.MM
    lr = np.mean(list(td.LOBE_REAL["r"].values()), 0); dl = (td.LOBE_GEN["r"][1] - lr[1]) * td.MM
    c = Card(ctx, n, f"Orecchio destro: su {GEN} lobo e orecchino {abs(de):.0f}-{abs(dl):.0f} mm più in alto",
             box_at(1.12, 0.5, 0.95), ref)
    c.ellipse(c.P(td.EARRING_GEN, "g"), 52, 52); c.ellipse(c.P(td.EARRING_REAL[ref], "r"), 52, 52)
    yq = c.P(er, "g")[1]
    c.dashed(yq, XL + 10, XL + CW - 10); c.dashed(yq, XR + 10, XR + CW - 10)
    g = c.P(td.EARRING_GEN, "g"); c.arrow(g[0] - 90, g[1], yq, f"{abs(de):.0f} mm", side="left")
    c.labels()
    foot = (f"Letto a vista su 2 tue foto ({names(td.EARRING_REAL)}): orecchino {abs(de):.0f} mm, lobo {abs(dl):.0f} mm più in "
            f"alto · circa 5 mm vengono dalla testa più china di {GEN}")
    return c.finish(foot)

def left_earring_card(ctx, n):
    if not LEFT_EARRING_REAL:
        c = Card(ctx, n, "Orecchino sinistro: nelle tue foto evidenziate non si vede", None, None)
        return c.finish("Nessuna delle tue foto evidenziate mostra un orecchino all'orecchio sinistro")
    ref = sorted(LEFT_EARRING_REAL)[0]; p = LEFT_EARRING_REAL[ref]
    c = Card(ctx, n, f"Orecchino sinistro: nelle tue foto c'è, su {GEN} no",
             box_at(-1.05, 0.5, 0.95), ref)
    c.ellipse(c.P(p, "r"), 52, 52); c.tag((c.P(p, "r")[0] + 66, c.P(p, "r")[1]), "orecchino", anchor="lm")
    g = c.P(LEFT_LOBE_GEN, "g"); c.ellipse(g, 52, 52); c.tag((g[0] + 66, g[1]), "manca", anchor="lm")
    c.labels()
    foot = (f"Visto in 1 tua foto ({td.short(ref)}, un orecchino per lato); nelle altre evidenziate l'orecchio sinistro è girato, "
            "coperto o senza orecchino")
    return c.finish(foot)

def main(gen, out_dir, pick=None):
    global GEN
    GEN = os.path.splitext(os.path.basename(gen))[0]
    ctx = td.Ctx(gen, td.cache_path(gen))
    assert all(mp.is_own(fn) for fn in ctx.RA), "foto non sue nella cache"
    os.makedirs(out_dir, exist_ok=True)
    Z = {z["n"]: z for z in td.ZONES}
    brow_links = [td.compute(ctx, l) for l in Z[3]["links"]]
    hair_links = [td.compute(ctx, l) for l in Z[8]["links"]]
    cards = [
        ("Sopracciglio sinistro", lambda n: brow_card(ctx, n, "l", brow_links)),
        ("Sopracciglio destro", lambda n: brow_card(ctx, n, "r", brow_links)),
        ("Neo in rilievo, guancia destra (manca)", lambda n: mole_card(ctx, n, td.MOLE_REAL, None, "manca")),
        ("Neo guancia sinistra (troppo grande e basso)", lambda n: mole_card(ctx, n, td.MOLE_LEFT_SMALL, td.MOLE_GEN_EXTRA, "in più")),
        ("Capelli sulla fronte", lambda n: hair_card(ctx, n, hair_links)),
        ("Iride", lambda n: iris_card(ctx, n)),
        ("Collo e colletto", lambda n: neck_card(ctx, n)),
        ("Lobo e orecchino destro", lambda n: ear_card(ctx, n)),
        ("Orecchino sinistro", lambda n: left_earring_card(ctx, n)),
    ]
    manifest = []
    for i, (name, make) in enumerate(cards, 1):
        if pick and i not in pick: continue
        img = make(i)
        p = os.path.join(out_dir, f"scheda-{i:02d}.png"); img.save(p, optimize=True)
        manifest.append(dict(file=p, name=name, title=f"{td.circ(i)} {name}"))
        print(p)
    json.dump(manifest, open(os.path.join(out_dir, "schede.json"), "w"), ensure_ascii=False, indent=1)

if __name__ == "__main__":
    if len(sys.argv) not in (3, 4): print(__doc__); sys.exit(1)
    a, b = (sys.argv[3].split("-") + [None])[:2] if len(sys.argv) == 4 else (None, None)
    main(sys.argv[1], sys.argv[2], set(range(int(a), int(b or a) + 1)) if a else None)
