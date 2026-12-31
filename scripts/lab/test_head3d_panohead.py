import argparse
import os
import time

from . import head3d_panohead as P


def _touch(path, t):
    open(path, "wb").write(b"x")
    os.utime(path, (t, t))


def test_install_never_becomes_default(tmp_path):
    """Il predefinito del visore e' lo .splat piu' recente: il modello installato deve restare sotto."""
    refs, src = tmp_path / "refs", tmp_path / "out"
    refs.mkdir(); src.mkdir()
    now = time.time()
    _touch(refs / "3d-vecchio.splat", now - 7200)
    _touch(refs / "3d-predefinito.splat", now - 3600)
    _touch(refs / "3d-predefinito-frontale.png", now - 3600)
    for f in P.INSTALL:
        _touch(src / f, now)
    out = P.install_not_default(str(src), str(refs), "panohead")
    assert sorted(os.path.basename(p) for p in out) == ["3d-panohead-coverage.json", "3d-panohead-frontale.png", "3d-panohead-landmarks.json", "3d-panohead.splat"]
    splats = sorted((f for f in os.listdir(refs) if f.endswith(".splat")), key=lambda f: -os.path.getmtime(refs / f))
    assert splats[:2] == ["3d-predefinito.splat", "3d-panohead.splat"]
    fronts = sorted((f for f in os.listdir(refs) if f.endswith("-frontale.png")), key=lambda f: -os.path.getmtime(refs / f))
    assert fronts[0] == "3d-predefinito-frontale.png"


def test_install_reinstall_keeps_order(tmp_path):
    """Reinstallare lo stesso nome non deve contare se stesso come il piu' recente e salire."""
    refs, src = tmp_path / "refs", tmp_path / "out"
    refs.mkdir(); src.mkdir()
    now = time.time()
    _touch(refs / "3d-predefinito.splat", now - 3600)
    for f in P.INSTALL:
        _touch(src / f, now)
    P.install_not_default(str(src), str(refs), "panohead")
    P.install_not_default(str(src), str(refs), "panohead")
    assert os.path.getmtime(refs / "3d-panohead.splat") < os.path.getmtime(refs / "3d-predefinito.splat")


def test_remote_cmds_and_pc_files():
    a = argparse.Namespace(views="06-frontale.jpg,22-girato-sx-30.jpg", tag="t1", eye_weight=1.0, cols="", iters=15000)
    c = P.remote_cmds(a)
    assert set(c) == {"setup", "crop", "invert", "dome", "distill"}
    assert "--eye-weight 1.0" in c["invert"] and "--views 06-frontale.jpg,22-girato-sx-30.jpg" in c["invert"]
    assert r"\dome\t1" in c["distill"] and "--nape" in c["dome"]
    names = {os.path.basename(f) for f in P.pc_files()}
    # tutto cio' che i comandi chiamano deve partire col setup
    assert {"setup.cmd", "crop.cmd", "run.cmd", "env.cmd", "ph_inv.py", "dome.py", "distill.py", "kps.py", "patch3ddfa.py"} <= names
