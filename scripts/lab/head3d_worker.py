"""head3d, la parte che gira sul PC (RTX 3090): python head3d_worker.py run|eval JOBDIR

run:  fotogrammi del video -> punti MediaPipe -> maschere (BiRefNet-portrait) -> pose della
      testa (bundle adjustment sui 478 punti) -> visual hull -> gaussian splatting (gsplat) con
      la maschera, l'esposizione per fotogramma e una piccola correzione delle pose.
      Esce: out/model.splat, out/landmarks.json, out/frontal.png, out/report.json.
eval: per ogni fotogramma tenuto fuori e per ogni modello (nuovo, vecchio) stima la posa come
      fa il visore (scripts/face_pose.py), rende il modello in quella posa, rileva i punti sul
      render e misura l'errore contro il fotogramma vero. Tavole in out/boards/.
"""
import json, math, os, sys, time
import numpy as np
import cv2

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("DARKROOM_FACE_LANDMARKER", os.path.join(HERE, "face_landmarker.task"))
import head3d_geom as G  # noqa: E402

T0 = time.time()


def log(*a):
    print(f"[{time.time() - T0:6.0f}s]", *a, flush=True)


# --- ingressi -------------------------------------------------------------------------------

def extract_video(video, n, out_dir):
    """n fotogrammi dal video, il piu' nitido di ogni finestra (la testa gira: il mosso c'e')."""
    cap = cv2.VideoCapture(video)
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    edges = np.linspace(0, total, n + 1).astype(int)
    best = {}
    k = 0
    while True:
        ok, fr = cap.read()
        if not ok:
            break
        win = int(np.searchsorted(edges, k, side="right") - 1)
        g = cv2.cvtColor(cv2.resize(fr, None, fx=0.25, fy=0.25), cv2.COLOR_BGR2GRAY)
        sharp = cv2.Laplacian(g, cv2.CV_64F).var()
        if win not in best or sharp > best[win][0]:
            best[win] = (sharp, fr)
        k += 1
    names = []
    for win, (_, fr) in sorted(best.items()):
        name = f"video-{win:03d}.jpg"
        cv2.imwrite(os.path.join(out_dir, name), fr, [cv2.IMWRITE_JPEG_QUALITY, 95])
        names.append(name)
    return names


def detect_all(paths):
    """478 punti normalizzati (x, y, z) per immagine, o None."""
    import mediapipe as mp
    from face_landmarks import detector
    det = detector()
    out = {}
    for p in paths:
        rgb = cv2.cvtColor(cv2.imread(p), cv2.COLOR_BGR2RGB)
        r = det.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb)))
        out[p] = [[q.x, q.y, q.z] for q in r.face_landmarks[0]] if r.face_landmarks else None
    return out


def segment_all(paths):
    """Probabilita' di persona per pixel. BiRefNet-portrait (capelli ricci compresi); se non si
    carica, il selfie segmenter di MediaPipe."""
    try:
        import torch
        from transformers import AutoModelForImageSegmentation
        net = AutoModelForImageSegmentation.from_pretrained("ZhengPeng7/BiRefNet-portrait", trust_remote_code=True).cuda().eval().half()
        mean = torch.tensor([0.485, 0.456, 0.406], device="cuda").view(1, 3, 1, 1)
        std = torch.tensor([0.229, 0.224, 0.225], device="cuda").view(1, 3, 1, 1)
        out = {}
        for p in paths:
            im = cv2.cvtColor(cv2.imread(p), cv2.COLOR_BGR2RGB)
            h, w = im.shape[:2]
            x = torch.from_numpy(cv2.resize(im, (1024, 1024))).cuda().permute(2, 0, 1)[None].float() / 255
            with torch.no_grad():
                pr = net(((x - mean) / std).half())[-1].sigmoid().float()[0, 0].cpu().numpy()
            out[p] = cv2.resize(pr, (w, h))
        return out, "birefnet-portrait"
    except Exception as e:  # noqa: BLE001
        log("BiRefNet non disponibile, uso MediaPipe:", repr(e)[:200])
        import mediapipe as mp
        seg = mp.solutions.selfie_segmentation.SelfieSegmentation(model_selection=0)
        return {p: seg.process(cv2.cvtColor(cv2.imread(p), cv2.COLOR_BGR2RGB)).segmentation_mask for p in paths}, "mediapipe-selfie"


def labels_for(prob, lm_px, keep, cut):
    """0 sfondo, 1 persona da ricostruire, 2 ignorato. In modo 'head' il busto non gira con la
    testa: sotto una linea perpendicolare all'asse del viso, a `cut` altezze-viso sotto il mento,
    si ignora (ne' persona ne' sfondo)."""
    lab = (prob > 0.5).astype(np.uint8)
    if keep == "head":
        top, chin = np.array(lm_px[10]), np.array(lm_px[152])
        down = (chin - top) / np.linalg.norm(chin - top)
        o = chin + cut * np.linalg.norm(chin - top) * down
        h, w = prob.shape
        yy, xx = np.mgrid[0:h, 0:w]
        lab[((xx - o[0]) * down[0] + (yy - o[1]) * down[1]) > 0] = 2
    return lab


def torso_static(labs, yaws, lms):
    """Il busto e' rimasto fermo mentre la testa girava? IoU della persona sotto il mento fra i
    fotogrammi piu' girati a sinistra e a destra. Fermo -> si ricostruisce solo testa e collo."""
    i, j = int(np.argmin(yaws)), int(np.argmax(yaws))
    if yaws[j] - yaws[i] < 30:
        return True, None
    def band(k):
        y0 = int(max(lms[i][152][1], lms[j][152][1])) + 40
        return labs[k][y0:] == 1
    a, b = band(i), band(j)
    iou = float((a & b).sum() / max((a | b).sum(), 1))
    return iou > 0.8, iou


# --- ricostruzione --------------------------------------------------------------------------

def visual_hull(labs, Ks, Rs, ts, center, half, res, dev):
    import torch
    g = torch.linspace(-half, half, res, device=dev)
    zz, yy, xx = torch.meshgrid(g, g, g, indexing="ij")
    P = torch.stack([xx, yy, zz], -1).reshape(-1, 3) + torch.tensor(center, device=dev, dtype=torch.float32)
    bg = torch.zeros(len(P), device=dev)
    fg = torch.zeros(len(P), device=dev)
    ig = torch.zeros(len(P), device=dev)
    for lab, K, R, t in zip(labs, Ks, Rs, ts):
        L = torch.from_numpy(lab).to(dev)
        h, w = lab.shape
        c = P @ torch.tensor(R, device=dev, dtype=torch.float32).T + torch.tensor(t, device=dev, dtype=torch.float32)
        u = (K[0, 0] * c[:, 0] / c[:, 2] + K[0, 2]).round().long()
        v = (K[1, 1] * c[:, 1] / c[:, 2] + K[1, 2]).round().long()
        ins = (c[:, 2] > 0) & (u >= 0) & (u < w) & (v >= 0) & (v < h)
        val = torch.full((len(P),), 3, device=dev, dtype=torch.uint8)
        val[ins] = L[v[ins], u[ins]]
        bg += (val == 0).float()
        fg += (val == 1).float()
        ig += (val == 2).float()
    # il busto fermo cade quasi sempre nella zona ignorata: un voxel che e' persona solo di rado
    # (testa inclinata) non e' testa, e da' splat sporchi sotto il collo
    occ = ((bg <= max(1, 0.03 * len(labs))) & (fg >= 3) & (fg >= ig)).reshape(res, res, res).float()
    er = -torch.nn.functional.max_pool3d(-occ[None, None], 3, 1, 1)[0, 0]
    surf = (occ > 0) & (er < 1)
    return P.reshape(res, res, res, 3)[surf].cpu().numpy(), int(occ.sum().item())


def ssim(x, y):
    import torch
    import torch.nn.functional as F
    g = torch.exp(-((torch.arange(11, device=x.device) - 5) ** 2) / (2 * 1.5 ** 2))
    k = (g[:, None] * g[None, :])
    k = (k / k.sum()).expand(3, 1, 11, 11)
    x, y = x.permute(2, 0, 1)[None], y.permute(2, 0, 1)[None]
    mu_x, mu_y = F.conv2d(x, k, groups=3), F.conv2d(y, k, groups=3)
    sxx = F.conv2d(x * x, k, groups=3) - mu_x ** 2
    syy = F.conv2d(y * y, k, groups=3) - mu_y ** 2
    sxy = F.conv2d(x * y, k, groups=3) - mu_x * mu_y
    c1, c2 = 0.01 ** 2, 0.03 ** 2
    return (((2 * mu_x * mu_y + c1) * (2 * sxy + c2)) / ((mu_x ** 2 + mu_y ** 2 + c1) * (sxx + syy + c2))).mean()


def skew_exp(w):
    import torch
    O = torch.zeros((), device=w.device)
    S = torch.stack([torch.stack([O, -w[2], w[1]]), torch.stack([w[2], O, -w[0]]), torch.stack([-w[1], w[0], O])])
    return torch.linalg.matrix_exp(S)


def train(imgs, labs, Ks, Rs, ts, init_xyz, init_rgb, voxel, scene_scale, iters, ref, pose_opt):
    import torch
    from gsplat import rasterization
    from gsplat.strategy import DefaultStrategy
    dev = "cuda"
    N = len(imgs)
    n = len(init_xyz)
    rgb = torch.tensor(init_rgb, dtype=torch.float32, device=dev)
    params = torch.nn.ParameterDict({
        "means": torch.nn.Parameter(torch.tensor(init_xyz, dtype=torch.float32, device=dev)),
        "scales": torch.nn.Parameter(torch.full((n, 3), math.log(voxel * 0.8), device=dev)),
        "quats": torch.nn.Parameter(torch.tensor([[1.0, 0, 0, 0]], device=dev).repeat(n, 1)),
        "opacities": torch.nn.Parameter(torch.full((n,), math.log(0.5 / 0.5), device=dev)),
        "sh0": torch.nn.Parameter(((rgb - 0.5) / G.C0)[:, None, :]),
        "shN": torch.nn.Parameter(torch.zeros(n, 3, 3, device=dev)),
    })
    lrs = {"means": 1.6e-4 * scene_scale, "scales": 5e-3, "quats": 1e-3, "opacities": 5e-2, "sh0": 2.5e-3, "shN": 2.5e-3 / 20}
    opts = {k: torch.optim.Adam([{"params": params[k], "lr": lr, "name": k}], eps=1e-15) for k, lr in lrs.items()}
    sched = torch.optim.lr_scheduler.ExponentialLR(opts["means"], gamma=0.01 ** (1.0 / iters))
    strat = DefaultStrategy(refine_start_iter=300, refine_stop_iter=int(iters * 0.7), reset_every=3000, refine_every=100, verbose=False)
    strat.check_sanity(params, opts)
    state = strat.initialize_state(scene_scale=scene_scale)
    # esposizione per fotogramma (l'iPhone la cambia mentre la testa gira) e correzione delle pose:
    # il fotogramma di riferimento resta fermo, cosi' modello e punti 3D restano nello stesso riferimento
    ca = torch.nn.Parameter(torch.ones(N, 3, device=dev))
    cb = torch.nn.Parameter(torch.zeros(N, 3, device=dev))
    dr = torch.nn.Parameter(torch.zeros(N, 3, device=dev))
    dt = torch.nn.Parameter(torch.zeros(N, 3, device=dev))
    extra = torch.optim.Adam([{"params": [ca, cb], "lr": 1e-3}, {"params": [dr], "lr": 2e-4 if pose_opt else 0.0}, {"params": [dt], "lr": 2e-5 if pose_opt else 0.0}])
    frozen = torch.ones(N, 1, device=dev)
    frozen[ref] = 0
    I = [torch.from_numpy(im).to(dev).float() / 255 for im in imgs]
    L = [torch.from_numpy(l).to(dev) for l in labs]
    V = [torch.tensor(np.r_[np.c_[R, t], [[0, 0, 0, 1]]], dtype=torch.float32, device=dev) for R, t in zip(Rs, ts)]
    KK = [torch.tensor(K, dtype=torch.float32, device=dev) for K in Ks]
    rng = np.random.default_rng(0)
    for step in range(iters):
        i = int(rng.integers(N))
        h, w = labs[i].shape
        E = torch.eye(4, device=dev)
        E[:3, :3] = skew_exp(dr[i] * frozen[i])
        E[:3, 3] = dt[i] * frozen[i]
        sd = 0 if step < 1000 else 1
        col = torch.cat([params["sh0"], params["shN"]], 1)
        out, alpha, info = rasterization(params["means"], params["quats"], torch.exp(params["scales"]), torch.sigmoid(params["opacities"]),
                                         col, (E @ V[i])[None], KK[i][None], w, h, sh_degree=sd, packed=False)
        strat.step_pre_backward(params, opts, state, step, info)
        a = alpha[0]
        pred_fg = out[0] * (1 + (ca[i] - 1) * frozen[i]) + a * cb[i] * frozen[i]
        bgc = torch.rand(3, device=dev)
        pred = pred_fg + (1 - a) * bgc
        m = (L[i] == 1).float()[..., None]
        ign = (L[i] == 2)[..., None]
        target = torch.where(ign, pred.detach(), I[i] * m + bgc * (1 - m))
        loss = 0.8 * (pred - target).abs().mean() + 0.2 * (1 - ssim(pred, target))
        loss = loss + 0.1 * ((a - m).abs() * (~ign)).mean() + 1e-2 * (dt ** 2).sum() + 1e-3 * (dr ** 2).sum()
        loss.backward()
        for o in list(opts.values()) + [extra]:
            o.step()
            o.zero_grad(set_to_none=True)
        sched.step()
        strat.step_post_backward(params, opts, state, step, info, packed=False)
        if step % 1000 == 0 or step == iters - 1:
            log(f"step {step} loss {loss.item():.4f} splat {len(params['means'])}")
    p = {k: v.detach() for k, v in params.items()}
    return p, (dr.detach().cpu().numpy(), dt.detach().cpu().numpy(), ca.detach().cpu().numpy(), cb.detach().cpu().numpy())


def prune(model, labs, Ks, Rs, ts, max_scale):
    """Toglie gli splat che i fotogrammi smentiscono: centro sullo sfondo in piu' del 3% delle
    viste (fluttuanti), centro quasi sempre nella zona ignorata (busto), o piu' grandi di
    `max_scale` metri (le pennellate larghe che si vedono solo da un angolo nuovo)."""
    xyz = model[0]
    bg = np.zeros(len(xyz))
    fg = np.zeros(len(xyz))
    ig = np.zeros(len(xyz))
    for lab, K, R, t in zip(labs, Ks, Rs, ts):
        c = xyz @ R.T + t
        h, w = lab.shape
        u = np.round(K[0, 0] * c[:, 0] / c[:, 2] + K[0, 2]).astype(int)
        v = np.round(K[1, 1] * c[:, 1] / c[:, 2] + K[1, 2]).astype(int)
        ins = (c[:, 2] > 0) & (u >= 0) & (u < w) & (v >= 0) & (v < h)
        val = np.full(len(xyz), 3)
        val[ins] = lab[v[ins], u[ins]]
        bg += val == 0
        fg += val == 1
        ig += val == 2
    keep = (bg <= max(1, 0.03 * len(labs))) & (fg >= ig) & (model[1].max(1) <= max_scale)
    return tuple(np.asarray(a)[keep] for a in model), int((~keep).sum())


def render(model, R, t, f, w, h, bg=(1.0, 1.0, 1.0)):
    """Rende un modello (xyz, scale, quat, rgb, alpha) con camera OpenCV. Ritorna RGB uint8 e alpha."""
    import torch
    from gsplat import rasterization
    xyz, sc, q, rgb, al = (torch.tensor(np.asarray(a), dtype=torch.float32, device="cuda") for a in model)
    V = torch.tensor(np.r_[np.c_[R, t], [[0, 0, 0, 1]]], dtype=torch.float32, device="cuda")
    K = torch.tensor(G.K_of(f, w, h), dtype=torch.float32, device="cuda")
    with torch.no_grad():
        out, a, _ = rasterization(xyz, q, sc, al.reshape(-1), rgb, V[None], K[None], w, h, sh_degree=None)
        img = out[0] + (1 - a[0]) * torch.tensor(bg, dtype=torch.float32, device="cuda")  # colore premoltiplicato
    return (img.clamp(0, 1).cpu().numpy() * 255).astype(np.uint8), a[0, ..., 0].cpu().numpy()


def run(job):
    J = json.load(open(os.path.join(job, "job.json")))
    fdir, out = os.path.join(job, "frames"), os.path.join(job, "out")
    os.makedirs(out, exist_ok=True)
    names = sorted(n for n in os.listdir(fdir) if n.lower().endswith((".jpg", ".jpeg", ".png")) and not n.startswith("video-"))
    if J.get("video") and J.get("video_frames", 0) > 0:
        names += extract_video(os.path.join(job, J["video"]), J["video_frames"], fdir)
    hold = set(J.get("holdout", []))
    train_names = [n for n in names if n not in hold]
    paths = [os.path.join(fdir, n) for n in train_names]
    log(f"{len(paths)} fotogrammi per costruire, {len(hold)} tenuti fuori")
    lms = detect_all(paths)
    keep_idx = [k for k, p in enumerate(paths) if lms[p] is not None]
    paths = [paths[k] for k in keep_idx]
    train_names = [train_names[k] for k in keep_idx]
    sizes = [cv2.imread(p).shape[1::-1] for p in paths]
    src = [1 if os.path.basename(p).startswith("video-") else 0 for p in paths]
    obs = np.array([[[x * w, y * h] for x, y, _ in lms[p]] for p, (w, h) in zip(paths, sizes)])
    # riferimento: il fotogramma piu' frontale (naso a meta' fra le iridi)
    asym = [abs(o[1, 0] - (o[468, 0] + o[473, 0]) / 2) / np.linalg.norm(o[468] - o[473]) for o in obs]
    fr = [k for k, n in enumerate(train_names) if "frontale" in n] or list(range(len(paths)))
    ref = min(fr, key=lambda k: asym[k])
    w0, h0 = sizes[ref]
    X0 = G.init_points(lms[paths[ref]], w0, h0)
    nsrc = max(src) + 1
    f0 = [30 / 43.2666 * math.hypot(w0, h0)] * nsrc  # 30 mm equivalenti: la frontale dell'iPhone
    X, rv, tv, f, rms = G.bundle_adjust(obs, sizes, src, f0, X0)
    per = []
    for k in range(len(paths)):
        pr = G.project(X, rv[k], tv[k], f[src[k]], *sizes[k])
        per.append(float(np.sqrt(np.mean(np.sum((pr - obs[k]) ** 2, 1)))))
    bad = [k for k, e in enumerate(per) if e > max(8.0, 3 * np.median(per))]
    if bad:
        log(f"scarto {len(bad)} fotogrammi con errore alto, rifaccio il bundle adjustment")
        good = [k for k in range(len(paths)) if k not in bad]
        ref = good.index(ref)
        paths, train_names, sizes = [paths[k] for k in good], [train_names[k] for k in good], [sizes[k] for k in good]
        src, obs = [src[k] for k in good], obs[good]
        X, rv, tv, f, rms = G.bundle_adjust(obs, sizes, src, list(f), X)
    log(f"bundle adjustment: rms {rms:.2f} px, focali {[round(x / math.hypot(*sizes[0]) * 43.2666, 1) for x in f]} mm eq")
    X, Rs, ts = G.to_head_frame(X, rv, tv, ref)
    yaws = [G.yaw_deg(R) for R in Rs]
    probs, segmodel = segment_all(paths)
    keep = J.get("keep", "auto")
    iou = None
    if keep == "auto":
        static, iou = torso_static([(probs[p] > 0.5).astype(np.uint8) for p in paths], yaws, obs)
        keep = "head" if static else "bust"
    log(f"modo {keep} (IoU busto {iou}), segmentazione {segmodel}")
    s = float(J.get("scale", 0.5))
    imgs, labs, Ks = [], [], []
    for k, p in enumerate(paths):
        im = cv2.cvtColor(cv2.imread(p), cv2.COLOR_BGR2RGB)
        lab = labels_for(probs[p], obs[k], keep, float(J.get("cut", 0.3)))
        w, h = int(sizes[k][0] * s), int(sizes[k][1] * s)
        imgs.append(cv2.resize(im, (w, h), interpolation=cv2.INTER_AREA))
        labs.append(cv2.resize(lab, (w, h), interpolation=cv2.INTER_NEAREST))
        Ks.append(G.K_of(f[src[k]] * s, w, h))
    center, half = ([0, -0.02, 0.07], 0.2) if keep == "head" else ([0, 0.1, 0.07], 0.36)
    res = int(J.get("hull_res", 160))
    pts, nocc = visual_hull(labs, Ks, Rs, ts, center, half, res, "cuda")
    voxel = 2 * half / (res - 1)
    log(f"visual hull: {nocc} voxel pieni, {len(pts)} in superficie (voxel {voxel * 1000:.1f} mm)")
    # colore iniziale: dal fotogramma di riferimento
    c = pts @ Rs[ref].T + ts[ref]
    K = Ks[ref]
    u = np.clip((K[0, 0] * c[:, 0] / c[:, 2] + K[0, 2]).astype(int), 0, imgs[ref].shape[1] - 1)
    v = np.clip((K[1, 1] * c[:, 1] / c[:, 2] + K[1, 2]).astype(int), 0, imgs[ref].shape[0] - 1)
    init_rgb = imgs[ref][v, u] / 255.0
    splat = os.path.join(out, "model.splat")
    if J.get("reuse") and os.path.exists(splat):  # rifare solo l'uscita senza riaddestrare
        model, dr = G.read_splat(splat), np.zeros((1, 3))
        n = len(model[0])
        log("riuso lo splat gia' addestrato")
    else:
        params, (dr, dt, ca, cb) = train(imgs, labs, Ks, Rs, ts, pts, init_rgb, voxel, half, int(J.get("iters", 7000)), ref, bool(J.get("pose_opt", True)))
        rgb = np.clip(0.5 + G.C0 * params["sh0"][:, 0].cpu().numpy(), 0, 1)
        model = (params["means"].cpu().numpy(), np.exp(params["scales"].cpu().numpy()), params["quats"].cpu().numpy(), rgb,
                 1 / (1 + np.exp(-params["opacities"].cpu().numpy())))
        model, dropped = prune(model, labs, Ks, Rs, ts, float(J.get("max_scale", 0.02)))
        log(f"potati {dropped} splat smentiti dai fotogrammi")
        n = G.write_splat(splat, *model)
    json.dump({"points": X.tolist(), "center": X.mean(0).tolist(), "mirror": False, "units": "m"}, open(os.path.join(out, "landmarks.json"), "w"))
    w, h = sizes[ref]
    im, a = render(G.read_splat(os.path.join(out, "model.splat")), Rs[ref], ts[ref], f[src[ref]], w, h)
    cv2.imwrite(os.path.join(out, "frontal.png"), np.dstack([cv2.cvtColor(im, cv2.COLOR_RGB2BGR), (a * 255).astype(np.uint8)]))
    # anteprima di controllo: maschere e render su qualche fotogramma di costruzione
    prev = []
    for k in np.linspace(0, len(paths) - 1, 4).astype(int):
        r, _ = render(model, Rs[k], ts[k], Ks[k][0, 0], labs[k].shape[1], labs[k].shape[0], bg=(0.5, 0.5, 0.5))
        lab_vis = np.stack([labs[k] * 120] * 3, -1).astype(np.uint8)
        prev.append(np.vstack([imgs[k], lab_vis, r]))
    cv2.imwrite(os.path.join(out, "train_preview.jpg"), cv2.cvtColor(np.hstack(prev), cv2.COLOR_RGB2BGR))
    rep = {"frames": train_names, "ref": train_names[ref], "ba_rms_px": rms, "per_frame_px": per, "dropped": [len(bad)],
           "focal_px": list(map(float, f)), "f35": [float(x / math.hypot(*sizes[0]) * 43.2666) for x in f], "keep": keep, "torso_iou": iou,
           "segmentation": segmodel, "splats": n, "yaw_range": [min(yaws), max(yaws)], "pose_fix_deg_max": float(np.degrees(np.abs(dr).max())),
           "seconds": time.time() - T0}
    json.dump(rep, open(os.path.join(out, "report.json"), "w"), indent=1)
    log("fatto", json.dumps({k: rep[k] for k in ("ba_rms_px", "f35", "keep", "splats", "yaw_range")}))


# --- valutazione -----------------------------------------------------------------------------

def eval_(job):
    from face_pose import estimate
    J = json.load(open(os.path.join(job, "job.json")))
    out = os.path.join(job, "out")
    bdir = os.path.join(out, "boards")
    os.makedirs(bdir, exist_ok=True)
    models = {"nuovo": (os.path.join(out, "model.splat"), os.path.join(out, "landmarks.json"))}
    if J.get("old_splat"):
        models["vecchio"] = (os.path.join(job, J["old_splat"]), os.path.join(job, J["old_landmarks"]))
    loaded = {k: (G.read_splat(s), json.load(open(l))["points"]) for k, (s, l) in models.items()}
    paths = [os.path.join(job, "frames", n) for n in J.get("holdout", [])]
    lms = detect_all(paths)
    res = {}
    for p in paths:
        name = os.path.basename(p)
        real = cv2.cvtColor(cv2.imread(p), cv2.COLOR_BGR2RGB)
        h, w = real.shape[:2]
        lm2 = np.array([[x * w, y * h] for x, y, _ in lms[p]])
        iod = float(np.linalg.norm(lm2[468] - lm2[473]))
        row, panels = {"iod_px": iod}, [real]
        for k, (model, pts3) in loaded.items():
            o = estimate(lm2.tolist(), pts3, w, h)
            R = np.array(o["R"]).reshape(3, 3)
            im, a = render(model, R, np.array(o["t"]), o["f_px"], w, h)
            tmp = os.path.join(bdir, f"_r_{k}.png")
            cv2.imwrite(tmp, cv2.cvtColor(im, cv2.COLOR_RGB2BGR))
            lr = detect_all([tmp])[tmp]
            rr = None
            if lr is not None:
                lr = np.array([[x * w, y * h] for x, y, _ in lr])
                rr = float(np.sqrt(np.mean(np.sum((lr - lm2) ** 2, 1))))
            os.remove(tmp)
            row[k] = {"pnp_rms_px": o["rms_px"], "pnp_pct_iod": 100 * o["rms_px"] / iod, "render_rms_px": rr,
                      "render_pct_iod": None if rr is None else 100 * rr / iod, "f35": o["f35"], "pose_ok": o["ok"]}
            vis = im.copy()
            for x, y in lm2[::3]:
                cv2.circle(vis, (int(x), int(y)), 3, (0, 200, 0), -1)
            if lr is not None:
                for x, y in lr[::3]:
                    cv2.circle(vis, (int(x), int(y)), 3, (220, 0, 0), -1)
            txt = f"{k}: pnp {o['rms_px']:.1f}px render {'-' if rr is None else f'{rr:.1f}px'}"
            cv2.putText(vis, txt, (20, 60), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (0, 0, 0), 4)
            panels.append(vis)
            over = (real * (1 - 0.6 * a[..., None]) + im * 0.6 * a[..., None]).astype(np.uint8)
            cv2.putText(over, f"{k} sopra il vero", (20, 60), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (255, 255, 255), 4)
            panels.append(over)
        cv2.putText(panels[0], name, (20, 60), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (255, 255, 255), 4)
        board = np.hstack([cv2.resize(x, (w // 2, h // 2), interpolation=cv2.INTER_AREA) for x in panels])
        cv2.imwrite(os.path.join(bdir, name.rsplit(".", 1)[0] + ".jpg"), cv2.cvtColor(board, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 88])
        res[name] = row
        log(name, json.dumps(row))
    json.dump(res, open(os.path.join(out, "eval.json"), "w"), indent=1)


if __name__ == "__main__":
    {"run": run, "eval": eval_}[sys.argv[1]](sys.argv[2])
