"""head3d: modello 3D della testa (gaussian splat) da una scansione refs/scan-* del telefono.

  bun run lab head3d <progetto> <cartella-scan> [--frames-from-video N] [--name X] [--keep auto|head|bust]

Sul Mac solo i file: la cartella si impacchetta, il calcolo gira sul PC di casa (RTX 3090,
scripts/lab/head3d_worker.py nel venv C:\\Users\\zorah\\head3d\\venv) e tornano indietro lo splat,
i 478 punti 3D e il render frontale. Si installano nei refs del progetto come
3d-<nome>.splat / 3d-<nome>-landmarks.json / 3d-<nome>-frontale.png, cioe' quello che
/api/model3d gia' legge; il modello piu' recente diventa il predefinito.
Tre fotogrammi (frontale, ~45, ~60 gradi) restano fuori dalla costruzione e servono alla prova:
il vecchio modello e il nuovo resi nella loro posa, accanto al vero, con l'errore dei punti.
Solo libreria standard: il python3 del Mac non ha scipy.
"""
import glob, json, os, re, shutil, subprocess, sys, tarfile, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
REMOTE = r"C:\Users\zorah\head3d"
CODE = [os.path.join(HERE, "head3d_worker.py"), os.path.join(HERE, "head3d_geom.py"), os.path.join(HERE, "head3d_prior.py"), os.path.join(HERE, "head3d_flame.py"), os.path.join(HERE, "head3d_p3dmm.py"),
        os.path.join(REPO, "scripts", "face_pose.py"), os.path.join(REPO, "scripts", "face_landmarks.py")]
TASK_CANDIDATES = [os.path.join(REPO, "tmp-lab", "seg", "face_landmarker.task"), os.path.join(REPO, "tmp-lab", "profile-3d", "face_landmarker.task")]
SSH = ["-o", "ControlPath=none", "-o", "ConnectTimeout=10"]


def project_data(project):
    reg = json.load(open(os.path.expanduser("~/Darkroom/projects.json")))
    for p in reg:
        if project in (p.get("id"), p.get("name")):
            return os.path.join(p["root"], "data")
    raise SystemExit(f"progetto non trovato nel registro: {project}")


def scan_mode(scan_dir):
    """'orbit' se e' un giro della camera attorno alla persona ferma (scan.json {"mode": "orbit"},
    o cartella *-orbita), altrimenti 'turn' (telefono fermo, testa che gira). Le due catture
    vogliono pose diverse: SfM sullo sfondo coerente contro bundle adjustment sui punti del viso."""
    p = os.path.join(scan_dir, "scan.json")
    if os.path.exists(p):
        try:
            m = json.load(open(p)).get("mode")
        except (ValueError, AttributeError):
            m = None
        if m in ("orbit", "orbita"):
            return "orbit"
        if m in ("turn", "head", "testa"):
            return "turn"
    return "orbit" if os.path.basename(scan_dir.rstrip("/")).endswith("-orbita") else "turn"


def expand(patterns, base):
    """Glob relativi alla cartella dei refs (o assoluti), in ordine, senza doppioni."""
    out = []
    for pat in patterns or []:
        for f in sorted(glob.glob(pat if os.path.isabs(pat) else os.path.join(base, pat))):
            if f not in out:
                out.append(f)
    return out


def pick_holdout(names):
    """Frontale di mezzo, poi il primo girato di 45 e di 60 gradi senza su/giu'."""
    front = [n for n in names if "frontale" in n]
    out = [front[len(front) // 2]] if front else []
    for deg in ("45", "60"):
        m = [n for n in names if re.search(rf"girato-(sx|dx)-{deg}\.(jpe?g|png)$", n)]
        if m:
            out.append(m[0])
    if not out and len(names) >= 6:  # catture senza nomi parlanti (orbita): tre fotogrammi sparsi
        out = [names[len(names) * k // 6] for k in (1, 3, 5)]
    return out


def pc_host():
    if os.environ.get("HEAD3D_PC"):
        return os.environ["HEAD3D_PC"]
    cfg = os.path.expanduser("~/.config/winfleet/config.env")
    if os.path.exists(cfg):
        m = re.search(r'^HOST_SSH="?([^"\n]+)', open(cfg).read(), re.M)
        if m:
            return m.group(1)
    return "zorah@100.92.197.74"


def stage(scan, frames, video, video_frames, holdout, old, opts, dst, extra=(), shape=()):
    """Cartella del lavoro come la vuole il worker: frames/, video, codice, vecchio modello, job.json.
    Le foto in piu' entrano come extra-<nome> (pose, forma e colore) o shape-<nome> (solo pose e forma)."""
    os.makedirs(os.path.join(dst, "frames"))
    for n in frames:
        shutil.copy(os.path.join(scan, "frames", n), os.path.join(dst, "frames", n))
    for prefix, files in (("extra", extra), ("shape", shape)):
        for f in files:
            shutil.copy(f, os.path.join(dst, "frames", f"{prefix}-{os.path.basename(f)}"))
    job = {**opts, "holdout": holdout, "video_frames": video_frames if video else 0}
    if video:
        shutil.copy(video, os.path.join(dst, "video.mp4"))
        job["video"] = "video.mp4"
    code = os.path.join(dst, "code")
    os.makedirs(code)
    for f in CODE:
        shutil.copy(f, code)
    task = next((t for t in TASK_CANDIDATES if os.path.exists(t)), None)
    if task:
        shutil.copy(task, os.path.join(code, "face_landmarker.task"))
    if opts.get("prior"):
        shutil.copy(opts["prior"], os.path.join(dst, "prior.ply"))
        shutil.copy(opts["prior_cam"], os.path.join(dst, "prior_cam.json"))
        job.update(prior_splat="prior.ply", prior_cam="prior_cam.json")
    if old:
        shutil.copy(old[0], os.path.join(dst, "old.splat"))
        shutil.copy(old[1], os.path.join(dst, "old-landmarks.json"))
        job.update(old_splat="old.splat", old_landmarks="old-landmarks.json")
    json.dump(job, open(os.path.join(dst, "job.json"), "w"), indent=1)
    return job


def sh(args, timeout):
    r = subprocess.run(args, timeout=timeout)
    if r.returncode != 0:
        raise SystemExit(f"fallito ({r.returncode}): {' '.join(args)[:200]}")


def cmd_head3d(a):
    data = project_data(a.project)
    scan = a.scan if os.path.isabs(a.scan) else os.path.join(data, "refs", a.scan)
    if not os.path.isdir(os.path.join(scan, "frames")):
        raise SystemExit(f"manca {scan}/frames")
    frames = sorted(n for n in os.listdir(os.path.join(scan, "frames")) if n.lower().endswith((".jpg", ".jpeg", ".png")))
    vids = [os.path.join(scan, n) for n in sorted(os.listdir(scan)) if n.lower().endswith((".mp4", ".mov", ".webm"))]
    video = vids[0] if vids and a.frames_from_video > 0 else None
    holdout = [] if a.no_holdout else ([h.strip() for h in a.holdout.split(",")] if a.holdout else pick_holdout(frames))
    name = a.name or os.path.basename(scan.rstrip("/"))
    refs = os.path.join(data, "refs")
    old = None
    stems = sorted(f[3:-6] for f in os.listdir(refs) if f.startswith("3d-") and f.endswith(".splat") and f[3:-6] != name)
    want = a.old or (stems[0] if stems else None)
    if want and os.path.exists(os.path.join(refs, f"3d-{want}-landmarks.json")):
        old = (os.path.join(refs, f"3d-{want}.splat"), os.path.join(refs, f"3d-{want}-landmarks.json"))
    mode = a.mode if a.mode != "auto" else scan_mode(scan)
    extra, shape = expand(a.extra, refs), expand(a.shape_only, refs)
    opts = {"mode": mode, "keep": a.keep, "cut": a.cut, "iters": a.iters, "scale": a.scale, "pose_opt": not a.no_pose_opt,
            "neck_ratio": a.neck_ratio, "extra": len(extra), "shape": len(shape), "opacity_reg": a.opacity_reg, "max_scale": a.max_scale,
            "strategy": a.strategy, "sh_degree": a.sh_degree, "scale_reg": a.scale_reg, "cap_max": a.cap_max,
            "poses": a.poses, "depth_reg": a.depth_reg, "depth_from": a.depth_from,
            "prior": a.prior and os.path.abspath(os.path.expanduser(a.prior)), "prior_cam": a.prior_cam and os.path.abspath(os.path.expanduser(a.prior_cam)),
            "prior_weight": a.prior_weight, "parse": a.parse}
    if a.p3dmm:
        a.flame = True
        opts.update(p3dmm=True, p3dmm_weight=a.p3dmm_weight)
    if a.flame:
        opts.update(flame=True, flame_lap=a.flame_lap, flame_pos_reg=a.flame_pos_reg, flame_scale_reg=a.flame_scale_reg)
    tmp = tempfile.mkdtemp(prefix="head3d-")
    try:
        job = stage(scan, frames, video, a.frames_from_video, holdout, old, opts, os.path.join(tmp, name), extra, shape)
        print(json.dumps({"scan": scan, "frames": len(frames), "video": bool(video), "holdout": holdout, "old": want if old else None, **opts}), flush=True)
        if a.dry_run:
            return 0
        host, rjob = pc_host(), REMOTE + "\\jobs\\" + name
        tgz = os.path.join(tmp, "job.tar")
        with tarfile.open(tgz, "w") as t:
            t.add(os.path.join(tmp, name), arcname=name)
        sh(["ssh", *SSH, host, f'if not exist {REMOTE}\\jobs mkdir {REMOTE}\\jobs & if exist {rjob} rmdir /s /q {rjob}'], 60)
        sh(["scp", "-q", *SSH, tgz, f"{host}:head3d/jobs/job.tar"], 600)
        sh(["ssh", *SSH, host, f"cd /d {REMOTE}\\jobs && tar -xf job.tar && del job.tar"], 120)
        py = f"{REMOTE}\\venv\\Scripts\\python.exe"
        sh(["ssh", *SSH, host, f"set PYTHONIOENCODING=utf-8&& {py} {rjob}\\code\\head3d_worker.py run {rjob}"], 3600)
        if holdout:
            sh(["ssh", *SSH, host, f"set PYTHONIOENCODING=utf-8&& {py} {rjob}\\code\\head3d_worker.py eval {rjob}"], 1200)
        if not a.no_media:
            sh(["ssh", *SSH, host, f"set PYTHONIOENCODING=utf-8&& {py} {rjob}\\code\\head3d_worker.py media {rjob}"], 1800)
        local = os.path.join(tmp, "out")
        sh(["scp", "-q", "-r", *SSH, f"{host}:head3d/jobs/{name}/out", local], 600)
        result = {"report": json.load(open(os.path.join(local, "report.json")))}
        if os.path.exists(os.path.join(local, "eval.json")):
            result["eval"] = json.load(open(os.path.join(local, "eval.json")))
        boards = os.path.join(os.path.expanduser(a.boards_dir), name)
        os.makedirs(boards, exist_ok=True)
        for f in ("report.json", "eval.json", "train_preview.jpg", "frontal.png"):
            if os.path.exists(os.path.join(local, f)):
                shutil.copy(os.path.join(local, f), boards)
        for sub in ("boards", "media"):
            if os.path.isdir(os.path.join(local, sub)):
                for f in os.listdir(os.path.join(local, sub)):
                    shutil.copy(os.path.join(local, sub, f), boards)
        result["boards"] = boards
        if not a.no_install:
            shutil.copy(os.path.join(local, "model.splat"), os.path.join(refs, f"3d-{name}.splat"))
            shutil.copy(os.path.join(local, "landmarks.json"), os.path.join(refs, f"3d-{name}-landmarks.json"))
            shutil.copy(os.path.join(local, "frontal.png"), os.path.join(refs, f"3d-{name}-frontale.png"))
            result["installed"] = f"{refs}/3d-{name}.*"
        print(json.dumps(result, indent=1))
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


SURFACE_FILES = {"model.glb": ".glb", "model.splat": ".splat", "landmarks.json": "-landmarks.json",
                 "frontal.png": "-frontale.png", "coverage.json": "-coverage.json"}


def install_surface(src, refs, name):
    """Mette nei refs la testa solida di head3d_surface: mesh (.glb, la apre il visore), la stessa superficie
    come dischi (.splat, per sovrapposizione e ottica), punti del viso, render frontale e copertura delle foto.
    Lo .splat si copia per ultimo: il suo mtime decide il predefinito (server/model3d.ts)."""
    missing = [f for f in SURFACE_FILES if not os.path.exists(os.path.join(src, f))]
    if missing:
        raise SystemExit(f"mancano in {src}: {', '.join(missing)}")
    out = []
    for f, suffix in sorted(SURFACE_FILES.items(), key=lambda kv: kv[0] == "model.splat"):
        dst = os.path.join(refs, f"3d-{name}{suffix}")
        shutil.copy(os.path.join(src, f), dst)
        out.append(dst)
    os.utime(out[-1])
    return out


def cmd_head3d_surface(a):
    """Testa solida da un lavoro head3d gia' sul PC (stesse foto, pose e maschere Sapiens): 2DGS -> TSDF -> mesh
    con i colori delle foto, poi il taglio di collo e vestiti. Studio del 18/12 (~/.topics/media/head3d/studio-6)."""
    host = pc_host()
    rjob = f"{REMOTE}\\jobs\\{a.job}"
    py = f"{REMOTE}\\venv\\Scripts\\python.exe"
    sh(["ssh", *SSH, host, f"if not exist {rjob}\\code mkdir {rjob}\\code"], 60)
    sh(["scp", "-q", *SSH, *CODE, os.path.join(HERE, "head3d_surface.py"), f"{host}:head3d/jobs/{a.job}/code/"], 300)
    run = {"prep": "prep", "tsdf": "tsdf", "trim": f"trim {{job}} A3-tsdf-pulito {a.out} {a.keep_min}"}
    for st in [x for x in a.steps.split(",") if x]:
        if st not in run:
            raise SystemExit(f"passo sconosciuto: {st} (prep, tsdf, trim)")
        cmd = run[st].format(job=rjob) if st == "trim" else f"{st} {rjob}"
        sh(["ssh", *SSH, host, f"set PYTHONIOENCODING=utf-8&& {py} {rjob}\\code\\head3d_surface.py {cmd}"], 3600)
    tmp = tempfile.mkdtemp(prefix="head3d-surface-")
    try:
        sh(["scp", "-q", "-r", *SSH, f"{host}:head3d/jobs/{a.job}/surf/{a.out}", tmp], 600)
        local = os.path.join(tmp, a.out)
        result = {"info": json.load(open(os.path.join(local, "info.json")))}
        if not a.no_install:
            result["installed"] = install_surface(local, os.path.join(project_data(a.project), "refs"), a.name)
        print(json.dumps(result, indent=1))
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def add_parser(sub):
    q = sub.add_parser("head3d-surface", help="testa solida (mesh con i colori delle foto) da un lavoro head3d sul PC, installata nei refs")
    q.add_argument("project")
    q.add_argument("job", help="cartella in C:\\Users\\zorah\\head3d\\jobs con frames e job.json di head3d (es. s6-surf)")
    q.add_argument("--name", default="scan-20261208-superficie", help="nome del modello nei refs")
    q.add_argument("--steps", default="prep,tsdf,trim", help="prep (pose, maschere, 2DGS), tsdf (mesh e colori), trim (taglio di collo e vestiti)")
    q.add_argument("--out", default="A5-tagliata-stretta", help="cartella del risultato in surf/")
    q.add_argument("--keep-min", type=float, default=0.85, help="trim: quota minima di viste che vedono testa per tenere un vertice sotto il naso")
    q.add_argument("--no-install", action="store_true", help="non scrive nei refs")
    q.set_defaults(func=cmd_head3d_surface)

    p = sub.add_parser("head3d", help="modello 3D della testa da una scansione refs/scan-* (calcolo sul PC)")
    p.add_argument("project")
    p.add_argument("scan", help="cartella dentro refs/ (es. scan-20261208-1856) o percorso assoluto")
    p.add_argument("--frames-from-video", type=int, default=120, help="fotogrammi in piu' dal video della rotazione (0 = solo le foto)")
    p.add_argument("--holdout", help="fotogrammi tenuti fuori per la prova, separati da virgola (default: frontale, 45, 60)")
    p.add_argument("--no-holdout", action="store_true", help="usa tutti i fotogrammi, niente prova")
    p.add_argument("--name", help="nome del modello nei refs (default: nome della cartella)")
    p.add_argument("--old", help="modello da battere nei refs (default: il primo 3d-*.splat diverso)")
    p.add_argument("--mode", choices=["auto", "turn", "orbit"], default="auto",
                   help="turn: telefono fermo e testa che gira; orbit: camera attorno alla persona ferma (default: da scan.json o *-orbita)")
    p.add_argument("--extra", action="append", help="foto in piu' (glob nei refs) usate anche per il colore; ripetibile")
    p.add_argument("--shape-only", action="append", help="foto in piu' usate solo per pose e forma (altra sessione: barba, capelli); ripetibile")
    p.add_argument("--neck-ratio", type=float, help="collo/zigomi sotto il mento (proporzioni-collo.md: 0,77): toglie cio' che esce di lato")
    p.add_argument("--keep", choices=["auto", "head", "bust"], default="auto",
                   help="head: testa e collo (busto fermo); bust: anche le spalle, se il busto girava con la testa")
    p.add_argument("--cut", type=float, default=0.3, help="in modo head, quante altezze-viso sotto il mento si tiene")
    p.add_argument("--iters", type=int, default=7000)
    # 18/12: col peso 0,01 (predefinito dal 17/12) sopravvive un terzo degli splat (21 mila contro 65 mila) e la pelle diventa velo:
    # stessi dati, render 9,3/26,8/23,7 px contro 6,7/12,6 a peso 0, che rifa' il modello installato. Spento salvo richiesta
    p.add_argument("--opacity-reg", type=float, default=0.0, help="peso che spinge giu' l'opacita' superflua (veli davanti alla pelle); 0 = spento")
    p.add_argument("--max-scale", type=float, default=0.02, help="splat piu' grandi di cosi' (metri) vengono potati")
    p.add_argument("--scale", type=float, default=0.5, help="scala dei fotogrammi per l'addestramento")
    p.add_argument("--strategy", choices=["default", "mcmc"], default="default", help="densificazione di gsplat (mcmc: meno frammenti)")
    p.add_argument("--sh-degree", type=int, default=1, help="colore che cambia con la vista (il .splat ne tiene solo la base: col grado 1 i riflessi della fronte finiscono li' e si buttano)")
    p.add_argument("--scale-reg", type=float, default=0.0, help="spinta verso splat piccoli (in voxel); con mcmc tipico 0,01")
    p.add_argument("--cap-max", type=int, default=0, help="tetto di splat per mcmc (0 = 3 volte l'inizio, almeno 200 mila)")
    p.add_argument("--poses", choices=["mediapipe", "vggt"], default="mediapipe",
                   help="pose delle viste: bundle adjustment sui punti del viso, o VGGT sui fotogrammi con la sola testa (riportato nel riferimento dei punti)")
    p.add_argument("--depth-reg", type=float, default=0.0, help="peso della profondita' come prior (correlazione di Pearson sulla testa); 0 = spento")
    p.add_argument("--depth-from", choices=["sapiens", "vggt"], default="sapiens", help="da dove viene la profondita' del prior")
    p.add_argument("--prior", help="testa intera da un prior generativo (.ply 3DGS, es. FaceLift): viste finte oltre la copertura delle foto")
    p.add_argument("--prior-cam", help="json della camera frontale del prior (w2c, fx, fy, cx, cy, w, h) per allinearlo ai punti del viso")
    p.add_argument("--prior-weight", type=float, default=0.2, help="peso delle viste del prior rispetto a una foto vera")
    p.add_argument("--flame", action="store_true", help="FLAME agganciato (punti del viso + silhouette, come VHAP) e splat legati ai "
                   "suoi triangoli (GaussianAvatars): avatar animabile in out/avatar.npz, posa neutra nel .splat")
    p.add_argument("--p3dmm", action="store_true", help="aggancio FLAME anche sulle UV per pixel di Pixel3DMM (implica --flame; "
                   "gira nel venv di LAM sul PC)")
    p.add_argument("--p3dmm-weight", type=float, default=0.01, help="peso delle corrispondenze dense di Pixel3DMM nell'aggancio")
    p.add_argument("--flame-lap", type=float, default=0.1, help="quanto restano lisci gli spostamenti del FLAME (capelli, collo)")
    p.add_argument("--flame-pos-reg", type=float, default=0.01, help="GaussianAvatars: spinta sugli splat oltre 1 lato di triangolo dalla superficie; 0 = spenta")
    p.add_argument("--flame-scale-reg", type=float, default=1.0, help="GaussianAvatars: spinta sugli splat piu' grandi di 0,6 lati; 0 = spenta")
    p.add_argument("--parse", choices=["none", "sapiens"], default="none",
                   help="parsing della testa (Sapiens): vestiti e sfondo diventano sfondo anche sotto il mento, gli splat li' vengono smentiti e potati")
    p.add_argument("--no-media", action="store_true", help="niente video del giro e tavola delle pose")
    p.add_argument("--no-pose-opt", action="store_true")
    p.add_argument("--boards-dir", default="~/.topics/media/head3d")
    p.add_argument("--no-install", action="store_true", help="non scrive nei refs")
    p.add_argument("--dry-run", action="store_true", help="prepara il lavoro e si ferma")
    p.set_defaults(func=cmd_head3d)


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    add_parser(ap.add_subparsers(dest="cmd"))
    a = ap.parse_args(sys.argv[1:])
    sys.exit(a.func(a))
