"""Pixel3DMM (Giebenhain et al. 2025) per l'aggancio FLAME di head3d: la rete predice per ogni pixel la coordinata UV
di FLAME; per ogni vertice valido si prende il pixel con l'UV piu' vicina (come compute_corresp di Pixel3DMM) e si
ottiene un punto 2D per vertice e per vista, migliaia invece dei 105 punti MediaPipe.
Gira sul PC nel venv di LAM (serve pytorch3d per knn_points): python head3d_p3dmm.py crops.json out.npz [P3DMM_DIR]
crops.json: [{"path": ..., "box": [x0, y0, lato]}]. out.npz: per vista i vertici, il pixel nel fotogramma intero e lo scarto UV."""
import json
import os
import sys

import numpy as np

DELTA_UV = 5e-5  # soglia di Pixel3DMM sullo scarto UV al quadrato (configs/tracking.yaml, eq. 7 del paper)


def crop_box(lm_px, scale=1.6, up=0.12):
    """Quadrato attorno ai punti del viso: lato `scale` volte il lato del riquadro dei punti, alzato di `up` lati
    (fronte e capelli dentro, come i ritagli centrati sulla testa su cui e' addestrato Pixel3DMM)."""
    p = np.asarray(lm_px, np.float64)
    lo, hi = p.min(0), p.max(0)
    side = scale * float((hi - lo).max())
    c = (lo + hi) / 2 - [0, up * side]
    return [float(c[0] - side / 2), float(c[1] - side / 2), side]


def main(crops_json, out, p3_dir=r"C:\Users\zorah\lam\pixel3dmm-main"):
    os.environ.setdefault("TORCHDYNAMO_DISABLE", "1")  # torch.compile su Windows non ha triton
    import torch
    from PIL import Image
    from pytorch3d.ops import knn_points
    os.environ.setdefault("PIXEL3DMM_CODE_BASE", p3_dir)
    os.environ.setdefault("PIXEL3DMM_PREPROCESSED_DATA", os.path.dirname(os.path.abspath(out)))
    os.environ.setdefault("PIXEL3DMM_TRACKING_OUTPUT", os.path.dirname(os.path.abspath(out)))
    sys.path.insert(0, os.path.join(p3_dir, "src"))
    from pixel3dmm.lightning.p3dmm_system import system
    valid = np.load(os.path.join(p3_dir, "assets", "uv_valid_verty_noEyes_noEyeRegion_debug_wEars.npy"))
    can_uv = torch.from_numpy(np.load(os.path.join(p3_dir, "assets", "flame_uv_coords.npy"))[valid]).float().cuda()[None]
    model = system.load_from_checkpoint(os.path.join(p3_dir, "pretrained_weights", "uv.ckpt"), strict=False).cuda().eval()
    res = {"valid": valid}
    for k, c in enumerate(json.load(open(crops_json))):
        x0, y0, side = c["box"]
        im = Image.open(c["path"]).convert("RGB").crop((int(round(x0)), int(round(y0)), int(round(x0 + side)), int(round(y0 + side)))).resize((512, 512))
        img = torch.from_numpy(np.asarray(im) / 255.0)[None, None].float().cuda()
        msk = torch.ones(1, 1, 512, 512, dtype=torch.long).cuda()
        with torch.no_grad():
            o, _ = model.net({"tar_msk": msk, "tar_rgb": img})
            om, _ = model.net({"tar_msk": msk, "tar_rgb": torch.flip(img, dims=[3])})
            f = torch.flip(om["uv_map"], dims=[4])
            f[:, :, 0] *= -1
            f[:, :, 0] += 2 * 0.0075
            uv = torch.clamp(((o["uv_map"] + f) / 2 + 1) / 2, 0, 1)[0, 0, :2]   # 2 x 512 x 512, come il png salvato da Pixel3DMM
        g = uv.permute(1, 2, 0).reshape(1, -1, 2)
        kn = knn_points(can_uv, g)
        idx = kn.idx[0, :, 0].cpu().numpy()
        d = kn.dists[0, :, 0].cpu().numpy()
        ok = d < DELTA_UV
        px = np.c_[idx % 512, idx // 512].astype(np.float64) + 0.5
        res[f"v{k}"] = valid[ok]
        res[f"p{k}"] = px[ok] * side / 512 + [x0, y0]
        res[f"s{k}"] = np.float64(side)
        if k == 0:
            Image.fromarray((np.dstack([uv.cpu().numpy().transpose(1, 2, 0), np.zeros((512, 512))]) * 255).astype(np.uint8)).save(out + ".uv0.png")
        print(f"P3 vista {k}: {int(ok.sum())} vertici", flush=True)
    np.savez_compressed(out, n=len(json.load(open(crops_json))), **res)
    print("P3DMM_OK")


if __name__ == "__main__":
    main(*sys.argv[1:])
