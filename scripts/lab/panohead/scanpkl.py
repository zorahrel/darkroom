# Controllo del pickle prima di caricarlo: moduli richiamati e sorgenti incorporati (persistence di StyleGAN)
import pickletools, sys, re, collections
data = open(sys.argv[1], "rb").read()
mods, srcs = collections.Counter(), []
last = []
for op, arg, pos in pickletools.genops(data):
    if op.name in ("GLOBAL",):
        mods[arg] += 1
    if op.name in ("SHORT_BINUNICODE", "BINUNICODE", "BINUNICODE8", "UNICODE"):
        last.append(arg)
        if len(last) > 3: last.pop(0)
        if "\n" in arg and ("def " in arg or "import " in arg):
            srcs.append(arg)
    if op.name == "STACK_GLOBAL" and len(last) >= 2:
        mods[last[-2] + " " + last[-1]] += 1
print("GLOBALS:", sorted(mods))
bad = re.compile(r"\b(socket|subprocess|urllib|requests|http|os\.system|popen|exec\(|eval\(|base64|ctypes|shutil\.rmtree)\b")
print("SOURCES:", len(srcs), "bytes", sum(map(len, srcs)))
for s in srcs:
    for m in bad.finditer(s):
        line = s[max(0, s.rfind("\n", 0, m.start())):s.find("\n", m.end())]
        print("SUSPECT:", line.strip()[:160])
