"""Test di head3d-surface: chiusura dei bordi, glTF scritto a mano, taglio, copertura, installazione nei refs."""
import json
import math
import os
import struct
import time

import numpy as np

from . import head3d
from . import head3d_surface as HS


def _open_box():
    """Cubo senza la faccia di sotto: un bordo aperto di 4 spigoli, come il taglio del collo."""
    V = np.array([[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]], float)
    F = np.array([[4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]])
    return V, F


def _boundary_edges(F):
    e = np.r_[F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]]
    s = {tuple(x) for x in e}
    return [x for x in s if (x[1], x[0]) not in s]


def test_cap_holes_chiude_il_bordo_con_il_colore_medio():
    V, F = _open_box()
    C = np.tile([[0.2, 0.4, 0.6]], (len(V), 1))
    assert len(_boundary_edges(F)) == 4
    V2, F2, C2, n = HS.cap_holes(V, F, C)
    assert n == 1 and len(V2) == 9 and _boundary_edges(F2) == []
    assert np.allclose(C2[-1], [0.2, 0.4, 0.6])


def test_glb_valido_con_colori_lineari(tmp_path):
    V, F = _open_box()
    C = np.full((len(V), 3), 0.5)
    p = tmp_path / "m.glb"
    HS.write_glb(str(p), V, F, C)
    b = p.read_bytes()
    magic, ver, total = struct.unpack("<III", b[:12])
    assert (magic, ver, total) == (0x46546C67, 2, len(b))
    n = struct.unpack("<I", b[12:16])[0]
    gl = json.loads(b[20:20 + n])
    acc = gl["accessors"]
    assert acc[0]["count"] == len(V) and acc[2]["count"] == F.size
    assert "KHR_materials_unlit" in gl["extensionsUsed"]
    off = 20 + n + 8 + acc[0]["count"] * 12  # inizio dei colori nel blocco binario
    col = np.frombuffer(b[off:off + 12], "<f4")
    assert np.allclose(col, HS.srgb_to_linear(np.array([0.5] * 3)), atol=1e-6)  # sRGB 0,5 -> lineare ~0,214


def test_trim_tocca_solo_sotto_il_naso():
    share = np.array([0.2, 0.2, 0.9, 0.2])
    d = np.array([0.1, -0.6, 0.1, -0.29])  # altezze-viso dal mento: positivo sotto il mento
    assert HS.trim_mask(share, d, 0.85, -0.3).tolist() == [True, False, False, True]


def test_copertura_con_la_formula_del_visore():
    # camera a destra della testa (x > 0) a 30 gradi e sopra (y in giu' negativo): yaw +30, pitch +10
    X = np.zeros((478, 3))
    yaw, pitch = math.radians(30), math.radians(10)
    C = 0.4 * np.array([math.sin(yaw) * math.cos(pitch), -math.sin(pitch), -math.cos(yaw) * math.cos(pitch)])
    M = np.eye(4)
    M[:3, 3] = -C  # R identita': t = -R C
    S = {"X": X, "view_kind": ["photo", "prior"]}
    cov = HS.coverage(S, [M, np.eye(4)])
    assert cov["views"] == 1
    assert abs(cov["yaw"][0] - 30) < 0.1 and abs(cov["pitch"][0] - 10) < 0.1


def test_installazione_nei_refs_e_predefinito(tmp_path):
    src, refs = tmp_path / "out", tmp_path / "refs"
    src.mkdir()
    refs.mkdir()
    for f in head3d.SURFACE_FILES:
        (src / f).write_text(f)
    out = head3d.install_surface(str(src), str(refs), "nuovo")
    assert sorted(os.path.basename(p) for p in out) == sorted(
        ["3d-nuovo.glb", "3d-nuovo.splat", "3d-nuovo-landmarks.json", "3d-nuovo-frontale.png", "3d-nuovo-coverage.json"])
    assert out[-1].endswith(".splat")  # copiato per ultimo: e' il suo mtime a fare il predefinito
    assert (refs / "3d-nuovo.glb").read_text() == "model.glb"


def test_cli_head3d_surface_default():
    import argparse
    ap = argparse.ArgumentParser()
    head3d.add_parser(ap.add_subparsers(dest="cmd"))
    a = ap.parse_args(["head3d-surface", "profilo-pulito", "s6-surf"])
    assert (a.steps, a.out, a.keep_min, a.name) == ("prep,tsdf,trim", "A5-tagliata-stretta", 0.85, "scan-20261208-superficie")
    assert a.func is head3d.cmd_head3d_surface
