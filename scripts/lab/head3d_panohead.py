"""lab head3d-panohead: la testa dalle foto della scansione con PanoHead (GAN 3D di teste a 360 gradi) sul PC di casa,
poi distillata in uno splat che il visore sa girare.

Passi (tutti sul PC, le foto non escono dalla rete di casa):
  setup   venv di PanoHead (torch 2.4.1+cu124), 3DDFA_V2, pesi da HF dylanebert/PanoHead (la cartella Drive ufficiale da' 404)
  crop    punti dlib + 3DDFA_V2 come la guida di PanoHead: ritagli 512 e camere EG3D (panohead/crop.cmd)
  invert  inversione W+ e pivotal tuning su piu' viste (panohead/ph_inv.py), opzionale perdita sugli occhi
  dome    render da una cupola di camere note, fondo spento, con maschera (panohead/dome.py)
  distill gsplat con quelle camere esatte (train() di head3d_worker), punti del viso triangolati, metri del predefinito
  install 3d-<nome>.splat/-landmarks.json/-frontale.png/-coverage.json nei refs, MAI come predefinito
Il confronto a posa misurata (stesso stimatore delle foto) e' panohead/fair.py + compose.py.
Licenza dei pesi: CC BY-NC-SA 4.0 (solo uso non commerciale)."""
import os
import shutil
import subprocess
import tempfile

from . import head3d

HERE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "panohead")
REMOTE = r"C:\Users\zorah\panohead"
STEPS = ("setup", "crop", "invert", "dome", "distill", "install")
INSTALL = {"model.splat": ".splat", "landmarks.json": "-landmarks.json", "frontal.png": "-frontale.png", "coverage.json": "-coverage.json"}


def pc_files():
    return sorted(os.path.join(HERE, f) for f in os.listdir(HERE) if f.endswith((".py", ".cmd")))


def install_not_default(src_dir, refs, name):
    """Copia il modello nei refs con un mtime appena sotto il modello piu' recente: il visore lo elenca, ma il
    predefinito (il piu' recente, server/model3d.ts) resta quello di prima finche' Attilio non decide."""
    stems = {f[:-len(".splat")] for f in os.listdir(refs) if f.startswith("3d-") and f.endswith(".splat")} - {f"3d-{name}"}
    times = [os.path.getmtime(os.path.join(refs, s + ext)) for s in stems for ext in (".splat", "-frontale.png") if os.path.exists(os.path.join(refs, s + ext))]
    out = []
    for src, suffix in sorted(INSTALL.items(), key=lambda kv: kv[0] == "model.splat"):
        dst = os.path.join(refs, f"3d-{name}{suffix}")
        shutil.copy(os.path.join(src_dir, src), dst)
        out.append(dst)
    if times:
        t = min(max(times) - 60, min(os.path.getmtime(p) for p in out))
        for p in out:
            os.utime(p, (t, t))
    return out


def remote_cmds(a):
    """I comandi Windows di ogni passo (separati per poterli provare senza PC)."""
    py_h = rf"{head3d.REMOTE}\venv\Scripts\python.exe"
    src, dome, splat = rf"{REMOTE}\out\{a.tag}", rf"{REMOTE}\dome\{a.tag}", rf"{REMOTE}\splat\{a.tag}"
    eye = f" --eye-weight {a.eye_weight}" if a.eye_weight else ""
    return {
        "setup": rf"{REMOTE}\setup.cmd",
        "crop": rf"{REMOTE}\crop.cmd && {REMOTE}\run.cmd ph_inv.py --views x --tag x --info",
        "invert": rf"{REMOTE}\run.cmd ph_inv.py --views {a.views} --tag {a.tag}{eye}",
        "dome": rf"{REMOTE}\run.cmd dome.py --src {src} --out {dome} --nape" + (rf" --cols {a.cols}" if a.cols else ""),
        "distill": rf"cd /d {REMOTE} && set PYTHONIOENCODING=utf-8&& {py_h} distill.py {dome} --iters {a.iters} --code {REMOTE}\code "
                   rf"--ref-landmarks {REMOTE}\code\ref-landmarks.json --out {splat}",
    }


def cmd_head3d_panohead(a):
    refs = os.path.join(head3d.project_data(a.project), "refs")
    scan = a.scan if os.path.isabs(a.scan) else os.path.join(refs, a.scan)
    host, ssh = head3d.pc_host(), ["ssh", *head3d.SSH, host]
    cmds = remote_cmds(a)
    steps = [s.strip() for s in a.steps.split(",")]
    if a.dry_run:
        for s in steps:
            print(s, ":", cmds.get(s, f"(locale) installa 3d-{a.name} nei refs senza farlo predefinito"))
        return 0
    if "setup" in steps or "distill" in steps:
        head3d.sh(["ssh", *head3d.SSH, host, rf"if not exist {REMOTE}\code mkdir {REMOTE}\code"], 60)
        head3d.sh(["scp", "-q", *head3d.SSH, *pc_files(), f"{host}:panohead/"], 300)
        task = next((t for t in head3d.TASK_CANDIDATES if os.path.exists(t)), None)
        ref_lm = sorted((f for f in os.listdir(refs) if f.endswith("-landmarks.json") and f != f"3d-{a.name}-landmarks.json"),
                        key=lambda f: -os.path.getmtime(os.path.join(refs, f)))[0]
        tmp = tempfile.mkdtemp(prefix="panohead-")
        shutil.copy(os.path.join(refs, ref_lm), os.path.join(tmp, "ref-landmarks.json"))  # la scala in metri del predefinito
        head3d.sh(["scp", "-q", *head3d.SSH, *head3d.CODE, *([task] if task else []), os.path.join(tmp, "ref-landmarks.json"), f"{host}:panohead/code/"], 300)
    if "crop" in steps:
        head3d.sh([*ssh, rf"if exist {REMOTE}\scan rmdir /s /q {REMOTE}\scan & mkdir {REMOTE}\scan"], 60)
        head3d.sh(["scp", "-q", "-r", *head3d.SSH, os.path.join(scan, "frames"), f"{host}:panohead/scan/"], 600)
    for s in ("setup", "crop", "invert", "dome", "distill"):
        if s in steps:
            head3d.sh([*ssh, cmds[s]], 7200)
    if "install" in steps:
        local = tempfile.mkdtemp(prefix="panohead-out-")
        for f in INSTALL:
            head3d.sh(["scp", "-q", *head3d.SSH, f"{host}:panohead/splat/{a.tag}/{f}", local], 300)
        for p in install_not_default(local, refs, a.name):
            print("installato", p)
    return 0


def add_parser(sub):
    p = sub.add_parser("head3d-panohead", help="testa da PanoHead (inversione sulle foto) distillata in uno splat, sul PC")
    p.add_argument("project")
    p.add_argument("scan", help="cartella dentro refs/ (es. scan-20261208-1856) o percorso assoluto")
    p.add_argument("--views", default="06-frontale.jpg,22-girato-sx-30.jpg,18-girato-dx-15.jpg,17-girato-dx-45-giu-12.jpg,"
                                       "11-girato-sx-45-giu-12.jpg,08-su-20.jpg,20-giu-20.jpg",
                   help="foto per l'inversione, la prima e' la principale (servono le camere del passo crop)")
    p.add_argument("--eye-weight", type=float, default=0.0, help="perdita in piu' sugli occhi (pixel e VGG): l'iride altrimenti esce grigio-azzurra")
    p.add_argument("--tag", default="panohead", help="nome del lavoro sul PC")
    p.add_argument("--cols", default="", help="cols.json di fair.py sul PC: rende anche le colonne della tavola equa")
    p.add_argument("--iters", type=int, default=15000)
    p.add_argument("--name", default="panohead", help="nome nei refs: 3d-<nome>.splat")
    p.add_argument("--steps", default=",".join(STEPS), help="passi da fare, separati da virgola: " + ",".join(STEPS))
    p.add_argument("--dry-run", action="store_true")
    p.set_defaults(func=cmd_head3d_panohead)
