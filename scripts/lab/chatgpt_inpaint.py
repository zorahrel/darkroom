"""Rifà una zona con il pennello «Cancella» di ChatGPT web (gratis), col NOSTRO prompt, e la ricompone.

PERCHE'. Nel visualizzatore di ChatGPT (dicembre 2026) l'unico strumento a maschera e' «Cancella»: manda
l'operazione `inpainting` (original_file_id + mask_file_id) col testo fisso «Rimuovi l'area selezionata da
questa immagine». Si intercetta la richiesta (CDP Fetch.requestPaused) e si sostituisce solo quel testo.
ChatGPT pero' ridisegna TUTTA l'immagine (la maschera e' una guida): l'uscita grezza non si usa mai da sola,
si ricompone sempre con `compose`: fuori dalla zona i pixel della base, identici.

Flusso: Chrome for Testing headless suo (profilo e porta propri, mai quelli del worker), carica la base,
«rispondi solo ok», apre la foto nel visualizzatore, Cancella, dipinge la zona a passate di pennello
calibrate (nessun tocco fuori zona: si verifica sul canvas), invia col prompt, scarica, chiude il browser."""
import argparse
import asyncio
import base64
import io
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import binary_erosion, distance_transform_edt, gaussian_filter

from .common import load_rgb, save_rgb

FIXED = "Rimuovi l'area selezionata da questa immagine"
# passate del pennello: (valore dello slider 5..130, distanza massima dal bordo della zona in px, passo del
# trascinamento in px di schermo). Prima il grosso, poi i bordi col pennello piccolo.
PASSES = ((70, 1e9, 10), (30, 140, 8), (5, 55, 4))
BRUSHES = {v: (dmax, step) for v, dmax, step in PASSES}


def passes_for(values):
    """Passate per i pennelli scelti (zone strette: niente pennello grosso); il primo copre tutto."""
    bad = [v for v in values if v not in BRUSHES]
    if bad:
        raise ValueError(f"pennelli ammessi {sorted(BRUSHES)}, non {bad}")
    return tuple((v, 1e9 if i == 0 else BRUSHES[v][0], BRUSHES[v][1]) for i, v in enumerate(values))
SAFETY = 3  # px fra il bordo del pennello e il bordo della zona


def region_inner_distance(region):
    """Distanza dal bordo della zona, dentro la zona; il bordo dell'immagine non e' un bordo."""
    return distance_transform_edt(np.pad(region, 1, constant_values=True))[1:-1, 1:-1] * region


def plan_strokes(region, radius, dmax=1e9):
    """Tratti orizzontali (x0, y, x1) i cui dischi di raggio `radius` stanno tutti dentro la zona."""
    d = region_inner_distance(region)
    centers = (d >= radius + SAFETY) & (d <= dmax)
    out = []
    for y in np.arange(region.shape[0] - 1, 0, -max(3.0, 0.7 * radius)).astype(int):
        xs = np.flatnonzero(centers[y])
        if not len(xs):
            continue
        cuts = np.flatnonzero(np.diff(xs) > 1)
        for a, b in zip(np.r_[0, cuts + 1], np.r_[cuts, len(xs) - 1]):
            out.append((int(xs[a]), int(y), int(xs[b])))
    return out


def sky_mask(img, min_lum=160.0):
    # il bagliore blu sulle spalle passa un test solo sul blu: serve anche la luminanza
    return (img[..., 2] > 110) & (img[..., 2] - img[..., 0] > 50) & (img @ [.299, .587, .114] > min_lum)


def _lo_masked(img, m, s=4):
    # passa-basso solo sui pixel della maschera: vicino a un bordo il soggetto scuro non entra nel cielo
    w = gaussian_filter(m.astype(float), s)[..., None]
    return gaussian_filter(img * m[..., None], (s, s, 0)) / np.maximum(w, 1e-6)


def face_shift(base, raw, box):
    """Spostamento intero (dy, dx) dell'uscita rispetto alla base, per correlazione di fase su `box`."""
    x0, y0, x1, y1 = box
    a, b = base[y0:y1, x0:x1].mean(2), raw[y0:y1, x0:x1].mean(2)
    f = np.fft.fft2(a) * np.conj(np.fft.fft2(b))
    r = np.abs(np.fft.ifft2(f / (np.abs(f) + 1e-9)))
    iy, ix = np.unravel_index(r.argmax(), r.shape)
    return (int(iy if iy < r.shape[0] // 2 else iy - r.shape[0]), int(ix if ix < r.shape[1] // 2 else ix - r.shape[1]))


def compose(raw, base, region, feather=12, min_sky_lum=160.0):
    """Uscita dentro la zona, base fuori (identica). Nel cielo dentro la zona: livello dell'uscita + grana del
    cielo della base. Prendere i pixel della base dove era cielo stampa il vecchio contorno nel cielo."""
    raw, base = raw.astype(float), base.astype(float)
    sb, sr = sky_mask(base, min_sky_lum), sky_mask(raw, min_sky_lum)
    ok = binary_erosion(sb, iterations=14)  # grana solo lontano dai bordi della base
    grain = np.where(ok[..., None], base - _lo_masked(base, binary_erosion(sb, iterations=4)), np.nan)
    for d in range(64, base.shape[0], 64):  # dove la base non era cielo: grana presa piu' in alto, stessa colonna
        hole = np.isnan(grain[..., 0])
        if not hole.any():
            break
        sh = np.full_like(grain, np.nan)
        sh[d:] = grain[:-d]
        grain = np.where(hole[..., None] & ~np.isnan(sh[..., :1]), sh, grain)
    grain = np.nan_to_num(grain)
    w = gaussian_filter(binary_erosion(sr, iterations=2).astype(float), 1.0)[..., None]
    new = raw * (1 - w) + (_lo_masked(raw, binary_erosion(sr, iterations=1)) + grain) * w
    alpha = np.clip(region_inner_distance(region) / feather, 0, 1)[..., None]
    out = np.where(region[..., None], base * (1 - alpha) + new * alpha, base)
    o = np.clip(np.rint(out), 0, 255).astype(np.uint8)
    diff = np.abs(o.astype(int) - np.clip(np.rint(base), 0, 255).astype(int)).max(2) > 0
    return o, {"changed_px_outside": int((diff & ~region).sum()), "changed_px_inside": int((diff & region).sum())}


class Tab:
    """Connessione CDP alla scheda: risposte per id, eventi in coda (serve Fetch.requestPaused)."""

    def __init__(self, ws):
        self.ws, self.n, self.wait, self.events = ws, 0, {}, asyncio.Queue()
        self.reader = asyncio.create_task(self._read())

    async def _read(self):
        async for m in self.ws:
            m = json.loads(m)
            if "id" in m and m["id"] in self.wait:
                self.wait.pop(m["id"]).set_result(m)
            elif "method" in m:
                await self.events.put(m)

    async def call(self, method, params=None, timeout=60):
        self.n += 1
        fut = asyncio.get_running_loop().create_future()
        self.wait[self.n] = fut
        await self.ws.send(json.dumps({"id": self.n, "method": method, "params": params or {}}))
        r = await asyncio.wait_for(fut, timeout)
        if "error" in r:
            raise RuntimeError(f"{method}: {r['error']}")
        return r["result"]

    async def js(self, expr, timeout=60):
        r = await self.call("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": True}, timeout)
        if "exceptionDetails" in r:
            raise RuntimeError(f"js: {r['exceptionDetails'].get('exception', {}).get('description', '')[:160]}")
        return r["result"].get("value")

    async def mouse(self, typ, x, y, buttons=0):
        p = {"type": typ, "x": x, "y": y}
        if typ != "mouseMoved" or buttons:
            p.update(button="left", buttons=buttons, clickCount=1)
        await self.call("Input.dispatchMouseEvent", p)

    async def click(self, x, y):
        await self.mouse("mouseMoved", x, y)
        await self.mouse("mousePressed", x, y, 1)
        await self.mouse("mouseReleased", x, y, 0)

    async def key(self, key, code, vk):
        for t in ("keyDown", "keyUp"):
            await self.call("Input.dispatchKeyEvent", {"type": t, "key": key, "code": code, "windowsVirtualKeyCode": vk})

    async def center(self, expr, wait_s=30):
        """Centro (x, y) dell'elemento restituito da `expr`, aspettando che compaia."""
        end, err = time.time() + wait_s, None
        while time.time() < end:
            try:  # durante la navigazione a /c/... la valutazione puo' fallire: si riprova
                c = await self.js(f"(()=>{{const e=({expr});if(!e)return null;const r=e.getBoundingClientRect();"
                                  "return r.width?[r.x+r.width/2,r.y+r.height/2]:null})()")
            except RuntimeError as e:
                c, err = None, e
            if c:
                return c
            await asyncio.sleep(1)
        raise RuntimeError(f"elemento non trovato: {expr[-120:]} (ultimo errore: {err})")


BTN = "[...document.querySelectorAll('button')].find(b=>(b.innerText||b.getAttribute('aria-label')||'').trim()==={!r})"
GEN = "[...document.querySelectorAll('img')].filter(i=>/generata|generated/i.test(i.alt))"


async def _canvas_alpha(tab):
    u = await tab.js("document.querySelector('canvas').toDataURL('image/png')")
    return np.array(Image.open(io.BytesIO(base64.b64decode(u.split(",")[1]))).convert("RGBA"))[..., 3] > 0


async def _slider(tab, value):
    await tab.js("document.querySelector('[role=slider]').focus()")
    await tab.key("Home", "Home", 36)
    for _ in range(value - 5):
        await tab.key("ArrowUp", "ArrowUp", 38)
    got = await tab.js("document.querySelector('[role=slider]').getAttribute('aria-valuenow')")
    if str(got) != str(value):
        raise RuntimeError(f"slider del pennello a {got}, atteso {value}")


async def _paint(tab, region, log, passes=PASSES):
    rect = await tab.js("(()=>{const c=document.querySelector('canvas');const r=c.getBoundingClientRect();"
                        "return [r.x,r.y,r.width,c.width,c.height]})()")
    x0, y0, wd, cw, ch = rect
    if (ch, cw) != region.shape:
        raise RuntimeError(f"canvas {cw}x{ch} diverso dalla zona {region.shape[1]}x{region.shape[0]}")
    k = wd / cw
    sc = lambda x, y: (x0 + (x + .5) * k, y0 + (y + .5) * k)
    d = region_inner_distance(region)
    radii, used = {}, []
    for value, _, _ in passes:
        # raggio vero di ogni pennello, su canvas ancora pulito: un tocco in un punto interno lontano dai
        # precedenti, misurato come pixel nuovi del canvas
        await _slider(tab, value)
        far = d.copy()
        yy, xx = np.mgrid[:d.shape[0], :d.shape[1]]
        for py, px, pv in used:
            # il segno di un pennello grande gia' provato copre anche il raggio SUO: un tratto piccolo li' sopra
            # non aggiunge pixel e sembra un pennello che non lascia segno
            far[(yy - py) ** 2 + (xx - px) ** 2 < ((1.4 * pv + 40) + (1.4 * value + 40) + 10) ** 2] = 0
        e = int(value * 1.5 + 40)  # il tratto di prova deve stare tutto sul canvas: niente punti sul bordo
        far[:e], far[-e:], far[:, :e], far[:, -e:] = 0, 0, 0, 0
        cy, cx = np.unravel_index(far.argmax(), far.shape)
        if d[cy, cx] < value * 1.4 + 26 + SAFETY:  # tratto di prova lungo 40 px, raggio ~1,3 x valore
            raise RuntimeError("zona troppo stretta per calibrare il pennello")
        used.append((cy, cx, value))
        # un tratto corto, non un clic: il clic lascia un punto piu' piccolo del tratto (21/12, raggio 45 contro 91)
        before = await _canvas_alpha(tab)
        ax, ay = sc(cx - 20, cy)
        bx, _ = sc(cx + 20, cy)
        await tab.mouse("mouseMoved", ax, ay)
        await tab.mouse("mousePressed", ax, ay, 1)
        for i in range(1, 5):
            await tab.mouse("mouseMoved", ax + (bx - ax) * i / 4, ay, 1)
        await tab.mouse("mouseReleased", bx, ay, 0)
        await asyncio.sleep(1)  # il canvas si aggiorna dopo: letto subito da' un segno parziale o nullo
        dot = (await _canvas_alpha(tab)) & ~before
        if not dot.any():
            raise RuntimeError(f"il pennello {value} non lascia segno sul canvas")
        ys = np.flatnonzero(dot.any(1))
        radii[value] = (ys.max() - ys.min() + 1) / 2 + 1
    for value, dmax, step in passes:
        await _slider(tab, value)
        r = radii[value]
        strokes = plan_strokes(region, r, dmax)
        for sx, sy, ex in strokes:
            ax, ay = sc(sx, sy)
            bx, _ = sc(ex, sy)
            await tab.mouse("mouseMoved", ax, ay)
            await tab.mouse("mousePressed", ax, ay, 1)
            n = max(2, int((bx - ax) / step))
            for i in range(1, n + 1):
                await tab.mouse("mouseMoved", ax + (bx - ax) * i / n, ay, 1)
            await tab.mouse("mouseReleased", bx, ay, 0)
        await asyncio.sleep(1)
        m = await _canvas_alpha(tab)
        spill = int((m & ~region).sum())
        log({"brush": value, "radius_px": round(r, 1), "strokes": len(strokes),
             "covered": round(float((m & region).sum() / region.sum()), 4), "spill_px": spill})
        if spill:
            raise RuntimeError(f"il pennello e' uscito dalla zona di {spill} px: non si invia")
    return m


async def _session(base_path, region, prompt, out_raw, log, timeout_s, passes=PASSES, refs=()):
    import websockets
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import cft_browser as cb

    async with cb.open_cft():
        async with websockets.connect(cb._page_ws(), max_size=300 << 20) as ws:
            tab = Tab(ws)
            try:
                await tab.call("Emulation.setDeviceMetricsOverride", {"width": 1500, "height": 1000, "deviceScaleFactor": 1, "mobile": False})
                await tab.call("DOM.enable")
                node = await tab.call("Runtime.evaluate", {"expression": "[...document.querySelectorAll('input[type=file]')].pop()"})
                desc = await tab.call("DOM.describeNode", {"objectId": node["result"]["objectId"]})
                await tab.call("DOM.setFileInputFiles", {"files": [str(Path(f).resolve()) for f in (base_path, *refs)], "backendNodeId": desc["node"]["backendNodeId"]})
                await asyncio.sleep(6 + 4 * len(refs))
                await tab.js(f"document.querySelector({cb.COMPOSER!r}).focus()")
                hello = "Questa è una foto mia. Non generare immagini: rispondi solo «ok»."
                if refs:
                    # i riferimenti viaggiano nello stesso messaggio: il visualizzatore poi si apre sulla base
                    hello = (f"La prima immagine ({Path(base_path).name}) è una foto mia. Le altre sono foto vere della stessa "
                             f"persona, solo riferimento: {', '.join(Path(r).name for r in refs)}. "
                             "Non generare immagini: rispondi solo «ok».")
                await tab.call("Input.insertText", {"text": hello})
                await asyncio.sleep(1)
                try:
                    await tab.click(*await tab.center("document.querySelector('[data-testid=send-button]')", 15))
                except RuntimeError:
                    await tab.key("Enter", "Enter", 13)
                # la risposta «ok» e' arrivata (la miniatura nel composer, prima, ha lo stesso alt della foto nel messaggio)
                await tab.center("[...document.querySelectorAll('p')].find(p=>p.innerText.trim().toLowerCase().replace(/[.!«»]/g,'')==='ok')", 90)
                log({"step": "risposta arrivata"})
                await asyncio.sleep(4)
                # la foto caricata nel messaggio: si apre nel visualizzatore
                name = Path(base_path).stem
                # il primo clic puo' solo chiudere l'avviso «File aggiunto solo alla chat»: si riprova
                for attempt in range(3):
                    await tab.click(*await tab.center(f"[...document.querySelectorAll('img')].find(i=>i.alt.startsWith({name!r}))", 60))
                    try:
                        cancel = await tab.center(BTN.format("Cancella"), 8)
                        break
                    except RuntimeError:
                        if attempt == 2:
                            raise
                log({"step": "visualizzatore"})
                await tab.click(*cancel)
                await asyncio.sleep(2)
                await _paint(tab, region, log, passes)
                n0 = await tab.js(f"{GEN}.length")
                await tab.call("Fetch.enable", {"patterns": [{"urlPattern": "*backend-api/f/conversation", "requestStage": "Request"}]})
                await tab.click(*await tab.center(BTN.format("Invia")))
                while True:
                    ev = await asyncio.wait_for(tab.events.get(), 60)
                    if ev["method"] != "Fetch.requestPaused":
                        continue
                    p = ev["params"]
                    data = json.loads(p["request"].get("postData", ""))
                    parts = data["messages"][0]["content"]["parts"]
                    op = data["messages"][0]["metadata"].get("dalle", {}).get("from_client", {}).get("operation") or {}
                    if op.get("type") != "inpainting" or FIXED not in parts:
                        await tab.call("Fetch.continueRequest", {"requestId": p["requestId"]})
                        raise RuntimeError("la richiesta non e' un inpainting col testo fisso: lasciata com'era, niente prompt")
                    parts[parts.index(FIXED)] = prompt
                    body = json.dumps(data, ensure_ascii=False).encode()
                    await tab.call("Fetch.continueRequest", {"requestId": p["requestId"], "postData": base64.b64encode(body).decode()})
                    log({"sent": "inpainting", "mask_file_id": op.get("mask_file_id")})
                    break
                await tab.call("Fetch.disable")
                end, last, stable = time.time() + timeout_s, None, 0
                while time.time() < end:
                    c = await tab.js(f"(()=>{{const a={GEN};return [a.length,a.length?a[a.length-1].src:null,a.length?a[a.length-1].naturalWidth:0]}})()")
                    if c[0] > n0 and c[2] > 0:
                        stable = stable + 1 if c[1] == last else 0
                        last = c[1]
                        if stable >= 3:
                            break
                    await asyncio.sleep(3)
                else:
                    raise RuntimeError(f"nessuna immagine da ChatGPT in {timeout_s:.0f} s")
                b64 = await tab.js(f"(async()=>{{const i={GEN}.pop();const u=new Uint8Array(await (await fetch(i.src)).arrayBuffer());"
                                   "let s='';for(let k=0;k<u.length;k+=32768)s+=String.fromCharCode.apply(null,u.subarray(k,k+32768));return btoa(s)})()", 120)
                Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGB").save(out_raw)
            except Exception:
                # la schermata del momento del guasto, accanto all'uscita: dice cosa ha mostrato ChatGPT
                shot = await tab.call("Page.captureScreenshot", {"format": "png"})
                Path(out_raw).with_suffix(".fail.png").write_bytes(base64.b64decode(shot["data"]))
                raise
            tab.reader.cancel()


def add_parser(sub):
    p = sub.add_parser("chatgpt-inpaint", help="rifà una zona col pennello Cancella di ChatGPT web e la ricompone",
                       description=__doc__.split("\n\n")[0])
    p.add_argument("base", help="immagine di partenza")
    p.add_argument("--region", required=True, help="maschera PNG della zona da rifare (bianco = rifare)")
    p.add_argument("--prompt-file", help="testo di MODIFICA della zona")
    p.add_argument("--raw", required=True, help="uscita grezza di ChatGPT (gia' esistente con --compose-only)")
    p.add_argument("--out", required=True, help="ricomposta: base fuori zona, uscita dentro")
    p.add_argument("--compose-only", action="store_true", help="non apre ChatGPT, ricompone --raw")
    p.add_argument("--feather", type=float, default=12, help="sfumatura verso l'interno della zona, px")
    p.add_argument("--face-box", default="380,300,880,800", help="riquadro per misurare lo spostamento")
    p.add_argument("--timeout", type=float, default=300)
    p.add_argument("--brushes", default="70,30,5", help="pennelli in ordine (70,30,5); zone strette: 30,5")
    p.add_argument("--ref", action="append", default=[], help="foto VERA di riferimento, caricata con la base (ripetibile; mai una versione generata)")
    p.set_defaults(func=run)


def run(a):
    os.environ.setdefault("DARKROOM_CFT_PROFILE", str(Path.home() / ".cache/darkroom/cft-profile-select"))
    os.environ.setdefault("DARKROOM_CFT_PORT", "19226")
    base = load_rgb(a.base)
    region = np.array(Image.open(a.region).convert("L")) > 127
    log = lambda d: print(json.dumps(d, ensure_ascii=False), flush=True)
    if not a.compose_only:
        asyncio.run(_session(a.base, region, Path(a.prompt_file).read_text().strip(), a.raw, log, a.timeout,
                             passes_for([int(v) for v in a.brushes.split(",")]), a.ref))
    raw = load_rgb(a.raw)
    if raw.shape != base.shape:
        raw = np.asarray(Image.fromarray(raw.astype(np.uint8)).resize(base.shape[1::-1], Image.LANCZOS)).astype(float)
    dy, dx = face_shift(base, raw, tuple(map(int, a.face_box.split(","))))
    if dy or dx:
        raw = np.roll(raw, (dy, dx), axis=(0, 1))
    out, rep = compose(raw, base, region, a.feather)
    save_rgb(out, a.out)
    log({"shift": [dy, dx], **rep})
    return 0 if rep["changed_px_outside"] == 0 else 1
