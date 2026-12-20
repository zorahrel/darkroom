/**
 * The render moves like the source: no frame shown twice inside motion, no jump where two
 * contiguous pieces of the same take meet. A small plan (270x480) on the real dragon take:
 * contiguous pieces at 0.777x, 2x and 1x, then a piece with a speed curve, rendered with
 * the real `buildRenderArgs` and measured with scripts/edit_motion.ts.
 *
 * The bar is the one that caught the old speed chain (minterpolate at fps/speed, setpts,
 * fps=24): it repeated one frame in three or four in every slowed piece.
 *
 * Source: EDIT_MOTION_SRC, or tmp-lab/edit-src/drago-536.mp4 (the dragon take at 536x944,
 * made once from ~/Darkroom when that is on this machine). Without it the render part is
 * skipped, loudly.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildRenderArgs, probeMedia } from "../server/edit";
import { SPEED_PRESETS, itemStartFrame, parsePlan, planFrames, type EditPlan } from "../shared/editPlan";
import { analyzeDiffs, motionReport } from "../scripts/edit_motion";

const FULL = join(process.env.HOME ?? "", "Darkroom/projects/drago/data/video/drago-partenza/clip_higgsfield_1072p_17s_20261217190230.mp4");
const SMALL = process.env.EDIT_MOTION_SRC ?? join(import.meta.dir, "..", "tmp-lab/edit-src/drago-536.mp4");

function source(): string | null {
  if (existsSync(SMALL)) return SMALL;
  if (!existsSync(FULL)) return null;
  mkdirSync(dirname(SMALL), { recursive: true });
  const r = Bun.spawnSync(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", FULL, "-vf", "scale=536:944:flags=lanczos", "-an", "-c:v", "libx264", "-crf", "14", "-pix_fmt", "yuv420p", SMALL]);
  return r.exitCode === 0 ? SMALL : null;
}

const src = source();
if (!src) console.warn(`[edit-motion] SALTATO il render: manca la sorgente del drago (${SMALL}, o ${FULL} per crearla; EDIT_MOTION_SRC per un'altra)`);

describe("regole della misura (senza video)", () => {
  const moving = Array.from({ length: 30 }, (_, i) => 1.5 + 0.1 * Math.sin(i));

  test("un fotogramma ripetuto dentro il movimento conta, uno in una scena ferma no", () => {
    const d = [...moving];
    d[10] = 0.05;
    const still = Array.from({ length: 20 }, () => 0.1);
    still[8] = 0.02;
    expect(analyzeDiffs(d).repeats.map((r) => r.frame)).toEqual([10]);
    expect(analyzeDiffs(still).repeats).toEqual([]);
  });

  test("un salto al taglio: picco contro la mediana dei vicini", () => {
    const d = [...moving];
    d[14] = 6;
    const r = analyzeDiffs(d, { cuts: [15, 25] });
    expect(r.cuts[0]!.ratio).toBeGreaterThan(3);
    expect(r.cuts[1]!.ratio).toBeLessThan(1.2);
    expect(r.maxCutRatio).toBe(r.cuts[0]!.ratio);
  });
});

describe.skipIf(!src)("render senza fotogrammi ripetuti né salti ai tagli (drago, 270x480)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "edit-motion-"));
  const out = process.env.EDIT_MOTION_OUT ?? join(tmp, "motion.mp4");
  mkdirSync(dirname(out), { recursive: true });
  afterAll(() => {
    if (!process.env.EDIT_MOTION_OUT) rmSync(tmp, { recursive: true, force: true });
  });

  // Contiguous pieces of the same take: each one starts where the previous ends, on the
  // timeline and in the source.
  const plan: EditPlan = parsePlan({
    version: 1, fps: 24, width: 270, height: 480, markers: [],
    tracks: [{
      id: "v1", kind: "video", items: [
        { id: "volo", source: "drago.mp4", in: 0, out: 2, start: 0, speed: 0.777143, effects: {} },
        { id: "mostri", source: "drago.mp4", in: 2, out: 3, start: 62 / 24, speed: 2, effects: {} },
        { id: "attacco", source: "drago.mp4", in: 3, out: 5, start: 74 / 24, speed: 1, effects: {} },
        { id: "curva", source: "drago.mp4", in: 5, out: 8, start: 122 / 24, speed: 1, speedCurve: SPEED_PRESETS.find((p) => p.id === "montage")!.points, effects: {} },
      ],
    }],
  });
  const cuts = plan.tracks[0]!.items.slice(1).map((it) => itemStartFrame(it, 24));
  let renderSec = 0;

  test("i pezzi sono contigui come previsto", () => {
    expect(cuts).toEqual([62, 74, 122]);
  });

  test("il render ha i fotogrammi del piano, nessun ripetuto in movimento, tagli lisci (picco ≤ 3× i vicini)", () => {
    const info = probeMedia(src!);
    const { args, frames } = buildRenderArgs(plan, () => ({ path: src!, width: info.width, height: info.height, duration: info.duration, fps: info.fps }), out);
    expect(frames).toBe(planFrames(plan));
    const t0 = performance.now();
    const r = Bun.spawnSync(args);
    renderSec = (performance.now() - t0) / 1000;
    if (r.exitCode !== 0) throw new Error(`ffmpeg: ${r.stderr.toString().slice(-2000)}`);
    const rep = motionReport(out, { cuts });
    const lines = [
      `[edit-motion] render ${renderSec.toFixed(1)} s, ${rep.frames} fotogrammi (attesi ${frames})`,
      `[edit-motion] ripetuti in movimento: ${rep.repeats.length} ${rep.repeats.map((x) => `f${x.frame}=${x.diff.toFixed(2)}/${x.around.toFixed(2)}`).join(" ")}`,
      ...rep.cuts.map((c) => `[edit-motion] taglio ${c.frame}: ${c.diff.toFixed(2)} contro ${c.around.toFixed(2)} = ${c.ratio.toFixed(2)}×`),
    ];
    console.log(lines.join("\n"));
    expect(rep.frames).toBe(frames);
    // The shot moves all along: the measure has something to catch.
    expect(rep.diff.filter((d) => d > 0.8).length).toBeGreaterThan(rep.diff.length / 2);
    expect(rep.repeats).toEqual([]);
    expect(rep.cuts.length).toBe(3);
    expect(rep.maxCutRatio).toBeLessThanOrEqual(3);
  }, 300_000);
});
