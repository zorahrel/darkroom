# tavola-equa.jpg e giro-equo.mp4 dai risultati di fair.py (sul PC)
import json, os, sys, numpy as np, imageio
from PIL import Image, ImageDraw, ImageFont
ROOT = r"C:\Users\zorah\panohead"; F = ROOT + r"\fair"
f22 = ImageFont.truetype(r"C:\Windows\Fonts\arial.ttf", 22); f26 = ImageFont.truetype(r"C:\Windows\Fonts\arialbd.ttf", 26)
A = json.load(open(ROOT + r"\angles.json"))["scan_angles"]
# uso: compose.py [CARTELLA_PREDEFINITO CARTELLA_PANOHEAD NOME_TAVOLA [CARTELLA_SPLAT]] (default: def ph tavola-equa.jpg, piu' il giro)
SD, SP, NAME = sys.argv[1:4] if len(sys.argv) > 3 else ("def", "ph", "tavola-equa.jpg")
cdef = {c["foto"]: c for c in json.load(open(os.path.join(F, SD, "cols.json")))}
cph = {c["foto"]: c for c in json.load(open(os.path.join(F, SP, "cols.json")))}
COLS = list(cdef)
S, band, top, left = 512, 40, 44, 200
rows = [("foto vera", lambda n: Image.open(os.path.join(ROOT, "crop", n)), lambda n: (A[n][0], A[n][1], None)),
        ("predefinito", lambda n: Image.open(os.path.join(F, SD, "col-" + n.replace(".jpg", ".png"))), lambda n: (*cdef[n]["misurata"], cdef[n]["errore_max"])),
        ("PanoHead\n7 viste", lambda n: Image.open(os.path.join(F, SP, "col-" + n.replace(".jpg", ".png"))), lambda n: (*cph[n]["misurata"], cph[n]["errore_max"]))]
if len(sys.argv) > 4:  # splat distillato: stessa camera di PanoHead diretto, colonna per colonna
    rows.append(("splat\ndistillato", lambda n: Image.open(os.path.join(sys.argv[4], "col-" + n.replace(".jpg", ".png"))), lambda n: (*cph[n]["misurata"], None)))
W = Image.new("RGB", (left + S * len(COLS), top + len(rows) * (S + band)), (18, 18, 18)); draw = ImageDraw.Draw(W)
for i, n in enumerate(COLS):
    x = left + i * S
    draw.text((x + 12, 10), n.replace(".jpg", ""), fill=(255, 255, 255), font=f26)
    for r, (name, img, meas) in enumerate(rows):
        y = top + r * (S + band)
        if i == 0: draw.multiline_text((14, y + S // 2 - 30), name, fill=(255, 255, 255), font=f26)
        try:
            W.paste(img(n).convert("RGB").resize((S, S), Image.LANCZOS), (x, y))
            my, mp, err = meas(n)
            t = f"misurata: yaw {my:+.1f}  pitch {mp:+.1f}" + ("" if err is None else f"   scarto {err:.1f}°")
            draw.text((x + 10, y + S + 8), t, fill=(255, 230, 0) if err is None or err <= 3 else (255, 80, 80), font=f22)
        except Exception as e:
            draw.text((x + 10, y + S // 2), f"manca: {e}"[:40], fill=(255, 80, 80), font=f22)
W.save(os.path.join(F, NAME), quality=92)
if len(sys.argv) > 3:
    print("tavola", W.size); sys.exit()
print("tavola", W.size)
gdef, gph = np.load(F + r"\def\giro.npy"), np.load(F + r"\ph\giro.npy")
mdef, mph = json.load(open(F + r"\def\giro.json"))["misure"], json.load(open(F + r"\ph\giro.json"))["misure"]
wr = imageio.get_writer(F + r"\giro-equo.mp4", fps=30, codec="libx264", quality=8, macro_block_size=8)
for k in range(min(len(gdef), len(gph))):
    tiles = []
    for fr, m, name in ((gdef[k], mdef[k], "predefinito"), (gph[k], mph[k], "PanoHead 7 viste")):
        im = Image.fromarray(fr).convert("RGB"); pen = ImageDraw.Draw(im)
        pen.text((14, 12), name, fill=(255, 255, 255), font=f26, stroke_width=3, stroke_fill=(0, 0, 0))
        if m[3] == "dlib":
            t, col = f"yaw misurato {m[1]:+.1f} (obiettivo {m[0]:+.0f})", (255, 230, 0)
        else:
            t, col = f"oltre la portata dello stimatore (obiettivo {m[0]:+.0f})", (255, 90, 90)
        pen.text((14, 474), t, fill=col, font=f22, stroke_width=3, stroke_fill=(0, 0, 0))
        tiles.append(np.array(im))
    wr.append_data(np.hstack(tiles))
wr.close(); print("giro", k + 1)
