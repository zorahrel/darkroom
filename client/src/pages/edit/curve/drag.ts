import { curveMean } from "../../../../../shared/speedCurve";
import {
  curveOf, findItem, itemFrames, moveCurvePoint, type CurveOpts, type EditItem, type EditPlan,
} from "../../../../../shared/editPlan";
import { speedToY, yToSpeed, type Band } from "../curveView";

/**
 * Dragging a point of the speed curve, as pure math shared by the big graph in the
 * inspector and the overlay on the timeline piece.
 *
 *  - horizontal = when (t, inner points only), vertical = speed on the log scale;
 *  - Shift locks the gesture on its dominant axis, Alt moves ten times finer;
 *  - the magnet sticks the speed to 1x and the round guides when within a few px;
 *  - on the timeline the piece is drawn as long as it will be, so `t` is SOLVED so that
 *    the point lands under the cursor even while the piece stretches under it, in a
 *    sideways gesture and in a vertical one alike.
 *
 * Every position is computed from the gesture's start (never accumulated), so a drag
 * that goes out and comes back lands exactly where it started.
 */

/** Speeds the magnet sticks to, 1x first (it wins a tie). */
export const SNAP_SPEEDS = [1, 0.5, 2, 0.25, 4] as const;

export type DragMods = { shift?: boolean; alt?: boolean; magnet?: boolean };

export type PointDrag = {
  /** The plan when the gesture started. */
  base: EditPlan;
  itemId: string;
  index: number;
  /** The point when the gesture started. */
  t0: number;
  speed0: number;
  band: Band;
  /** Width in px of the whole piece (t from 0 to 1) when the gesture started. */
  width: number;
  /**
   * Timeline only: px per second. The piece's width there follows its length, so the
   * point's t is solved to stay under the cursor. Omitted on a graph of fixed width.
   */
  pps?: number;
  opts: CurveOpts;
  /** How close (px) the speed must come to a guide to stick to it. */
  snapPx?: number;
};

export type DragTarget = {
  /** Undefined: t does not change (end points, or Shift locked on the vertical). */
  t?: number;
  speed: number;
  /** The guide the magnet stuck to, if any. */
  snapped: number | null;
  axis: "x" | "y" | null;
};

const isEnd = (g: Pick<PointDrag, "base" | "itemId" | "index">): boolean => {
  const it = findItem(g.base, g.itemId);
  return !it || g.index <= 0 || g.index >= curveOf(it).length - 1;
};

/** Seconds a piece lasts with point `index` at (t, speed), unrounded (what the timeline draws). */
function secondsWith(item: EditItem, index: number, t: number, speed: number): number {
  const pts = curveOf(item).map((p, i) => (i === index ? { t, speed } : p));
  return (item.out - item.in) / curveMean(pts);
}

/**
 * The t at which point `index` (at `speed`) sits `seconds` after the piece's start, the
 * piece re-timed by that very move. With a fixed length the piece does not stretch and
 * this is a plain division; otherwise a bisection (the position grows with t).
 */
export function solveT(plan: EditPlan, itemId: string, index: number, speed: number, seconds: number, opts: CurveOpts = {}): number {
  const item = findItem(plan, itemId)!;
  const pts = curveOf(item);
  const gap = 1 / Math.max(2, itemFrames(item, plan.fps));
  const lo = pts[index - 1]!.t + gap;
  const hi = pts[index + 1]!.t - gap;
  if (hi <= lo) return (lo + hi) / 2;
  const at = (t: number) => t * (opts.keepFrames ? opts.keepFrames / plan.fps : secondsWith(item, index, t, speed));
  if (at(lo) >= seconds) return lo;
  if (at(hi) <= seconds) return hi;
  let a = lo, b = hi;
  for (let i = 0; i < 40; i++) {
    const m = (a + b) / 2;
    if (at(m) < seconds) a = m;
    else b = m;
  }
  return (a + b) / 2;
}

/** Where the point goes for a pointer offset of (dx, dy) px. */
export function dragTarget(g: PointDrag, dx: number, dy: number, mods: DragMods = {}): DragTarget {
  let axis: DragTarget["axis"] = null;
  if (mods.shift && (dx || dy)) {
    axis = Math.abs(dx) >= Math.abs(dy) ? "x" : "y";
    if (axis === "x") dy = 0;
    else dx = 0;
  }
  const k = mods.alt ? 0.1 : 1;
  let speed = g.speed0;
  let snapped: number | null = null;
  if (dy) {
    const y = speedToY(g.speed0, g.band) + dy * k;
    speed = yToSpeed(y, g.band);
    if (mods.magnet && !mods.alt) {
      let best = Infinity;
      let near: number = SNAP_SPEEDS[0];
      for (const s of SNAP_SPEEDS) {
        const d = Math.abs(speedToY(s, g.band) - speedToY(speed, g.band));
        if (d < best) { best = d; near = s; }
      }
      if (best <= (g.snapPx ?? 4)) { snapped = near; speed = near; }
    }
  }
  if (isEnd(g)) return { speed, snapped, axis };
  const x = g.t0 * g.width + dx * k;
  // On the timeline the piece stretches as the speed changes, so even a purely vertical
  // gesture solves t: the point stays at the cursor's x instead of sliding away with the
  // stretch (Shift on the vertical keeps that x too). On the graph the width is fixed and
  // vertical means t stays.
  if (g.pps) return { t: solveT(g.base, g.itemId, g.index, speed, x / g.pps, g.opts), speed, snapped, axis };
  if (axis === "y" || !dx) return { speed, snapped, axis };
  return { t: x / Math.max(1, g.width), speed, snapped, axis };
}

/** The plan for a target (moveCurvePoint keeps t between the neighbours). */
export const planFor = (g: PointDrag, to: DragTarget): EditPlan =>
  moveCurvePoint(g.base, g.itemId, g.index, to.t === undefined ? { speed: to.speed } : { t: to.t, speed: to.speed }, keepPoint(g.opts, g.index));

/**
 * With a fixed length and a finite source the dragged point takes exactly what the finger
 * asks and the OTHER points are lowered to make room (CurveOpts.fit.keep), instead of the
 * point stopping on the edge of the clip.
 */
export const keepPoint = (opts: CurveOpts, index: number): CurveOpts =>
  opts.keepFrames && opts.sourceDuration !== undefined ? { ...opts, fit: { keep: index } } : opts;

/**
 * The plan for a target the plan may refuse (with a fixed length: a speed that would need
 * more source than there is). Refused, the point stops on the edge of what is allowed,
 * found by bisection between the last good target and the wanted one, instead of staying
 * wherever the last pointer event happened to leave it.
 */
export function planTowards(g: PointDrag, good: DragTarget, want: DragTarget): { plan: EditPlan; target: DragTarget; limited: string | null } {
  try {
    return { plan: planFor(g, want), target: want, limited: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const mix = (u: number): DragTarget => ({
      ...want,
      speed: Math.exp(Math.log(good.speed) + (Math.log(want.speed) - Math.log(good.speed)) * u),
      t: want.t === undefined ? good.t : good.t === undefined ? want.t : good.t + (want.t - good.t) * u,
      snapped: null,
    });
    let a = 0, b = 1;
    let best: { plan: EditPlan; target: DragTarget } | null = null;
    for (let i = 0; i < 16; i++) {
      const m = (a + b) / 2;
      try {
        const target = mix(m);
        best = { plan: planFor(g, target), target };
        a = m;
      } catch {
        b = m;
      }
    }
    if (!best) {
      const target = mix(0);
      best = { plan: planFor(g, target), target };
    }
    return { ...best, limited: msg };
  }
}
