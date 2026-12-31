import numpy as np

from .chatgpt_inpaint import SAFETY, passes_for, compose, face_shift, plan_strokes, region_inner_distance


def _region(n=200, top=80):
    r = np.zeros((n, n), bool)
    for x in range(n):
        r[top + abs(x - n // 2) // 3:, x] = True   # bordo a V come una mascella
    return r


def test_strokes_never_leave_region():
    reg = _region()
    yy, xx = np.mgrid[:200, :200]
    for radius in (6.0, 15.0, 40.0):
        painted = np.zeros_like(reg)
        for x0, y, x1 in plan_strokes(reg, radius):
            for x in range(x0, x1 + 1, 3):
                painted |= (yy - y) ** 2 + (xx - x) ** 2 <= (radius + SAFETY - 1) ** 2
        assert painted.any() and not (painted & ~reg).any()


def test_strokes_dmax_keeps_to_the_edge():
    reg = _region()
    d = region_inner_distance(reg)
    for x0, y, x1 in plan_strokes(reg, 6.0, dmax=30):
        assert d[y, x0] <= 30 and d[y, x1] <= 30


def test_compose_keeps_outside_and_base_sky_grain():
    rng = np.random.default_rng(1)
    reg = _region()
    sky = np.array([150.0, 200.0, 250.0])
    base = np.tile(sky, (200, 200, 1)) + rng.normal(0, 6, (200, 200, 3))
    base[120:, 60:140] = 20                      # soggetto scuro
    raw = np.tile(sky + [0, 0, -6], (200, 200, 1)) + rng.normal(0, 1, (200, 200, 3))  # cielo liscio, piu' scuro
    raw[110:, 70:130] = 30                       # soggetto rifatto, piu' stretto
    out, rep = compose(raw, base, reg)
    assert rep["changed_px_outside"] == 0
    assert np.array_equal(out[~reg], np.clip(np.rint(base[~reg]), 0, 255).astype(np.uint8))
    patch = out[150:190, 5:40].astype(float)     # cielo dentro la zona, lontano dai bordi
    assert abs(patch[..., 2].mean() - raw[150:190, 5:40, 2].mean()) < 2     # livello dell'uscita
    assert patch[..., 1].std() > 4                                         # grana della base, non quella liscia
    assert abs(out[160, 100].astype(float) - 30).max() < 1                 # soggetto dell'uscita


def test_face_shift_finds_offset():
    rng = np.random.default_rng(2)
    a = rng.uniform(0, 255, (120, 120, 3))
    b = np.roll(a, (3, -2), axis=(0, 1))
    assert face_shift(a, b, (10, 10, 110, 110)) == (-3, 2)


def test_passes_for_narrow_zone():
    assert passes_for([30, 5]) == ((30, 1e9, 8), (5, 55, 4))
    try:
        passes_for([12])
        assert False
    except ValueError:
        pass
