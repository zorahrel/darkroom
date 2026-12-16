"""Test di head3d: bundle adjustment su una testa sintetica, formato .splat, scelte della CLI."""
import numpy as np
import cv2
import pytest

from . import head3d, head3d_geom as G, head3d_worker as W


def _synthetic(n=12, seed=0):
    rng = np.random.default_rng(seed)
    X = rng.normal(0, 1, (478, 3)) * [0.07, 0.09, 0.04]
    X[G.IRIS_A], X[G.IRIS_B] = [-0.0315, -0.03, -0.03], [0.0315, -0.03, -0.03]
    w, h, f = 540, 960, 760.0
    obs = []
    for yaw in np.linspace(-60, 60, n):
        r = np.radians([rng.normal(0, 8), yaw, rng.normal(0, 3)])
        obs.append(G.project(X, r, [0.0, 0.0, 0.35], f, w, h) + rng.normal(0, 0.5, (478, 2)))
    return X, np.array(obs), w, h, f


def test_bundle_adjust_recovers_focal_and_shape():
    X, obs, w, h, f = _synthetic()
    # punti iniziali sbagliati: forma schiacciata e rumorosa, focale sbagliata del 30%
    X0 = X * [1, 1, 0.3] + np.random.default_rng(1).normal(0, 0.005, X.shape)
    Xb, rv, tv, fb, rms = G.bundle_adjust(obs, [(w, h)] * len(obs), [0] * len(obs), [f * 1.3], X0, max_nfev=80)
    assert rms < 1.0
    assert abs(fb[0] / f - 1) < 0.05
    Xh, Rs, ts = G.to_head_frame(Xb, rv, tv, ref=len(obs) // 2)
    assert np.linalg.norm(Xh[G.IRIS_A] - Xh[G.IRIS_B]) == pytest.approx(G.IOD_M)
    # forma: dopo una similarita' coincide con la vera a meno del rumore
    A, B = Xh - Xh.mean(0), X - X.mean(0)
    U, _, Vt = np.linalg.svd(B.T @ A)
    Rm = U @ Vt
    s = np.trace((A @ Rm.T).T @ B) / np.trace(A.T @ A)
    assert np.sqrt(np.mean(np.sum((s * A @ Rm.T - B) ** 2, 1))) < 0.002  # meno di 2 mm
    # le pose nel riferimento della testa riproiettano ancora i punti
    k = 3
    p = G.project(Xh, cv2.Rodrigues(Rs[k])[0], ts[k], fb[0], w, h)
    assert np.sqrt(np.mean(np.sum((p - obs[k]) ** 2, 1))) < 1.5


def test_splat_roundtrip(tmp_path):
    rng = np.random.default_rng(0)
    xyz, sc = rng.normal(0, 0.1, (50, 3)), rng.uniform(0.001, 0.01, (50, 3))
    q = rng.normal(0, 1, (50, 4))
    rgb, a = rng.uniform(0, 1, (50, 3)), rng.uniform(0, 1, 50)
    path = tmp_path / "m.splat"
    assert G.write_splat(path, xyz, sc, q, rgb, a) == 50
    assert path.stat().st_size == 50 * 32
    x2, s2, q2, c2, a2 = G.read_splat(path)
    order = np.argsort(-(sc.prod(1) * a))
    assert np.allclose(x2, xyz[order], atol=1e-6)
    qn = q[order] / np.linalg.norm(q[order], axis=1, keepdims=True)
    assert np.all(np.abs(np.sum(q2 * qn, 1)) > 0.99)
    assert np.allclose(a2, a[order], atol=1 / 255)


def test_head_mode_ignores_below_the_chin():
    prob = np.ones((100, 60), np.float32)
    lm = np.zeros((478, 2))
    lm[10], lm[152] = [30, 10], [30, 50]  # viso dritto, alto 40 px
    lab = W.labels_for(prob, lm, "head", 0.25)
    assert (lab[:59] == 1).all() and (lab[61:] == 2).all()
    assert (W.labels_for(prob, lm, "bust", 0.25) == 1).all()


def test_holdout_picks_front_45_60():
    names = ["01-frontale.jpg", "02-frontale.jpg", "03-frontale.jpg", "09-girato-sx-45-su-12.jpg",
             "10-girato-sx-45.jpg", "15-girato-dx-45.jpg", "25-girato-sx-60.jpg"]
    assert head3d.pick_holdout(names) == ["02-frontale.jpg", "10-girato-sx-45.jpg", "25-girato-sx-60.jpg"]
