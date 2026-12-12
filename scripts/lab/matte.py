"""Alpha del soggetto (BiRefNet via HF Space) + primo piano decontaminato dal fondo (pymatting).

Da profile-rim/lightwrap/birefnet.py + prep.py e fondo-v841/birefnet.py.
"""
import numpy as np
from PIL import Image

from .common import load_alpha, load_rgb, save_rgb

SPACE = "ZhengPeng7/BiRefNet_demo"


def birefnet_alpha(image_path, weights="BiRefNet_HR-matting", res="2048x2048"):
    """Chiama lo Space gratuito; torna l'alpha 0..1. Rete necessaria."""
    try:
        from gradio_client import Client, handle_file
    except ImportError as e:  # pragma: no cover
        raise SystemExit("serve gradio_client: pip install gradio_client") from e
    except TypeError as e:  # typer < 0.12 rompe l'import di gradio_client (Option() senza default)
        raise SystemExit("gradio_client non si importa: pip install -U 'typer>=0.12'") from e
    c = Client(SPACE, verbose=False)
    gallery, _zip = c.predict([handle_file(image_path)], res, weights, api_name="/batch")
    return load_alpha(_gallery_path(gallery[0]))


def _gallery_path(item):
    """Il formato della galleria cambia fra versioni di gradio: dict, (path, caption) o path."""
    if isinstance(item, dict):
        img = item.get("image", item)
        return img["path"] if isinstance(img, dict) else img
    if isinstance(item, (list, tuple)):
        return _gallery_path(item[0])
    return item


def decontaminate(img, alpha):
    """Primo piano senza il colore del fondo (Germer et al. 2020); dove alpha ~1 resta l'originale."""
    try:
        from pymatting import estimate_foreground_ml
    except ImportError as e:
        raise SystemExit("serve pymatting: pip install pymatting") from e
    F = estimate_foreground_ml(img / 255.0, alpha) * 255
    F[alpha >= 0.995] = img[alpha >= 0.995]
    return F


def add_parser(sub):
    p = sub.add_parser("matte", help="alpha BiRefNet + primo piano decontaminato",
                       description="Calcola l'alpha del soggetto (o usa --alpha) e il primo piano decontaminato.")
    p.add_argument("image")
    p.add_argument("--alpha", help="alpha gia' pronta (salta BiRefNet)")
    p.add_argument("--weights", default="BiRefNet_HR-matting", help="pesi BiRefNet dello Space")
    p.add_argument("--res", default="2048x2048", help="risoluzione dello Space")
    p.add_argument("--alpha-out", help="PNG alpha in uscita")
    p.add_argument("--fg-out", help="PNG del primo piano decontaminato")
    p.set_defaults(func=run)


def run(a):
    alpha = load_alpha(a.alpha) if a.alpha else birefnet_alpha(a.image, a.weights, a.res)
    if a.alpha_out:
        Image.fromarray(np.round(alpha * 255).astype(np.uint8)).save(a.alpha_out)
    if a.fg_out:
        save_rgb(decontaminate(load_rgb(a.image), alpha), a.fg_out)
    print(f"alpha media {alpha.mean():.4f}")
    return 0
