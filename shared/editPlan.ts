/**
 * The edit plan (`edit.json`): one file that the timeline, the browser preview and the
 * ffmpeg render all read. Everything here is pure and immutable, so the client and the
 * server share it without pulling in anything platform specific.
 *
 * The FRAME is the unit of truth. Times are stored in seconds because that is what a
 * person reads and what ffmpeg takes, but every position and length on the timeline is
 * rounded to whole frames of the plan's fps: a piece that starts at 7.2083 s starts at
 * frame 173, and its length is round((out - in) / speed * fps) frames. Preview and render
 * agree because they both go through `itemFrames` / `itemStartFrame`.
 *
 * User-facing error messages are in Italian (they reach Attilio through the UI).
 */

import {
  CURVE_MAX_SPEED, CURVE_MIN_SPEED, SPEED_PRESETS, curveErrors, curveMean, curveProgress, curveProgressInverse,
  curveSpeedAt, scaleCurve, sliceCurve, type SpeedPoint, type SpeedPresetId,
} from "./speedCurve.ts";

export { SPEED_PRESETS, curveMean, curveSpeedAt, type SpeedPoint, type SpeedPresetId };

export const EDIT_SCHEMA_VERSION = 1;
export const MIN_SPEED = CURVE_MIN_SPEED;
export const MAX_SPEED = CURVE_MAX_SPEED;

/** A clip id of the project (`clips` table) or a path relative to the project root. */
export type SourceRef = number | string;

export type Effects = {
  /** Seconds of white flash at the head of the piece, fading to the picture. */
  flashIn?: number;
  /** Zoom hit on the cut: starts at `scale` and settles to 1 in `duration` seconds. */
  punchIn?: { scale: number; duration: number };
  /** Slow push over the whole piece: zoom goes linearly from `from` to `to`. */
  pushIn?: { from: number; to: number };
  /** Seconds of fade from black at the head. */
  fadeIn?: number;
  /** Seconds of fade to black at the tail. */
  fadeOut?: number;
  /** Seconds of cross-dissolve from the previous piece (its handle past `out` is used). */
  dissolveIn?: number;
  /**
   * Hits INSIDE the piece: a flash and/or a zoom hit at a SOURCE second. Anchored to the
   * source on purpose: when the speed curve changes, the flash stays on the action it marks
   * (the leap), and the curve is what moves that action onto the drop.
   */
  hits?: Hit[];
};

export type Hit = {
  /** Source second of the hit (inside the piece's in..out). */
  src: number;
  /** Seconds of white flash, fading to the picture. */
  flash?: number;
  /** Zoom hit: `scale` on the hit, linear back to 1 in `duration` seconds. */
  punch?: { scale: number; duration: number };
};

export type EditItem = {
  id: string;
  label?: string;
  source: SourceRef;
  /** Source seconds. */
  in: number;
  out: number;
  /** Timeline seconds (snapped to the frame grid). */
  start: number;
  /**
   * 1 = real time, 0.5 = slow motion at half speed. With a `speedCurve` this is the curve's
   * average (kept in sync by validation and the operations), so a reader that ignores the
   * curve still gets the piece's right length.
   */
  speed: number;
  /**
   * Time remapping: speed over the piece, points at t = 0..1 of its timeline length (see
   * shared/speedCurve.ts). The source window stays in..out; the piece lasts
   * (out - in) / average speed. Video pieces only.
   */
  speedCurve?: SpeedPoint[];
  effects: Effects;
  /** Linear gain, audio items only (video items are rendered muted). */
  gain?: number;
  /**
   * Clip marks: named moments of the SOURCE ("the dragons show up", "the attack"). Anchored
   * to a source second like the hits: a speed change moves them on the timeline, never off
   * the action. Video pieces only (see shared/editMarks.ts).
   */
  marks?: ClipMark[];
  /** The anchors the speed curve was solved for (shared/editMarks.ts, `solveRetime`). */
  retime?: Retime;
};

/** Mark colours, Resolve style: a name, the hex lives in the UI. */
export const MARK_COLORS = ["orange", "yellow", "sky", "green", "pink", "purple"] as const;
export type MarkColor = (typeof MARK_COLORS)[number];

export type ClipMark = { id: string; src: number; label: string; color?: MarkColor };

/** "Clip mark `mark` falls exactly on timeline mark `to`". */
export type Anchor = {
  mark: string;
  to: string;
  /** Whole frames BEFORE the music mark the clip mark falls (the hit lands ahead of the drop). */
  lead?: number;
};

/**
 * Time remapping by anchors: each clip mark is pinned to a timeline mark, and the curve is
 * solved so that every pinned source second shows on its frame. `head` / `tail` say how the
 * stretch before the first anchor and after the last one plays: "natural" = real time (1x,
 * which moves `in` / `out`), otherwise the speed that keeps `in` / `out` where they are.
 */
export type Retime = {
  anchors: Anchor[];
  head?: "natural";
  tail?: "natural";
  /** Seconds the first rise takes to reach its level, then it holds (a soft entry). */
  rampIn?: number;
  /** Floor of the speed of the whole piece (1 = never below natural). */
  minSpeed?: number;
  /** Music mark the piece ends on: the tail speed is computed for it, or the piece stops early. */
  end?: string;
};

export type TrackKind = "video" | "audio";
export type EditTrack = {
  id: string;
  kind: TrackKind;
  items: EditItem[];
  /** Audio tracks: silent in the preview and the render, the pieces stay. */
  muted?: boolean;
};

/**
 * The music track: an audio track like any other (its clips are cut, moved and trimmed
 * with the same operations), plus two roles. Its clips are what the beat grid, the drops
 * and the music's marks belong to (`followMusic`), and the timeline names it «Musica».
 */
export const MUSIC_TRACK = "music";

/**
 * The music as plans stored it before it became a track (`plan.music`): ONE song played
 * from `offset` at timeline 0 to the plan's end. Read only: validation turns it into a
 * clip of the music track (`migrateMusic`), sound unchanged.
 */
export type LegacyMusic = {
  /** Path relative to the project root (or a clip id, whose audio is used). */
  source: SourceRef;
  /** Song second that plays at timeline 0. */
  offset: number;
  /** Linear gain. */
  gain: number;
  fadeIn?: number;
  fadeOut?: number;
};

export type MarkerKind = "drop" | "cut" | "note";
/**
 * A timeline mark (the music's moments: the drop, "they arrive"). `id` is filled by
 * validation for plans saved before marks had one (m1, m2…): anchors point at it.
 */
export type Marker = { id?: string; t: number; label: string; kind: MarkerKind; color?: MarkColor };

/** Beat grid on the TIMELINE: beats fall at firstBeat + k * 60 / bpm. */
export type Beats = { bpm: number; firstBeat: number };

export type EditPlan = {
  version: number;
  /** Bumped by the server on every save; the render notes which one it drew. */
  revision?: number;
  fps: number;
  width: number;
  height: number;
  /** Photo the rendered clip is archived under (default: the first video source's). */
  photoId?: string;
  tracks: EditTrack[];
  markers: Marker[];
  beats?: Beats | null;
};

/**
 * What the server knows about one source (ffprobe), as `GET /api/edit` returns it in
 * `sources`, keyed by `sourceKey` ("clip:12" for a clip id, the relative path otherwise).
 * null in that map means the source is missing from the project.
 */
export type SourceInfo = {
  path: string;
  duration: number;
  width: number | null;
  height: number | null;
  fps: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
};

/** Key of a source in the `sources` map: the same rule on client and server. */
export const sourceKey = (ref: SourceRef): string => (typeof ref === "number" ? `clip:${ref}` : ref);

/** Duration in seconds of each source, looked up by its ref (for clamps and validation). */
export type SourceDurations = (ref: SourceRef) => number | undefined;

export class EditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EditError";
  }
}

// ---- Frame math ------------------------------------------------------------

export const toFrame = (t: number, fps: number): number => Math.round(t * fps);
export const frameTime = (f: number, fps: number): number => f / fps;
/** Snap a timeline time to the frame grid. */
export const snapToFrame = (t: number, fps: number): number => toFrame(t, fps) / fps;

/** Average speed of a piece: the curve's integral, or the constant speed. */
export const meanSpeed = (item: EditItem): number => (item.speedCurve ? curveMean(item.speedCurve) : item.speed);

/** Length of a piece on the timeline, in frames. */
export function itemFrames(item: EditItem, fps: number): number {
  return Math.round(((item.out - item.in) / meanSpeed(item)) * fps);
}
export const itemStartFrame = (item: EditItem, fps: number): number => toFrame(item.start, fps);
export const itemEndFrame = (item: EditItem, fps: number): number =>
  itemStartFrame(item, fps) + itemFrames(item, fps);

/** Length of a piece on the timeline, in seconds (whole frames). */
export function duration(item: EditItem, fps: number): number {
  return itemFrames(item, fps) / fps;
}

/** Last frame of the plan, across every track (exclusive end). */
export function planFrames(plan: EditPlan): number {
  let end = 0;
  for (const tr of plan.tracks) for (const it of tr.items) end = Math.max(end, itemEndFrame(it, plan.fps));
  return end;
}
export const planDuration = (plan: EditPlan): number => planFrames(plan) / plan.fps;

// ---- Time map: timeline frame -> source second ----------------------------------
// THE one mapping of the editor. Local frame x (0 = the piece's first output frame, may be
// fractional) shows source second in + (out - in) * progress(x / n): the piece starts
// exactly on `in` and reaches exactly `out` after its n frames, whatever the rounding of n,
// so two contiguous pieces of the same source (in == previous out) join without a jump.
// Past either end it continues at the end speed (dissolve handles, interpolation handles).

/** Source seconds per output frame at local frame x (the effective speed / fps). */
function stepAt(item: EditItem, x: number, n: number): number {
  const base = (item.out - item.in) / n;
  if (!item.speedCurve) return base;
  const u = Math.min(1, Math.max(0, x / n));
  return (base * curveSpeedAt(item.speedCurve, u)) / curveMean(item.speedCurve);
}

/** Source second at local frame `x` of a piece (continuous, extrapolated past the ends). */
export function sourceAtFrame(item: EditItem, x: number, fps: number): number {
  const n = itemFrames(item, fps);
  if (x <= 0) return item.in + x * stepAt(item, 0, n);
  if (x >= n) return item.out + (x - n) * stepAt(item, n, n);
  const p = item.speedCurve ? curveProgress(item.speedCurve, x / n) : x / n;
  return item.in + (item.out - item.in) * p;
}

/** Inverse of `sourceAtFrame`: the (fractional) local frame at which source second `s` shows. */
export function frameAtSource(item: EditItem, s: number, fps: number): number {
  const n = itemFrames(item, fps);
  if (s <= item.in) return (s - item.in) / stepAt(item, 0, n);
  if (s >= item.out) return n + (s - item.out) / stepAt(item, n, n);
  const p = (s - item.in) / (item.out - item.in);
  return n * (item.speedCurve ? curveProgressInverse(item.speedCurve, p) : p);
}

/** Effective speed (source seconds per timeline second) at local frame x. */
export const speedAtFrame = (item: EditItem, x: number, fps: number): number =>
  stepAt(item, x, itemFrames(item, fps)) * fps;

/**
 * Source second shown at timeline second `t`, or null when `t` is outside the piece.
 * Continuous on purpose: the render interpolates between source frames, the preview shows
 * the nearest one (`timelineFrameToSource` does the frame-exact version).
 */
export function timelineToSource(item: EditItem, t: number, fps: number): number | null {
  const s = itemStartFrame(item, fps) / fps;
  const e = itemEndFrame(item, fps) / fps;
  if (t < s - 1e-9 || t >= e - 1e-9) return null;
  return Math.min(item.out, sourceAtFrame(item, (t - s) * fps, fps));
}

/** Source second for the k-th frame of a timeline (frame-exact, same mapping as the render). */
export function timelineFrameToSource(item: EditItem, frame: number, fps: number): number | null {
  const k = frame - itemStartFrame(item, fps);
  if (k < 0 || k >= itemFrames(item, fps)) return null;
  return sourceAtFrame(item, k, fps);
}

/** The hits of a piece that fall inside it, on its local frames (rounded), in order. */
export type HitAt = { frame: number; flash?: number; punch?: { scale: number; duration: number } };
export function itemHits(item: EditItem, fps: number): HitAt[] {
  const hits = item.effects.hits;
  if (!hits?.length) return [];
  const n = itemFrames(item, fps);
  return hits
    .map((h) => ({ frame: Math.round(frameAtSource(item, h.src, fps)), ...(h.flash ? { flash: h.flash } : {}), ...(h.punch ? { punch: h.punch } : {}) }))
    .filter((h) => h.frame >= 0 && h.frame < n)
    .sort((a, b) => a.frame - b.frame);
}

/** The piece on a track that covers timeline second `t`. */
export function itemAt(track: EditTrack, t: number, fps: number): EditItem | null {
  const f = Math.floor(t * fps + 1e-6);
  return track.items.find((it) => f >= itemStartFrame(it, fps) && f < itemEndFrame(it, fps)) ?? null;
}

// ---- Frame state: what the picture is at a timeline instant -----------------
// The render (ffmpeg, server/edit.ts) and the preview (canvas, client) both draw from
// these numbers: the segment list, the cover size, the zoom curves, the flash and fade
// levels, the dissolve weight and the source frame picked for each output frame.

/** The video track as the render walks it: pieces and the black gaps between them. */
export type VideoSegment =
  | { kind: "gap"; start: number; frames: number; tail: number }
  | { kind: "item"; start: number; item: EditItem; frames: number; tail: number; dissolve: number };

/**
 * Segments of the (single) video track, in timeline order, gaps included up to the plan's
 * end. `tail` is the handle a segment plays past its end because the next one dissolves
 * in over it; `dissolve` is that overlap, in frames, on the incoming piece.
 */
export function videoSegments(plan: EditPlan): VideoSegment[] {
  const fps = plan.fps;
  const items = plan.tracks.find((t) => t.kind === "video" && t.items.length)?.items ?? [];
  const total = planFrames(plan);
  const segs: VideoSegment[] = [];
  let cursor = 0;
  for (const it of items) {
    const s = itemStartFrame(it, fps);
    if (s > cursor) segs.push({ kind: "gap", start: cursor, frames: s - cursor, tail: 0 });
    const n = itemFrames(it, fps);
    const prev = segs[segs.length - 1];
    const dis = it.effects.dissolveIn && prev ? Math.min(Math.round(it.effects.dissolveIn * fps), n - 1, prev.frames) : 0;
    if (dis > 0 && prev) prev.tail = dis;
    segs.push({ kind: "item", start: s, item: it, frames: n, tail: 0, dissolve: dis });
    cursor = s + n;
  }
  if (cursor < total) segs.push({ kind: "gap", start: cursor, frames: total - cursor, tail: 0 });
  return segs;
}

const evenUp = (x: number): number => Math.max(2, Math.ceil(x / 2) * 2);

/** Source scaled to COVER the frame (the render's `scale` before the centre crop), even sizes. */
export function coverSize(sw: number, sh: number, W: number, H: number): { w: number; h: number } {
  const c = Math.max(W / sw, H / sh);
  return { w: evenUp(sw * c), h: evenUp(sh * c) };
}

/** Left/top of the centre crop: ffmpeg's `(in-out)/2`, truncated and kept even (4:2:0 chroma). */
export const cropOrigin = (size: number, out: number): number =>
  Math.max(0, Math.trunc((size - out) / 2)) & ~1;

/**
 * Where the cover-scaled source lands on the W x H frame at a zoom: the render's fixed centre
 * crop, then a sub-pixel zoom about the frame centre (perspective, no rounding), so a slow
 * push moves smoothly instead of in whole even-pixel steps.
 */
export function zoomRect(base: { w: number; h: number }, W: number, H: number, zoom: number): { x: number; y: number; w: number; h: number } {
  return {
    x: W / 2 + zoom * (-cropOrigin(base.w, W) - W / 2),
    y: H / 2 + zoom * (-cropOrigin(base.h, H) - H / 2),
    w: base.w * zoom,
    h: base.h * zoom,
  };
}

/** Slow push factor at piece second `t` (linear over the piece, held after it). */
export const pushZoom = (fx: Effects, t: number, pieceSec: number): number =>
  fx.pushIn ? fx.pushIn.from + ((fx.pushIn.to - fx.pushIn.from) * Math.min(t, pieceSec)) / pieceSec : 1;

/** Zoom-hit factor at piece second `t`: `scale` on the cut, linear back to 1. */
export const punchZoom = (fx: Effects, t: number): number =>
  fx.punchIn ? 1 + (fx.punchIn.scale - 1) * Math.max(0, 1 - t / fx.punchIn.duration) : 1;

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** Opacity of the white flash at piece second `t` (ffmpeg `fade=in:color=white`). */
export const flashLevel = (fx: Effects, t: number): number => (fx.flashIn ? 1 - clamp01(t / fx.flashIn) : 0);

/** Opacity of black at piece second `t`: fade from black at the head, to black at the tail. */
export function blackLevel(fx: Effects, t: number, pieceSec: number): number {
  let keep = 1;
  if (fx.fadeIn) keep *= clamp01(t / fx.fadeIn);
  if (fx.fadeOut) {
    const d = Math.min(fx.fadeOut, pieceSec);
    keep *= 1 - clamp01((t - Math.max(0, pieceSec - fx.fadeOut)) / d);
  }
  return 1 - keep;
}

/**
 * Flash events of a piece: the head flash (frame 0) and the hits that flash, in order. The
 * flash on screen is the LATEST event's: a new flash restarts it (the render cuts the piece
 * at each event and fades from white there).
 */
export function flashEvents(item: EditItem, fps: number): { frame: number; duration: number }[] {
  const out: { frame: number; duration: number }[] = [];
  if (item.effects.flashIn) out.push({ frame: 0, duration: item.effects.flashIn });
  for (const h of itemHits(item, fps)) if (h.flash) {
    if (out.length && out[out.length - 1]!.frame === h.frame) out.pop();
    out.push({ frame: h.frame, duration: h.flash });
  }
  return out;
}

/** White flash opacity at local frame k, hits included. */
export function flashAtFrame(item: EditItem, k: number, fps: number): number {
  let level = 0;
  for (const e of flashEvents(item, fps)) if (k >= e.frame) level = 1 - clamp01((k - e.frame) / fps / e.duration);
  return level;
}

/** Zoom factor of the hits (not the head punch) at local frame k. */
export function hitZoomAtFrame(item: EditItem, k: number, fps: number): number {
  let z = 1;
  for (const h of itemHits(item, fps)) {
    if (h.punch && k >= h.frame) z *= 1 + (h.punch.scale - 1) * Math.max(0, 1 - (k - h.frame) / (fps * h.punch.duration));
  }
  return z;
}

/** One piece as it appears on an output frame. */
export type FrameLayer = {
  item: EditItem;
  sourceRef: SourceRef;
  /** Frame inside the piece (0 = its first); past its length on a dissolve handle. */
  localFrame: number;
  /** Piece seconds (the `t` of the render's per-piece filters). */
  localTime: number;
  /** Source second, continuous (`sourceAtFrame`). */
  sourceTime: number;
  /**
   * Index of the source frame to show, counted from the source's first frame, when the
   * source frame rate is known: the NEAREST one to `sourceTime`. The render interpolates
   * between source frames at that very instant and gives back this frame exactly when the
   * instant falls on it.
   */
  sourceFrame: number | null;
  /** Multiplier on the cover size (push and punch combined). */
  zoom: number;
  /** White flash opacity on top of the picture. */
  flash: number;
  /** Black fade opacity on top of the picture (applied after the flash). */
  black: number;
};

export type FrameState = {
  /** Output frame index. */
  frame: number;
  /** Bottom picture; null = black (a gap, or past the end). */
  base: FrameLayer | null;
  /** Piece dissolving in over `base`, with its weight (0..1). */
  over: { layer: FrameLayer; alpha: number } | null;
};

export type FrameStateOptions = {
  /** Frame rate of a source (constant), to pick the exact frame. */
  sourceFps?: (ref: SourceRef) => number | null | undefined;
  /** Segments already computed for this plan (a playback loop asks for many frames). */
  segments?: VideoSegment[];
};

/** Source frame index for a piece's k-th output frame (see FrameLayer.sourceFrame). */
export function sourceFrameIndex(item: EditItem, k: number, fps: number, srcFps: number): number {
  return Math.max(0, Math.round(sourceAtFrame(item, k, fps) * srcFps - 1e-6));
}

function layerAt(seg: Extract<VideoSegment, { kind: "item" }>, frame: number, fps: number, opts: FrameStateOptions): FrameLayer {
  const item = seg.item;
  const k = frame - seg.start;
  const localTime = k / fps;
  const pieceSec = seg.frames / fps;
  const r = opts.sourceFps?.(item.source);
  return {
    item,
    sourceRef: item.source,
    localFrame: k,
    localTime,
    sourceTime: sourceAtFrame(item, k, fps),
    sourceFrame: r && r > 0 ? sourceFrameIndex(item, k, fps, r) : null,
    zoom: pushZoom(item.effects, localTime, pieceSec) * punchZoom(item.effects, localTime) * hitZoomAtFrame(item, k, fps),
    flash: flashAtFrame(item, k, fps),
    black: blackLevel(item.effects, localTime, pieceSec),
  };
}

/**
 * What the output picture is at timeline second `t` (snapped down to its frame): the piece
 * on screen with its source instant and effect levels, plus the piece dissolving in over
 * it, if any. Mirrors the render's filter graph segment by segment.
 */
export function frameState(plan: EditPlan, t: number, opts: FrameStateOptions = {}): FrameState {
  const fps = plan.fps;
  const frame = Math.max(0, Math.floor(t * fps + 1e-6));
  const segs = opts.segments ?? videoSegments(plan);
  const i = segs.findIndex((s) => frame >= s.start && frame < s.start + s.frames);
  if (i < 0) return { frame, base: null, over: null };
  const seg = segs[i]!;
  const here = seg.kind === "item" ? layerAt(seg, frame, fps, opts) : null;
  // Inside the incoming dissolve: the previous segment keeps playing its handle underneath.
  if (seg.kind === "item" && seg.dissolve > 0 && frame - seg.start < seg.dissolve) {
    const prev = segs[i - 1]!;
    const under = prev.kind === "item" ? layerAt(prev, frame, fps, opts) : null;
    return { frame, base: under, over: { layer: here!, alpha: (frame - seg.start) / seg.dissolve } };
  }
  return { frame, base: here, over: null };
}

// ---- Beats, markers, snapping ---------------------------------------------

/** Beat times on the timeline within [0, end]. */
export function beatTimes(beats: Beats, end: number): number[] {
  const p = 60 / beats.bpm;
  const k0 = Math.ceil((0 - beats.firstBeat) / p - 1e-9);
  const out: number[] = [];
  for (let k = k0; ; k++) {
    const t = beats.firstBeat + k * p;
    if (t > end + 1e-9) break;
    out.push(Math.round(t * 1e6) / 1e6);
  }
  return out;
}

/** Nearest target within `toleranceSec`, else `t` unchanged. */
export function snapTime(t: number, targets: readonly number[], toleranceSec: number): number {
  let best = t;
  let bestD = toleranceSec;
  for (const x of targets) {
    const d = Math.abs(x - t);
    if (d <= bestD) {
      best = x;
      bestD = d;
    }
  }
  return best;
}

/** Everything a drag can snap to: piece edges, markers, beats, plus extra (the playhead). */
export function snapTargets(
  plan: EditPlan,
  opts: { edges?: boolean; markers?: boolean; beats?: boolean; extra?: number[]; excludeItemId?: string } = {},
): number[] {
  const { edges = true, markers = true, beats = true, extra = [], excludeItemId } = opts;
  const out = new Set<number>([0, ...extra]);
  if (edges) {
    for (const tr of plan.tracks) for (const it of tr.items) {
      if (it.id === excludeItemId) continue;
      out.add(itemStartFrame(it, plan.fps) / plan.fps);
      out.add(itemEndFrame(it, plan.fps) / plan.fps);
    }
  }
  if (markers) for (const m of plan.markers) out.add(m.t);
  if (beats && plan.beats) for (const b of beatTimes(plan.beats, planDuration(plan) + 60)) out.add(b);
  return [...out].sort((a, b) => a - b);
}

// ---- Validation -------------------------------------------------------------

const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

function checkSourceRef(x: unknown, where: string, errors: string[]): x is SourceRef {
  if (typeof x === "number") {
    if (!Number.isInteger(x) || x <= 0) errors.push(`${where}: l'id della clip deve essere un intero positivo`);
    return true;
  }
  if (typeof x === "string") {
    if (!x.trim()) errors.push(`${where}: sorgente vuota`);
    else if (x.startsWith("/") || /^[a-z]:[\\/]/i.test(x) || x.split(/[\\/]/).includes("..")) {
      errors.push(`${where}: il percorso della sorgente deve stare dentro il progetto (relativo, senza "..")`);
    }
    return true;
  }
  errors.push(`${where}: sorgente mancante (id di una clip o percorso nel progetto)`);
  return false;
}

function checkEffects(e: unknown, where: string, errors: string[], maxFade = 10): Effects {
  if (e == null) return {};
  if (!isObj(e)) {
    errors.push(`${where}: gli effetti devono essere un oggetto`);
    return {};
  }
  const known = ["flashIn", "punchIn", "pushIn", "fadeIn", "fadeOut", "dissolveIn", "hits"];
  for (const k of Object.keys(e)) if (!known.includes(k)) errors.push(`${where}: effetto sconosciuto "${k}"`);
  const secs = (k: "flashIn" | "fadeIn" | "fadeOut" | "dissolveIn") => {
    const v = e[k];
    if (v === undefined) return;
    // An audio piece (the music) may fade longer than a picture: up to 30 s, as the old `music` did.
    const max = k === "fadeIn" || k === "fadeOut" ? maxFade : 10;
    if (!isNum(v) || v <= 0 || v > max) errors.push(`${where}: ${k} va in secondi, fra 0 e ${max}`);
  };
  secs("flashIn");
  secs("fadeIn");
  secs("fadeOut");
  secs("dissolveIn");
  if (e.punchIn !== undefined) {
    const p = e.punchIn as Record<string, unknown>;
    if (!isObj(p) || !isNum(p.scale) || p.scale < 1 || p.scale > 3 || !isNum(p.duration) || p.duration <= 0 || p.duration > 10) {
      errors.push(`${where}: punchIn vuole {scale fra 1 e 3, duration in secondi}`);
    }
  }
  if (e.hits !== undefined) {
    if (!Array.isArray(e.hits)) errors.push(`${where}: hits deve essere un elenco`);
    else e.hits.forEach((h, i) => {
      const w = `${where}, colpo ${i + 1}`;
      if (!isObj(h) || !isNum(h.src) || h.src < 0) {
        errors.push(`${w}: vuole src (secondo della sorgente)`);
        return;
      }
      for (const k of Object.keys(h)) if (!["src", "flash", "punch"].includes(k)) errors.push(`${w}: campo sconosciuto "${k}"`);
      if (h.flash !== undefined && (!isNum(h.flash) || h.flash <= 0 || h.flash > 10)) errors.push(`${w}: flash va in secondi, fra 0 e 10`);
      const p = h.punch as Record<string, unknown> | undefined;
      if (p !== undefined && (!isObj(p) || !isNum(p.scale) || p.scale < 1 || p.scale > 3 || !isNum(p.duration) || p.duration <= 0 || p.duration > 10)) {
        errors.push(`${w}: punch vuole {scale fra 1 e 3, duration in secondi}`);
      }
      if (h.flash === undefined && p === undefined) errors.push(`${w}: senza flash ne' punch non fa niente`);
    });
  }
  if (e.pushIn !== undefined) {
    const p = e.pushIn as Record<string, unknown>;
    if (!isObj(p) || !isNum(p.from) || !isNum(p.to) || p.from < 1 || p.to < 1 || p.from > 3 || p.to > 3) {
      errors.push(`${where}: pushIn vuole {from, to} fra 1 e 3 (1 = inquadratura piena)`);
    }
  }
  return e as Effects;
}

/** The clip marks and the anchors of a piece (`marks`, `retime`). */
function checkClipMarks(raw: Record<string, unknown>, where: string, errors: string[], audio: boolean): void {
  const ids = new Set<string>();
  if (raw.marks !== undefined) {
    if (!Array.isArray(raw.marks)) errors.push(`${where}: marks deve essere un elenco`);
    else {
      if (audio && raw.marks.length) errors.push(`${where}: i mark di clip valgono solo sui pezzi video`);
      raw.marks.forEach((m, i) => {
        const w = `${where}, mark ${i + 1}`;
        if (!isObj(m) || typeof m.id !== "string" || !m.id || !isNum(m.src) || m.src < 0 || typeof m.label !== "string") {
          errors.push(`${w}: vuole {id, src (secondo della sorgente), label}`);
          return;
        }
        if (ids.has(m.id)) errors.push(`${w}: id "${m.id}" ripetuto`);
        ids.add(m.id);
        if (m.color !== undefined && !MARK_COLORS.includes(m.color as MarkColor)) errors.push(`${w}: colore sconosciuto "${String(m.color)}"`);
      });
    }
  }
  if (raw.retime === undefined) return;
  const r = raw.retime;
  if (!isObj(r) || !Array.isArray(r.anchors)) {
    errors.push(`${where}: retime vuole {anchors: [{mark, to}]}`);
    return;
  }
  for (const k of ["head", "tail"] as const) {
    if (r[k] !== undefined && r[k] !== "natural") errors.push(`${where}: retime.${k} puo' essere solo "natural"`);
  }
  for (const k of ["rampIn", "minSpeed"] as const) {
    if (r[k] !== undefined && !(isNum(r[k]) && (r[k] as number) > 0)) errors.push(`${where}: retime.${k} vuole un numero positivo`);
  }
  if (r.end !== undefined && typeof r.end !== "string") errors.push(`${where}: retime.end vuole l'id di un mark della musica`);
  r.anchors.forEach((a, i) => {
    if (isObj(a) && a.lead !== undefined && !(Number.isInteger(a.lead) && (a.lead as number) >= 0)) errors.push(`${where}, aggancio ${i + 1}: lead vuole fotogrammi interi, 0 o piu'`);
    if (!isObj(a) || typeof a.mark !== "string" || typeof a.to !== "string") errors.push(`${where}, aggancio ${i + 1}: vuole {mark, to}`);
    else if (!ids.has(a.mark)) errors.push(`${where}, aggancio ${i + 1}: il mark di clip "${a.mark}" non c'e'`);
  });
}

export type ValidationResult = { ok: true; plan: EditPlan } | { ok: false; errors: string[] };

export type ValidateCtx = {
  /** Real source lengths: a missing source or a window past its end is an error. */
  sourceDuration?: SourceDurations;
  /**
   * Song lengths for the migration of an old `music` only (never an error): its clip stops
   * where the song does instead of asking for seconds that are not there.
   */
  songDuration?: SourceDurations;
};

/**
 * Check an untrusted plan and return it normalized (defaults filled, starts on the frame
 * grid). Errors are complete, not first-only: the person fixes everything in one pass.
 */
export function validatePlan(input: unknown, ctx: ValidateCtx = {}): ValidationResult {
  const errors: string[] = [];
  if (!isObj(input)) return { ok: false, errors: ["il piano deve essere un oggetto JSON"] };
  const p = input;
  if (p.version !== EDIT_SCHEMA_VERSION) errors.push(`versione dello schema ${String(p.version)} non supportata (attesa ${EDIT_SCHEMA_VERSION})`);
  const fps = p.fps;
  if (!isNum(fps) || !Number.isInteger(fps) || fps < 1 || fps > 120) errors.push("fps deve essere un intero fra 1 e 120");
  for (const k of ["width", "height"] as const) {
    const v = p[k];
    if (!isNum(v) || !Number.isInteger(v) || v < 16 || v > 8192 || v % 2 !== 0) errors.push(`${k} deve essere un intero pari fra 16 e 8192`);
  }
  if (p.photoId !== undefined && (typeof p.photoId !== "string" || !p.photoId)) errors.push("photoId deve essere una stringa");
  if (p.revision !== undefined && (!isNum(p.revision) || !Number.isInteger(p.revision) || p.revision < 0)) errors.push("revision deve essere un intero >= 0");
  if (!Array.isArray(p.tracks)) errors.push("tracks deve essere un elenco");
  const F = isNum(fps) && fps >= 1 ? fps : 24;

  const trackIds = new Set<string>();
  const itemIds = new Set<string>();
  const tracks: EditTrack[] = [];
  for (const [ti, rawTrack] of (Array.isArray(p.tracks) ? p.tracks : []).entries()) {
    const tw = `traccia ${ti + 1}`;
    if (!isObj(rawTrack)) {
      errors.push(`${tw}: deve essere un oggetto`);
      continue;
    }
    const tid = rawTrack.id;
    if (typeof tid !== "string" || !tid) errors.push(`${tw}: id mancante`);
    else if (trackIds.has(tid)) errors.push(`${tw}: id "${tid}" ripetuto`);
    else trackIds.add(tid);
    const kind = rawTrack.kind;
    if (kind !== "video" && kind !== "audio") errors.push(`${tw}: kind deve essere "video" o "audio"`);
    if (rawTrack.muted !== undefined && typeof rawTrack.muted !== "boolean") errors.push(`${tw}: muted vuole true o false`);
    const items: EditItem[] = [];
    for (const [ii, raw] of (Array.isArray(rawTrack.items) ? rawTrack.items : []).entries()) {
      const name = isObj(raw) && typeof raw.id === "string" ? `pezzo "${raw.id}"` : `${tw}, pezzo ${ii + 1}`;
      if (!isObj(raw)) {
        errors.push(`${name}: deve essere un oggetto`);
        continue;
      }
      const before = errors.length;
      if (typeof raw.id !== "string" || !raw.id) errors.push(`${name}: id mancante`);
      else if (itemIds.has(raw.id)) errors.push(`${name}: id ripetuto`);
      else itemIds.add(raw.id);
      checkSourceRef(raw.source, name, errors);
      let speed = raw.speed === undefined ? 1 : raw.speed;
      if (raw.speedCurve !== undefined) {
        const ce = curveErrors(raw.speedCurve);
        for (const m of ce) errors.push(`${name}: ${m}`);
        if (kind === "audio") errors.push(`${name}: la curva di velocita' vale solo sui pezzi video`);
        // The constant speed of a curved piece is its average: written back, never trusted.
        if (!ce.length) speed = round6(curveMean(raw.speedCurve as SpeedPoint[]));
      }
      if (!isNum(speed) || speed < MIN_SPEED || speed > MAX_SPEED) errors.push(`${name}: la velocita' va da ${MIN_SPEED} a ${MAX_SPEED} (trovata ${String(speed)})`);
      if (!isNum(raw.in) || raw.in < 0) errors.push(`${name}: l'ingresso deve essere un numero >= 0`);
      if (!isNum(raw.out)) errors.push(`${name}: l'uscita deve essere un numero`);
      if (isNum(raw.in) && isNum(raw.out) && raw.in >= raw.out) errors.push(`${name}: l'ingresso (${raw.in}) deve venire prima dell'uscita (${raw.out})`);
      if (!isNum(raw.start) || raw.start < 0) errors.push(`${name}: start deve essere un numero >= 0`);
      if (raw.gain !== undefined && (!isNum(raw.gain) || raw.gain < 0 || raw.gain > 4)) errors.push(`${name}: gain va da 0 a 4`);
      if (raw.label !== undefined && typeof raw.label !== "string") errors.push(`${name}: label deve essere un testo`);
      const effects = checkEffects(raw.effects, name, errors, kind === "audio" ? 30 : 10);
      checkClipMarks(raw, name, errors, kind === "audio");
      if (errors.length > before) continue;
      const item: EditItem = {
        ...(raw as unknown as EditItem),
        speed: speed as number,
        start: snapToFrame(raw.start as number, F),
        effects,
      };
      if (itemFrames(item, F) < 1) {
        errors.push(`${name}: dura meno di un fotogramma`);
        continue;
      }
      const srcDur = ctx.sourceDuration?.(item.source);
      if (ctx.sourceDuration && srcDur === undefined) {
        errors.push(`${name}: la sorgente ${JSON.stringify(item.source)} non esiste nel progetto`);
      } else if (srcDur !== undefined && item.out > srcDur + 1 / F) {
        errors.push(`${name}: l'uscita ${item.out} s supera la durata della sorgente (${srcDur} s)`);
      }
      items.push(item);
    }
    items.sort((a, b) => itemStartFrame(a, F) - itemStartFrame(b, F));
    for (let i = 1; i < items.length; i++) {
      const a = items[i - 1]!;
      const b = items[i]!;
      if (itemStartFrame(b, F) < itemEndFrame(a, F)) {
        errors.push(`${tw}: i pezzi "${a.id}" e "${b.id}" si sovrappongono (${(itemEndFrame(a, F) - itemStartFrame(b, F))} fotogrammi)`);
      }
    }
    tracks.push({ id: tid as string, kind: kind as TrackKind, items, ...(rawTrack.muted === true ? { muted: true } : {}) });
  }

  if (p.music != null) {
    const m = p.music;
    if (!isObj(m)) errors.push("music deve essere un oggetto");
    else {
      const before = errors.length;
      checkSourceRef(m.source, "musica", errors);
      const offset = m.offset ?? 0;
      const gain = m.gain ?? 1;
      if (!isNum(offset) || offset < 0) errors.push("musica: offset deve essere un numero >= 0 (secondi della canzone)");
      if (!isNum(gain) || gain < 0 || gain > 4) errors.push("musica: gain va da 0 a 4");
      for (const k of ["fadeIn", "fadeOut"] as const) {
        if (m[k] !== undefined && (!isNum(m[k]) || (m[k] as number) < 0 || (m[k] as number) > 30)) errors.push(`musica: ${k} va in secondi, fra 0 e 30`);
      }
      if (errors.length === before) {
        const legacy = { ...(m as unknown as LegacyMusic), offset: offset as number, gain: gain as number };
        const r = migrateMusic(tracks, legacy, F, ctx.songDuration ?? ctx.sourceDuration);
        if (typeof r === "string") errors.push(r);
        else tracks.splice(0, tracks.length, ...r);
      }
    }
  }

  const markers: Marker[] = [];
  const rawMarkers = Array.isArray(p.markers) ? p.markers : [];
  const taken = new Set(rawMarkers.map((m) => (isObj(m) && typeof m.id === "string" ? m.id : "")));
  let nextId = 1;
  for (const [i, m] of rawMarkers.entries()) {
    if (!isObj(m) || !isNum(m.t) || m.t < 0 || typeof m.label !== "string" || !["drop", "cut", "note"].includes(m.kind as string)) {
      errors.push(`marker ${i + 1}: vuole {t >= 0, label, kind: drop|cut|note}`);
      continue;
    }
    if (m.color !== undefined && !MARK_COLORS.includes(m.color as MarkColor)) errors.push(`marker ${i + 1}: colore sconosciuto "${String(m.color)}"`);
    let id = typeof m.id === "string" && m.id ? m.id : "";
    if (id && markers.some((x) => x.id === id)) errors.push(`marker ${i + 1}: id "${id}" ripetuto`);
    // Plans saved before marks had ids: m1, m2… in order, never one already in use.
    while (!id) { const c = `m${nextId++}`; if (!taken.has(c)) id = c; }
    markers.push({ id, t: m.t, label: m.label, kind: m.kind as MarkerKind, ...(m.color ? { color: m.color as MarkColor } : {}) });
  }
  if (p.markers !== undefined && !Array.isArray(p.markers)) errors.push("markers deve essere un elenco");
  // An anchor points at a timeline mark that must exist.
  for (const tr of tracks) for (const it of tr.items) {
    const end = it.retime?.end;
    if (end !== undefined && !markers.some((m) => m.id === end)) errors.push(`pezzo "${it.id}": la fine punta a un mark della musica che non c'e' ("${end}")`);
  }
  for (const tr of tracks) for (const it of tr.items) for (const a of it.retime?.anchors ?? []) {
    if (!markers.some((m) => m.id === a.to)) errors.push(`pezzo "${it.id}": l'aggancio di "${a.mark}" punta a un mark della musica che non c'e' ("${a.to}")`);
  }

  let beats: Beats | null = null;
  if (p.beats != null) {
    const b = p.beats;
    if (!isObj(b) || !isNum(b.bpm) || b.bpm < 30 || b.bpm > 300 || !isNum(b.firstBeat)) errors.push("beats vuole {bpm fra 30 e 300, firstBeat in secondi}");
    else beats = { bpm: b.bpm, firstBeat: b.firstBeat };
  }

  if (errors.length) return { ok: false, errors };
  const plan: EditPlan = {
    version: EDIT_SCHEMA_VERSION,
    ...(p.revision !== undefined ? { revision: p.revision as number } : {}),
    fps: F,
    width: p.width as number,
    height: p.height as number,
    ...(p.photoId !== undefined ? { photoId: p.photoId as string } : {}),
    tracks,
    markers,
    beats,
  };
  return { ok: true, plan };
}

/**
 * The old `music` as a clip of the music track, with the SAME sound: the song from
 * `offset` at timeline 0 to the plan's end (the old render trimmed it there), its gain and
 * its fades (the old fade out sat on the plan's end, which is now the clip's end). Pure.
 * A song shorter than that stops with the song (the old render padded silence there). A
 * plan with nothing else in it keeps the rest of the song, or 30 s when its length is not
 * known. Returns the new track list, or the reason it cannot.
 */
export function migrateMusic(tracks: EditTrack[], m: LegacyMusic, fps: number, songDuration?: SourceDurations): EditTrack[] | string {
  const at = tracks.findIndex((t) => t.id === MUSIC_TRACK);
  if (at >= 0 && (tracks[at]!.kind !== "audio" || tracks[at]!.items.length)) {
    return `il piano ha sia la musica vecchia (music) sia la traccia "${MUSIC_TRACK}": tienine una`;
  }
  let end = 0;
  for (const tr of tracks) for (const it of tr.items) end = Math.max(end, itemEndFrame(it, fps));
  const song = songDuration?.(m.source);
  let out = end >= 1 ? round6(m.offset + end / fps) : round6(m.offset + (song !== undefined ? song - m.offset : 30));
  if (song !== undefined && out > song) out = round6(song);
  if (!(out > m.offset)) return `musica: la canzone finisce (${song ?? "?"} s) prima dell'offset ${m.offset} s`;
  const taken = new Set(tracks.flatMap((t) => t.items.map((i) => i.id)));
  let id = "musica";
  for (let n = 2; taken.has(id); n++) id = `musica-${n}`;
  const fx: Effects = {};
  if (m.fadeIn) fx.fadeIn = m.fadeIn;
  if (m.fadeOut) fx.fadeOut = m.fadeOut;
  const item: EditItem = {
    id, label: String(m.source).split("/").pop(), source: m.source, in: m.offset, out, start: 0, speed: 1, effects: fx, gain: m.gain,
  };
  if (itemFrames(item, fps) < 1) return "musica: dura meno di un fotogramma";
  const track: EditTrack = { id: MUSIC_TRACK, kind: "audio", items: [item] };
  return at >= 0 ? tracks.map((t, i) => (i === at ? { ...t, items: [item] } : t)) : [...tracks, track];
}

/** Validate or throw one EditError whose message lists every problem. */
export function parsePlan(input: unknown, ctx: ValidateCtx = {}): EditPlan {
  const r = validatePlan(input, ctx);
  if (!r.ok) throw new EditError(r.errors.join("; "));
  return r.plan;
}

// ---- Pure operations --------------------------------------------------------
// Each one returns a NEW plan and leaves the input untouched. Trims and slips clamp to
// what is possible (that is what a drag wants); impossible requests throw EditError.

type Located = { ti: number; ii: number; track: EditTrack; item: EditItem };

function locate(plan: EditPlan, itemId: string): Located {
  for (const [ti, track] of plan.tracks.entries()) {
    const ii = track.items.findIndex((x) => x.id === itemId);
    if (ii >= 0) return { ti, ii, track, item: track.items[ii]! };
  }
  throw new EditError(`pezzo "${itemId}" non trovato`);
}

export function findItem(plan: EditPlan, itemId: string): EditItem | null {
  for (const tr of plan.tracks) for (const it of tr.items) if (it.id === itemId) return it;
  return null;
}

function withTrack(plan: EditPlan, ti: number, items: EditItem[]): EditPlan {
  const fps = plan.fps;
  const sorted = [...items].sort((a, b) => itemStartFrame(a, fps) - itemStartFrame(b, fps));
  return { ...plan, tracks: plan.tracks.map((t, i) => (i === ti ? { ...t, items: sorted } : t)) };
}

/** Shift every piece of a track that starts at or after `fromFrame` by `deltaFrames`. */
function shiftAfter(items: EditItem[], fromFrame: number, deltaFrames: number, fps: number, skipId?: string): EditItem[] {
  if (!deltaFrames) return items;
  return items.map((it) =>
    it.id !== skipId && itemStartFrame(it, fps) >= fromFrame
      ? { ...it, start: (itemStartFrame(it, fps) + deltaFrames) / fps }
      : it,
  );
}

function uniqueId(plan: EditPlan, base: string): string {
  const taken = new Set(plan.tracks.flatMap((t) => t.items.map((i) => i.id)));
  for (let n = 2; ; n++) {
    const id = `${base.replace(/-\d+$/, "")}-${n}`;
    if (!taken.has(id)) return id;
  }
}

const lerp = (a: number, b: number, x: number) => a + (b - a) * x;
const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

/**
 * Fit a curve so that a source window of `span` seconds lasts exactly `frames` frames.
 * The END speeds stay put and the inner points are scaled together: the ends are what a
 * neighbour cut from the same curve continues from, so a split or a trim keeps the speed
 * continuous across the cut. Without inner points, or when the inner points alone cannot
 * reach the length (they hit 0.1x or 10x), the whole curve is scaled instead. Speeds are
 * rounded to 4 decimals, so the frame count is checked after rounding.
 */
function fitCurve(points: SpeedPoint[], span: number, frames: number, fps: number, keepEnds = true): SpeedPoint[] {
  const want = (span * fps) / frames;
  const lasts = (c: SpeedPoint[]) => Math.round((span / curveMean(c)) * fps) === frames;
  if (keepEnds && points.length > 2) {
    const last = points.length - 1;
    const at = (k: number) =>
      points.map((p, i) => (i === 0 || i === last ? p : { t: p.t, speed: Math.min(MAX_SPEED, Math.max(MIN_SPEED, p.speed * k)) }));
    // Bisection on log k: the mean grows with k.
    let lo = Math.log(1e-3);
    let hi = Math.log(1e3);
    for (let i = 0; i < 48; i++) {
      const mid = (lo + hi) / 2;
      if (curveMean(at(Math.exp(mid))) < want) lo = mid;
      else hi = mid;
    }
    const kept = at(Math.exp((lo + hi) / 2)).map((p) => ({ t: p.t, speed: Math.round(p.speed * 1e4) / 1e4 }));
    if (lasts(kept)) return kept;
  }
  let c = scaleCurve(points, want / curveMean(points));
  for (let i = 0; i < 4 && !lasts(c); i++) {
    c = c.map((p) => ({ t: p.t, speed: p.speed * (want / curveMean(c)) }));
  }
  return c;
}

/**
 * A curved piece trimmed to its local frames a..b (a < 0 or b > n extend it): the curve is
 * cut where the trim cuts, or continued flat at the end speed where the trim extends, then
 * fitted so that the new piece lasts exactly b - a frames. What stays on screen keeps its
 * timing; nothing outside the trim moves.
 */
function retrimCurve(item: EditItem, a: number, b: number, fps: number, sourceDuration?: number): Pick<EditItem, "in" | "out" | "speed" | "speedCurve"> {
  const n = itemFrames(item, fps);
  const c = item.speedCurve!;
  const newIn = Math.max(0, round6(sourceAtFrame(item, a, fps)));
  let newOut = round6(sourceAtFrame(item, b, fps));
  if (sourceDuration !== undefined) newOut = Math.min(newOut, sourceDuration);
  const N = b - a;
  let pts: SpeedPoint[] = c;
  if (a > 0) pts = sliceCurve(pts, a / n, 1);
  if (b < n) pts = sliceCurve(pts, 0, (b - Math.max(0, a)) / (n - Math.max(0, a)));
  if (a < 0) pts = [{ t: 0, speed: pts[0]!.speed }, ...pts.map((p) => ({ t: round6((-a + p.t * n) / (n - a)), speed: p.speed }))];
  if (b > n) {
    const m = n - Math.min(0, a);
    pts = [...pts.map((p) => ({ t: round6((p.t * m) / (m + b - n)), speed: p.speed })), { t: 1, speed: pts[pts.length - 1]!.speed }];
  }
  const fitted = fitCurve(pts, newOut - newIn, N, fps);
  return { in: newIn, out: newOut, speedCurve: fitted, speed: round6(curveMean(fitted)) };
}

/** Cut a piece in two at timeline second `t` (snapped to the frame). */
export function splitAt(plan: EditPlan, itemId: string, t: number): EditPlan {
  const { ti, track, item } = locate(plan, itemId);
  const fps = plan.fps;
  const s = itemStartFrame(item, fps);
  const n = itemFrames(item, fps);
  const k = toFrame(t, fps) - s;
  if (k < 1 || k >= n) throw new EditError(`il taglio deve cadere dentro "${itemId}", ad almeno un fotogramma dai bordi`);
  const cut = round6(sourceAtFrame(item, k, fps));
  const { fadeOut, pushIn, hits, ...headFx } = item.effects;
  const tailFx: Effects = {};
  if (fadeOut !== undefined) tailFx.fadeOut = fadeOut;
  // Anchors were solved for the whole piece: after a cut each half is a curve of its own.
  const { marks, retime: _retime, ...whole } = item;
  const left: EditItem = { ...whole, out: cut, effects: { ...headFx } };
  const right: EditItem = { ...whole, id: uniqueId(plan, item.id), in: cut, start: (s + k) / fps, effects: tailFx };
  if (marks?.length) {
    const l = marks.filter((m) => m.src < cut);
    const r = marks.filter((m) => m.src >= cut);
    if (l.length) left.marks = l;
    if (r.length) right.marks = r;
  }
  if (hits?.length) {
    const l = hits.filter((h) => h.src < cut);
    const r = hits.filter((h) => h.src >= cut);
    if (l.length) left.effects.hits = l;
    if (r.length) right.effects.hits = r;
  }
  if (item.speedCurve) {
    // Each half keeps its stretch of the curve, scaled so that it lasts exactly k and n - k
    // frames: the cut is invisible, both in time and in speed.
    left.speedCurve = fitCurve(sliceCurve(item.speedCurve, 0, k / n), cut - item.in, k, fps);
    right.speedCurve = fitCurve(sliceCurve(item.speedCurve, k / n, 1), item.out - cut, n - k, fps);
    left.speed = round6(curveMean(left.speedCurve));
    right.speed = round6(curveMean(right.speedCurve));
  }
  if (pushIn) {
    // The push keeps its speed across the cut: each half takes its share of the zoom.
    const mid = round6(lerp(pushIn.from, pushIn.to, k / n));
    left.effects.pushIn = { from: pushIn.from, to: mid };
    right.effects.pushIn = { from: mid, to: pushIn.to };
  }
  const items = track.items.flatMap((x) => (x.id === itemId ? [left, right] : [x]));
  return withTrack(plan, ti, items);
}

export type TrimOptions = { ripple?: boolean; sourceDuration?: number };

/**
 * Move the head of a piece to timeline second `t`. Without ripple the piece's start moves
 * and the rest of the track stays put (clamped to the previous piece). With ripple the
 * piece stays where it is, its content changes, and what follows closes up or opens.
 */
export function trimStart(plan: EditPlan, itemId: string, t: number, opts: TrimOptions = {}): EditPlan {
  const { ti, ii, track, item } = locate(plan, itemId);
  const fps = plan.fps;
  const s = itemStartFrame(item, fps);
  const e = itemEndFrame(item, fps);
  let target = toFrame(t, fps);
  // Cannot read before the source's first second.
  target = Math.max(target, s - Math.floor((item.in / meanSpeed(item)) * fps + 1e-6));
  target = Math.min(target, e - 1);
  if (!opts.ripple) {
    const prev = ii > 0 ? track.items[ii - 1] : undefined;
    target = Math.max(target, prev ? itemEndFrame(prev, fps) : 0);
  }
  const delta = target - s;
  if (!delta) return plan;
  const reshaped = item.speedCurve ? retrimCurve(item, delta, itemFrames(item, fps), fps) : null;
  const newIn = reshaped ? reshaped.in : Math.max(0, round6(item.in + (delta / fps) * item.speed));
  if (!opts.ripple) {
    const trimmed: EditItem = { ...item, ...reshaped, in: newIn, start: target / fps };
    return withTrack(plan, ti, track.items.map((x) => (x.id === itemId ? trimmed : x)));
  }
  const trimmed: EditItem = { ...item, ...reshaped, in: newIn };
  const change = itemFrames(trimmed, fps) - itemFrames(item, fps);
  const items = shiftAfter(track.items.map((x) => (x.id === itemId ? trimmed : x)), e, change, fps, itemId);
  return withTrack(plan, ti, items);
}

/** Move the tail of a piece to timeline second `t`; with ripple what follows moves with it. */
export function trimEnd(plan: EditPlan, itemId: string, t: number, opts: TrimOptions = {}): EditPlan {
  const { ti, ii, track, item } = locate(plan, itemId);
  const fps = plan.fps;
  const s = itemStartFrame(item, fps);
  const e = itemEndFrame(item, fps);
  let target = Math.max(toFrame(t, fps), s + 1);
  if (opts.sourceDuration !== undefined) {
    target = Math.min(target, s + Math.floor(((opts.sourceDuration - item.in) / meanSpeed(item)) * fps + 1e-6));
  }
  if (!opts.ripple) {
    const next = track.items[ii + 1];
    if (next) target = Math.min(target, itemStartFrame(next, fps));
  }
  if (target === e) return plan;
  if (item.speedCurve) {
    const reshaped = retrimCurve(item, 0, target - s, fps, opts.sourceDuration);
    let items = track.items.map((x) => (x.id === itemId ? { ...item, ...reshaped } : x));
    if (opts.ripple) items = shiftAfter(items, e, target - e, fps, itemId);
    return withTrack(plan, ti, items);
  }
  let newOut = round6(item.in + ((target - s) / fps) * item.speed);
  if (opts.sourceDuration !== undefined) newOut = Math.min(newOut, opts.sourceDuration);
  const trimmed: EditItem = { ...item, out: newOut };
  let items = track.items.map((x) => (x.id === itemId ? trimmed : x));
  if (opts.ripple) items = shiftAfter(items, e, itemEndFrame(trimmed, fps) - e, fps, itemId);
  return withTrack(plan, ti, items);
}

/** Remove a piece and close the hole it leaves. */
export function rippleDelete(plan: EditPlan, itemId: string): EditPlan {
  const { ti, track, item } = locate(plan, itemId);
  const fps = plan.fps;
  const items = track.items.filter((x) => x.id !== itemId);
  return withTrack(plan, ti, shiftAfter(items, itemEndFrame(item, fps), -itemFrames(item, fps), fps));
}

/** Remove a piece and leave the hole (the plain Delete). */
export function liftItem(plan: EditPlan, itemId: string): EditPlan {
  const { ti, track } = locate(plan, itemId);
  return withTrack(plan, ti, track.items.filter((x) => x.id !== itemId));
}

/** Close the empty stretch of a track that contains timeline second `t`. */
export function closeGap(plan: EditPlan, trackId: string, t: number): EditPlan {
  const ti = plan.tracks.findIndex((x) => x.id === trackId);
  if (ti < 0) throw new EditError(`traccia "${trackId}" non trovata`);
  const fps = plan.fps;
  const track = plan.tracks[ti]!;
  const f = Math.floor(t * fps + 1e-6);
  let gapStart = 0;
  for (const it of track.items) {
    const s = itemStartFrame(it, fps);
    if (f < s) {
      if (f < gapStart) break;
      return withTrack(plan, ti, shiftAfter(track.items, s, gapStart - s, fps));
    }
    gapStart = Math.max(gapStart, itemEndFrame(it, fps));
  }
  throw new EditError("qui non c'e' un buco da chiudere");
}

/** Slide the source window under a fixed piece by `dt` source seconds, inside the source. */
export function slip(item: EditItem, dt: number, sourceDuration: number): EditItem {
  const len = item.out - item.in;
  const newIn = Math.min(Math.max(0, item.in + dt), Math.max(0, sourceDuration - len));
  if (newIn === item.in) return item;
  return { ...item, in: round6(newIn), out: round6(newIn + len) };
}

export function slipItem(plan: EditPlan, itemId: string, dt: number, sourceDuration: number): EditPlan {
  const { ti, track, item } = locate(plan, itemId);
  const slipped = slip(item, dt, sourceDuration);
  if (slipped === item) return plan;
  return withTrack(plan, ti, track.items.map((x) => (x.id === itemId ? slipped : x)));
}

/** True when a piece of `frames` frames fits at `startFrame` on the track without overlap. */
export function canPlace(plan: EditPlan, trackId: string, startFrame: number, frames: number, ignoreItemId?: string): boolean {
  const track = plan.tracks.find((t) => t.id === trackId);
  if (!track || startFrame < 0) return false;
  const end = startFrame + frames;
  return track.items.every(
    (it) => it.id === ignoreItemId || end <= itemStartFrame(it, plan.fps) || startFrame >= itemEndFrame(it, plan.fps),
  );
}

/** Move a piece to timeline second `start`, optionally onto another track of the same kind. */
export function move(plan: EditPlan, itemId: string, start: number, trackId?: string): EditPlan {
  const { ti, item, track } = locate(plan, itemId);
  const fps = plan.fps;
  const toTi = trackId === undefined ? ti : plan.tracks.findIndex((t) => t.id === trackId);
  if (toTi < 0) throw new EditError(`traccia "${trackId}" non trovata`);
  const dest = plan.tracks[toTi]!;
  if (dest.kind !== track.kind) throw new EditError(`un pezzo ${track.kind} non va su una traccia ${dest.kind}`);
  const sf = toFrame(start, fps);
  if (sf < 0) throw new EditError("un pezzo non puo' iniziare prima di 0");
  if (!canPlace(plan, dest.id, sf, itemFrames(item, fps), itemId)) {
    throw new EditError(`"${itemId}" a ${(sf / fps).toFixed(3)} s si sovrapporrebbe a un altro pezzo`);
  }
  const moved: EditItem = { ...item, start: sf / fps };
  if (toTi === ti) return withTrack(plan, ti, track.items.map((x) => (x.id === itemId ? moved : x)));
  const removed = withTrack(plan, ti, track.items.filter((x) => x.id !== itemId));
  return withTrack(removed, toTi, [...removed.tracks[toTi]!.items, moved]);
}

/** Swap a piece for a re-timed one; what follows on the track ripples by the change. */
function retime(plan: EditPlan, itemId: string, changed: EditItem): EditPlan {
  const { ti, track, item } = locate(plan, itemId);
  const fps = plan.fps;
  if (itemFrames(changed, fps) < 1) throw new EditError("a questa velocita' il pezzo dura meno di un fotogramma");
  const e = itemEndFrame(item, fps);
  const items = shiftAfter(track.items.map((x) => (x.id === itemId ? changed : x)), e, itemFrames(changed, fps) - itemFrames(item, fps), fps, itemId);
  return withTrack(plan, ti, items);
}

/**
 * Constant speed, keeping the source window; the piece grows or shrinks and the track
 * ripples. A curve on the piece is dropped: a number in the speed field means constant.
 */
export function setSpeed(plan: EditPlan, itemId: string, speed: number): EditPlan {
  if (!Number.isFinite(speed) || speed < MIN_SPEED || speed > MAX_SPEED) {
    throw new EditError(`la velocita' va da ${MIN_SPEED} a ${MAX_SPEED}`);
  }
  const { speedCurve: _drop, ...item } = locate(plan, itemId).item;
  return retime(plan, itemId, { ...item, speed });
}

// ---- Speed curve operations ---------------------------------------------------
// Every one keeps the source window and re-times the piece (ripple), like setSpeed.

/** How a curve edit treats the piece's length. */
export type CurveOpts = {
  /**
   * Keep the piece exactly this many frames long ("durata fissa"): the curve's average
   * moves `out` in the source instead of the piece's length on the timeline, so nothing
   * after it ripples and every cut stays on its beat.
   */
  keepFrames?: number;
  /** Seconds of the source: with keepFrames, `out` may not pass it (the edit is refused). */
  sourceDuration?: number;
  /**
   * With keepFrames, when the new curve would need source past its end, lower the whole
   * curve by the same factor until it ends exactly there instead of refusing. For edits
   * that do not type a value (removing a point, a preset): refusing them left a piece that
   * already used the whole clip with no way to take a point off.
   *
   * `{ keep: i }`: for an edit that asks for an exact value on point `i` (a drag, a typed
   * speed). The point gets EXACTLY what was asked and it is the OTHER points that are
   * lowered, all by the same factor, until the piece ends at the end of the source. Refused
   * only when it does not fit even with every other point at the minimum speed.
   */
  fit?: boolean | { keep: number };
};

/** The `out` that makes a curved piece last `frames` frames from its `in`. */
function fixedOut(item: EditItem, frames: number, fps: number, sourceDuration?: number): number {
  const out = round6(item.in + (meanSpeed(item) * frames) / fps);
  if (sourceDuration !== undefined && out > sourceDuration + 1e-6) {
    throw new EditError(
      `durata fissa: la sorgente finisce a ${sourceDuration.toFixed(2).replace(".", ",")} s e cosi' servirebbe fino a ${out.toFixed(2).replace(".", ",")} s: ` +
        "abbassa un altro punto o spegni «durata fissa»",
    );
  }
  return out;
}

/** The curve scaled down so that, `frames` long from `in`, it ends exactly at the source's end. */
function fitCurveToSource(
  item: EditItem, points: SpeedPoint[], frames: number, fps: number, sourceDuration: number, keep?: number,
): SpeedPoint[] {
  const need = (curveMean(points) * frames) / fps;
  const room = sourceDuration - item.in;
  if (need <= room + 1e-6) return points;
  if (keep !== undefined && points[keep]) return lowerOthers(points, keep, room, frames, fps, sourceDuration);
  const k = room / need;
  // floor, not round: rounding up by 1e-4 would ask for a sliver past the end again
  return points.map((p) => ({ t: p.t, speed: Math.max(MIN_SPEED, Math.floor(p.speed * k * 1e4) / 1e4) }));
}

/**
 * `points` with every point but `keep` scaled by the same factor k (floored at the minimum
 * speed) so that the piece, `frames` long, uses exactly `room` seconds of source. The mean
 * grows with k, so k is found by bisection; the speeds are floored to 1e-4 so the result
 * never asks for a sliver past the end. Refused when even k -> 0 (all others at the
 * minimum) does not fit.
 */
function lowerOthers(points: SpeedPoint[], keep: number, room: number, frames: number, fps: number, end: number): SpeedPoint[] {
  const scaled = (k: number) => points.map((p, i) => (
    i === keep ? p : { t: p.t, speed: Math.max(MIN_SPEED, Math.floor(p.speed * k * 1e4) / 1e4) }
  ));
  const uses = (k: number) => (curveMean(scaled(k)) * frames) / fps;
  if (uses(0) > room + 1e-6) {
    throw new EditError(
      `durata fissa: la sorgente finisce a ${end.toFixed(2).replace(".", ",")} s e nemmeno con gli altri punti al minimo (${String(MIN_SPEED).replace(".", ",")}x) ci sta: ` +
        "abbassa il punto o spegni «durata fissa»",
    );
  }
  let lo = 0, hi = 1;
  for (let i = 0; i < 50; i++) {
    const m = (lo + hi) / 2;
    if (uses(m) <= room + 1e-6) lo = m;
    else hi = m;
  }
  return scaled(lo);
}

/** Put a curve on a piece (null: back to constant speed at the curve's average). */
export function setSpeedCurve(plan: EditPlan, itemId: string, points: SpeedPoint[] | null, opts: CurveOpts = {}): EditPlan {
  const { track, item } = locate(plan, itemId);
  if (points === null) {
    const { speedCurve: _drop, ...rest } = item;
    return retime(plan, itemId, { ...rest, speed: round6(meanSpeed(item)) });
  }
  if (track.kind !== "video") throw new EditError("la curva di velocita' vale solo sui pezzi video");
  let clean = points.map((p) => ({ t: round6(p.t), speed: Math.round(p.speed * 1e4) / 1e4 }));
  if (opts.fit && opts.keepFrames && opts.sourceDuration !== undefined) {
    clean = fitCurveToSource(item, clean, opts.keepFrames, plan.fps, opts.sourceDuration, typeof opts.fit === "object" ? opts.fit.keep : undefined);
  }
  const errors = curveErrors(clean);
  if (errors.length) throw new EditError(errors.join("; "));
  const changed: EditItem = { ...item, speedCurve: clean, speed: round6(curveMean(clean)) };
  if (opts.keepFrames) changed.out = fixedOut(changed, opts.keepFrames, plan.fps, opts.sourceDuration);
  return retime(plan, itemId, changed);
}

/** The curve of a piece, or the flat one its constant speed draws. */
export const curveOf = (item: EditItem): SpeedPoint[] =>
  item.speedCurve ?? [{ t: 0, speed: item.speed }, { t: 1, speed: item.speed }];

/**
 * Move point `index` to (t, speed). The end points keep t = 0 and 1; an inner point stays
 * between its neighbours (a frame-sized gap away), the speed within 0.1x..10x.
 */
export function moveCurvePoint(plan: EditPlan, itemId: string, index: number, to: { t?: number; speed?: number }, opts: CurveOpts = {}): EditPlan {
  const item = locate(plan, itemId).item;
  const pts = curveOf(item).map((p) => ({ ...p }));
  const p = pts[index];
  if (!p) throw new EditError(`la curva non ha un punto ${index + 1}`);
  if (to.speed !== undefined) p.speed = Math.min(MAX_SPEED, Math.max(MIN_SPEED, to.speed));
  if (to.t !== undefined && index > 0 && index < pts.length - 1) {
    const gap = 1 / Math.max(2, itemFrames(item, plan.fps));
    p.t = Math.min(pts[index + 1]!.t - gap, Math.max(pts[index - 1]!.t + gap, to.t));
  }
  return setSpeedCurve(plan, itemId, pts, opts);
}

/** Add a point at t (0..1) on the curve as it is drawn there (the shape does not change much). */
export function addCurvePoint(plan: EditPlan, itemId: string, t: number, opts: CurveOpts = {}): EditPlan {
  const item = locate(plan, itemId).item;
  const pts = curveOf(item);
  if (pts.length >= 32) throw new EditError("la curva ha gia' il massimo di punti");
  const u = Math.min(1, Math.max(0, t));
  if (pts.some((p) => Math.abs(p.t - u) < 1e-4)) return plan;
  const speed = item.speedCurve ? curveSpeedAt(item.speedCurve, u) : item.speed;
  return setSpeedCurve(plan, itemId, [...pts, { t: u, speed }].sort((a, b) => a.t - b.t), opts);
}

/** Remove an inner point (the two ends stay: they hold the curve to the piece's edges). */
export function removeCurvePoint(plan: EditPlan, itemId: string, index: number, opts: CurveOpts = {}): EditPlan {
  const pts = curveOf(locate(plan, itemId).item);
  if (index <= 0 || index >= pts.length - 1) throw new EditError("i punti alle estremita' della curva non si tolgono: spostali");
  return setSpeedCurve(plan, itemId, pts.filter((_, i) => i !== index), opts);
}

/**
 * Apply a preset shape. "Personalizzata" starts flat at the piece's current average speed,
 * so choosing it changes nothing until a point is dragged.
 */
export function applySpeedPreset(plan: EditPlan, itemId: string, preset: SpeedPresetId, opts: CurveOpts = {}): EditPlan {
  const p = SPEED_PRESETS.find((x) => x.id === preset);
  if (!p) throw new EditError(`preset di velocita' "${preset}" sconosciuto`);
  const item = locate(plan, itemId).item;
  const pts = preset === "custom" ? p.points.map((x) => ({ t: x.t, speed: round6(meanSpeed(item)) })) : p.points;
  return setSpeedCurve(plan, itemId, pts, opts);
}

/**
 * "Lisci": the run of pieces around `itemId` that play the same source back to back
 * (each one starts where the previous ends, on the timeline and in the source) becomes ONE
 * piece with a speed curve instead of steps. The total length is kept to the frame, and so
 * is every old cut: each old piece still plays its own source window over its own frames,
 * so the action that was on a cut (the leap on the drop) stays on that frame. Each old
 * constant piece keeps its speed away from the cuts and ramps into the next one around the
 * cut; the speeds are nudged (a few %) so that the windows still hold. The later pieces'
 * head flash and zoom hit become hits at their first source second, on the same action.
 */
export function smoothRun(plan: EditPlan, itemId: string): EditPlan {
  const { ti, track } = locate(plan, itemId);
  if (track.kind !== "video") throw new EditError("si lisciano solo i pezzi video");
  const fps = plan.fps;
  const items = track.items;
  const i0 = items.findIndex((x) => x.id === itemId);
  const joins = (a: EditItem, b: EditItem) =>
    sourceKey(a.source) === sourceKey(b.source) && itemEndFrame(a, fps) === itemStartFrame(b, fps) && Math.abs(a.out - b.in) < 0.5 / fps;
  let a = i0;
  let b = i0;
  while (a > 0 && joins(items[a - 1]!, items[a]!)) a--;
  while (b < items.length - 1 && joins(items[b]!, items[b + 1]!)) b++;
  if (a === b) throw new EditError("non ci sono gradini da lisciare: il pezzo non continua la stessa ripresa di un vicino");
  const run = items.slice(a, b + 1);
  const total = run.reduce((acc, it) => acc + itemFrames(it, fps), 0);
  let pts: SpeedPoint[] = [];
  /** Which old piece each point belongs to. */
  const owner: number[] = [];
  /** Each old piece's stretch of the merged piece, as u = 0..1. */
  const spans: [number, number][] = [];
  let at = 0;
  run.forEach((it, j) => {
    const n = itemFrames(it, fps);
    // A curved piece brings its points; a constant one holds its speed up to half a second
    // (a quarter of a short piece) from each cut: the ramps sit on the cuts, the rest stays
    // at the speed that was chosen. One point in the middle instead spread the ramps over
    // whole pieces (drago: the flight slowed from 0.78x to 0.51x, the attack to 0.77x).
    const inset = Math.min(n / 4, fps * 0.5);
    const own = it.speedCurve
      ? it.speedCurve.map((p) => ({ t: (at + p.t * n) / total, speed: p.speed }))
      : [inset, n - inset].map((x) => ({ t: (at + x) / total, speed: it.speed }));
    for (const p of own) {
      if (!pts.length || p.t > pts[pts.length - 1]!.t + 1e-6) {
        pts.push({ t: round6(p.t), speed: p.speed });
        owner.push(j);
      }
    }
    spans.push([at / total, (at + n) / total]);
    at += n;
  });
  // A constant first piece puts its point in its middle: the curve still starts at t = 0.
  if (pts[0]!.t > 0) {
    pts.unshift({ t: 0, speed: pts[0]!.speed });
    owner.unshift(0);
  }
  if (pts[pts.length - 1]!.t < 1) {
    pts.push({ t: 1, speed: pts[pts.length - 1]!.speed });
    owner.push(run.length - 1);
  }
  if (pts.length > 32) throw new EditError("troppi punti: lisciare meno pezzi alla volta");
  // Smoothing moves area across the old cuts (a fast piece lends speed to its slow
  // neighbours): measured on the drago, the leap drifted 2 frames off the drop. Scale each
  // old piece's points until it plays its own window again; the shares are scale-free, so
  // the final fit to the total length does not undo this.
  const span = run[run.length - 1]!.out - run[0]!.in;
  for (let iter = 0; iter < 60; iter++) {
    const cur = pts;
    const k = run.map((it, j) => (it.out - it.in) / (span * (curveProgress(cur, spans[j]![1]) - curveProgress(cur, spans[j]![0]))));
    if (Math.max(...k.map((x) => Math.abs(Math.log(x)))) < 1e-6) break;
    pts = cur.map((p, i) => ({ t: p.t, speed: Math.min(MAX_SPEED, Math.max(MIN_SPEED, p.speed * k[owner[i]!]!)) }));
  }
  const first = run[0]!;
  const last = run[run.length - 1]!;
  const hits: Hit[] = [...(first.effects.hits ?? [])];
  for (const it of run.slice(1)) {
    const fx = it.effects;
    if (fx.flashIn || fx.punchIn) hits.push({ src: it.in, ...(fx.flashIn ? { flash: fx.flashIn } : {}), ...(fx.punchIn ? { punch: fx.punchIn } : {}) });
    hits.push(...(fx.hits ?? []));
  }
  const { fadeOut: _f, hits: _h, ...headFx } = first.effects;
  const effects: Effects = { ...headFx };
  if (last.effects.fadeOut) effects.fadeOut = last.effects.fadeOut;
  if (hits.length) effects.hits = hits;
  const curve = fitCurve(pts, last.out - first.in, total, fps, false);
  const { retime: _retime, marks: _marks, ...head } = first;
  const marks = run.flatMap((x) => x.marks ?? []);
  const merged: EditItem = {
    ...head, out: last.out, speedCurve: curve, speed: round6(curveMean(curve)), effects,
    ...(run.some((x) => x.label) ? { label: run.map((x) => x.label ?? x.id).join(" + ") } : {}),
    ...(marks.length ? { marks } : {}),
  };
  return withTrack(plan, ti, [...items.slice(0, a), merged, ...items.slice(b + 1)]);
}

/** Replace a piece's fields (inspector edits) and check the track still holds. */
export function updateItem(plan: EditPlan, itemId: string, patch: Partial<Omit<EditItem, "id">>): EditPlan {
  const { ti, track, item } = locate(plan, itemId);
  const next = { ...item, ...patch };
  const updated = withTrack(plan, ti, track.items.map((x) => (x.id === itemId ? next : x)));
  const r = validatePlan(updated);
  if (!r.ok) throw new EditError(r.errors.join("; "));
  return r.plan;
}

/** Mute or unmute an audio track (the music too): its pieces stay, they just do not sound. */
export function setTrackMuted(plan: EditPlan, trackId: string, muted: boolean): EditPlan {
  const tr = plan.tracks.find((t) => t.id === trackId);
  if (!tr) throw new EditError(`traccia "${trackId}" non trovata`);
  if (tr.kind !== "audio") throw new EditError("si silenziano solo le tracce audio: il video e' gia' muto");
  return {
    ...plan,
    tracks: plan.tracks.map((t) => {
      if (t.id !== trackId) return t;
      const { muted: _m, ...rest } = t;
      return muted ? { ...rest, muted: true } : rest;
    }),
  };
}

// ---- Sound: what the render mixes and the preview plays ------------------------------
// ONE list for both: the render (server/edit.ts) turns each voice into atrim/atempo/volume/
// afade/adelay, the preview (client preview/audio.ts) into a buffer source and a gain ramp.

/** One audio piece as it sounds: source window, place on the timeline, gain and fades. */
export type AudioVoice = {
  itemId: string;
  trackId: string;
  source: SourceRef;
  /** Source seconds read (the piece's window). */
  in: number;
  out: number;
  /** Timeline second it starts (on the frame grid) and its length in frames. */
  start: number;
  frames: number;
  speed: number;
  /** Linear gain (1 = as recorded). */
  gain: number;
  /** Seconds of linear fade at the head and the tail (ffmpeg afade's default `tri`). */
  fadeIn: number;
  fadeOut: number;
};

/** Every piece of every audio track that is not muted, track by track, in timeline order. */
export function audioVoices(plan: EditPlan): AudioVoice[] {
  const fps = plan.fps;
  const out: AudioVoice[] = [];
  for (const tr of plan.tracks) {
    if (tr.kind !== "audio" || tr.muted) continue;
    for (const it of tr.items) {
      out.push({
        itemId: it.id, trackId: tr.id, source: it.source, in: it.in, out: it.out,
        start: itemStartFrame(it, fps) / fps, frames: itemFrames(it, fps), speed: it.speed,
        gain: it.gain ?? 1, fadeIn: it.effects.fadeIn ?? 0, fadeOut: it.effects.fadeOut ?? 0,
      });
    }
  }
  return out;
}

/** Gain of a voice at its local second `t` (0 outside it): its gain times the two linear fades. */
export function voiceLevel(v: Pick<AudioVoice, "gain" | "fadeIn" | "fadeOut">, t: number, len: number): number {
  if (t < 0 || t >= len) return 0;
  let g = v.gain;
  if (v.fadeIn) g *= Math.min(1, Math.max(0, t / v.fadeIn));
  if (v.fadeOut) g *= Math.min(1, Math.max(0, (len - t) / v.fadeOut));
  return g;
}

/** Linear gain to dB (what the inspector shows); 0 is -Infinity. */
export const gainToDb = (g: number): number => (g > 0 ? 20 * Math.log10(g) : -Infinity);
/** dB to linear gain, inside the plan's 0..4 (+12 dB); at or below -60 dB it is silence. */
export const dbToGain = (db: number): number => (db <= -60 ? 0 : Math.min(4, round6(10 ** (db / 20))));

// ---- The music track: the song's own time -------------------------------------------

export const musicTrack = (plan: EditPlan): EditTrack | null =>
  plan.tracks.find((t) => t.id === MUSIC_TRACK && t.kind === "audio") ?? null;

export const isMusicItem = (plan: EditPlan, itemId: string): boolean =>
  !!musicTrack(plan)?.items.some((i) => i.id === itemId);

/** The clip the beat grid and the drops are measured on: the longest music clip (the first on a tie). */
export function mainMusicClip(plan: EditPlan): EditItem | null {
  let best: EditItem | null = null;
  for (const it of musicTrack(plan)?.items ?? []) if (!best || itemFrames(it, plan.fps) > itemFrames(best, plan.fps)) best = it;
  return best;
}

/** Timeline second at which song second `s` of a clip plays (continued past its ends). */
export const songToTimeline = (item: EditItem, s: number, fps: number): number =>
  (itemStartFrame(item, fps) + frameAtSource(item, s, fps)) / fps;

/** Song second a clip plays at timeline second `t` (continued past its ends). */
export const timelineToSong = (item: EditItem, t: number, fps: number): number =>
  sourceAtFrame(item, t * fps - itemStartFrame(item, fps), fps);

/**
 * After a gesture: what belongs to the SONG follows its clips. A mark of the music (the
 * drop, "they arrive") sitting on a music clip keeps its song second, so it travels with
 * the clip when that is moved or slipped, and stays put when the clip is only trimmed or
 * cut (the song does not move under it then). The beat grid follows the main music clip
 * (`mainMusicClip`): one grid for the timeline, so after the song is cut into pieces moved
 * apart it is the longest piece's beats that snapping uses. A mark over a deleted clip,
 * or over no clip, stays where it is. Pure; returns `after` itself when nothing moves.
 */
export function followMusic(before: EditPlan, after: EditPlan): EditPlan {
  const a = musicTrack(before);
  const b = musicTrack(after);
  if (!a || !b || before.fps !== after.fps) return after;
  const fps = after.fps;
  const now = new Map(b.items.map((i) => [i.id, i]));
  /** Where timeline second t of clip `old` plays now (null: the clip is gone or nothing changed). */
  const moveT = (old: EditItem, t: number): number | null => {
    const cur = now.get(old.id);
    if (!cur || cur === old) return null;
    const t2 = songToTimeline(cur, timelineToSong(old, t, fps), fps);
    return Math.abs(t2 - t) < 1e-9 ? null : t2;
  };
  let changed = false;
  const markers = after.markers.map((m) => {
    // Only marks the gesture did not touch itself (same instant in both plans).
    if (!before.markers.some((x) => x.t === m.t && (m.id ? x.id === m.id : x.label === m.label))) return m;
    const f = Math.floor(m.t * fps + 1e-6);
    const old = a.items.find((it) => f >= itemStartFrame(it, fps) && f < itemEndFrame(it, fps));
    const t2 = old ? moveT(old, m.t) : null;
    if (t2 === null) return m;
    changed = true;
    return { ...m, t: Math.max(0, round6(t2)) };
  });
  let beats = after.beats;
  const main = mainMusicClip(after);
  const was = main ? a.items.find((i) => i.id === main.id) : undefined;
  if (beats && before.beats && beats.firstBeat === before.beats.firstBeat && beats.bpm === before.beats.bpm && was) {
    const t0 = itemStartFrame(was, fps) / fps;
    const t2 = moveT(was, t0);
    if (t2 !== null) {
      const per = 60 / beats.bpm;
      beats = { ...beats, firstBeat: round6((((beats.firstBeat + t2 - t0) % per) + per) % per) };
      changed = true;
    }
  }
  if (!changed) return after;
  return { ...after, markers: [...markers].sort((x, y) => x.t - y.t), beats };
}

/** An empty plan, for a project that has none yet. */
export function emptyPlan(opts: { fps?: number; width?: number; height?: number } = {}): EditPlan {
  return {
    version: EDIT_SCHEMA_VERSION,
    revision: 0,
    fps: opts.fps ?? 24,
    width: opts.width ?? 1080,
    height: opts.height ?? 1920,
    tracks: [
      { id: "v1", kind: "video", items: [] },
      { id: "a1", kind: "audio", items: [] },
      { id: MUSIC_TRACK, kind: "audio", items: [] },
    ],
    markers: [],
    beats: null,
  };
}
