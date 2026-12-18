# dlib 68 punti sulle foto della scansione -> data.pkl per recrop_images.py (come dlib_kps.py di PanoHead)
import cv2, dlib, pickle, numpy as np, os, sys, json
src = sys.argv[1]
det, pred = dlib.get_frontal_face_detector(), dlib.shape_predictor("shape_predictor_68_face_landmarks.dat")
lm, sharp = {}, {}
for n in sorted(os.listdir(src)):
    if not n.lower().endswith(".jpg"):
        continue
    p = os.path.join(src, n)
    img = cv2.imread(p)
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    k = 1600 / max(g.shape)
    small = cv2.resize(g, None, fx=k, fy=k) if k < 1 else g
    rects = det(small, 1)
    if not rects:
        print("NOFACE", n); continue
    r = max(rects, key=lambda r: r.area())
    r = dlib.rectangle(int(r.left() / k), int(r.top() / k), int(r.right() / k), int(r.bottom() / k)) if k < 1 else r
    pts = np.array([[q.x, q.y] for q in pred(g, r).parts()], dtype=np.float64)
    lm[p] = list(pts)
    x0, y0 = pts.min(0).astype(int); x1, y1 = pts.max(0).astype(int)
    sharp[n] = float(cv2.Laplacian(g[y0:y1, x0:x1], cv2.CV_64F).var())
pickle.dump(lm, open("data.pkl", "wb"))
json.dump(sharp, open(os.path.join(os.path.dirname(src.rstrip("\\/")), "sharp.json"), "w"), indent=1)
print("KPS", len(lm))
