/**
 * `frameState` (what the browser preview draws) against the ffmpeg graph the render builds
 * from the same plan: zoom expressions, flash and fade timings, dissolve offsets and the
 * source frame picked. Pure: no files, no ffmpeg run. The pixel-level check on the real
 * drago render is tests/edit-parity.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { buildRenderArgs } from "../server/edit";
import {
  coverSize, frameAtSource, frameState, sourceAtFrame, sourceFrameIndex, videoSegments, zoomedSize,
  type EditPlan, type FrameLayer,
} from "../shared/editPlan";

const plan: EditPlan = {
  version: 1, fps: 24, width: 1080, height: 1920, markers: [], beats: null, music: null,
  tracks: [
    {
      id: "v1", kind: "video", items: [
        { id: "a", source: 1, in: 0, out: 2, start: 0, speed: 1, effects: { pushIn: { from: 1, to: 1.2 }, fadeIn: 0.5 } },
        { id: "b", source: 2, in: 4.6, out: 6.2, start: 2, speed: 0.5, effects: { punchIn: { scale: 1.3, duration: 0.4 }, flashIn: 0.25, dissolveIn: 0.5 } },
        { id: "c", source: 1, in: 3, out: 7, start: 6, speed: 2, effects: { fadeOut: 0.5 } },
      ],
    },
  ],
};
const resolved = () => ({ path: "/src.mp4", width: 480, height: 848, duration: 30 });
const graph = buildRenderArgs(plan, resolved, "/out.mp4").args;
const filter = graph[graph.indexOf("-filter_complex") + 1]!.split(";");
const fps = plan.fps;
const base = coverSize(480, 848, 1080, 1920);

/** Evaluate an ffmpeg expression of `t` (only what the render emits: min, max, + - * /). */
function evalExpr(expr: string, t: number): number {
  const js = expr.replace(/\bmin\(/g, "Math.min(").replace(/\bmax\(/g, "Math.max(").replace(/\bt\b/g, `(${t})`);
  return Function(`return (${js});`)() as number;
}

function pieceChain(i: number): string {
  const line = filter.find((l) => l.endsWith(`[v${i}]`));
  if (!line) throw new Error(`segmento ${i} non trovato nel grafo`);
  return line;
}

/** The remap's `setpts` (an if/lt tree on N) of a piece chain, as a function of N, in ticks. */
function setptsOf(chain: string): (n: number) => number {
  const expr = /setpts='([^']+)'/.exec(chain)![1]!;
  const f = Function("N", "IF", "LT", `return (${expr.replace(/\bif\(/g, "IF(").replace(/\blt\(/g, "LT(")});`);
  return (n) => f(n, (c: boolean, a: number, b: number) => (c ? a : b), (a: number, b: number) => a < b) as number;
}

function layerAt(f: number, which: "base" | "over" = "base"): FrameLayer {
  const s = frameState(plan, (f + 0.5) / fps, { sourceFps: () => 24 });
  const l = which === "base" ? s.base : s.over?.layer;
  if (!l) throw new Error(`niente ${which} al fotogramma ${f}`);
  return l;
}

describe("frameState = grafo ffmpeg del render", () => {
  const segs = videoSegments(plan);

  test("segmenti: stesse durate e stesso tail di dissolvenza del render", () => {
    expect(segs.map((s) => [s.kind, s.start, s.frames, s.tail])).toEqual([
      ["item", 0, 48, 12],
      ["item", 48, 77, 0],
      ["gap", 125, 19, 0],
      ["item", 144, 48, 0],
    ]);
    // The render trims each piece to frames + tail.
    expect(pieceChain(0)).toContain("trim=end_frame=60");
    expect(pieceChain(1)).toContain("trim=end_frame=77");
  });

  test("zoom della spinta lenta e del colpo di zoom, fotogramma per fotogramma", () => {
    const push = /scale=w='trunc\(\d+\*(.+?)\/2\)\*2'/.exec(pieceChain(0))![1]!;
    for (let k = 0; k < 48; k += 5) {
      const z = layerAt(k).zoom;
      expect(zoomedSize(base.w, z)).toBe(Math.trunc((base.w * evalExpr(push, k / fps)) / 2) * 2);
    }
    const punch = /scale=w='trunc\(\d+\*(.+?)\/2\)\*2'/.exec(pieceChain(1))![1]!;
    for (let k = 12; k < 30; k += 3) {
      const z = layerAt(48 + k).zoom;
      expect(z).toBeCloseTo(evalExpr(punch, k / fps), 9);
    }
  });

  test("flash bianco, dissolvenza incrociata e fade: stessi tempi", () => {
    const flash = /fade=t=in:st=0:d=([\d.]+):color=white/.exec(pieceChain(1))!;
    const d = Number(flash[1]);
    // Inside the dissolve the incoming piece is `over`, with its own flash.
    expect(layerAt(48 + 3, "over").flash).toBeCloseTo(1 - 3 / fps / d, 9);
    const xf = filter.find((l) => l.includes("xfade"))!;
    const [, dur, off] = /duration=([\d.]+):offset=([\d.]+)/.exec(xf)!;
    expect(Number(off) * fps).toBe(48);
    const s = frameState(plan, (48 + 6 + 0.5) / fps);
    expect(s.over!.alpha).toBeCloseTo(6 / (Number(dur) * fps), 9);
    // Under the dissolve the outgoing piece plays its handle past its own end.
    expect(s.base!.item.id).toBe("a");
    expect(s.base!.localFrame).toBe(54);
    const fadeIn = /fade=t=in:st=0:d=([\d.]+)(,|$)/.exec(pieceChain(0))!;
    expect(layerAt(6).black).toBeCloseTo(1 - 6 / fps / Number(fadeIn[1]), 9);
    const fadeOut = /fade=t=out:st=([\d.]+):d=([\d.]+)/.exec(pieceChain(3))!;
    const k = 44;
    expect(layerAt(144 + k).black).toBeCloseTo((k / fps - Number(fadeOut[1])) / Number(fadeOut[2]), 9);
    expect(frameState(plan, 130 / fps).base).toBeNull(); // the gap is black
  });

  test("tempo sorgente con la velocità: la mappa del pezzo è quella dell'anteprima", () => {
    // Piece b: 1.6 s of source at 0.5x = round(76.8) = 77 frames, in at frame 0, out at 77.
    const b = layerAt(48 + 20);
    expect(b.sourceTime).toBeCloseTo(4.6 + (1.6 * 20) / 77, 9);
    // The preview shows the NEAREST source frame; the render interpolates around it.
    expect(b.sourceFrame).toBe(Math.round((4.6 + (1.6 * 20) / 77) * 24));
    expect(layerAt(48 + 21).sourceFrame).toBe(Math.round((4.6 + (1.6 * 21) / 77) * 24));
    // Piece c: 4 s at 2x = 48 frames exactly, so the map is the plain one.
    const c = layerAt(144 + 10);
    expect(c.sourceTime).toBeCloseTo(3 + (10 / fps) * 2, 9);
    expect(c.sourceFrame).toBe(72 + 20);
    expect(sourceFrameIndex(plan.tracks[0]!.items[0]!, 7, 24, 24)).toBe(7);
  });

  test("grafo del render, pezzo rallentato: ogni fotogramma sorgente cade dove l'anteprima lo mostra (remapInput)", () => {
    const item = plan.tracks[0]!.items[1]!; // b: 0.5x, interpolated
    const len = 77;
    // One input per piece, in order: -ss X -t Y -i path.
    const seeks = graph.flatMap((a, i) => (a === "-ss" ? [Number(graph[i + 1])] : []));
    const chain = pieceChain(1);
    // No rate filter after the remap: the old `minterpolate=fps=48,...,fps=24` duplicated frames.
    expect(chain).not.toMatch(/setpts=PTS\/|,fps=\d/);
    expect(chain).toContain(`settb=1/${fps * 1000}`);
    expect(chain).toContain(`minterpolate=fps=${fps}:mi_mode=mci`);
    expect(chain).toContain(`trim=end_frame=${len}`);
    // The seek lands half a frame before the first frame read (that one decodes first).
    const first = Math.round(seeks[1]! * 24 + 0.5);
    const pre = Number(/tpad=start=(\d+):start_mode=clone/.exec(chain)![1]);
    const pts = setptsOf(chain);
    const span = Math.ceil(sourceAtFrame(item, len, fps) * 24) - first + 4;
    const covered = { head: false, tail: false };
    for (let n = pre; n < pre + span; n++) {
      const want = frameAtSource(item, (first + n - pre) / 24, fps);
      expect(Math.abs(pts(n) / 1000 - want)).toBeLessThanOrEqual(0.5001 / 1000); // ticks are whole
      expect(pts(n)).toBeGreaterThan(pts(n - 1));
      if (pts(n) <= 0) covered.head = true;
      if (pts(n) >= (len - 1) * 1000) covered.tail = true;
    }
    // The interpolator holds a source frame at or before output frame 0 and at or after the last.
    expect(covered).toEqual({ head: true, tail: true });
    // 0.5x: each source frame spans 77 / (1.6 * 24) output frames.
    expect(Math.abs(pts(10) - pts(9) - (1000 * 77) / (1.6 * 24))).toBeLessThanOrEqual(1);
  });

  test("grafo del render, pezzi a passo intero (1×, 2×): il fotogramma sorgente più vicino, come l'anteprima", () => {
    const seeks = graph.flatMap((a, i) => (a === "-ss" ? [Number(graph[i + 1])] : []));
    const cases = [
      { seg: 0, input: 0, item: plan.tracks[0]!.items[0]!, len: 60, M: 1 }, // 1x, 48 frames + 12 of dissolve tail
      { seg: 3, input: 2, item: plan.tracks[0]!.items[2]!, len: 48, M: 2 }, // 2x
    ];
    for (const { seg, input, item, len, M } of cases) {
      const chain = pieceChain(seg);
      expect(chain).not.toContain("minterpolate");
      expect(chain).not.toMatch(/,fps=\d/);
      expect(chain).toContain(`settb=1/${fps},setpts=N,`);
      if (M > 1) expect(chain).toContain(`select='not(mod(n,${M}))'`);
      else expect(chain).not.toContain("select=");
      expect(chain).toContain(`trim=end_frame=${len}`);
      // Decoded frame 0 is j0 (seek half a frame before it, or 0); output k is j0 + M * k.
      const j0 = seeks[input]! > 0 ? Math.round(seeks[input]! * 24 + 0.5) : 0;
      for (let k = 0; k < len; k++) expect(j0 + M * k).toBe(sourceFrameIndex(item, k, fps, 24));
    }
  });
});
