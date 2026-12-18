# Lo stesso stimatore della posa che ha scritto "vera: yaw .. pitch .." sulle foto: punti dlib (kps.py) ->
# ritaglio e 3DDFA_V2 di recrop_images.py -> camera EG3D -> angoli di ph_inv.py nella convenzione della scansione.
import os, sys, json, math, numpy as np, cv2
ROOT = r"C:\Users\zorah\panohead"; DD = ROOT + r"\3DDFA_V2"

def angles(c):
    p = np.array(c[:16], dtype=float).reshape(4, 4)[:3, 3]
    th = math.pi - math.atan2(p[2], p[0]); ph = math.acos(p[1] / np.linalg.norm(p))
    return math.degrees(th - math.pi / 2), math.degrees(ph - math.pi / 2)

class Meter:
    def __init__(self):
        cwd = os.getcwd(); os.chdir(DD); sys.path.insert(0, DD)
        import yaml, dlib
        import recrop_images as RI
        from FaceBoxes import FaceBoxes
        from TDDFA import TDDFA
        cfg = yaml.load(open("configs/mb1_120x120.yml"), Loader=yaml.SafeLoader)
        self.tddfa, self.fb, self.RI, self.dlib = TDDFA(gpu_mode=True, **cfg), FaceBoxes(), RI, dlib
        self.det, self.pred = dlib.get_frontal_face_detector(), dlib.shape_predictor("shape_predictor_68_face_landmarks.dat")
        os.chdir(cwd)
        A = json.load(open(ROOT + r"\angles.json")); self.sy, self.sp = A["sy"], A["sp"]

    def kps(self, img):
        g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        k = 1600 / max(g.shape)
        small = cv2.resize(g, None, fx=k, fy=k) if k < 1 else g
        k = min(k, 1.0)
        how, rects = "dlib", self.det(small, 1)
        if not rects:  # dlib non vede il viso (succede oltre ~45 gradi): riquadro di FaceBoxes, punti sempre dal predittore dlib
            b = self.fb(img)
            if not len(b): return None, "nessun viso"
            x0, y0, x1, y1 = max(b, key=lambda r: r[4])[:4]
            r, how = self.dlib.rectangle(int(x0), int(y0), int(x1), int(y1)), "facebox"
        else:
            r = max(rects, key=lambda r: r.area())
            r = self.dlib.rectangle(int(r.left() / k), int(r.top() / k), int(r.right() / k), int(r.bottom() / k))
        return np.array([[q.x, q.y] for q in self.pred(g, r).parts()], dtype=np.float64), how

    def pose(self, img):
        """img BGR -> (yaw, pitch, come) oppure (None, None, motivo)"""
        lm, how = self.kps(img)
        if lm is None: return None, None, how
        RI, size = self.RI, 512
        quad = RI.get_crop_bound(lm)[0]
        bound = np.array([[0, 0], [0, size - 1], [size - 1, size - 1], [size - 1, 0]], dtype=np.float32)
        im = RI.crop_image(img, cv2.getAffineTransform(quad[:3], bound[:3]), size, size)
        boxes = self.fb(im)
        if not len(boxes): return None, None, "nessun viso nel ritaglio"
        params, rois = self.tddfa(im, boxes)
        P = params[RI.find_center_bbox(rois, size, size)][:12].reshape(3, -1)
        _, R, _ = RI.P2sRt(P)
        M = np.concatenate([np.concatenate([R, np.zeros((3, 1))], 1), [[0, 0, 0, 1.0]]], 0)
        h, v = angles(RI.eg3dcamparams(M.flatten()))
        return self.sy * h, self.sp * v, how
