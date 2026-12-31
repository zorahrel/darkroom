/**
 * Motion check of a rendered video: repeated frames inside motion and jumps at the cuts.
 *
 * Per frame pair it measures the mean luma difference (ffmpeg tblend=difference +
 * signalstats YAVG, on a 268x472 downscale): `diff[i]` is frame i against frame i + 1.
 *  - a REPEAT is a pair that barely changes (diff < 0.3) while its neighbours (i +-4,
 *    median) move (> 0.8): a frame shown twice in a moving shot, the stutter the old speed
 *    chain made one frame in three or four. A shot that really holds still is not one.
 *  - a JUMP at a cut is the pair across it against its neighbours: peak / median. Two
 *    contiguous pieces of the same take should join like any other pair (ratio near 1).
 *    The caller lists the cuts to check and leaves out flashes and cuts meant to jump.
 *
 *   bun run scripts/edit_motion.ts video.mp4 [--cuts 62,74,122] [--max-ratio 3] [--json]
 *
 * Exit 1 when the bar fails (any repeat in motion, or a cut over --max-ratio).
 */

export type MotionOptions = {
  /** Output frame indices where a new piece starts (the pair checked is cut-1 / cut). */
  cuts?: number[];
  /** A pair under this is a repeat (if its neighbours move). */
  repeatBelow?: number;
  /** Neighbours' median over this = the shot is moving. */
  movingAbove?: number;
  /** Neighbours on each side for the median. */
  radius?: number;
  /** Downscale before measuring (the thresholds are calibrated on 268x472). */
  scale?: string;
  ffmpeg?: string;
};

export type MotionReport = {
  frames: number;
  /** diff[i] = mean |Y| difference between frame i and frame i + 1. */
  diff: number[];
  /** Frames i whose next frame repeats them inside motion: [i, diff, neighbours' median]. */
  repeats: { frame: number; diff: number; around: number }[];
  /** Each checked cut: the pair across it against its neighbours. */
  cuts: { frame: number; diff: number; around: number; ratio: number }[];
  maxCutRatio: number;
};

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** YAVG of tblend=difference for every consecutive pair of frames. */
export function frameDiffs(path: string, opts: Pick<MotionOptions, "scale" | "ffmpeg"> = {}): number[] {
  const vf = `scale=${opts.scale ?? "268:472"},tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-`;
  const r = Bun.spawnSync([opts.ffmpeg ?? "ffmpeg", "-v", "error", "-nostdin", "-i", path, "-vf", vf, "-an", "-f", "null", "-"]);
  if (r.exitCode !== 0) throw new Error(`ffmpeg su ${path}: ${r.stderr.toString().trim()}`);
  const out: number[] = [];
  for (const m of r.stdout.toString().matchAll(/lavfi\.signalstats\.YAVG=([\d.]+)/g)) out.push(Number(m[1]));
  return out;
}

/** The report from already measured diffs (pure: the test of the rules needs no video). */
export function analyzeDiffs(diff: number[], opts: MotionOptions = {}): MotionReport {
  const below = opts.repeatBelow ?? 0.3;
  const moving = opts.movingAbove ?? 0.8;
  const r = opts.radius ?? 4;
  const around = (i: number): number => {
    const xs: number[] = [];
    for (let j = i - r; j <= i + r; j++) if (j !== i && j >= 0 && j < diff.length) xs.push(diff[j]!);
    return xs.length ? median(xs) : 0;
  };
  const repeats: MotionReport["repeats"] = [];
  diff.forEach((d, i) => {
    if (d >= below) return;
    const a = around(i);
    if (a > moving) repeats.push({ frame: i, diff: d, around: a });
  });
  const cuts = (opts.cuts ?? [])
    .filter((c) => c >= 1 && c - 1 < diff.length)
    .map((c) => {
      const i = c - 1;
      const a = around(i);
      return { frame: c, diff: diff[i]!, around: a, ratio: a > 0 ? diff[i]! / a : Infinity };
    });
  return { frames: diff.length + 1, diff, repeats, cuts, maxCutRatio: cuts.reduce((m, c) => Math.max(m, c.ratio), 0) };
}

export function motionReport(path: string, opts: MotionOptions = {}): MotionReport {
  return analyzeDiffs(frameDiffs(path, opts), opts);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args.splice(i, 2)[1] : undefined;
  };
  const json = args.includes("--json") ? (args.splice(args.indexOf("--json"), 1), true) : false;
  const cutsArg = flag("--cuts");
  const maxRatio = Number(flag("--max-ratio") ?? 3);
  const path = args[0];
  if (!path || path === "--help") {
    console.log("uso: bun run scripts/edit_motion.ts video.mp4 [--cuts 62,74,122] [--max-ratio 3] [--json]");
    process.exit(path ? 0 : 2);
  }
  const rep = motionReport(path, { cuts: cutsArg ? cutsArg.split(",").map(Number) : [] });
  if (json) console.log(JSON.stringify({ ...rep, diff: rep.diff.map((d) => Math.round(d * 1000) / 1000) }));
  else {
    console.log(`${path}: ${rep.frames} fotogrammi, coppie ${rep.diff.length}, minimo ${Math.min(...rep.diff).toFixed(3)}, mediana ${median(rep.diff).toFixed(3)}`);
    console.log(`ripetuti in movimento (YAVG < 0,3, vicini > 0,8): ${rep.repeats.length}${rep.repeats.length ? "  " + rep.repeats.map((x) => `${x.frame}:${x.diff.toFixed(2)}/${x.around.toFixed(2)}`).join(" ") : ""}`);
    for (const c of rep.cuts) console.log(`taglio ${c.frame}: ${c.diff.toFixed(3)} contro ${c.around.toFixed(3)} = ${c.ratio.toFixed(2)}×`);
  }
  process.exit(rep.repeats.length || rep.maxCutRatio > maxRatio ? 1 : 0);
}
