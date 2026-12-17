/**
 * Speed curves (time remapping) for a piece of the montage.
 *
 * A curve is a list of points `{ t, speed }`: `t` runs 0..1 over the piece's length on the
 * TIMELINE, `speed` is the playback speed there (0.1x..10x). Between points the speed is a
 * monotone cubic (PCHIP) in log-speed: no overshoot past the neighbouring points, so a ramp
 * from 0.8x to 2x never dips below 0.8x or swings above 2x, and flat stretches stay flat.
 * The two ends have zero slope, so a piece enters and leaves at a steady speed.
 *
 * The source window (in/out) is what a curve keeps fixed: the piece lasts
 * (out - in) / mean(curve), where mean is the integral of the curve over 0..1. Editing a
 * point therefore changes the piece's length (and ripples the track, as a speed change
 * does), never which frames of the source it shows. That is CapCut's behaviour, and the
 * one that keeps an action anchored to the source: the attack stays the attack.
 *
 * Everything here is pure and deterministic: the client preview, the server render and the
 * plan operations all evaluate the very same numbers.
 */

export type SpeedPoint = { t: number; speed: number };

export const CURVE_MIN_SPEED = 0.1;
export const CURVE_MAX_SPEED = 10;
export const CURVE_MAX_POINTS = 32;

/** Intervals of the integral table: fine enough that a 30 s piece is exact to ~1e-6 s. */
const TABLE_N = 2048;

type Table = {
  /** Cumulative integral of the speed at u = i / TABLE_N, cum[TABLE_N] = mean. */
  cum: Float64Array;
  mean: number;
  /** Hermite slopes of log-speed at each point. */
  slopes: number[];
};

const cache = new WeakMap<readonly SpeedPoint[], Table>();

/** PCHIP slopes (Fritsch-Butland weights) of y over x, with zero slope at both ends. */
function pchipSlopes(x: number[], y: number[]): number[] {
  const n = x.length;
  const m = new Array<number>(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    const h0 = x[i]! - x[i - 1]!;
    const h1 = x[i + 1]! - x[i]!;
    const d0 = (y[i]! - y[i - 1]!) / h0;
    const d1 = (y[i + 1]! - y[i]!) / h1;
    if (d0 * d1 <= 0) continue;
    const w1 = 2 * h1 + h0;
    const w2 = h1 + 2 * h0;
    m[i] = (w1 + w2) / (w1 / d0 + w2 / d1);
  }
  return m;
}

function logSpeedAt(points: readonly SpeedPoint[], slopes: number[], u: number): number {
  const n = points.length;
  if (u <= points[0]!.t) return Math.log(points[0]!.speed);
  if (u >= points[n - 1]!.t) return Math.log(points[n - 1]!.speed);
  let i = 0;
  while (i < n - 2 && u > points[i + 1]!.t) i++;
  const a = points[i]!;
  const b = points[i + 1]!;
  const h = b.t - a.t;
  const s = (u - a.t) / h;
  const ya = Math.log(a.speed);
  const yb = Math.log(b.speed);
  const s2 = s * s;
  const s3 = s2 * s;
  return (2 * s3 - 3 * s2 + 1) * ya + (s3 - 2 * s2 + s) * h * slopes[i]! + (-2 * s3 + 3 * s2) * yb + (s3 - s2) * h * slopes[i + 1]!;
}

function table(points: readonly SpeedPoint[]): Table {
  const hit = cache.get(points);
  if (hit) return hit;
  const slopes = pchipSlopes(points.map((p) => p.t), points.map((p) => Math.log(p.speed)));
  const cum = new Float64Array(TABLE_N + 1);
  const v = (u: number) => Math.exp(logSpeedAt(points, slopes, u));
  let prev = v(0);
  for (let i = 0; i < TABLE_N; i++) {
    const u0 = i / TABLE_N;
    const u1 = (i + 1) / TABLE_N;
    const mid = v((u0 + u1) / 2);
    const end = v(u1);
    // Simpson on each interval.
    cum[i + 1] = cum[i]! + ((u1 - u0) / 6) * (prev + 4 * mid + end);
    prev = end;
  }
  const t: Table = { cum, mean: cum[TABLE_N]!, slopes };
  cache.set(points, t);
  return t;
}

/** Speed of the curve at u (0..1 of the piece). */
export function curveSpeedAt(points: readonly SpeedPoint[], u: number): number {
  return Math.exp(logSpeedAt(points, table(points).slopes, u));
}

/** Integral of the curve over 0..1: the piece's average speed. */
export function curveMean(points: readonly SpeedPoint[]): number {
  return table(points).mean;
}

/** Share of the source window played by u (0..1): integral 0..u over integral 0..1. */
export function curveProgress(points: readonly SpeedPoint[], u: number): number {
  const { cum, mean } = table(points);
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  const x = u * TABLE_N;
  const i = Math.floor(x);
  return (cum[i]! + (cum[i + 1]! - cum[i]!) * (x - i)) / mean;
}

/** Inverse of `curveProgress`: the u at which a share p of the source has played. */
export function curveProgressInverse(points: readonly SpeedPoint[], p: number): number {
  const { cum, mean } = table(points);
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const target = p * mean;
  let lo = 0;
  let hi = TABLE_N;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid]! <= target) lo = mid;
    else hi = mid;
  }
  const span = cum[hi]! - cum[lo]!;
  return (lo + (span > 0 ? (target - cum[lo]!) / span : 0)) / TABLE_N;
}

/** The same curve with every speed multiplied by k (the shape is kept: log-speed shifts). */
export function scaleCurve(points: readonly SpeedPoint[], k: number): SpeedPoint[] {
  return points.map((p) => ({ t: p.t, speed: round4(p.speed * k) }));
}

/**
 * The stretch u0..u1 of a curve, renormalized to 0..1: points inside kept as they are, ends
 * sampled. Where a cut lands inside a segment, one more sample halfway to the nearest kept
 * point: the curve's ends are flat (zero slope), so the cut end alone would redraw that
 * segment with a different shape and area, and the fit that follows would rescale the whole
 * piece (measured: a 7% speed jump at a split, 1.5 source frames of drift). With it the
 * shape holds to a third of a source frame.
 */
export function sliceCurve(points: readonly SpeedPoint[], u0: number, u1: number): SpeedPoint[] {
  const w = u1 - u0;
  const inner = points.filter((p) => p.t > u0 + 1e-9 && p.t < u1 - 1e-9);
  const ts = [u0, ...inner.map((p) => p.t), u1];
  const extra: number[] = [];
  if (u0 > 1e-9) extra.push((ts[0]! + ts[1]!) / 2);
  if (u1 < 1 - 1e-9) extra.push((ts[ts.length - 2]! + ts[ts.length - 1]!) / 2);
  const out: SpeedPoint[] = [
    { t: 0, speed: round4(curveSpeedAt(points, u0)) },
    ...inner.map((p) => ({ t: round6((p.t - u0) / w), speed: p.speed })),
    { t: 1, speed: round4(curveSpeedAt(points, u1)) },
  ];
  for (const u of extra) {
    const t = round6((u - u0) / w);
    if (out.length >= CURVE_MAX_POINTS || out.some((p) => Math.abs(p.t - t) < 1e-6)) continue;
    out.push({ t, speed: round4(curveSpeedAt(points, u)) });
  }
  return out.sort((a, b) => a.t - b.t);
}

const round4 = (x: number) => Math.round(x * 1e4) / 1e4;
const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** Problems with a curve, in Italian (empty = valid). */
export function curveErrors(raw: unknown): string[] {
  if (!Array.isArray(raw)) return ["la curva di velocita' deve essere un elenco di punti {t, speed}"];
  const errors: string[] = [];
  if (raw.length < 2 || raw.length > CURVE_MAX_POINTS) errors.push(`la curva vuole da 2 a ${CURVE_MAX_POINTS} punti`);
  let prevT = -Infinity;
  raw.forEach((p, i) => {
    const ok = p && typeof p === "object" && Number.isFinite(p.t) && Number.isFinite(p.speed);
    if (!ok) {
      errors.push(`punto ${i + 1} della curva: vuole {t, speed}`);
      return;
    }
    if (p.t < 0 || p.t > 1) errors.push(`punto ${i + 1} della curva: t va da 0 a 1`);
    if (p.t <= prevT) errors.push(`punto ${i + 1} della curva: i punti vanno in ordine di tempo, senza ripetizioni`);
    if (p.speed < CURVE_MIN_SPEED || p.speed > CURVE_MAX_SPEED) {
      errors.push(`punto ${i + 1} della curva: la velocita' va da ${CURVE_MIN_SPEED} a ${CURVE_MAX_SPEED}`);
    }
    prevT = p.t;
  });
  if (raw.length >= 2 && !errors.length && (raw[0].t !== 0 || raw[raw.length - 1].t !== 1)) {
    errors.push("la curva deve iniziare a t=0 e finire a t=1");
  }
  return errors;
}

// ---- Presets ---------------------------------------------------------------

export type SpeedPresetId = "montage" | "hero" | "bullet" | "jump" | "flashIn" | "flashOut" | "custom";

const P = (pairs: [number, number][]): SpeedPoint[] => pairs.map(([t, speed]) => ({ t, speed }));

/** CapCut's "Curva" presets, by shape: what each one does to the action is in `hint`. */
export const SPEED_PRESETS: { id: SpeedPresetId; label: string; hint: string; points: SpeedPoint[] }[] = [
  { id: "montage", label: "Montaggio", hint: "veloce e lento a onde", points: P([[0, 1], [0.2, 2.5], [0.4, 0.6], [0.6, 2.5], [0.8, 0.6], [1, 1]]) },
  { id: "hero", label: "Eroe", hint: "rallenty sul momento centrale", points: P([[0, 1.5], [0.35, 1.5], [0.5, 0.3], [0.65, 1.5], [1, 1.5]]) },
  { id: "bullet", label: "Proiettile", hint: "veloce, poi quasi fermo, poi veloce", points: P([[0, 3], [0.3, 3], [0.45, 0.2], [0.65, 0.2], [0.8, 3], [1, 3]]) },
  { id: "jump", label: "Salto", hint: "un balzo in avanti a metà", points: P([[0, 1], [0.4, 1], [0.5, 6], [0.6, 1], [1, 1]]) },
  { id: "flashIn", label: "Flash in", hint: "entra velocissimo e si posa", points: P([[0, 5], [0.25, 5], [0.5, 1], [1, 1]]) },
  { id: "flashOut", label: "Flash out", hint: "parte normale ed esce velocissimo", points: P([[0, 1], [0.5, 1], [0.75, 5], [1, 5]]) },
  { id: "custom", label: "Personalizzata", hint: "cinque punti da trascinare", points: P([[0, 1], [0.25, 1], [0.5, 1], [0.75, 1], [1, 1]]) },
];
