"""head3d, la parte che gira sul PC (RTX 3090): python head3d_worker.py run|eval JOBDIR

run:  fotogrammi del video -> punti MediaPipe -> maschere (BiRefNet-portrait) -> pose della
      testa (bundle adjustment sui 478 punti) -> visual hull -> gaussian splatting (gsplat) con
      la maschera, l'esposizione per fotogramma e una piccola correzione delle pose.
      Esce: out/model.splat, out/landmarks.json, out/frontal.png, out/report.json.
eval: per ogni fotogramma tenuto fuori e per ogni modello (nuovo, vecchio) stima la posa come
      fa il visore (scripts/face_pose.py), rende il modello in quella posa, rileva i punti sul
      render e misura l'errore contro il fotogramma vero. Tavole in out/boards/.
"""
import json, math, os, shutil, sys, time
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
    # una finestra tutta mossa (la testa gira veloce) porta solo sbavature: fuori sotto meta' della nitidezza tipica
    floor = 0.5 * float(np.median([b[0] for b in best.values()])) if best else 0.0
    for win, (sharp, fr) in sorted(best.items()):
        if sharp < floor:
            continue
        name = f"video-{win:04d}.jpg"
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

def visual_hull(labs, Ks, Rs, ts, center, half, res, dev, bg_frac=0.03):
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
    occ = ((bg <= max(1, bg_frac * len(labs))) & (fg >= 3) & (fg >= ig)).reshape(res, res, res).float()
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


def train(imgs, labs, Ks, Rs, ts, init_xyz, init_rgb, voxel, scene_scale, iters, ref, pose_opt, keep_fn=None, opacity_reg=0.0,
          strategy="default", sh_degree=1, scale_reg=0.0, cap_max=0, depths=None, depth_reg=0.0, weights=None, fixed=(),
          bind=None, bind_regs=(0.01, 1.0)):
    import torch
    from gsplat import rasterization
    from gsplat.strategy import DefaultStrategy
    dev = "cuda"
    N = len(imgs)
    n = len(init_xyz)
    rgb = torch.tensor(init_rgb, dtype=torch.float32, device=dev)
    scale0 = torch.full((n, 3), math.log(voxel * 0.8), device=dev)
    BT = None
    if bind is not None:
        # GaussianAvatars: ogni splat vive nel riferimento del suo triangolo FLAME (in lati di triangolo),
        # anche la densificazione di gsplat lavora in quelle unita'
        import head3d_flame as HF
        b0 = bind.nearest(init_xyz)
        init_xyz = bind.local(init_xyz, b0)
        scale0 = torch.tensor(np.log(voxel * 0.8 / bind.k[b0]), dtype=torch.float32, device=dev)[:, None].repeat(1, 3)
        scene_scale = scene_scale / float(np.median(bind.k))
        BT = bind.torch(dev)
    params = torch.nn.ParameterDict({
        "means": torch.nn.Parameter(torch.tensor(init_xyz, dtype=torch.float32, device=dev)),
        "scales": torch.nn.Parameter(scale0),
        "quats": torch.nn.Parameter(torch.tensor([[1.0, 0, 0, 0]], device=dev).repeat(n, 1)),
        "opacities": torch.nn.Parameter(torch.full((n,), math.log(0.5 / 0.5), device=dev)),
        "sh0": torch.nn.Parameter(((rgb - 0.5) / G.C0)[:, None, :]),
    })
    # il .splat del visore tiene un colore solo per splat e la parte che cambia con la vista (SH>0) si butta.
    # Prova del 17/12 (insieme a 360 fotogrammi dal video): col grado 0 i riflessi della fronte entrano nel colore base e rigano le sopracciglia
    # (render 8,2/23,1/22,8 px contro 6,5/11,9/15,9 col grado 1): il grado 1 fa da spugna per i riflessi
    if sh_degree > 0:
        params["shN"] = torch.nn.Parameter(torch.zeros(n, (sh_degree + 1) ** 2 - 1, 3, device=dev))
    if BT is not None:  # indice del triangolo: segue cloni, split e potature come gli altri parametri, mai ottimizzato
        params["binding"] = torch.nn.Parameter(torch.tensor(b0, dtype=torch.float32, device=dev), requires_grad=False)
    lrs = {"means": 1.6e-4 * scene_scale, "scales": 5e-3, "quats": 1e-3, "opacities": 5e-2, "sh0": 2.5e-3, "shN": 2.5e-3 / 20}
    lrs = {k: v for k, v in lrs.items() if k in params}
    opts = {k: torch.optim.Adam([{"params": params[k], "lr": lr, "name": k}], eps=1e-15) for k, lr in lrs.items()}
    sched = torch.optim.lr_scheduler.ExponentialLR(opts["means"], gamma=0.01 ** (1.0 / iters))
    if strategy == "mcmc":
        # MCMC (Kheradmand et al. 2024): niente cloni e split, gli splat spenti vengono ricollocati su quelli vivi;
        # con la spinta su opacita' e scala lascia meno frammenti volanti della densificazione di default
        from gsplat.strategy import MCMCStrategy
        strat = MCMCStrategy(cap_max=int(cap_max or max(3 * n, 200000)), refine_start_iter=500,
                             refine_stop_iter=int(iters * 0.9), refine_every=100, verbose=False)
        strat.check_sanity(params, opts)
        state = strat.initialize_state()
    else:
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
    for k in fixed:  # viste del prior: posa esatta per costruzione, niente correzione ne' esposizione
        frozen[k] = 0
    I = [torch.from_numpy(im).to(dev).float() / 255 for im in imgs]
    L = [torch.from_numpy(l).to(dev) for l in labs]
    V = [torch.tensor(np.r_[np.c_[R, t], [[0, 0, 0, 1]]], dtype=torch.float32, device=dev) for R, t in zip(Rs, ts)]
    KK = [torch.tensor(K, dtype=torch.float32, device=dev) for K in Ks]
    # profondita' monoculare/multivista come prior (FSGS, DNGaussian): correlazione di Pearson sulla testa,
    # indifferente alla scala del prior. Spinge via i veli davanti alla pelle anche nelle viste dove si vedono poco
    D = [None if d is None else torch.from_numpy(d).to(dev) for d in depths] if depth_reg and depths is not None else None
    mode = "RGB+ED" if D is not None else "RGB"
    rng = np.random.default_rng(0)

    def world(p):
        if BT is None:
            return p["means"], p["quats"], torch.exp(p["scales"])
        return HF.to_world(p, BT)

    for step in range(iters):
        i = int(rng.integers(N))
        h, w = labs[i].shape
        E = torch.eye(4, device=dev)
        E[:3, :3] = skew_exp(dr[i] * frozen[i])
        E[:3, 3] = dt[i] * frozen[i]
        sd = 0 if step < 1000 else sh_degree
        col = torch.cat([params["sh0"], params["shN"]], 1) if "shN" in params else params["sh0"]
        wm, wq, ws = world(params)
        out, alpha, info = rasterization(wm, wq, ws, torch.sigmoid(params["opacities"]),
                                         col, (E @ V[i])[None], KK[i][None], w, h, sh_degree=sd, packed=False,
                                         render_mode=mode)
        if strategy != "mcmc":
            strat.step_pre_backward(params, opts, state, step, info)
        a = alpha[0]
        rd = out[0][..., 3] if D is not None else None
        out = out[..., :3]
        pred_fg = out[0] * (1 + (ca[i] - 1) * frozen[i]) + a * cb[i] * frozen[i]
        bgc = torch.rand(3, device=dev)
        pred = pred_fg + (1 - a) * bgc
        m = (L[i] == 1).float()[..., None]
        ign = (L[i] == 2)[..., None]
        target = torch.where(ign, pred.detach(), I[i] * m + bgc * (1 - m))
        wi = 1.0 if weights is None else float(weights[i])
        loss = wi * (0.8 * (pred - target).abs().mean() + 0.2 * (1 - ssim(pred, target)) + 0.1 * ((a - m).abs() * (~ign)).mean())
        loss = loss + 1e-2 * (dt ** 2).sum() + 1e-3 * (dr ** 2).sum()
        # spinge giu' l'opacita' di cio' che non serve: i veli semitrasparenti davanti alla pelle,
        # invisibili dalle viste di costruzione, diventano macchie scure da un angolo nuovo
        loss = loss + opacity_reg * torch.sigmoid(params["opacities"]).mean()
        if BT is not None:  # GaussianAvatars: vicino al triangolo (posizione oltre 1 lato, scala oltre 0,6 lati)
            loss = loss + bind_regs[0] * torch.relu(params["means"].norm(dim=-1) - 1.0).mean() \
                + bind_regs[1] * torch.relu(torch.exp(params["scales"]) - 0.6).mean()
        if D is not None and D[i] is not None:
            sel = (L[i] == 1) & (D[i] > 0)
            if int(sel.sum()) > 100:
                x, y = rd[sel], D[i][sel]
                x, y = x - x.mean(), y - y.mean()
                loss = loss + depth_reg * (1 - (x * y).sum() / (x.norm() * y.norm() + 1e-8))
        if scale_reg:  # scala in voxel, non in metri: stesso peso su una testa piccola o grande
            loss = loss + scale_reg * (torch.exp(params["scales"]) / voxel).mean()
        loss.backward()
        for o in list(opts.values()) + [extra]:
            o.step()
            o.zero_grad(set_to_none=True)
        sched.step()
        if strategy == "mcmc":
            strat.step_post_backward(params, opts, state, step, info, lr=sched.get_last_lr()[0])
        else:
            strat.step_post_backward(params, opts, state, step, info, packed=False)
        if keep_fn is not None and strategy == "mcmc" and step == int(iters * 0.72):
            # in MCMC non si tolgono splat (lo stato ha forme fisse): si spengono, e la ricollocazione
            # li riusa dove servono nei passi che restano
            with torch.no_grad():
                kk = keep_fn(*world(params)[::2])
                params["opacities"][~kk] = -12.0
            log(f"spenti a meta' {int((~kk).sum())} splat smentiti dai fotogrammi")
        elif keep_fn is not None and step == int(iters * 0.72):
            # potatura dopo la densificazione e prima della fine: gli splat rimasti hanno ancora
            # il 28% dei passi per coprire i buchi (potare alla fine lasciava la pelle a chiazze)
            from gsplat.strategy.ops import remove
            with torch.no_grad():
                kk = keep_fn(*world(params)[::2])
            remove(params, opts, state, ~kk)
            log(f"potati a meta' {int((~kk).sum())} splat smentiti dai fotogrammi")
        if step % 1000 == 0 or step == iters - 1:
            log(f"step {step} loss {loss.item():.4f} splat {len(params['means'])}")
    p = {k: v.detach() for k, v in params.items()}
    if BT is not None:
        with torch.no_grad():
            wm, wq, ws = world(params)
        p = {**p, "local_means": p["means"], "local_scales": p["scales"], "local_quats": p["quats"],
             "means": wm.detach(), "quats": wq.detach(), "scales": torch.log(ws).detach()}
    return p, (dr.detach().cpu().numpy(), dt.detach().cpu().numpy(), ca.detach().cpu().numpy(), cb.detach().cpu().numpy())


def votes(xyz, labs, Ks, Rs, ts):
    """Per ogni punto (tensore cuda N,3): in quante viste cade su sfondo, persona, zona ignorata."""
    import torch
    n = len(xyz)
    bg, fg, ig = (torch.zeros(n, device=xyz.device) for _ in range(3))
    for lab, K, R, t in zip(labs, Ks, Rs, ts):
        L = lab if torch.is_tensor(lab) else torch.from_numpy(lab).to(xyz.device)
        h, w = L.shape
        c = xyz @ torch.tensor(R, dtype=torch.float32, device=xyz.device).T + torch.tensor(t, dtype=torch.float32, device=xyz.device)
        u = (K[0, 0] * c[:, 0] / c[:, 2] + K[0, 2]).round().long()
        v = (K[1, 1] * c[:, 1] / c[:, 2] + K[1, 2]).round().long()
        ins = (c[:, 2] > 0) & (u >= 0) & (u < w) & (v >= 0) & (v < h)
        val = torch.full((n,), 3, device=xyz.device, dtype=torch.uint8)
        val[ins] = L[v[ins], u[ins]]
        bg += val == 0
        fg += val == 1
        ig += val == 2
    return bg, fg, ig


def geo_keep(xyz, X, cut, neck_ratio, tol=1.1):
    """Modo head: taglio netto sotto il collo (piano perpendicolare all'asse del viso, `cut`
    altezze-viso sotto il mento) e collo non piu' largo di `neck_ratio` volte gli zigomi
    (234-454), la misura di proporzioni-collo.md. Il colletto sfrangiato e le pennellate che
    escono di lato dal collo cadono qui."""
    X = np.asarray(X, np.float64)
    axis = X[152] - X[10]
    fh = np.linalg.norm(axis)
    axis /= fh
    d = (xyz - X[152]) @ axis
    keep = d <= cut * fh
    if neck_ratio:
        xa = X[454] - X[234]
        zyg = np.linalg.norm(xa)
        lat = np.abs((xyz - (X[234] + X[454]) / 2) @ (xa / zyg))
        keep &= ~((d > 0) & (lat > 0.5 * neck_ratio * zyg * tol))
    return keep


def outliers(xyz, k=8, sigma=3.0):
    """Splat isolati (frammenti staccati): distanza media dai k vicini oltre media + sigma*dev."""
    from scipy.spatial import cKDTree
    d, _ = cKDTree(xyz).query(xyz, k=k + 1)
    m = d[:, 1:].mean(1)
    return m > m.mean() + sigma * m.std()


def render(model, R, t, f, w, h, bg=(1.0, 1.0, 1.0), K=None):
    """Rende un modello (xyz, scale, quat, rgb, alpha) con camera OpenCV. Ritorna RGB uint8 e alpha."""
    import torch
    from gsplat import rasterization
    xyz, sc, q, rgb, al = (torch.tensor(np.asarray(a), dtype=torch.float32, device="cuda") for a in model)
    V = torch.tensor(np.r_[np.c_[R, t], [[0, 0, 0, 1]]], dtype=torch.float32, device="cuda")
    K = torch.tensor(G.K_of(f, w, h) if K is None else K, dtype=torch.float32, device="cuda")
    with torch.no_grad():
        out, a, _ = rasterization(xyz, q, sc, al.reshape(-1), rgb, V[None], K[None], w, h, sh_degree=None)
        img = out[0] + (1 - a[0]) * torch.tensor(bg, dtype=torch.float32, device="cuda")  # colore premoltiplicato
    return (img.clamp(0, 1).cpu().numpy() * 255).astype(np.uint8), a[0, ..., 0].cpu().numpy()


def frame_kind(name):
    """photo (foto della scansione), video, extra (foto in piu' per la pelle), shape (solo forma)."""
    for k in ("video", "extra", "shape"):
        if name.startswith(k + "-"):
            return k
    return "photo"


def shrink_extras(fdir, names, long_side=1920):
    """Le foto in piu' arrivano a 7-12 MP: si portano alla scala dei fotogrammi della scansione."""
    for n in names:
        if frame_kind(n) in ("extra", "shape"):
            p = os.path.join(fdir, n)
            im = cv2.imread(p)
            s = long_side / max(im.shape[:2])
            if s < 1:
                cv2.imwrite(p, cv2.resize(im, None, fx=s, fy=s, interpolation=cv2.INTER_AREA), [cv2.IMWRITE_JPEG_QUALITY, 95])


def poses_turn(paths, names, lms, sizes):
    """Telefono fermo, testa che gira: bundle adjustment sui punti del viso. Una focale per
    sorgente (foto della scansione, video, e ogni foto in piu': camere diverse)."""
    obs = np.array([[[x * w, y * h] for x, y, _ in lms[p]] for p, (w, h) in zip(paths, sizes)])
    kinds = [frame_kind(n) for n in names]
    src, f0, first = [], [], {}
    for k, (n, kind) in enumerate(zip(names, kinds)):
        key = kind if kind in ("photo", "video") else n
        if key not in first:
            first[key] = len(f0)
            mm = 30 if kind in ("photo", "video") else 26  # frontale dell'iPhone ~30 mm eq, posteriore ~26
            f0.append(mm / 43.2666 * math.hypot(*sizes[k]))
        src.append(first[key])
    asym = [abs(o[1, 0] - (o[468, 0] + o[473, 0]) / 2) / np.linalg.norm(o[468] - o[473]) for o in obs]
    fr = [k for k, n in enumerate(names) if "frontale" in n] or [k for k in range(len(names)) if kinds[k] in ("photo", "video")]
    ref = min(fr, key=lambda k: asym[k])
    X0 = G.init_points(lms[paths[ref]], *sizes[ref])
    X, rv, tv, f, rms = G.bundle_adjust(obs, sizes, src, f0, X0)
    per = [float(np.sqrt(np.mean(np.sum((G.project(X, rv[k], tv[k], f[src[k]], *sizes[k]) - obs[k]) ** 2, 1)))) for k in range(len(paths))]
    bad = [k for k, e in enumerate(per) if e > max(8.0, 3 * np.median(per)) and k != ref]
    good = [k for k in range(len(paths)) if k not in bad]
    if bad:
        log(f"scarto {len(bad)} fotogrammi con errore alto ({[names[k] for k in bad][:6]}), rifaccio il bundle adjustment")
        ref = good.index(ref)
        obs, sizes, src = obs[good], [sizes[k] for k in good], [src[k] for k in good]
        X, rv, tv, f, rms = G.bundle_adjust(obs, sizes, src, list(f), X)
    X, Rs, ts = G.to_head_frame(X, rv, tv, ref)
    Ks = [G.K_of(f[src[k]], *sizes[k]) for k in range(len(src))]
    f35 = {names[g]: float(f[src[i]] / math.hypot(*sizes[i]) * 43.2666) for i, g in enumerate(good)}
    return good, ref, X, Rs, ts, Ks, obs, {"ba_rms_px": rms, "dropped": [names[k] for k in bad], "f35_per_frame": f35}


def poses_orbit(paths, names, lms, sizes, work):
    """Persona ferma, camera che le gira attorno: lo sfondo e' coerente e aiuta, quindi SfM
    (pycolmap, SIFT su CPU) sui fotogrammi interi. Poi i punti del viso si triangolano con
    quelle pose e danno il riferimento della testa (assi dagli occhi e dal mento, metri
    dalla distanza interpupillare), lo stesso del modo turn."""
    import pycolmap
    img_dir = os.path.join(work, "sfm_images")
    os.makedirs(img_dir, exist_ok=True)
    for p in paths:
        shutil.copy(p, img_dir)
    db = os.path.join(work, "sfm.db")
    if os.path.exists(db):
        os.remove(db)
    opts = pycolmap.ImageReaderOptions()
    opts.camera_model = "SIMPLE_PINHOLE"
    pycolmap.extract_features(db, img_dir, camera_mode=pycolmap.CameraMode.PER_FOLDER, reader_options=opts)
    if len(paths) <= 150:
        pycolmap.match_exhaustive(db)
    else:
        pycolmap.match_sequential(db)
    recs = pycolmap.incremental_mapping(db, img_dir, os.path.join(work, "sfm"))
    rec = max(recs.values(), key=lambda r: r.num_reg_images())
    log(f"SfM: {rec.num_reg_images()}/{len(paths)} fotogrammi registrati, {rec.num_points3D()} punti")
    pose = {}
    for im in rec.images.values():
        cfw = im.cam_from_world
        cfw = cfw() if callable(cfw) else cfw
        M = np.asarray(cfw.matrix())
        cam = rec.cameras[im.camera_id]
        fpx, cx, cy = cam.params[:3]
        pose[im.name] = (M[:, :3], M[:, 3], np.array([[fpx, 0, cx], [0, fpx, cy], [0, 0, 1.0]]))
    good = [k for k, p in enumerate(paths) if os.path.basename(p) in pose]
    obs = {k: np.array([[x * sizes[k][0], y * sizes[k][1]] for x, y, _ in lms[paths[k]]]) for k in good if lms[paths[k]] is not None}
    Ps = {}
    for k in obs:
        R, t, K = pose[os.path.basename(paths[k])]
        Ps[k] = K @ np.c_[R, t]
    # punti del viso triangolati (DLT) dai fotogrammi registrati in cui il viso c'e'
    X = np.zeros((478, 3))
    for j in range(478):
        A = []
        for k, o in obs.items():
            P = Ps[k]
            A += [o[j, 0] * P[2] - P[0], o[j, 1] * P[2] - P[1]]
        _, _, Vt = np.linalg.svd(np.array(A))
        X[j] = Vt[-1, :3] / Vt[-1, 3]
    xa = X[473] - X[468]
    s = G.IOD_M / np.linalg.norm(xa)
    xa /= np.linalg.norm(xa)
    ya = X[152] - X[10]
    ya -= xa * (ya @ xa)
    ya /= np.linalg.norm(ya)
    Rh = np.stack([xa, ya, np.cross(xa, ya)])
    o = X.mean(0)
    Xh = s * (X - o) @ Rh.T
    Rs, ts, Ks = [], [], []
    for k in good:
        R, t, K = pose[os.path.basename(paths[k])]
        Rs.append(R @ Rh.T)
        ts.append(s * (R @ o + t))
        Ks.append(K)
    asym = {k: abs(v[1, 0] - (v[468, 0] + v[473, 0]) / 2) / np.linalg.norm(v[468] - v[473]) for k, v in obs.items()}
    ref = good.index(min(asym, key=asym.get))
    rms = []
    for i, k in enumerate(good):
        if k in obs:
            c = Xh @ Rs[i].T + ts[i]
            pr = (c[:, :2] / c[:, 2:]) * Ks[i][0, 0] + Ks[i][:2, 2]
            rms.append(np.sqrt(np.mean(np.sum((pr - obs[k]) ** 2, 1))))
    obs_list = np.array([obs.get(k, np.full((478, 2), np.nan)) for k in good])
    return good, ref, Xh, np.array(Rs), np.array(ts), Ks, obs_list, {"ba_rms_px": float(np.median(rms)) if rms else None, "sfm_registered": len(good)}


def run(job):
    J = json.load(open(os.path.join(job, "job.json")))
    mode = J.get("mode", "turn")
    fdir, out = os.path.join(job, "frames"), os.path.join(job, "out")
    os.makedirs(out, exist_ok=True)
    names = sorted(n for n in os.listdir(fdir) if n.lower().endswith((".jpg", ".jpeg", ".png")) and not n.startswith("video-"))
    if J.get("video") and J.get("video_frames", 0) > 0:
        names += extract_video(os.path.join(job, J["video"]), J["video_frames"], fdir)
    shrink_extras(fdir, names)
    hold = set(J.get("holdout", []))
    names = [n for n in names if n not in hold]
    paths = [os.path.join(fdir, n) for n in names]
    log(f"modo {mode}: {len(paths)} fotogrammi per costruire, {len(hold)} tenuti fuori")
    lms = detect_all(paths)
    if mode != "orbit":  # nel giro attorno serve anche la nuca, dove il viso non c'e'
        keep_idx = [k for k, p in enumerate(paths) if lms[p] is not None]
        paths, names = [paths[k] for k in keep_idx], [names[k] for k in keep_idx]
    sizes = [cv2.imread(p).shape[1::-1] for p in paths]
    if mode == "orbit":
        good, ref, X, Rs, ts, Ks, obs, info = poses_orbit(paths, names, lms, sizes, job)
    else:
        good, ref, X, Rs, ts, Ks, obs, info = poses_turn(paths, names, lms, sizes)
    paths, names, sizes = [paths[k] for k in good], [names[k] for k in good], [sizes[k] for k in good]
    log("pose:", json.dumps({k: v for k, v in info.items() if k != "f35_per_frame"}))
    kinds = [frame_kind(n) for n in names]
    yaws = [G.yaw_deg(R) for R in Rs]
    probs, segmodel = segment_all(paths)
    keep = "bust" if mode == "orbit" else J.get("keep", "auto")
    iou = None
    if keep == "auto":
        scan = [k for k in range(len(paths)) if kinds[k] in ("photo", "video")]
        static, iou = torso_static([(probs[paths[k]] > 0.5).astype(np.uint8) for k in scan], [yaws[k] for k in scan], [obs[k] for k in scan])
        keep = "head" if static else "bust"
    log(f"tengo {keep} (IoU busto {iou}), segmentazione {segmodel}")
    s = float(J.get("scale", 0.5))
    cut = float(J.get("cut", 0.3))
    # le foto "shape" entrano solo nelle pose e nella forma (punti del viso), mai nel colore
    tr = [k for k in range(len(paths)) if kinds[k] != "shape"]
    imgs, labs, Kt, Rt, tt = [], [], [], [], []
    for k in tr:
        p = paths[k]
        im = cv2.cvtColor(cv2.imread(p), cv2.COLOR_BGR2RGB)
        lab = labels_for(probs[p], obs[k], keep, cut) if keep == "head" else (probs[p] > 0.5).astype(np.uint8)
        w, h = int(sizes[k][0] * s), int(sizes[k][1] * s)
        imgs.append(cv2.resize(im, (w, h), interpolation=cv2.INTER_AREA))
        labs.append(cv2.resize(lab, (w, h), interpolation=cv2.INTER_NEAREST))
        K = np.array(Ks[k], dtype=np.float64)
        K[:2] *= s
        Kt.append(K)
        Rt.append(Rs[k])
        tt.append(ts[k])
    rt = tr.index(ref)
    depths, vinfo = None, {}
    parse = J.get("parse") == "sapiens"
    if parse:
        import head3d_prior as VG

        def apply_parse(ims, ls, tag):
            ks = VG.sapiens_parse(ims, log)
            for k in range(len(ls)):
                ls[k] = VG.parse_labels(ls[k], ks[k])
            pick = np.linspace(0, len(ims) - 1, min(4, len(ims))).astype(int)
            cv2.imwrite(os.path.join(out, f"parse_{tag}.jpg"), cv2.cvtColor(np.hstack([cv2.resize(
                np.where((ls[k] == 1)[..., None], ims[k], ims[k] // 4).astype(np.uint8), (240, 320)) for k in pick]), cv2.COLOR_RGB2BGR))
        apply_parse(imgs, labs, "foto")
    pose_src, depth_reg = J.get("poses", "mediapipe"), float(J.get("depth_reg", 0.0))
    if pose_src == "vggt" or (depth_reg > 0 and J.get("depth_from", "sapiens") == "vggt"):
        import head3d_prior as VG
        Rv, tv, diff, depths = VG.poses_and_depth(imgs, labs, [kinds[k] for k in tr], Rt, tt, log, int(J.get("vggt_chunk", 90)))
        vinfo = {"vggt_vs_mediapipe_deg": {"median": float(np.median(diff)), "p90": float(np.percentile(diff, 90)), "max": float(diff.max())}}
        if pose_src == "vggt":
            # dove VGGT si discosta di oltre 10 gradi dai punti del viso e' lui a sbagliare (maschera povera, nuca): resta la posa del bundle adjustment
            far = diff > float(J.get("vggt_max_deg", 10.0))
            Rt = [Rt[k] if far[k] else Rv[k] for k in range(len(Rt))]
            tt = [tt[k] if far[k] else tv[k] for k in range(len(tt))]
            vinfo["vggt_kept_mediapipe"] = [names[tr[k]] for k in np.flatnonzero(far)]
        log("VGGT:", json.dumps(vinfo)[:600])
    if depth_reg > 0:
        src = J.get("depth_from", "sapiens")
        if src == "sapiens":
            import head3d_prior as VG
            depths = VG.sapiens_depth(imgs, labs, log)
        depths, corr = VG.landmark_fit(depths, X, Kt, Rt, tt)
        vinfo.update(depth_from=src, depth_landmark_corr={"median": float(np.median(corr)), "p10": float(np.percentile(corr, 10))})
        log("prior di profondita':", json.dumps(vinfo.get("depth_landmark_corr")))
    center, half = ([0, -0.02, 0.07], 0.2) if keep == "head" else ([0, 0.1, 0.07], 0.36)
    res = int(J.get("hull_res", 160))
    # nel giro attorno le viste sono tante e da tutti i lati: un errore di posa di qualche pixel
    # basta a far cadere un voxel vero sullo sfondo in due viste, quindi tolleranza piu' larga
    bg_frac = float(J.get("hull_bg_frac", 0.1 if mode == "orbit" else 0.03))
    pts, nocc = visual_hull(labs, Kt, Rt, tt, center, half, res, "cuda", bg_frac)
    if len(pts) == 0:
        raise SystemExit("visual hull vuoto: pose o maschere non coerenti (vedi train_preview e report)")
    voxel = 2 * half / (res - 1)
    log(f"visual hull: {nocc} voxel pieni, {len(pts)} in superficie (voxel {voxel * 1000:.1f} mm)")
    c = pts @ Rt[rt].T + tt[rt]
    K = Kt[rt]
    u = np.clip((K[0, 0] * c[:, 0] / c[:, 2] + K[0, 2]).astype(int), 0, imgs[rt].shape[1] - 1)
    v = np.clip((K[1, 1] * c[:, 1] / c[:, 2] + K[1, 2]).astype(int), 0, imgs[rt].shape[0] - 1)
    init_rgb = imgs[rt][v, u] / 255.0
    max_scale = float(J.get("max_scale", 0.02))
    neck = J.get("neck_ratio") if keep == "head" else None

    def keep_fn(xyz_t, scales_t):
        import torch
        bg, fg, ig = votes(xyz_t, labs, Kt, Rt, tt)
        k = (bg <= max(1, (bg_frac + 0.02) * len(labs))) & (fg >= ig) & (scales_t.max(1).values <= max_scale)
        if keep == "head":
            k &= torch.from_numpy(geo_keep(xyz_t.detach().cpu().numpy(), X, cut, neck)).to(xyz_t.device)
        return k

    # prior generativo (FaceLift): viste finte solo oltre la copertura delle foto, a peso basso; fuori dal visual hull
    # e dai voti di potatura, cosi' dove le foto vedono decidono le foto
    T_imgs, T_labs, T_K, T_R, T_t, T_w, fixed = list(imgs), list(labs), list(Kt), list(Rt), list(tt), [1.0] * len(imgs), []
    if J.get("prior_splat"):
        import head3d_prior as VG

        def det(img):
            tmp = os.path.join(out, "_prior_front.png")
            cv2.imwrite(tmp, cv2.cvtColor(img, cv2.COLOR_RGB2BGR))
            return detect_all([tmp])[tmp]
        pm, pres = VG.align_prior(VG.read_ply(os.path.join(job, J["prior_splat"])), json.load(open(os.path.join(job, J["prior_cam"]))), X, det, log)
        size = int(J.get("prior_size", 768))
        yaws = [float(y) for y in J.get("prior_yaws", [-150, -115, -90, -75, -60, 60, 75, 90, 115, 150, 180])]
        for R, tv_, f in turntable_views(X, yaws, size, 26.0):
            K = np.array([[f, 0, size / 2], [0, f, size / 2], [0, 0, 1]], np.float64)
            im, a, _ = VG.render_depth(pm, R, tv_, K, size, size)
            fixed.append(len(T_imgs))
            c3 = np.asarray(X) @ R.T + tv_
            lm_px = np.c_[c3[:, 0] / c3[:, 2] * f + size / 2, c3[:, 1] / c3[:, 2] * f + size / 2]
            # il prior ha anche spalle e giacca: sotto il taglio del mento si ignora, come nelle foto
            lab = labels_for(a, lm_px, keep, cut) if keep == "head" else (a > 0.5).astype(np.uint8)
            T_imgs.append(im); T_labs.append(lab); T_K.append(K); T_R.append(R); T_t.append(tv_)
            T_w.append(float(J.get("prior_weight", 0.2)))
        if parse:
            sub = [T_imgs[k] for k in fixed]
            subl = [T_labs[k] for k in fixed]
            apply_parse(sub, subl, "prior")
            for j, k in enumerate(fixed):
                T_labs[k] = subl[j]
        vinfo.update(prior_views=len(yaws), prior_align_mm=pres * 1000)
        cv2.imwrite(os.path.join(out, "prior_views.jpg"), cv2.cvtColor(np.hstack([cv2.resize(T_imgs[k], (256, 256)) for k in fixed]), cv2.COLOR_RGB2BGR))
    bind, flame_fit = None, None
    if J.get("flame"):
        import head3d_flame as HF
        dense = None
        if J.get("p3dmm"):
            # Pixel3DMM gira nel venv di LAM (pytorch3d): ritagli dai punti del viso, corrispondenze vertice -> pixel
            import subprocess
            import head3d_p3dmm as P3
            cj, npz = os.path.join(out, "p3dmm_crops.json"), os.path.join(out, "p3dmm.npz")
            json.dump([{"path": paths[k], "box": P3.crop_box(obs[k])} for k in tr], open(cj, "w"))
            subprocess.run([J.get("p3dmm_py", r"C:\Users\zorah\lam\venv\Scripts\python.exe"),
                            os.path.join(os.path.dirname(os.path.abspath(__file__)), "head3d_p3dmm.py"), cj, npz], check=True)
            z = np.load(npz)
            dense = [(z[f"v{j}"], z[f"p{j}"] * s, float(z[f"s{j}"]) * s) for j in range(len(tr))] + [None] * len(fixed)
        flame_fit = HF.fit(HF.load_flame(J.get("flame_dir", r"C:\Users\zorah\flame")), X, T_labs, T_K, T_R, T_t, log,
                           T_w if fixed else None, lap_w=float(J.get("flame_lap", 0.1)), dense=dense,
                           dense_w=float(J.get("p3dmm_weight", 0.01)))
        bind = HF.Binding(flame_fit["V"], flame_fit["F"])
        HF.write_obj(os.path.join(out, "flame.obj"), flame_fit["V"], flame_fit["F"])
        vinfo["flame"] = flame_fit["info"]
    splat = os.path.join(out, "model.splat")
    if J.get("reuse") and os.path.exists(splat):
        model, dr = G.read_splat(splat), np.zeros((1, 3))
        log("riuso lo splat gia' addestrato")
    else:
        import torch
        params, (dr, dt, ca, cb) = train(T_imgs, T_labs, T_K, T_R, T_t, pts, init_rgb, voxel, half, int(J.get("iters", 7000)), rt,
                                         bool(J.get("pose_opt", True)), keep_fn, float(J.get("opacity_reg", 0.0)),
                                         J.get("strategy", "default"), int(J.get("sh_degree", 1)), float(J.get("scale_reg", 0.0)),
                                         int(J.get("cap_max", 0)), (depths + [None] * len(fixed)) if depths else None, depth_reg,
                                         T_w if fixed else None, fixed, bind,
                                         (float(J.get("flame_pos_reg", 0.01)), float(J.get("flame_scale_reg", 1.0))))
        with torch.no_grad():
            kf = keep_fn(params["means"], torch.exp(params["scales"])).cpu().numpy()
        rgb = np.clip(0.5 + G.C0 * params["sh0"][:, 0].cpu().numpy(), 0, 1)
        model = (params["means"].cpu().numpy(), np.exp(params["scales"].cpu().numpy()), params["quats"].cpu().numpy(), rgb,
                 1 / (1 + np.exp(-params["opacities"].cpu().numpy())))
        model = tuple(a[kf] for a in model)
        iso = outliers(model[0])
        model = tuple(a[~iso] for a in model)
        log(f"ultima potatura: {int((~kf).sum())} smentiti, {int(iso.sum())} isolati")
        if bind is not None:
            # avatar animabile: splat nel riferimento dei triangoli + FLAME (forma, espressione, spostamenti, similarita')
            sel = np.flatnonzero(kf)[~iso]
            np.savez_compressed(os.path.join(out, "avatar.npz"), binding=params["binding"].cpu().numpy()[sel].astype(np.int32),
                                means=params["local_means"].cpu().numpy()[sel], scales=params["local_scales"].cpu().numpy()[sel],
                                quats=params["local_quats"].cpu().numpy()[sel], rgb=rgb[sel] if len(rgb) == len(kf) else rgb,
                                opacity=1 / (1 + np.exp(-params["opacities"].cpu().numpy()[sel])),
                                **{k: np.asarray(flame_fit[k]) for k in ("V", "F", "beta", "psi", "offsets_mm", "scale", "R", "t")})
        G.write_splat(splat, *model)
    n = len(model[0])
    json.dump({"points": X.tolist(), "center": X.mean(0).tolist(), "mirror": False, "units": "m"}, open(os.path.join(out, "landmarks.json"), "w"))
    w, h = sizes[ref]
    im, a = render(model, Rs[ref], ts[ref], None, w, h, K=np.array(Ks[ref], dtype=np.float64))
    cv2.imwrite(os.path.join(out, "frontal.png"), np.dstack([cv2.cvtColor(im, cv2.COLOR_RGB2BGR), (a * 255).astype(np.uint8)]))
    prev = []
    for k in np.linspace(0, len(tr) - 1, 4).astype(int):
        r, _ = render(model, Rt[k], tt[k], None, labs[k].shape[1], labs[k].shape[0], bg=(0.5, 0.5, 0.5), K=Kt[k])
        prev.append(np.vstack([imgs[k], np.stack([labs[k] * 120] * 3, -1).astype(np.uint8), r]))
    hh = min(p.shape[0] for p in prev)
    cv2.imwrite(os.path.join(out, "train_preview.jpg"), cv2.cvtColor(np.hstack([cv2.resize(p, (int(p.shape[1] * hh / p.shape[0]), hh)) for p in prev]), cv2.COLOR_RGB2BGR))
    rep = {"mode": mode, "frames": names, "kinds": {k: kinds.count(k) for k in set(kinds)}, "ref": names[ref], **info, "keep": keep, "torso_iou": iou,
           "segmentation": segmodel, "poses": pose_src, "depth_reg": depth_reg, "parse": J.get("parse"), **vinfo, "splats": n, "yaw_range": [min(yaws), max(yaws)], "pose_fix_deg_max": float(np.degrees(np.abs(dr).max())),
           "seconds": time.time() - T0}
    json.dump(rep, open(os.path.join(out, "report.json"), "w"), indent=1)
    log("fatto", json.dumps({k: rep[k] for k in ("mode", "ba_rms_px", "keep", "splats", "yaw_range", "kinds")}))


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


# --- video e tavola per l'occhio di Attilio ---------------------------------------------------

def head_frame(pts):
    """Riferimento della testa dai punti del viso: x fra gli angoli esterni degli occhi, y dalla fronte al mento,
    z verso la nuca (la camera guarda il viso da davanti). Torna R (mondo -> camera frontale), centro, altezza viso."""
    P = np.asarray(pts, dtype=np.float64)
    c = P.mean(0)
    x = P[263] - P[33]
    x /= np.linalg.norm(x)
    fy = P[152] - P[10]
    y = fy - x * (x @ fy)
    y /= np.linalg.norm(y)
    R = np.stack([x, y, np.cross(x, y)])
    if (R @ (P[1] - c))[2] > 0:  # la punta del naso deve stare verso la camera
        R = np.diag([-1.0, 1.0, -1.0]) @ R
    return R, c, float(np.linalg.norm(fy))


def turntable_views(pts, yaws, size, f35=50.0):
    """Pose (R, t, f) di una camera che gira attorno alla testa sul suo asse verticale, alla stessa distanza."""
    R0, c, fh = head_frame(pts)
    f = size * f35 / 36.0
    # asse del giro dentro la testa, non sulla superficie del viso (la media dei punti): girando attorno
    # al viso la nuca viene verso la camera e a 75 gradi la testa esce dal quadro. In altezza il centro del viso:
    # i capelli ricci salgono quanto il collo scende
    aim = c + R0[2] * 0.55 * fh
    d = f * 2.8 * fh / size      # nel quadro stanno 2,8 altezze del viso: capelli, collo e colletto
    out = []
    for th in yaws:
        a = np.radians(th)
        Ry = np.array([[np.cos(a), 0, np.sin(a)], [0, 1, 0], [-np.sin(a), 0, np.cos(a)]])
        R = Ry @ R0
        out.append((R, -R @ aim + np.array([0, 0, d]), f))
    return out


def turntable_yaws(seconds=9.0, fps=30, amp=75.0):
    """Da -amp a +amp e ritorno, rallentando agli estremi."""
    n = int(seconds * fps)
    return [-amp * math.cos(2 * math.pi * k / n) for k in range(n)]


def write_mp4(path, frames, fps=30):
    import imageio_ffmpeg
    h, w = frames[0].shape[:2]
    wr = imageio_ffmpeg.write_frames(path, (w, h), fps=fps, codec="libx264", pix_fmt_out="yuv420p", quality=8, macro_block_size=8)
    wr.send(None)
    for fr in frames:
        wr.send(np.ascontiguousarray(fr))
    wr.close()


def label(img, text, scale=1.3):
    out = img.copy()
    cv2.putText(out, text, (24, 54), cv2.FONT_HERSHEY_SIMPLEX, scale, (0, 0, 0), 5)
    cv2.putText(out, text, (24, 54), cv2.FONT_HERSHEY_SIMPLEX, scale, (255, 255, 255), 2)
    return out


def media(job):
    """giro-nuovo.mp4, giro-affiancato.mp4 (sinistra il modello da battere), tavola-pose.jpg in out/media."""
    from face_pose import estimate
    J = json.load(open(os.path.join(job, "job.json")))
    out = os.path.join(job, "out")
    mdir = os.path.join(out, "media")
    os.makedirs(mdir, exist_ok=True)
    new = (G.read_splat(os.path.join(out, "model.splat")), json.load(open(os.path.join(out, "landmarks.json")))["points"])
    old = None
    if J.get("old_splat"):
        old = (G.read_splat(os.path.join(job, J["old_splat"])), json.load(open(os.path.join(job, J["old_landmarks"])))["points"])
    size, grey = 1080, (0.5, 0.5, 0.5)
    yaws = turntable_yaws()
    views = {"nuovo": turntable_views(new[1], yaws, size)}
    if old:
        views["predefinito"] = turntable_views(old[1], yaws, size)
    solo, pair = [], []
    for k, th in enumerate(yaws):
        R, t, f = views["nuovo"][k]
        a, _ = render(new[0], R, t, f, size, size, bg=grey)
        solo.append(a)
        if old:
            R, t, f = views["predefinito"][k]
            b, _ = render(old[0], R, t, f, size, size, bg=grey)
            pair.append(np.hstack([label(b, f"installato  {th:+.0f}"), label(a, "nuovo")]))
    write_mp4(os.path.join(mdir, "giro-nuovo.mp4"), solo)
    if pair:
        write_mp4(os.path.join(mdir, "giro-affiancato.mp4"), pair)
    # tavola: installato | nuovo | fotogramma vero alla posa stimata dai punti del vero, 1x, senza schiarire
    ev = json.load(open(os.path.join(out, "eval.json"))) if os.path.exists(os.path.join(out, "eval.json")) else {}
    paths = [os.path.join(job, "frames", n) for n in J.get("holdout", [])]
    lms = detect_all(paths)
    rows = []
    for p in paths:
        if lms[p] is None:
            continue
        name = os.path.basename(p)
        real = cv2.cvtColor(cv2.imread(p), cv2.COLOR_BGR2RGB)
        h, w = real.shape[:2]
        lm2 = np.array([[x * w, y * h] for x, y, _ in lms[p]])
        cx, cy = lm2.mean(0)
        half = int(0.95 * max(np.ptp(lm2[:, 0]), np.ptp(lm2[:, 1])))
        cy += 0.25 * half  # scende un po': mento e collo
        x0, y0 = int(max(0, cx - half)), int(max(0, cy - half))
        x1, y1 = int(min(w, cx + half)), int(min(h, cy + half))
        panels = [label(real[y0:y1, x0:x1], name.rsplit(".", 1)[0], 1.0)]
        for key, tag, m in (("vecchio", "installato", old), ("nuovo", "nuovo", new)):
            if m is None:
                continue
            o = estimate(lm2.tolist(), m[1], w, h)
            im, _ = render(m[0], np.array(o["R"]).reshape(3, 3), np.array(o["t"]), o["f_px"], w, h, bg=grey)
            e = ev.get(name, {}).get(key, {})
            rr = e.get("render_rms_px")
            txt = "render -" if rr is None else f"render {rr:.1f} px ({e['render_pct_iod']:.1f}% IPD)"
            panels.append(label(im[y0:y1, x0:x1], tag, 1.0))
            panels[-1] = np.vstack([panels[-1], np.full((70, panels[-1].shape[1], 3), 255, np.uint8)])
            cv2.putText(panels[-1], txt, (16, panels[-1].shape[0] - 22), cv2.FONT_HERSHEY_SIMPLEX, 1.0, (0, 0, 0), 2)
        panels[0] = np.vstack([panels[0], np.full((70, panels[0].shape[1], 3), 255, np.uint8)])
        cv2.putText(panels[0], "fotogramma vero (tenuto fuori)", (16, panels[0].shape[0] - 22), cv2.FONT_HERSHEY_SIMPLEX, 1.0, (0, 0, 0), 2)
        hh = min(x.shape[0] for x in panels)
        # installato | nuovo | foto vera: il confronto che conta sta accanto, il vero chiude la riga (richiesta del 18/12)
        rows.append(np.hstack([x[:hh] for x in panels[1:] + panels[:1]]))
    if rows:
        W = max(r.shape[1] for r in rows)
        rows = [np.hstack([r, np.full((r.shape[0], W - r.shape[1], 3), 255, np.uint8)]) for r in rows]
        cv2.imwrite(os.path.join(mdir, "tavola-pose.jpg"), cv2.cvtColor(np.vstack(rows), cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 92])
    log("media:", sorted(os.listdir(mdir)))


if __name__ == "__main__":
    {"run": run, "eval": eval_, "media": media}[sys.argv[1]](sys.argv[2])
