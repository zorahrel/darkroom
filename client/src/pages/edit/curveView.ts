import {
  CURVE_MAX_SPEED, CURVE_MIN_SPEED, curveSpeedAt, SPEED_PRESETS, type SpeedPoint, type SpeedPresetId,
} from "../../../../shared/speedCurve";
import { curveOf, findItem, moveCurvePoint, type EditItem, type EditPlan } from "../../../../shared/editPlan";

/**
 * Geometry of the speed curve as the timeline draws it: speed on a log scale (0.1x at the
 * bottom, 10x at the top, 1x in the middle), time 0..1 across the piece. Pure, so the
 * drawing and the drag share the very same mapping and the tests can pin it.
 */

const LOG_MIN = Math.log10(CURVE_MIN_SPEED);
const LOG_SPAN = Math.log10(CURVE_MAX_SPEED) - LOG_MIN;

/** The horizontal guides of the curve editor (1x is the one drawn stronger). */
export const CURVE_GRID = [0.1, 0.5, 1, 2, 5, 10] as const;

/** A vertical band of the piece: where 10x (top) and 0.1x (top + height) sit. */
export type Band = { top: number; height: number };

export function speedToY(speed: number, b: Band): number {
  const s = Math.min(CURVE_MAX_SPEED, Math.max(CURVE_MIN_SPEED, speed));
  return b.top + (1 - (Math.log10(s) - LOG_MIN) / LOG_SPAN) * b.height;
}

export function yToSpeed(y: number, b: Band): number {
  const k = 1 - (y - b.top) / b.height;
  return clampCurveSpeed(10 ** (LOG_MIN + k * LOG_SPAN));
}

/**
 * Where the grid labels go: each one just above its line (so a flat curve on 1x does not
 * cross its own label), the top one (10x) below it. A label that would overlap the one
 * above it is left out: its dashed line stays, on a piece ~60 px tall that is 5x.
 */
export function gridLabels(b: Band, font: number): { speed: number; y: number }[] {
  const out: { speed: number; y: number }[] = [];
  let lastBottom = -Infinity;
  for (const speed of [...CURVE_GRID].sort((a, z) => z - a)) {
    const line = speedToY(speed, b);
    const y = line - 1.5 < b.top + font * 0.75 ? line + font * 0.9 : line - 1.5; // baseline
    const top = y - font * 0.75;
    if (top < lastBottom + 0.5) continue;
    out.push({ speed, y });
    lastBottom = y;
  }
  return out;
}

export const clampCurveSpeed = (s: number): number => Math.min(CURVE_MAX_SPEED, Math.max(CURVE_MIN_SPEED, s));

/**
 * SVG path of the curve as it plays (sampled with curveSpeedAt, not straight segments
 * between the points): about one sample every 3 px, never fewer than 16.
 */
export function curvePath(points: readonly SpeedPoint[], width: number, b: Band): string {
  const n = Math.max(16, Math.min(600, Math.round(width / 3)));
  let d = "";
  for (let i = 0; i <= n; i++) {
    const u = i / n;
    d += `${i ? "L" : "M"}${(u * width).toFixed(1)} ${speedToY(curveSpeedAt(points, u), b).toFixed(1)}`;
  }
  return d;
}

/** "0,8", "1,5", "10", "0,15": two significant digits and the decimal comma. */
export function speedLabel(s: number): string {
  return String(Number(s.toPrecision(2))).replace(".", ",");
}

/** What the timeline tag says about a piece's speed ("" at a plain 1x). */
export function speedTag(item: EditItem): string {
  if (item.speedCurve) return `~${speedLabel(item.speed)}×`;
  // A speed fitted to a beat is a long decimal (0.777143): the label shows two digits.
  return item.speed !== 1 ? `${String(Math.round(item.speed * 100) / 100).replace(".", ",")}×` : "";
}

export type CurveDrag = {
  /** The plan when the gesture started: every move is computed from it, never accumulated. */
  base: EditPlan;
  itemId: string;
  index: number;
  /** The point when the gesture started. */
  t0: number;
  speed0: number;
  /** Piece width in px when the gesture started (the piece stretches while dragging). */
  width: number;
  band: Band;
};

/**
 * The plan after dragging a curve point by (dx, dy) px. Up is faster on the log scale;
 * `fine` (Shift) moves five times slower; near 1x it sticks to 1x unless `fine`.
 * The end points only move vertically (moveCurvePoint keeps them at t = 0 and 1).
 */
export function dragCurvePoint(g: CurveDrag, dx: number, dy: number, fine = false): EditPlan {
  const k = fine ? 0.2 : 1;
  const decades = (-dy * k * LOG_SPAN) / g.band.height;
  let speed = clampCurveSpeed(g.speed0 * 10 ** decades);
  // Within 1.5 px of the 1x line it sticks to 1x (Shift lets go of it).
  if (!fine && (Math.abs(Math.log10(speed)) * g.band.height) / LOG_SPAN < 1.5) speed = 1;
  const item = findItem(g.base, g.itemId);
  const last = item ? curveOf(item).length - 1 : 0;
  const inner = g.index > 0 && g.index < last;
  const t = inner ? g.t0 + (dx * k) / Math.max(1, g.width) : undefined;
  return moveCurvePoint(g.base, g.itemId, g.index, { speed, ...(t !== undefined ? { t } : {}) });
}

/** The preset a curve is exactly (as applied), or null once a point has been touched. */
export function presetOf(item: EditItem): SpeedPresetId | null {
  const c = item.speedCurve;
  if (!c) return null;
  for (const p of SPEED_PRESETS) {
    if (p.points.length !== c.length || p.points.some((q, i) => Math.abs(q.t - c[i]!.t) > 1e-6)) continue;
    if (p.id === "custom") {
      if (c.every((q) => Math.abs(q.speed - c[0]!.speed) < 1e-4)) return p.id;
    } else if (p.points.every((q, i) => Math.abs(q.speed - c[i]!.speed) < 1e-4)) {
      return p.id;
    }
  }
  return null;
}
