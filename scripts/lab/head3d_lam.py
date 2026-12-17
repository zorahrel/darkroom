"""LAM (aigc3d/LAM, SIGGRAPH 2025) come prior di head3d al posto di FaceLift: da una foto frontale una testa intera a splat
legata a FLAME, addestrata su VFHQ + NeRSemble. Gira sul PC nel venv di LAM (C:\\Users\\zorah\\lam\\venv, pytorch3d compilato),
dal sorgente pubblico del repo (non dal pacchetto Windows offuscato). Uso: python head3d_lam.py FOTO OUTDIR [LAM_DIR]
Scrive OUTDIR/gaussians.ply (3DGS standard, posa canonica di FLAME) e OUTDIR/cam_front.json (camera frontale OpenCV, il
formato di --prior-cam), piu' il render frontale di LAM per controllo."""
import json
import os
import sys
import types

import numpy as np


def front_camera(xyz, size=512, fill=0.6, dist=1.0):
    """Camera OpenCV davanti al viso nella posa canonica di FLAME (viso verso +z, y in alto), puntata sul centro
    della testa e con la testa che occupa `fill` del quadro."""
    xyz = np.asarray(xyz, np.float64)
    lo, hi = np.percentile(xyz, 2, 0), np.percentile(xyz, 98, 0)
    c = (lo + hi) / 2
    R = np.diag([1.0, -1.0, -1.0])
    t = -R @ c + np.array([0.0, 0.0, dist])
    f = fill * size * dist / max(hi[1] - lo[1], 1e-6)
    w2c = np.eye(4)
    w2c[:3, :3], w2c[:3, 3] = R, t
    return {"fx": f, "fy": f, "cx": size / 2, "cy": size / 2, "w2c": w2c.tolist(), "w": size, "h": size}


def main(photo, out, lam_dir=r"C:\Users\zorah\lam\LAM-main"):
    os.environ.setdefault("TORCHDYNAMO_DISABLE", "1")  # torch.compile su Windows non ha triton
    import torch
    from PIL import Image
    os.makedirs(out, exist_ok=True)
    if os.name == "nt":  # le config yaml di VHAP dentro gli asset contengono PosixPath
        import pathlib
        pathlib.PosixPath = pathlib.WindowsPath
    os.chdir(lam_dir)
    sys.path.insert(0, lam_dir)
    for m in ("gradio", "moviepy", "moviepy.editor", "spaces"):  # solo per l'interfaccia web, qui non servono
        sys.modules.setdefault(m, types.ModuleType(m))
    os.environ.update({"APP_MODEL_NAME": "./model_zoo/lam_models/releases/lam/lam-20k/step_045500/",
                       "APP_INFER": "./configs/inference/lam-20k-8gpu.yaml", "APP_TYPE": "infer.lam", "NUMBA_THREADING_LAYER": "omp"})
    sys.argv = sys.argv[:1]
    import app_lam
    from lam.runners.infer.head_utils import prepare_motion_seqs, preprocess_image
    cfg, _ = app_lam.parse_configs()
    lam = app_lam._build_model(cfg).to("cuda").eval()
    ft = app_lam.FlameTrackingSingleImage(output_dir=os.path.join(out, "tracking"),
                                          alignment_model_path="./model_zoo/flame_tracking_models/68_keypoints_model.pkl",
                                          vgghead_model_path="./model_zoo/flame_tracking_models/vgghead/vgg_heads_l.trcd",
                                          human_matting_path="./model_zoo/flame_tracking_models/matting/stylematte_synth.pt",
                                          facebox_model_path="./model_zoo/flame_tracking_models/FaceBoxesV2.pth",
                                          detect_iris_landmarks=False)
    raw = os.path.join(out, "raw.png")
    Image.open(photo).convert("RGB").save(raw)
    assert ft.preprocess(raw) == 0 and ft.optimize() == 0
    code, tdir = ft.export()
    assert code == 0
    image, _, _, shape = preprocess_image(os.path.join(tdir, "images/00000_00.png"), mask_path=os.path.join(tdir, "fg_masks/00000_00.png"),
                                          intr=None, pad_ratio=0, bg_color=1., max_tgt_size=None, aspect_standard=1.0,
                                          enlarge_ratio=[1.0, 1.0], render_tgt_size=cfg.source_size, multiply=14, need_mask=True,
                                          get_shape_param=True)
    motion_root = "./assets/sample_motion/export"
    vid = sorted(d for d in os.listdir(motion_root) if not d.startswith(".") and os.path.isdir(os.path.join(motion_root, d)))[0]
    seq = prepare_motion_seqs(os.path.join(motion_root, vid, "flame_param"), None, save_root=out, fps=30, bg_color=1.,
                              aspect_standard=1.0, enlarge_ratio=[1.0, 1, 0], render_image_res=cfg.render_size, multiply=16,
                              need_mask=False, vis_motion=False, shape_param=shape, test_sample=False, cross_id=False,
                              src_driven=["raw", vid])
    seq["flame_params"]["betas"] = shape.unsqueeze(0)
    n = 1  # basta un fotogramma: serve la testa canonica, non l'animazione
    with torch.no_grad():
        res = lam.infer_single_view(image.unsqueeze(0).to("cuda"), None, None, render_c2ws=seq["render_c2ws"][:, :n].to("cuda"),
                                    render_intrs=seq["render_intrs"][:, :n].to("cuda"), render_bg_colors=seq["render_bg_colors"][:, :n].to("cuda"),
                                    flame_params={k: v[:, :n].to("cuda") if v.dim() > 1 and v.shape[1] >= n and k != "betas" else v.to("cuda")
                                                  for k, v in seq["flame_params"].items()})
    gs = res["cano_gs_lst"][0]
    ply = os.path.join(out, "gaussians.ply")
    gs.save_ply(ply, rgb2sh=True, offset2xyz=True)
    xyz = gs.offset.detach().cpu().float().numpy()
    json.dump(front_camera(xyz), open(os.path.join(out, "cam_front.json"), "w"))
    rgb = res["comp_rgb"][0].detach().cpu().float().numpy()
    rgb = rgb.transpose(1, 2, 0) if rgb.shape[0] == 3 else rgb
    Image.fromarray((np.clip(rgb, 0, 1) * 255).astype(np.uint8)).save(os.path.join(out, "lam_render.png"))
    print("LAM_OK", len(xyz), json.dumps({"lo": xyz.min(0).tolist(), "hi": xyz.max(0).tolist()}))


if __name__ == "__main__":
    main(*sys.argv[1:])
