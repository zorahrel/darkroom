"""Test minimi dei comandi del laboratorio, su immagini sintetiche."""
import io
import json
import sqlite3
import subprocess
import sys
from contextlib import redirect_stdout
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from . import deliver_guard
from .__main__ import main
from .check import measure
from .composite import backdrop, lightwrap

REPO = Path(__file__).resolve().parents[2]


def _img(tmp, name, arr):
    p = tmp / name
    Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8)).save(p)
    return str(p)


@pytest.fixture
def pair(tmp_path):
    rng = np.random.default_rng(1)
    base = np.clip(100 + rng.normal(0, 6, (120, 120, 3)), 0, 255)
    cand = base.copy()
    cand[40:80, 40:80] = 100  # ritocco liscio: grana persa
    return tmp_path, base, cand


def run_cli(*args):
    buf = io.StringIO()
    with redirect_stdout(buf):
        code = main(list(args))
    return code, buf.getvalue()


def test_board_png(pair):
    tmp, base, cand = pair
    out = tmp / "b.png"
    code, _ = run_cli("board", _img(tmp, "c.png", cand), _img(tmp, "b0.png", base),
                      "--box", "30,30,90,90", "--scales", "1,2", "--gain", "2", "--highpass", "1", "--out", str(out))
    assert code == 0
    im = Image.open(out)
    assert im.width >= 2 * 120 and im.height > 3 * 2 * 60  # 2 immagini; 3 modi x 2 scale


def test_check_flags_outside_and_flat_grain(pair):
    tmp, base, cand = pair
    b, c = _img(tmp, "b.png", base), _img(tmp, "c.png", cand)
    code, out = run_cli("check", b, c, "--zone", "40,40,80,80", "--max-outside", "0")
    assert code == 0 and json.loads(out)["changed_outside"] == 0
    code, out = run_cli("check", b, c, "--zone", "40,40,60,60", "--max-outside", "0", "--min-grain-ratio", "0.5")
    R = json.loads(out)
    assert code == 1 and R["changed_outside"] > 0 and R["grain_ratio"] < 0.5
    assert len(R["failures"]) == 2


def test_check_counts_added_thin_line():
    base = np.full((60, 60, 3), 60.0)
    cand = base.copy()
    cand[10:50, 30] = 140  # filo chiaro largo 1 px
    R = measure(base, cand)
    assert R["thin_lines_added"] >= 30


def test_backdrop_and_lightwrap():
    fg = np.full((50, 50, 3), 40.0)
    bg = np.full((50, 50, 3), 200.0)
    a = np.zeros((50, 50))
    a[10:40, 10:40] = 1
    comp = backdrop(fg, a, bg)
    assert comp[0, 0, 0] == 200 and comp[25, 25, 0] == 40
    lw = lightwrap(fg, a, bg, sigma=3, width=5, gain=1)
    assert lw[11, 25, 0] > 40 + 5  # il bordo prende luce dal fondo
    assert lw[25, 25, 0] == 40  # il centro no


def test_lightwrap_no_dark_rim_on_soft_edge():
    # bordo sfumato e wrap forte su fondo chiaro: il pixel semitrasparente non deve restare piu' scuro dei vicini
    fg = np.full((40, 40, 3), 80.0)
    bg = np.full((40, 40, 3), 200.0)
    a = np.zeros((40, 40))
    a[:, 20:] = 1
    a[:, 19] = 0.4
    lw = lightwrap(fg, a, bg, sigma=6, width=6, gain=2)[20, :, 0]
    assert lw[19] >= min(lw[18], lw[20])


def test_matte_with_given_alpha(tmp_path):
    pytest.importorskip("pymatting")
    img = _img(tmp_path, "i.png", np.full((32, 32, 3), 90.0))
    al = _img(tmp_path, "a.png", np.full((32, 32), 255.0))
    code, _ = run_cli("matte", img, "--alpha", al, "--fg-out", str(tmp_path / "f.png"))
    assert code == 0 and (tmp_path / "f.png").exists()


def test_matte_alpha_passthrough(tmp_path):
    """Senza --fg-out non serve pymatting: l'alpha data viene riscritta uguale."""
    img = _img(tmp_path, "i.png", np.full((16, 16, 3), 90.0))
    a = np.zeros((16, 16))
    a[4:12, 4:12] = 255
    al = _img(tmp_path, "a.png", a)
    code, _ = run_cli("matte", img, "--alpha", al, "--alpha-out", str(tmp_path / "o.png"))
    assert code == 0
    assert (np.asarray(Image.open(tmp_path / "o.png")) == a).all()


# ---- cancello -----------------------------------------------------------

def _project(tmp, delivered_versions):
    root = tmp / "prj"
    (root / "data/generations/1").mkdir(parents=True)
    con = sqlite3.connect(root / "photos.db")
    con.execute("CREATE TABLE versions (id INTEGER PRIMARY KEY, photo_id TEXT, version_number INTEGER)")
    con.execute("CREATE TABLE version_deliveries (version_id INTEGER PRIMARY KEY, review_id INTEGER, delivered_at INTEGER)")
    for i, n in enumerate([1155, 1156, 1157], 1):
        con.execute("INSERT INTO versions VALUES (?, '1', ?)", (i, n))
        if n in delivered_versions:
            con.execute("INSERT INTO version_deliveries VALUES (?, 1, 0)", (i,))
    con.commit()
    con.close()
    reg = tmp / "projects.json"
    reg.write_text(json.dumps([{"id": "profilo", "root": str(root)}]))
    return root, reg


def _guard(text, reg):
    p = subprocess.run([sys.executable, str(REPO / "scripts/lab/deliver_guard.py")], input=text,
                       capture_output=True, text=True, env={"DARKROOM_REGISTRY": str(reg), "PATH": "/usr/bin"})
    return p.returncode, p.stderr


def test_guard_blocks_undelivered_path_and_url(tmp_path):
    root, reg = _project(tmp_path, {1157})
    code, err = _guard(f"Ecco la nuova: {root}/data/generations/1/v1156.png", reg)
    assert code == 2 and "v1156" in err
    code, _ = _guard(f"![prova]({root}/data/generations/1/v1156.png)", reg)
    assert code == 2
    code, err = _guard("guarda http://localhost:3535/p/profilo/photo/1?v=1156", reg)
    assert code == 2 and "v1156" in err


def test_guard_lets_through_delivered_and_plain_text(tmp_path):
    root, reg = _project(tmp_path, {1157})
    assert _guard(f"Consegnata: {root}/data/generations/1/v1157.png", reg)[0] == 0
    assert _guard("http://localhost:3535/p/profilo/photo/1?v=1157", reg)[0] == 0
    assert _guard("v1156 bocciata dal revisore, rifaccio il collo", reg)[0] == 0
    assert deliver_guard.check("niente versioni qui") == []


def test_edit_region_offline(tmp_path):
    """Grafo e composito senza chiamare il PC."""
    from .edit_region import build_workflow, paste, work_size
    w, h = work_size(1254, 554)
    assert w % 16 == 0 and h % 16 == 0 and abs(w * h - 1e6) < 6e4
    g = build_workflow({"image": "a.png", "refs": ["b.png"], "mask": "m.png"}, "p", "", 1, 8, 1.0, 1.0, 3.0, 8, True)
    assert g["pos"]["inputs"]["image2"] == ["img2", 0] and g["ks"]["inputs"]["latent_image"] == ["noisemask", 0]
    base = Image.fromarray(np.full((40, 40, 3), 10, np.uint8))
    render = Image.fromarray(np.full((20, 20, 3), 200, np.uint8))
    mask = np.zeros((40, 40), np.float32)
    mask[10:30, 10:30] = 1
    out = np.asarray(paste(base, render, (10, 10, 30, 30), mask, feather=4))
    assert out[0, 0, 0] == 10 and out[20, 20, 0] == 200 and out[10, 10, 0] < 200
    assert (out[:10] == 10).all() and (out[30:] == 10).all() and (out[:, :10] == 10).all()  # fuori maschera identico


def test_edit_region_flux_fill_offline():
    """Grafo flux-fill: riempimento con maschera e differential diffusion; maschera sfumata 0..1 e piu' larga."""
    from .edit_region import build_workflow_fill, soft_mask
    g = build_workflow_fill({"image": "a.png", "mask": "m.png"}, "skin", 3, 28, 30.0, 1.0)
    assert g["ks"]["inputs"]["model"] == ["dd", 0] and g["ks"]["inputs"]["latent_image"] == ["inp", 2]
    assert g["inp"]["inputs"]["noise_mask"] is True and g["unet"]["class_type"] == "UnetLoaderGGUF"
    hard = build_workflow_fill({"image": "a.png", "mask": "m.png"}, "skin", 3, 28, 30.0, 1.0, dd=False)
    assert "dd" not in hard and hard["ks"]["inputs"]["model"] == ["unet", 0]
    m = np.zeros((40, 40), np.float32)
    m[18:22, 5:35] = 1
    s = soft_mask(m, 4)
    assert s.max() == pytest.approx(1) and s[20, 20] > 0.9 and 0 < s[14, 20] < s[20, 20] and s[0, 0] == 0
    assert soft_mask(m, 0) is m


def test_matte_gradio_client_imports():
    """lab matte chiama lo Space con gradio_client: con typer < 0.12 l import esplode (12/12)."""
    pytest.importorskip("pymatting")
    try:
        import gradio_client  # noqa: F401
    except ImportError:
        pytest.skip("gradio_client non installato")
    from gradio_client import Client, handle_file  # noqa: F401


def test_matte_gallery_formats():
    """La risposta dello Space cambia forma fra versioni di gradio (12/12: dict -> tupla)."""
    from .matte import _gallery_path
    assert _gallery_path({"image": {"path": "a.png"}}) == "a.png"
    assert _gallery_path({"image": "a.png"}) == "a.png"
    assert _gallery_path(("a.png", None)) == "a.png"
    assert _gallery_path("a.png") == "a.png"


def test_liquify_moves_edge_onto_target(tmp_path):
    # soggetto chiaro a destra di x=50 con un rigonfiamento fino a x=38 fra le righe 40 e 80, cielo chiaro in alto
    from .liquify import measure_edge
    rng = np.random.default_rng(3)
    h, w = 120, 160
    img = np.full((h, w, 3), 8.0) + rng.normal(0, 2, (h, w, 3))
    ys = np.arange(h)
    edge = 50 - 12 * np.clip(1 - np.abs(ys - 60) / 20, 0, 1)
    for y in range(h):
        x0 = int(round(edge[y]))
        img[y, x0:] = 120 + rng.normal(0, 2, (w - x0, 3))
    img[:20, :] = 200
    src = _img(tmp_path, "src.png", img)
    out = str(tmp_path / "liq.png")
    cur = "50,30 44,50 38,60 44,70 50,90"
    tgt = "50,30 49,50 48,60 49,70 50,90"
    code, _ = run_cli("liquify", src, "--side", "left", "--current", cur, "--target", tgt, "--out", out)
    assert code == 0
    a, b = np.asarray(Image.open(src)).astype(float), np.asarray(Image.open(out)).astype(float)
    chg = np.abs(a - b).max(-1) > 0
    yx = np.argwhere(chg)
    assert yx[:, 0].min() >= 30 and yx[:, 0].max() <= 90  # righe fuori dalla guida intatte
    assert not chg[:20].any()  # il cielo non si muove
    rows = np.arange(45, 76)
    want = np.interp(rows, [30, 50, 60, 70, 90], [50, 49, 48, 49, 50])
    got = measure_edge(b.mean(2), rows, want, "left")
    assert np.abs(got - want).max() < 2.0


def test_liquify_carry_keeps_texture_unstretched(tmp_path):
    # maglia a trama verticale fine a sinistra del bordo: in modo carry la trama viaggia col bordo, non si stira
    from scipy.ndimage import gaussian_filter
    rng = np.random.default_rng(5)
    h, w = 120, 200
    tex = gaussian_filter(rng.normal(0, 1, (h, w)), (2.0, 0.6))
    img = np.repeat((20 + 12 * tex / tex.std())[..., None], 3, -1)
    ys = np.arange(h)
    edge = 110 - 14 * np.clip(1 - np.abs(ys - 60) / 30, 0, 1)
    for y in range(h):
        img[y, int(round(edge[y])):] = 120 + rng.normal(0, 2, (w - int(round(edge[y])), 3))
    src = _img(tmp_path, "src.png", img)
    cur, tgt = "110,20 96,60 110,100", "110,20 108,60 110,100"

    def aniso(path):
        L = np.asarray(Image.open(path)).astype(float).mean(2)
        r = (L - gaussian_filter(L, 1.0))[50:71, 80:100]
        return np.abs(np.diff(r, axis=1)).mean() / np.abs(np.diff(r, axis=0)).mean()

    outs = {}
    for mode in ("stretch", "carry"):
        outs[mode] = str(tmp_path / f"{mode}.png")
        code, _ = run_cli("liquify", src, "--side", "left", "--current", cur, "--target", tgt, "--outer-mode", mode,
                          "--outer-pad", "30", "--grain", "0", "--out", outs[mode])
        assert code == 0
    base = aniso(src)
    assert aniso(outs["carry"]) > 0.9 * base > aniso(outs["stretch"])


def test_liquify_inner_target_places_skin_side(tmp_path):
    # luce di bordo larga 16 px (sale da 90 a 150, poi la pelle a 30) su un rigonfiamento: il bordo esterno va a
    # 108, e con --inner-target il lato pelle della luce cade sul suo target invece di viaggiare rigido col bordo
    from .liquify import measure_edge, measure_light_inner
    rng = np.random.default_rng(7)
    h, w = 120, 200
    img = np.full((h, w, 3), 20.0) + rng.normal(0, 2, (h, w, 3))
    ys = np.arange(h)
    edge = 110 - 14 * np.clip(1 - np.abs(ys - 60) / 30, 0, 1)
    for y in range(h):
        e = int(round(edge[y]))
        img[y, e:e + 13] = np.linspace(90, 150, 13)[:, None]
        img[y, e + 13:e + 16] = 90
        img[y, e + 16:] = 30 + rng.normal(0, 2, (w - e - 16, 3))
    src = _img(tmp_path, "src.png", img)
    cur, tgt, inner = "110,20 96,60 110,100", "110,20 108,60 110,100", "120,35 118,60 120,85"
    outs = {}
    for name, extra in (("rigid", ["--inner-band", "8"]), ("inner", ["--inner-target", f"left:{inner}"]),
                        ("light", ["--inner-target", f"left:{inner}", "--inner-compress", "light"])):
        outs[name] = str(tmp_path / f"{name}.png")
        code, _ = run_cli("liquify", src, "--side", "left", "--current", cur, "--target", tgt, "--outer-mode", "carry",
                          "--outer-pad", "30", *extra, "--out", outs[name])
        assert code == 0
    rows = np.arange(52, 69)
    want_edge = np.interp(rows, [20, 60, 100], [110, 108, 110])
    want_skin = np.interp(rows, [35, 60, 85], [120, 118, 120])
    for name in ("inner", "light"):
        L = np.asarray(Image.open(outs[name])).astype(float).mean(2)
        got_edge = measure_edge(L, rows, want_edge, "left")
        assert np.abs(got_edge - want_edge).max() < 2.0
        assert np.abs(measure_light_inner(L, rows, got_edge, "left") - want_skin).max() < 1.5
    L = np.asarray(Image.open(outs["rigid"])).astype(float).mean(2)
    assert measure_light_inner(L, rows, want_edge, "left").min() > want_skin.max() + 2  # senza: luce rigida, piu' dentro
    with pytest.raises(SystemExit):  # lato pelle per un lato che non ha --side
        run_cli("liquify", src, "--side", "left", "--current", cur, "--target", tgt,
                "--inner-target", "right:120,35 120,85", "--out", str(tmp_path / "bad.png"))


def test_heal_vertical_restores_band_with_real_grain(tmp_path):
    # pelle a 60 con grana; una fascia orizzontale chiara (+30) su tre righe: il modo ~ la riporta ai valori delle
    # righe vicine, e con @dx,dy la grana dentro e' quella vera presa accanto (stessi pixel, non rumore nuovo)
    from scipy.ndimage import gaussian_filter
    rng = np.random.default_rng(11)
    h, w = 40, 60
    grain = gaussian_filter(rng.normal(0, 1, (h, w)), 0.7)
    grain *= 3 / grain.std()
    img = np.repeat((60 + grain)[..., None], 3, -1)
    img[19:22, 20:30] += 30
    src = _img(tmp_path, "src.png", img)
    out = str(tmp_path / "healed.png")
    code, _ = run_cli("heal", src, "box:20,19,29,21@15,0,1~1", "--out", out)
    assert code == 0
    a = np.asarray(Image.open(out)).astype(float).mean(2)
    assert abs(a[19:22, 21:29].mean() - 60) < 4  # fascia sparita: da +30 a pochi livelli
    assert np.abs(a[:15] - np.asarray(Image.open(src)).astype(float).mean(2)[:15]).max() == 0  # fuori zona intatto
    hp = a - gaussian_filter(a, 1.5)
    src_hp = (60 + grain) - gaussian_filter(60 + grain, 1.5)
    inside = hp[19:22, 22:28].ravel()
    donor = src_hp[19:22, 37:43].ravel()
    assert np.corrcoef(inside, donor)[0, 1] > 0.6  # la grana e' quella presa accanto


def test_heal_soften_needs_grain_source():
    from .heal import parse_zone
    with pytest.raises(ValueError):
        parse_zone("ellipse:10,10,2,2#2", (30, 30))


def test_check_flags_grain_smeared_by_fractional_row_shift(tmp_path):
    # grana isotropa; il ritocco sposta ogni riga di una frazione di px, interpolando: la grana striscia in orizzontale
    rng = np.random.default_rng(3)
    base = np.clip(100 + rng.normal(0, 6, (120, 120, 3)), 0, 255)
    iso = base.copy()
    iso[30:90, 30:90] = np.clip(100 + rng.normal(0, 6, (60, 60, 3)), 0, 255)  # grana nuova ma isotropa
    smear = base.copy()
    xs = np.arange(30, 90)
    for y in range(30, 90):
        s = 0.5 + 0.1 * (y % 5)
        for ch in range(3):
            smear[y, 30:90, ch] = np.interp(xs - s, np.arange(120), base[y, :, ch])
    b = _img(tmp_path, "b.png", base)
    code, out = run_cli("check", b, _img(tmp_path, "i.png", iso), "--zone", "20,20,100,100")
    R = json.loads(out)
    assert code == 0 and R["grain_anisotropy"] < 1.3 and R["failures"] == []
    code, out = run_cli("check", b, _img(tmp_path, "s.png", smear), "--zone", "20,20,100,100")
    R = json.loads(out)
    assert code == 1 and R["grain_anisotropy"] > 1.3
    assert [f.split()[0] for f in R["failures"]] == ["grain_anisotropy"]


def test_grain_anisotropy_ignores_flattened_patch(pair):
    # una chiazza resa liscia non ha direzione: la ferma grain_ratio, non l'anisotropia (rumore di bordo)
    tmp, base, cand = pair
    R = measure(base, cand, zone=None)
    assert R["grain_anisotropy"] is None or R["grain_anisotropy"] <= 1.3


def test_check_slope_grain_flags_smoothed_ramp_only(tmp_path):
    # una rampa di luce con grana (verde) e la stessa rampa sfocata (rossa): la grana piatta qui non li distingue,
    # perche' la rampa non e' piatta; li distingue solo slope_grain_ratio
    from scipy.ndimage import gaussian_filter
    rng = np.random.default_rng(5)
    h, w = 140, 200
    ramp = np.clip((np.arange(w) - 70) * 2.5, 0, 140)[None, :] + 40 + np.zeros((h, 1))
    base = ramp + rng.normal(0, 6, (h, w))
    fresh = ramp + rng.normal(0, 6, (h, w))
    grainy, smooth = base.copy(), base.copy()
    grainy[30:110, 60:140] = fresh[30:110, 60:140]
    smooth[30:110, 60:140] = gaussian_filter(base, 3)[30:110, 60:140]
    to3 = lambda a: np.repeat(a[..., None], 3, axis=2)
    b = _img(tmp_path, "b.png", to3(base))
    zone = "50,20,150,120"
    code, out = run_cli("check", b, _img(tmp_path, "g.png", to3(grainy)), "--zone", zone, "--max-outside", "0")
    R = json.loads(out)
    assert code == 0 and R["slope_grain_ratio"] >= 0.6 and R["failures"] == []
    code, out = run_cli("check", b, _img(tmp_path, "s.png", to3(smooth)), "--zone", zone, "--max-outside", "0")
    R = json.loads(out)
    assert code == 1 and R["slope_grain_ratio"] < 0.6
    assert [f.split()[0] for f in R["failures"]] == ["slope_grain_ratio"]
    assert 60 <= R["slope_grain_ratio_at"][0] and R["slope_grain_ratio_at"][2] <= 140
    # identica: nessuna misura, nessun fallimento
    code, out = run_cli("check", b, b, "--zone", zone)
    assert code == 0 and json.loads(out)["slope_grain_ratio"] is None


def test_despike_fixes_isolated_dot_only_inside_zone(tmp_path):
    from .common import load_rgb
    rng = np.random.default_rng(3)
    img = 40 + rng.normal(0, 2, (40, 40, 3))
    img[10, 10] = 120   # puntino chiaro dentro la zona
    img[30, 30] = 120   # puntino fuori zona: resta
    img[20, 5:15] = 90  # riga chiara lunga: in riga non e' un picco, in colonna si' (sottile 1 px)
    src = _img(tmp_path, "d.png", img)
    out = str(tmp_path / "d2.png")
    code, _ = run_cli("despike", src, "--zone", "0,0,25,25", "--out", out)
    assert code == 0
    o = load_rgb(out)
    assert abs(o[10, 10].mean() - 40) < 8
    assert o[30, 30].mean() > 110
