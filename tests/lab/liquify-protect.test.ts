import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { labPython } from "../../scripts/lab/python.ts";

// Un collo chiaro (x 40-160) su cielo scuro; il "viso" (x 70-130, y 0-40) e' protetto. Il bordo sinistro rientra di
// 8 px: senza --protect la compressione (inner-radius 70) entra nel viso, con --protect quei pixel restano identici.
const PY = `
import sys, numpy as np
from PIL import Image
d = sys.argv[1]
h, w = 80, 200
rng = np.random.default_rng(3)
img = np.full((h, w, 3), 30.0); img[:, 40:161] = 180
img[0:40, 70:131] = [200, 150, 120]
img += rng.normal(0, 2, img.shape)
Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).save(d + "/in.png")
m = np.zeros((h, w), np.uint8); m[0:40, 70:131] = 255
Image.fromarray(m).save(d + "/protect.png")
`;
const CHECK = `
import sys, numpy as np
from PIL import Image
d = sys.argv[1]
a = np.asarray(Image.open(d + "/in.png")).astype(int)
m = np.asarray(Image.open(d + "/protect.png")) > 127
for name in ("free", "prot"):
    b = np.asarray(Image.open(d + "/" + name + ".png")).astype(int)
    moved = int((np.abs(a - b).sum(-1) > 0)[m].sum())
    row = b[20, :, 0]
    edge = int(np.argmax(row > 105))
    print(name, moved, edge)
`;
const PYTHON = labPython();

function sh(cmd: string[]) {
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString();
}

test("lab liquify --protect: i pixel protetti non si muovono, il bordo si sposta lo stesso", () => {
  const d = mkdtempSync(join(tmpdir(), "liq-"));
  try {
    sh([PYTHON, "-c", PY, d]);
    const base = ["bun", "run", "scripts/lab/cli.ts", "liquify", join(d, "in.png"), "--side", "left",
      "--current", "40,0 40,79", "--target", "48,0 48,79", "--inner-radius", "70", "--grain", "0"];
    sh([...base, "--out", join(d, "free.png")]);
    sh([...base, "--protect", join(d, "protect.png"), "--out", join(d, "prot.png")]);
    const res = Object.fromEntries(sh([PYTHON, "-c", CHECK, d]).trim().split("\n").map((l) => {
      const [n = "", moved = "", edge = ""] = l.split(" ");
      return [n, { moved: +moved, edge: +edge }];
    }));
    const free = res.free!;
    const prot = res.prot!;
    expect(free.moved).toBeGreaterThan(100); // senza protezione il viso si muove
    expect(prot.moved).toBe(0);
    expect(Math.abs(prot.edge - 48)).toBeLessThanOrEqual(1);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
