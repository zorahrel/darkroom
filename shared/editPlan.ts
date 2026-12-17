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

export const EDIT_SCHEMA_VERSION = 1;
export const MIN_SPEED = 0.1;
export const MAX_SPEED = 4;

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
  /** 1 = real time, 0.5 = slow motion at half speed. */
  speed: number;
  effects: Effects;
  /** Linear gain, audio items only (video items are rendered muted). */
  gain?: number;
};

export type TrackKind = "video" | "audio";
export type EditTrack = { id: string; kind: TrackKind; items: EditItem[] };

export type Music = {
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
export type Marker = { t: number; label: string; kind: MarkerKind };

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
  music?: Music | null;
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

/** Length of a piece on the timeline, in frames. */
export function itemFrames(item: EditItem, fps: number): number {
  return Math.round(((item.out - item.in) / item.speed) * fps);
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

/**
 * Source second shown at timeline second `t`, or null when `t` is outside the piece.
 * Continuous on purpose: the render interpolates slow motion, the preview may round it
 * down to the source frame (`timelineFrameToSource` does the frame-exact version).
 */
export function timelineToSource(item: EditItem, t: number, fps: number): number | null {
  const s = itemStartFrame(item, fps) / fps;
  const e = itemEndFrame(item, fps) / fps;
  if (t < s - 1e-9 || t >= e - 1e-9) return null;
  return Math.min(item.out, item.in + (t - s) * item.speed);
}

/** Source second for the k-th frame of a timeline (frame-exact, same rounding as the render). */
export function timelineFrameToSource(item: EditItem, frame: number, fps: number): number | null {
  const k = frame - itemStartFrame(item, fps);
  if (k < 0 || k >= itemFrames(item, fps)) return null;
  return item.in + (k / fps) * item.speed;
}

/** The piece on a track that covers timeline second `t`. */
export function itemAt(track: EditTrack, t: number, fps: number): EditItem | null {
  const f = Math.floor(t * fps + 1e-6);
  return track.items.find((it) => f >= itemStartFrame(it, fps) && f < itemEndFrame(it, fps)) ?? null;
}

// ---- Sources ---------------------------------------------------------------

/** One source as GET /api/edit returns it (ffprobe of the file), keyed by `sourceKey`. */
export type SourceInfo = {
  path: string;
  duration: number;
  width: number | null;
  height: number | null;
  fps: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
};

/** Key of a source in the `sources` map: `clip:<id>` for a clip, the path for a file. */
export const sourceKey = (ref: SourceRef): string => (typeof ref === "number" ? `clip:${ref}` : ref);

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

/** A cover size multiplied by a zoom, as ffmpeg evaluates `trunc(size*z/2)*2`. */
export const zoomedSize = (size: number, zoom: number): number =>
  zoom === 1 ? size : Math.trunc((size * zoom) / 2) * 2;

/** Left/top of the centre crop: ffmpeg's `(in-out)/2`, truncated and kept even (4:2:0 chroma). */
export const cropOrigin = (size: number, out: number): number =>
  Math.max(0, Math.trunc((size - out) / 2)) & ~1;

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

/** One piece as it appears on an output frame. */
export type FrameLayer = {
  item: EditItem;
  sourceRef: SourceRef;
  /** Frame inside the piece (0 = its first); past its length on a dissolve handle. */
  localFrame: number;
  /** Piece seconds (the `t` of the render's per-piece filters). */
  localTime: number;
  /** Source second, continuous: in + localTime * speed. */
  sourceTime: number;
  /**
   * Index of the source frame to show, counted from the source's first frame, when the
   * source frame rate is known. Same pick as the render: the input seek keeps the first
   * frame at or after `in`; slow motion repeats frames (the render interpolates between
   * them and lands on this very frame when the instant falls on one); real and fast
   * speed take what ffmpeg's `fps` filter keeps.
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
export function sourceFrameIndex(item: EditItem, k: number, speed: number, fps: number, srcFps: number): number {
  const first = Math.ceil(item.in * srcFps - 1e-6);
  const step = (speed * srcFps) / fps;
  if (speed < 1) return first + Math.floor(k * step + 1e-6);
  // fps filter, rounding to nearest: output k keeps the last input whose time rounds to <= k.
  return first + Math.max(0, Math.ceil((k + 0.5) * step - 1e-6) - 1);
}

function layerAt(seg: Extract<VideoSegment, { kind: "item" }>, frame: number, fps: number, opts: FrameStateOptions): FrameLayer {
  const item = seg.item;
  const speed = item.speed;
  const k = frame - seg.start;
  const localTime = k / fps;
  const pieceSec = seg.frames / fps;
  const r = opts.sourceFps?.(item.source);
  return {
    item,
    sourceRef: item.source,
    localFrame: k,
    localTime,
    sourceTime: item.in + localTime * speed,
    sourceFrame: r && r > 0 ? sourceFrameIndex(item, k, speed, fps, r) : null,
    zoom: pushZoom(item.effects, localTime, pieceSec) * punchZoom(item.effects, localTime),
    flash: flashLevel(item.effects, localTime),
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

function checkEffects(e: unknown, where: string, errors: string[]): Effects {
  if (e == null) return {};
  if (!isObj(e)) {
    errors.push(`${where}: gli effetti devono essere un oggetto`);
    return {};
  }
  const known = ["flashIn", "punchIn", "pushIn", "fadeIn", "fadeOut", "dissolveIn"];
  for (const k of Object.keys(e)) if (!known.includes(k)) errors.push(`${where}: effetto sconosciuto "${k}"`);
  const secs = (k: "flashIn" | "fadeIn" | "fadeOut" | "dissolveIn") => {
    const v = e[k];
    if (v === undefined) return;
    if (!isNum(v) || v <= 0 || v > 10) errors.push(`${where}: ${k} va in secondi, fra 0 e 10`);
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
  if (e.pushIn !== undefined) {
    const p = e.pushIn as Record<string, unknown>;
    if (!isObj(p) || !isNum(p.from) || !isNum(p.to) || p.from < 1 || p.to < 1 || p.from > 3 || p.to > 3) {
      errors.push(`${where}: pushIn vuole {from, to} fra 1 e 3 (1 = inquadratura piena)`);
    }
  }
  return e as Effects;
}

export type ValidationResult = { ok: true; plan: EditPlan } | { ok: false; errors: string[] };

/**
 * Check an untrusted plan and return it normalized (defaults filled, starts on the frame
 * grid). Errors are complete, not first-only: the person fixes everything in one pass.
 */
export function validatePlan(input: unknown, ctx: { sourceDuration?: SourceDurations } = {}): ValidationResult {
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
      const speed = raw.speed === undefined ? 1 : raw.speed;
      if (!isNum(speed) || speed < MIN_SPEED || speed > MAX_SPEED) errors.push(`${name}: la velocita' va da ${MIN_SPEED} a ${MAX_SPEED} (trovata ${String(speed)})`);
      if (!isNum(raw.in) || raw.in < 0) errors.push(`${name}: l'ingresso deve essere un numero >= 0`);
      if (!isNum(raw.out)) errors.push(`${name}: l'uscita deve essere un numero`);
      if (isNum(raw.in) && isNum(raw.out) && raw.in >= raw.out) errors.push(`${name}: l'ingresso (${raw.in}) deve venire prima dell'uscita (${raw.out})`);
      if (!isNum(raw.start) || raw.start < 0) errors.push(`${name}: start deve essere un numero >= 0`);
      if (raw.gain !== undefined && (!isNum(raw.gain) || raw.gain < 0 || raw.gain > 4)) errors.push(`${name}: gain va da 0 a 4`);
      if (raw.label !== undefined && typeof raw.label !== "string") errors.push(`${name}: label deve essere un testo`);
      const effects = checkEffects(raw.effects, name, errors);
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
    tracks.push({ id: tid as string, kind: kind as TrackKind, items });
  }

  let music: Music | null = null;
  if (p.music != null) {
    const m = p.music;
    if (!isObj(m)) errors.push("music deve essere un oggetto");
    else {
      checkSourceRef(m.source, "musica", errors);
      const offset = m.offset ?? 0;
      const gain = m.gain ?? 1;
      if (!isNum(offset) || offset < 0) errors.push("musica: offset deve essere un numero >= 0 (secondi della canzone)");
      if (!isNum(gain) || gain < 0 || gain > 4) errors.push("musica: gain va da 0 a 4");
      for (const k of ["fadeIn", "fadeOut"] as const) {
        if (m[k] !== undefined && (!isNum(m[k]) || (m[k] as number) < 0 || (m[k] as number) > 30)) errors.push(`musica: ${k} va in secondi, fra 0 e 30`);
      }
      music = { ...(m as unknown as Music), offset: offset as number, gain: gain as number };
    }
  }

  const markers: Marker[] = [];
  for (const [i, m] of (Array.isArray(p.markers) ? p.markers : []).entries()) {
    if (!isObj(m) || !isNum(m.t) || m.t < 0 || typeof m.label !== "string" || !["drop", "cut", "note"].includes(m.kind as string)) {
      errors.push(`marker ${i + 1}: vuole {t >= 0, label, kind: drop|cut|note}`);
    } else markers.push({ t: m.t, label: m.label, kind: m.kind as MarkerKind });
  }
  if (p.markers !== undefined && !Array.isArray(p.markers)) errors.push("markers deve essere un elenco");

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
    music,
    markers,
    beats,
  };
  return { ok: true, plan };
}

/** Validate or throw one EditError whose message lists every problem. */
export function parsePlan(input: unknown, ctx: { sourceDuration?: SourceDurations } = {}): EditPlan {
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

/** Cut a piece in two at timeline second `t` (snapped to the frame). */
export function splitAt(plan: EditPlan, itemId: string, t: number): EditPlan {
  const { ti, track, item } = locate(plan, itemId);
  const fps = plan.fps;
  const s = itemStartFrame(item, fps);
  const n = itemFrames(item, fps);
  const k = toFrame(t, fps) - s;
  if (k < 1 || k >= n) throw new EditError(`il taglio deve cadere dentro "${itemId}", ad almeno un fotogramma dai bordi`);
  const cut = round6(item.in + (k / fps) * item.speed);
  const { fadeOut, pushIn, ...headFx } = item.effects;
  const tailFx: Effects = {};
  if (fadeOut !== undefined) tailFx.fadeOut = fadeOut;
  const left: EditItem = { ...item, out: cut, effects: { ...headFx } };
  const right: EditItem = { ...item, id: uniqueId(plan, item.id), in: cut, start: (s + k) / fps, effects: tailFx };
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
  target = Math.max(target, s - Math.floor((item.in / item.speed) * fps + 1e-6));
  target = Math.min(target, e - 1);
  if (!opts.ripple) {
    const prev = ii > 0 ? track.items[ii - 1] : undefined;
    target = Math.max(target, prev ? itemEndFrame(prev, fps) : 0);
  }
  const delta = target - s;
  if (!delta) return plan;
  const newIn = Math.max(0, round6(item.in + (delta / fps) * item.speed));
  if (!opts.ripple) {
    const trimmed: EditItem = { ...item, in: newIn, start: target / fps };
    return withTrack(plan, ti, track.items.map((x) => (x.id === itemId ? trimmed : x)));
  }
  const trimmed: EditItem = { ...item, in: newIn };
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
    target = Math.min(target, s + Math.floor(((opts.sourceDuration - item.in) / item.speed) * fps + 1e-6));
  }
  if (!opts.ripple) {
    const next = track.items[ii + 1];
    if (next) target = Math.min(target, itemStartFrame(next, fps));
  }
  if (target === e) return plan;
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

/** Change speed keeping the source window; the piece grows or shrinks and the track ripples. */
export function setSpeed(plan: EditPlan, itemId: string, speed: number): EditPlan {
  if (!Number.isFinite(speed) || speed < MIN_SPEED || speed > MAX_SPEED) {
    throw new EditError(`la velocita' va da ${MIN_SPEED} a ${MAX_SPEED}`);
  }
  const { ti, track, item } = locate(plan, itemId);
  const fps = plan.fps;
  const changed: EditItem = { ...item, speed };
  if (itemFrames(changed, fps) < 1) throw new EditError("a questa velocita' il pezzo dura meno di un fotogramma");
  const e = itemEndFrame(item, fps);
  const items = shiftAfter(track.items.map((x) => (x.id === itemId ? changed : x)), e, itemFrames(changed, fps) - itemFrames(item, fps), fps, itemId);
  return withTrack(plan, ti, items);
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
    ],
    music: null,
    markers: [],
    beats: null,
  };
}
