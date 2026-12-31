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


def test_scan_mode_from_scan_json_and_folder(tmp_path):
    turn = tmp_path / "scan-20261208-1856"
    turn.mkdir()
    (turn / "scan.json").write_text('{"folder": "scan-20261208-1856"}')
    assert head3d.scan_mode(str(turn)) == "turn"
    orbit = tmp_path / "scan-20261217-1000-orbita"
    orbit.mkdir()
    assert head3d.scan_mode(str(orbit)) == "orbit"  # senza scan.json decide il nome
    (orbit / "scan.json").write_text('{"mode": "orbit"}')
    assert head3d.scan_mode(str(orbit)) == "orbit"
    odd = tmp_path / "scan-x"
    odd.mkdir()
    (odd / "scan.json").write_text('{"mode": "orbit"}')
    assert head3d.scan_mode(str(odd)) == "orbit"  # scan.json vince sul nome
    (odd / "scan.json").write_text("non json")
    assert head3d.scan_mode(str(odd)) == "turn"


def test_orbit_holdout_without_speaking_names():
    names = [f"orbit-{k:03d}.jpg" for k in range(12)]
    assert head3d.pick_holdout(names) == ["orbit-002.jpg", "orbit-006.jpg", "orbit-010.jpg"]


def test_frame_kinds_and_neck_clip():
    assert [W.frame_kind(n) for n in ("01-frontale.jpg", "video-003.jpg", "extra-io-360-p00.jpg", "shape-io-rasato-m08.jpg")] == \
        ["photo", "video", "extra", "shape"]
    X = np.zeros((478, 3))
    X[10], X[152] = [0, -0.10, 0], [0, 0.10, 0]  # viso alto 20 cm, asse verso il basso
    X[234], X[454] = [-0.065, 0, 0], [0.065, 0, 0]  # zigomi 13 cm
    pts = np.array([[0, 0.12, 0], [0.06, 0.12, 0], [0.06, 0.05, 0], [0, 0.2, 0]])
    # dentro il collo; fuori di lato sotto il mento; di lato ma sopra il mento (mascella); sotto il taglio
    assert W.geo_keep(pts, X, cut=0.3, neck_ratio=0.77).tolist() == [True, False, True, False]
    assert W.geo_keep(pts, X, cut=0.3, neck_ratio=None).tolist() == [True, True, True, False]


def _face_points():
    """Punti minimi del viso (metri, camera OpenCV: il viso guarda verso -z)."""
    P = np.zeros((478, 3))
    P[33], P[263] = (-0.045, 0, 0), (0.045, 0, 0)
    P[10], P[152] = (0, -0.09, 0), (0, 0.09, 0)
    P[1] = (0, 0.01, -0.04)
    return P


def test_turntable_faces_camera_and_turns():
    P = _face_points()
    yaws = W.turntable_yaws()
    assert len(yaws) == 270 and yaws[0] == pytest.approx(-75) and max(yaws) == pytest.approx(75, abs=0.1)
    (R0, t0, f), (Rl, tl, _), (Rr, tr, _) = W.turntable_views(P, [0, -75, 75], 1080)
    nose = R0 @ P[1] + t0
    chin = R0 @ P[152] + t0
    assert nose[2] < chin[2]                       # di fronte il naso e' piu' vicino alla camera
    assert 0.3 < chin[2] < 1.5 and chin[1] > 0     # testa a distanza da ritratto, mento sotto il centro
    xl, xr = (Rl @ P[1] + tl)[0], (Rr @ P[1] + tr)[0]
    assert xl * xr < 0                             # a -75 e +75 il naso va da parti opposte
    # il giro e' attorno al centro della testa: ne' la fronte ne' la nuca (20 cm dietro) si avvicinano troppo
    for X in (P[10], np.array([0, 0, 0.2])):
        dz = [(R @ X + t)[2] for R, t in ((R0, t0), (Rl, tl), (Rr, tr))]
        assert max(dz) - min(dz) < 0.09


def test_video_drops_blurred_windows(tmp_path):
    v = str(tmp_path / "v.avi")
    wr = cv2.VideoWriter(v, cv2.VideoWriter_fourcc(*"MJPG"), 10, (320, 240))
    rng = np.random.default_rng(0)
    sharp = (rng.random((240, 320, 3)) * 255).astype(np.uint8)
    for k in range(8):
        wr.write(cv2.GaussianBlur(sharp, (0, 0), 12) if k in (2, 3) else sharp)
    wr.release()
    names = W.extract_video(v, 4, str(tmp_path))
    assert names == ["video-0000.jpg", "video-0002.jpg", "video-0003.jpg"]


def test_cli_training_options():
    import argparse
    ap = argparse.ArgumentParser()
    head3d.add_parser(ap.add_subparsers(dest="cmd"))
    a = ap.parse_args(["head3d", "p", "scan-x"])
    assert (a.strategy, a.sh_degree, a.scale_reg, a.no_media) == ("default", 1, 0.0, False)
    assert a.opacity_reg == 0.0  # col peso 0,01 la pipeline non rifaceva piu' il modello installato
    a = ap.parse_args(["head3d", "p", "scan-x", "--strategy", "mcmc", "--scale-reg", "0.01", "--cap-max", "150000"])
    assert (a.strategy, a.scale_reg, a.cap_max) == ("mcmc", 0.01, 150000)


def test_align_poses_undoes_similarity_and_reports_drift():
    rng = np.random.default_rng(3)
    Rs = [cv2.Rodrigues(np.radians([rng.normal(0, 5), y, 0]))[0] for y in np.linspace(-45, 45, 9)]
    ts = [np.array([0.0, 0.0, 0.4]) + rng.normal(0, 0.01, 3) for _ in Rs]
    # stesse camere in un altro riferimento: ruotato, scalato x7, spostato
    Q = cv2.Rodrigues(np.array([0.3, -1.1, 0.4]))[0]
    s, c = 7.0, np.array([1.0, -2.0, 3.0])
    Rsrc = [R @ Q.T for R in Rs]
    tsrc = [-(Ri @ (s * Q @ (-R.T @ t) + c)) for Ri, R, t in zip(Rsrc, Rs, ts)]
    Rsrc[4] = cv2.Rodrigues(np.radians([0, 6, 0]))[0] @ Rsrc[4]  # una posa che VGGT vede diversa di 6 gradi
    R, t, diff = G.align_poses(Rsrc, tsrc, Rs, ts)
    assert np.allclose(np.delete(diff, 4), 0, atol=1.5) and 4.5 < diff[4] < 7.5
    assert np.allclose(np.delete(t, 4, 0), np.delete(np.array(ts), 4, 0), atol=0.01)


def test_vggt_chunks_keep_photos_as_anchors():
    from . import head3d_prior as VG
    kinds = ["photo"] * 5 + ["video"] * 200 + ["extra"] * 3
    groups = VG.chunks(kinds, size=90)
    anchors = list(range(5)) + [205, 206, 207]
    assert all(g[:8] == anchors and len(g) <= 90 for g in groups)
    assert sorted({k for g in groups for k in g}) == list(range(208))


def test_cli_vggt_options():
    import argparse
    ap = argparse.ArgumentParser()
    head3d.add_parser(ap.add_subparsers(dest="cmd"))
    a = ap.parse_args(["head3d", "p", "scan-x"])
    assert (a.poses, a.depth_reg, a.depth_from) == ("mediapipe", 0.0, "sapiens")
    a = ap.parse_args(["head3d", "p", "scan-x", "--poses", "vggt", "--depth-reg", "0.1"])
    assert (a.poses, a.depth_reg) == ("vggt", 0.1)


def test_landmark_fit_flips_inverted_depth():
    from . import head3d_prior as VG
    X, obs, w, h, f = _synthetic(n=3)
    R, t, K = np.eye(3), np.array([0.0, 0.0, 0.35]), G.K_of(f, w, h)
    c = X @ R.T + t
    u, v = (f * c[:, 0] / c[:, 2] + w / 2).astype(int), (f * c[:, 1] / c[:, 2] + h / 2).astype(int)
    keep = (u >= 0) & (u < w) & (v >= 0) & (v < h)
    X, c, u, v = X[keep], c[keep], u[keep], v[keep]
    d = np.zeros((h, w), np.float32)
    d[v, u] = -c[:, 2] * 3 + 9  # prior col segno rovesciato e scala diversa
    out, r = VG.landmark_fit([d], X, [K], [R], [t])
    assert r[0] > 0.95 and np.corrcoef(out[0][v, u], c[:, 2])[0, 1] > 0.95


def test_umeyama_and_transform_model_move_splats_rigidly():
    from . import head3d_prior as VG
    rng = np.random.default_rng(5)
    A = rng.normal(0, 0.1, (50, 3))
    R = cv2.Rodrigues(np.array([0.2, -0.7, 0.1]))[0]
    s, R2, t = VG.umeyama(A, 0.3 * A @ R.T + [0.1, 0.2, 0.3])
    assert abs(s - 0.3) < 1e-6 and np.allclose(R2, R) and np.allclose(t, [0.1, 0.2, 0.3])
    q = np.array([[1.0, 0, 0, 0]])
    xyz, sc, q2, _, _ = VG.transform_model((A[:1], np.ones((1, 3)), q, np.zeros((1, 3)), np.ones(1)), 2.0, R, np.zeros(3))
    assert np.allclose(sc, 2.0) and np.allclose(xyz, 2.0 * A[:1] @ R.T)
    w, x, y, z = q2[0]
    Rq = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)], [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)], [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)]])
    assert np.allclose(Rq, R, atol=1e-6)


def test_parse_labels_turn_clothing_into_background_even_below_the_cut():
    from . import head3d_prior as VG
    # viso, pile sopra il taglio, ricci che Sapiens chiama sfondo, collo sotto il taglio, pile e sfondo sotto il taglio
    lab = np.array([[1, 1, 1, 2, 2, 2]], np.uint8)
    cls = np.array([[2, 22, 0, 2, 22, 0]], np.uint8)
    assert VG.parse_labels(lab, cls).tolist() == [[1, 0, 1, 2, 0, 0]]


def test_flame_binding_roundtrip_and_frames():
    from . import head3d_flame as HF
    rng = np.random.default_rng(3)
    V = rng.normal(0, 0.05, (60, 3))
    F = np.array([rng.choice(60, 3, replace=False) for _ in range(80)])
    B = HF.Binding(V, F)
    # assi locali ortonormali e destrorsi, quaternione coerente con la matrice
    assert np.allclose(np.einsum("nji,njk->nik", B.R, B.R), np.eye(3), atol=1e-9)
    assert np.allclose(np.linalg.det(B.R), 1.0)
    w, x, y, z = B.q.T
    Rq = np.stack([1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
                   2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
                   2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)], -1).reshape(-1, 3, 3)
    assert np.allclose(Rq, B.R, atol=1e-6)
    P = rng.normal(0, 0.05, (500, 3))
    b = B.nearest(P, chunk=64)
    assert np.array_equal(b, np.argmin(((P[:, None] - B.c[None]) ** 2).sum(-1), 1))
    assert np.allclose(B.world(B.local(P, b), b), P)


def test_flame_umeyama_and_chumpy_free_pickle():
    from . import head3d_flame as HF
    A = np.random.default_rng(4).normal(0, 1, (30, 3))
    th = 0.7
    R = np.array([[np.cos(th), -np.sin(th), 0], [np.sin(th), np.cos(th), 0], [0, 0, 1]])
    s, R2, t = HF.umeyama(A, 1.3 * A @ R.T + [0.1, -0.2, 0.3])
    assert s == pytest.approx(1.3) and np.allclose(R2, R) and np.allclose(t, [0.1, -0.2, 0.3])
    # un oggetto "chumpy" finto: il pkl di FLAME si legge senza chumpy installato
    stub = HF._Stub()
    stub.__setstate__({"x": np.arange(6.0).reshape(2, 3)})
    assert np.array_equal(HF._arr(stub), np.arange(6.0).reshape(2, 3))


def test_lam_front_camera_sees_head_centred():
    from . import head3d_lam as LM
    rng = np.random.default_rng(5)
    xyz = rng.normal(0, 1, (2000, 3)) * [0.08, 0.1, 0.09] + [0.0, 0.02, 0.01]
    cam = LM.front_camera(xyz, size=512, fill=0.6)
    w2c = np.array(cam["w2c"])
    c = xyz @ w2c[:3, :3].T + w2c[:3, 3]
    assert (c[:, 2] > 0).all()  # tutta la testa davanti alla camera
    u = cam["fx"] * c[:, 0] / c[:, 2] + cam["cx"]
    v = cam["fy"] * c[:, 1] / c[:, 2] + cam["cy"]
    assert abs(np.median(u) - 256) < 10 and abs(np.median(v) - 256) < 10
    assert np.percentile(v, 98) > np.percentile(v, 2)  # y verso il basso nell'immagine: la testa non e' capovolta
    lo, hi = np.percentile(v, 2), np.percentile(v, 98)
    assert 0.5 * 512 < hi - lo < 0.75 * 512


def test_p3dmm_crop_box_contains_face_and_forehead():
    from . import head3d_p3dmm as P3
    lm = np.array([[400, 500], [600, 500], [500, 750], [450, 600]], float)
    x0, y0, side = P3.crop_box(lm)
    assert side == pytest.approx(1.6 * 250)
    assert x0 < 400 and x0 + side > 600 and y0 < 500 and y0 + side > 750
    assert (y0 + side / 2) < 625  # centro alzato verso la fronte


def test_axis_rotations_are_the_24_proper_ones():
    from . import head3d_prior as VG
    Rs = VG.axis_rotations()
    assert len(Rs) == 24 and len({R.tobytes() for R in Rs}) == 24
    assert all(np.allclose(R @ R.T, np.eye(3)) and np.isclose(np.linalg.det(R), 1) for R in Rs)
