# Windows + numpy 1.23: argsort da' int64, np.int_t e' int32
p = r"3DDFA_V2\FaceBoxes\utils\nms\cpu_nms.pyx"
s = open(p).read().replace("np.int_t", "np.intp_t").replace("dtype=np.int)", "dtype=np.intp)")
open(p, "w").write(s)
print("patched")
