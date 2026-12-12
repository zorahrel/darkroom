"""edit-region: rifà una zona di una foto con Qwen-Image-Edit-2509 su ComfyUI (PC di casa, 3090).

Ritaglia la zona (box), la porta a ~1 MP, la manda a ComfyUI con le reference opzionali, riporta il
render alla misura del ritaglio e lo incolla con la maschera sfumata (o tutto il box se non c'è maschera).
Le foto non escono dalla rete di casa.
"""
import io
import json
import random
import time
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

DEFAULT_HOST = "http://100.92.197.74:8188"
UNET = "qwen-edit\\qwen_image_edit_2509_fp8_e4m3fn.safetensors"
CLIP = "qwen-edit\\qwen_2.5_vl_7b_fp8_scaled.safetensors"
VAE = "qwen-edit\\qwen_image_vae.safetensors"
LIGHTNING = {
    4: "qwen-edit\\Qwen-Image-Edit-2509-Lightning-4steps-V1.0-bf16.safetensors",
    8: "qwen-edit\\Qwen-Image-Edit-2509-Lightning-8steps-V1.0-bf16.safetensors",
}


def work_size(w, h, megapixels=1.0, mult=16):
    """Misura di lavoro: stesso rapporto del ritaglio, ~megapixels, multipla di 16."""
    s = (megapixels * 1e6 / (w * h)) ** 0.5
    return max(mult, round(w * s / mult) * mult), max(mult, round(h * s / mult) * mult)


def build_workflow(names, prompt, negative, seed, steps, denoise, cfg, shift, lightning, has_mask):
    """Grafo ComfyUI in formato API. names: {'image': ..., 'refs': [...], 'mask': ...} già caricati."""
    g = {
        "unet": {"class_type": "UNETLoader", "inputs": {"unet_name": UNET, "weight_dtype": "default"}},
        "clip": {"class_type": "CLIPLoader", "inputs": {"clip_name": CLIP, "type": "qwen_image"}},
        "vae": {"class_type": "VAELoader", "inputs": {"vae_name": VAE}},
        "img1": {"class_type": "LoadImage", "inputs": {"image": names["image"]}},
    }
    model = ["unet", 0]
    if lightning:
        g["lora"] = {"class_type": "LoraLoaderModelOnly",
                     "inputs": {"model": model, "lora_name": LIGHTNING[lightning], "strength_model": 1.0}}
        model = ["lora", 0]
    g["shift"] = {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": model, "shift": shift}}
    g["norm"] = {"class_type": "CFGNorm", "inputs": {"model": ["shift", 0], "strength": 1.0}}
    imgs = {"image1": ["img1", 0]}
    for i, ref in enumerate(names.get("refs", [])[:2], start=2):
        g[f"img{i}"] = {"class_type": "LoadImage", "inputs": {"image": ref}}
        imgs[f"image{i}"] = [f"img{i}", 0]
    g["pos"] = {"class_type": "TextEncodeQwenImageEditPlus",
                "inputs": {"clip": ["clip", 0], "vae": ["vae", 0], "prompt": prompt, **imgs}}
    g["neg"] = {"class_type": "TextEncodeQwenImageEditPlus",
                "inputs": {"clip": ["clip", 0], "vae": ["vae", 0], "prompt": negative, **imgs}}
    g["enc"] = {"class_type": "VAEEncode", "inputs": {"pixels": ["img1", 0], "vae": ["vae", 0]}}
    latent = ["enc", 0]
    if has_mask:
        g["mimg"] = {"class_type": "LoadImage", "inputs": {"image": names["mask"]}}
        g["mask"] = {"class_type": "ImageToMask", "inputs": {"image": ["mimg", 0], "channel": "red"}}
        g["noisemask"] = {"class_type": "SetLatentNoiseMask", "inputs": {"samples": latent, "mask": ["mask", 0]}}
        latent = ["noisemask", 0]
    g["ks"] = {"class_type": "KSampler", "inputs": {
        "model": ["norm", 0], "positive": ["pos", 0], "negative": ["neg", 0], "latent_image": latent,
        "seed": seed, "steps": steps, "cfg": cfg, "sampler_name": "euler", "scheduler": "simple",
        "denoise": denoise}}
    g["dec"] = {"class_type": "VAEDecode", "inputs": {"samples": ["ks", 0], "vae": ["vae", 0]}}
    g["save"] = {"class_type": "SaveImage", "inputs": {"images": ["dec", 0], "filename_prefix": "lab_edit_region"}}
    return g


def _upload(host, img, name):
    buf = io.BytesIO()
    img.save(buf, "PNG")
    b = "----lab" + uuid.uuid4().hex
    body = (f"--{b}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"{name}\"\r\n"
            f"Content-Type: image/png\r\n\r\n").encode() + buf.getvalue() + \
        f"\r\n--{b}\r\nContent-Disposition: form-data; name=\"overwrite\"\r\n\r\ntrue\r\n--{b}--\r\n".encode()
    req = urllib.request.Request(f"{host}/upload/image", data=body,
                                 headers={"Content-Type": f"multipart/form-data; boundary={b}"})
    return json.loads(urllib.request.urlopen(req, timeout=60).read())["name"]


def _run(host, graph, timeout=900):
    data = json.dumps({"prompt": graph, "client_id": "lab"}).encode()
    pid = json.loads(urllib.request.urlopen(
        urllib.request.Request(f"{host}/prompt", data=data, headers={"Content-Type": "application/json"}),
        timeout=60).read())["prompt_id"]
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            h = json.loads(urllib.request.urlopen(f"{host}/history/{pid}", timeout=30).read())
        except OSError:  # PC sotto carico: la history a volte non risponde, si riprova
            time.sleep(5)
            continue
        if pid in h:
            st = h[pid].get("status", {})
            if st.get("status_str") == "error":
                raise RuntimeError(json.dumps(st)[:2000])
            for out in h[pid]["outputs"].values():
                for im in out.get("images", []):
                    q = urllib.parse.urlencode(im)
                    return Image.open(io.BytesIO(urllib.request.urlopen(f"{host}/view?{q}", timeout=60).read()))
        time.sleep(2)
    raise TimeoutError(pid)


def feather_mask(mask, feather):
    """Maschera 0..1 sfumata verso l'interno: 1 pieno dentro, rampa di `feather` px sul bordo."""
    m = Image.fromarray((mask > 0.5).astype(np.uint8) * 255)
    if feather > 0:
        m = m.filter(ImageFilter.MinFilter(2 * (feather // 2) + 1)).filter(ImageFilter.GaussianBlur(feather / 2))
    return np.asarray(m, dtype=np.float32) / 255


def paste(base, render, box, mask=None, feather=8):
    """Incolla il render (già della misura del box) su base; con maschera a piena risoluzione la sfuma."""
    x0, y0, x1, y1 = box
    out = np.asarray(base.convert("RGB"), dtype=np.float32).copy()
    r = np.asarray(render.convert("RGB"), dtype=np.float32)
    if mask is None:
        a = np.ones((y1 - y0, x1 - x0), np.float32)
    else:
        a = feather_mask(mask, feather)[y0:y1, x0:x1]
    out[y0:y1, x0:x1] = out[y0:y1, x0:x1] * (1 - a[..., None]) + r * a[..., None]
    return Image.fromarray(np.clip(out + 0.5, 0, 255).astype(np.uint8))


def edit_region(image, box, prompt, refs=(), mask=None, negative="", seed=None, steps=8, denoise=1.0,
                cfg=1.0, shift=3.0, lightning=8, megapixels=1.0, feather=8, host=DEFAULT_HOST, raw_out=None):
    base = Image.open(image).convert("RGB")
    x0, y0, x1, y1 = box
    crop = base.crop(box)
    ws = work_size(x1 - x0, y1 - y0, megapixels)
    seed = random.randint(0, 2**31) if seed is None else seed
    tag = uuid.uuid4().hex[:8]
    names = {"image": _upload(host, crop.resize(ws, Image.LANCZOS), f"lab_{tag}_img.png")}
    names["refs"] = []
    for i, ref in enumerate(refs):
        rimg = Image.open(ref).convert("RGB")
        if rimg.size == base.size:
            rimg = rimg.crop(box)  # stessa foto: stesso ritaglio, così il modello confronta la stessa zona
        names["refs"].append(_upload(host, rimg.resize(ws, Image.LANCZOS), f"lab_{tag}_ref{i}.png"))
    m = None
    if mask is not None:
        m = np.asarray(Image.open(mask).convert("L"), dtype=np.float32) / 255
        mw = Image.fromarray((m[y0:y1, x0:x1] * 255).astype(np.uint8)).resize(ws, Image.BILINEAR)
        names["mask"] = _upload(host, mw.convert("RGB"), f"lab_{tag}_mask.png")
    graph = build_workflow(names, prompt, negative, seed, steps, denoise, cfg, shift, lightning, m is not None)
    render = _run(host, graph).convert("RGB").resize((x1 - x0, y1 - y0), Image.LANCZOS)
    if raw_out:
        render.save(raw_out)
    return paste(base, render, box, m, feather), seed


def _cmd(a):
    box = tuple(int(v) for v in a.box.split(","))
    out, seed = edit_region(a.image, box, a.prompt, a.ref or [], a.mask, a.negative, a.seed, a.steps,
                            a.denoise, a.cfg, a.shift, a.lightning or None, a.megapixels, a.feather,
                            a.host, a.raw_out)
    out.save(a.out)
    print(json.dumps({"out": a.out, "seed": seed, "box": box}))
    return 0


def add_parser(sub):
    p = sub.add_parser("edit-region", help="rifà una zona con Qwen-Image-Edit su ComfyUI (PC di casa)")
    p.add_argument("image")
    p.add_argument("--box", required=True, help="x0,y0,x1,y1 del ritaglio mandato al modello")
    p.add_argument("--prompt", required=True)
    p.add_argument("--ref", action="append", help="reference (max 2): image2, image3. Se ha la misura della foto si ritaglia uguale")
    p.add_argument("--mask", help="maschera a piena risoluzione (bianco = si rifà); senza, si incolla tutto il box")
    p.add_argument("--negative", default="")
    p.add_argument("--seed", type=int)
    p.add_argument("--steps", type=int, default=8)
    p.add_argument("--denoise", type=float, default=1.0, help="forza: 1 = rifà, <1 = parte dalla foto")
    p.add_argument("--cfg", type=float, default=1.0)
    p.add_argument("--shift", type=float, default=3.0)
    p.add_argument("--lightning", type=int, default=8, choices=[0, 4, 8], help="LoRA Lightning (0 = senza, alza steps a ~30 e cfg a ~4)")
    p.add_argument("--megapixels", type=float, default=1.0)
    p.add_argument("--feather", type=int, default=8, help="sfumatura della maschera, px verso l'interno")
    p.add_argument("--host", default=DEFAULT_HOST)
    p.add_argument("--raw-out", help="salva anche il render grezzo del box")
    p.add_argument("--out", required=True)
    p.set_defaults(func=_cmd)
