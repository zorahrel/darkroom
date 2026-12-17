/**
 * `frameState` (what the browser preview draws) against the ffmpeg graph the render builds
 * from the same plan: zoom expressions, flash and fade timings, dissolve offsets and the
 * source frame picked. Pure: no files, no ffmpeg run. The pixel-level check on the real
 * drago render is tests/edit-parity.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { buildRenderArgs } from "../server/edit";
import {
  coverSize, frameState, sourceFrameIndex, videoSegments, zoomedSize,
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

  test("tempo sorgente con la velocità (rallenty ripete, 2× salta)", () => {
    // Input seek: ffmpeg keeps the first frame at or after `in` (measured: -ss 4.6 at 24 fps -> frame 111).
    expect(graph.join(" ")).toContain("-ss 4.6");
    const b = layerAt(48 + 20);
    expect(b.sourceTime).toBeCloseTo(4.6 + (20 / fps) * 0.5, 9);
    expect(b.sourceFrame).toBe(111 + 10);
    expect(layerAt(48 + 21).sourceFrame).toBe(111 + 10); // repeated: the render interpolates this one
    expect(pieceChain(1)).toContain("minterpolate=fps=48");
    const c = layerAt(144 + 10);
    expect(c.sourceTime).toBeCloseTo(3 + (10 / fps) * 2, 9);
    expect(c.sourceFrame).toBe(72 + 20);
    expect(pieceChain(3)).toContain("setpts=PTS/2,fps=24");
    expect(sourceFrameIndex(plan.tracks[0]!.items[0]!, 7, 1, 24, 24)).toBe(7);
  });
});
