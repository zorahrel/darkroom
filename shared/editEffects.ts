/**
 * Effects of a montage piece as things you can see, pick, move and edit: the hits INSIDE
 * a piece (a flash and/or a zoom hit at a source second) and the effects bound to its
 * edges (head flash and zoom hit, slow push, fades, dissolve). Pure operations on the plan
 * of `shared/editPlan.ts`; the timeline marks and the inspector rows are drawn from
 * `effectMarks`, so both surfaces show the same frame for the same effect.
 *
 * A hit is stored at a SOURCE second (see `Effects.hits`): moving it on the timeline means
 * finding the source second that shows on the target frame through the piece's speed curve
 * (`sourceAtFrame`), so render and preview put it exactly there (`itemHits` rounds back).
 */
import {
  EditError, findItem, frameAtSource, itemFrames, itemStartFrame, sourceAtFrame, toFrame, updateItem,
  beatTimes, planDuration,
  type EditItem, type EditPlan, type Effects, type Hit,
} from "./editPlan";

export const DEFAULT_FLASH = 0.25;
export const DEFAULT_PUNCH = { scale: 1.15, duration: 0.3 } as const;
export const DEFAULT_FADE = 0.5;
export const DEFAULT_PUSH = { from: 1, to: 1.06 } as const;

/** Effects bound to the piece's edges, one of each per piece. */
export type EdgeKind = "pushIn" | "fadeIn" | "fadeOut" | "dissolveIn";
/** `head` = the head flash and zoom hit (flashIn / punchIn), drawn like a hit on frame 0. */
export type EffectKind = "hit" | "head" | EdgeKind;
export type EffectRef = { itemId: string; kind: EffectKind; /** hits only: index in `effects.hits` */ index?: number };

export type EffectMark = {
  ref: EffectRef;
  /** Local frame where it acts (0 = the piece's first frame). Tail effects: where they start. */
  frame: number;
  /** How many frames it lasts on screen (at least 1). */
  frames: number;
  /** Timeline label, short. */
  short: string;
  /** Inspector name. */
  name: string;
  /** Point effects (hit, head) vs bands along an edge. */
  shape: "point" | "head" | "tail" | "whole";
  flash?: number;
  punch?: { scale: number; duration: number };
  /** False for a hit whose source second falls outside the piece (trimmed away): it does nothing. */
  inside: boolean;
};

export const sameEffect = (a: EffectRef | null | undefined, b: EffectRef | null | undefined): boolean =>
  !!a && !!b && a.itemId === b.itemId && a.kind === b.kind && (a.kind !== "hit" || a.index === b.index);

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
const pointName = (flash?: number, punch?: unknown) => (flash && punch ? "flash + zoom" : flash ? "flash" : "zoom");

/** Local frame on which a hit acts (the same rounding as `itemHits`, so render and preview agree). */
export const hitFrame = (item: EditItem, hit: Hit, fps: number): number => Math.round(frameAtSource(item, hit.src, fps));

/** Every effect of a piece, in the order the inspector lists them: head, hits by frame, edges. */
export function effectMarks(item: EditItem, fps: number): EffectMark[] {
  const n = itemFrames(item, fps);
  const fx = item.effects;
  const dur = (s: number) => Math.max(1, Math.round(s * fps));
  const out: EffectMark[] = [];
  if (fx.flashIn || fx.punchIn) {
    out.push({
      ref: { itemId: item.id, kind: "head" }, frame: 0,
      frames: dur(Math.max(fx.flashIn ?? 0, fx.punchIn?.duration ?? 0)),
      short: pointName(fx.flashIn, fx.punchIn), name: `${pointName(fx.flashIn, fx.punchIn)} in testa`, shape: "point",
      ...(fx.flashIn ? { flash: fx.flashIn } : {}), ...(fx.punchIn ? { punch: fx.punchIn } : {}), inside: true,
    });
  }
  const hits = (fx.hits ?? []).map((h, index) => ({ h, index, frame: hitFrame(item, h, fps) }));
  hits.sort((a, b) => a.frame - b.frame || a.index - b.index);
  for (const { h, index, frame } of hits) {
    out.push({
      ref: { itemId: item.id, kind: "hit", index }, frame,
      frames: dur(Math.max(h.flash ?? 0, h.punch?.duration ?? 0)),
      short: pointName(h.flash, h.punch), name: pointName(h.flash, h.punch), shape: "point",
      ...(h.flash ? { flash: h.flash } : {}), ...(h.punch ? { punch: h.punch } : {}),
      inside: frame >= 0 && frame < n,
    });
  }
  if (fx.dissolveIn) out.push({ ref: { itemId: item.id, kind: "dissolveIn" }, frame: 0, frames: Math.min(n, dur(fx.dissolveIn)), short: "dissolv.", name: "dissolvenza", shape: "head", inside: true });
  if (fx.fadeIn) out.push({ ref: { itemId: item.id, kind: "fadeIn" }, frame: 0, frames: Math.min(n, dur(fx.fadeIn)), short: "fade in", name: "fade in", shape: "head", inside: true });
  if (fx.fadeOut) {
    const f = Math.min(n, dur(fx.fadeOut));
    out.push({ ref: { itemId: item.id, kind: "fadeOut" }, frame: n - f, frames: f, short: "fade out", name: "fade out", shape: "tail", inside: true });
  }
  if (fx.pushIn) {
    const z = (v: number) => String(Math.round(v * 100) / 100).replace(".", ",");
    out.push({ ref: { itemId: item.id, kind: "pushIn" }, frame: 0, frames: n, short: "spinta", name: `spinta lenta ${z(fx.pushIn.from)}→${z(fx.pushIn.to)}×`, shape: "whole", inside: true });
  }
  return out;
}

/** The mark of one effect, or null when the plan no longer has it (undo, delete). */
export function findEffect(plan: EditPlan, ref: EffectRef): { item: EditItem; mark: EffectMark } | null {
  const item = findItem(plan, ref.itemId);
  if (!item) return null;
  const mark = effectMarks(item, plan.fps).find((m) => sameEffect(m.ref, ref));
  return mark ? { item, mark } : null;
}

/**
 * Source second that shows on local frame k, stored to the microsecond. Checked to land
 * back on k through `itemHits`' rounding (it always does: a frame spans far more than 1 µs
 * of source even at 0.1x), with the unrounded value as the fallback.
 */
export function srcAtLocalFrame(item: EditItem, k: number, fps: number): number {
  const exact = sourceAtFrame(item, k, fps);
  const s = Math.max(0, round6(exact));
  return Math.round(frameAtSource(item, s, fps)) === k ? s : Math.max(0, exact);
}

function setEffects(plan: EditPlan, item: EditItem, fx: Effects): EditPlan {
  const next: Effects = { ...fx };
  for (const k of Object.keys(next) as (keyof Effects)[]) if (next[k] === undefined) delete next[k];
  if (next.hits && !next.hits.length) delete next.hits;
  return updateItem(plan, item.id, { effects: next });
}

function itemOf(plan: EditPlan, itemId: string): EditItem {
  const it = findItem(plan, itemId);
  if (!it) throw new EditError(`pezzo "${itemId}" non trovato`);
  return it;
}

function clampFrame(item: EditItem, k: number, fps: number): number {
  return Math.max(0, Math.min(itemFrames(item, fps) - 1, Math.round(k)));
}

export type HitWhat = "flash" | "zoom" | "both";

/**
 * A hit on local frame k (clamped inside the piece). A hit already on that frame gets the
 * missing part instead of a twin: two flashes on one frame would be one flash anyway.
 */
export function addHit(plan: EditPlan, itemId: string, k: number, what: HitWhat): { plan: EditPlan; ref: EffectRef } {
  const fps = plan.fps;
  const item = itemOf(plan, itemId);
  const frame = clampFrame(item, k, fps);
  const hits = [...(item.effects.hits ?? [])];
  const want: Partial<Hit> = {
    ...(what !== "zoom" ? { flash: DEFAULT_FLASH } : {}),
    ...(what !== "flash" ? { punch: { ...DEFAULT_PUNCH } } : {}),
  };
  const at = hits.findIndex((h) => hitFrame(item, h, fps) === frame);
  if (at >= 0) {
    const h = hits[at]!;
    hits[at] = { ...h, ...(want.flash && !h.flash ? { flash: want.flash } : {}), ...(want.punch && !h.punch ? { punch: want.punch } : {}) };
    return { plan: setEffects(plan, item, { ...item.effects, hits }), ref: { itemId, kind: "hit", index: at } };
  }
  hits.push({ src: srcAtLocalFrame(item, frame, fps), ...want });
  return { plan: setEffects(plan, item, { ...item.effects, hits }), ref: { itemId, kind: "hit", index: hits.length - 1 } };
}

/**
 * Move a point effect to local frame k. A hit keeps its index and gets the source second of
 * that frame (through the curve). The head flash/zoom moved off frame 0 becomes a hit there.
 * Edge effects do not move: they belong to their edge.
 */
export function moveEffect(plan: EditPlan, ref: EffectRef, k: number): { plan: EditPlan; ref: EffectRef } {
  const fps = plan.fps;
  const item = itemOf(plan, ref.itemId);
  const frame = clampFrame(item, k, fps);
  const fx = item.effects;
  if (ref.kind === "hit") {
    const hits = [...(fx.hits ?? [])];
    const h = hits[ref.index ?? -1];
    if (!h) throw new EditError("effetto non trovato");
    if (hitFrame(item, h, fps) === frame) return { plan, ref };
    hits[ref.index!] = { ...h, src: srcAtLocalFrame(item, frame, fps) };
    return { plan: setEffects(plan, item, { ...fx, hits }), ref };
  }
  if (ref.kind === "head") {
    if (frame === 0) return { plan, ref };
    const hits = [...(fx.hits ?? []), { src: srcAtLocalFrame(item, frame, fps), ...(fx.flashIn ? { flash: fx.flashIn } : {}), ...(fx.punchIn ? { punch: fx.punchIn } : {}) }];
    const next = setEffects(plan, item, { ...fx, flashIn: undefined, punchIn: undefined, hits });
    return { plan: next, ref: { itemId: ref.itemId, kind: "hit", index: hits.length - 1 } };
  }
  throw new EditError("questo effetto sta sul bordo del pezzo: si cambia la durata, non il punto");
}

/** Flash and zoom of a point effect; null takes that part away (not both: delete the effect instead). */
export type PointPatch = { flash?: number | null; punch?: { scale: number; duration: number } | null };
export function setPoint(plan: EditPlan, ref: EffectRef, patch: PointPatch): EditPlan {
  const item = itemOf(plan, ref.itemId);
  const fx = item.effects;
  const pick = <T>(v: T | null | undefined, cur: T | undefined): T | undefined => (v === null ? undefined : v === undefined ? cur : v);
  if (ref.kind === "head") {
    const flashIn = pick(patch.flash, fx.flashIn);
    const punchIn = pick(patch.punch, fx.punchIn);
    if (!flashIn && !punchIn) throw new EditError("resterebbe un effetto vuoto: eliminalo");
    return setEffects(plan, item, { ...fx, flashIn, punchIn });
  }
  if (ref.kind !== "hit") throw new EditError("non è un flash né un colpo di zoom");
  const hits = [...(fx.hits ?? [])];
  const h = hits[ref.index ?? -1];
  if (!h) throw new EditError("effetto non trovato");
  const flash = pick(patch.flash, h.flash);
  const punch = pick(patch.punch, h.punch);
  if (!flash && !punch) throw new EditError("resterebbe un effetto vuoto: eliminalo");
  hits[ref.index!] = { src: h.src, ...(flash ? { flash } : {}), ...(punch ? { punch } : {}) };
  return setEffects(plan, item, { ...fx, hits });
}

/** Set (or add) an edge effect. */
export function setEdge(plan: EditPlan, itemId: string, kind: EdgeKind, value: number | { from: number; to: number }): EditPlan {
  const item = itemOf(plan, itemId);
  if ((kind === "pushIn") !== (typeof value === "object")) throw new EditError(`valore sbagliato per ${kind}`);
  return setEffects(plan, item, { ...item.effects, [kind]: value });
}

export function removeEffect(plan: EditPlan, ref: EffectRef): EditPlan {
  const item = itemOf(plan, ref.itemId);
  const fx = item.effects;
  if (ref.kind === "hit") {
    const hits = fx.hits ?? [];
    if (!hits[ref.index ?? -1]) throw new EditError("effetto non trovato");
    return setEffects(plan, item, { ...fx, hits: hits.filter((_, i) => i !== ref.index) });
  }
  if (ref.kind === "head") return setEffects(plan, item, { ...fx, flashIn: undefined, punchIn: undefined });
  return setEffects(plan, item, { ...fx, [ref.kind]: undefined });
}

/** Timeline frame (global) of an effect. */
export const effectTimelineFrame = (item: EditItem, mark: EffectMark, fps: number): number => itemStartFrame(item, fps) + mark.frame;

export type SnapHit = { frame: number; snapped: { t: number; what: string } | null };

/**
 * Where a point effect dragged to timeline second `t` lands: on the drop or another marker,
 * a beat or the playhead when one is within `tolerance` seconds (markers win a tie, they are
 * what a hit is aimed at), else on the nearest whole frame; always inside the piece.
 * Returns the LOCAL frame.
 */
export function snapEffectFrame(
  plan: EditPlan, item: EditItem, t: number,
  opts: { on: boolean; tolerance: number; playhead?: number },
): SnapHit {
  const fps = plan.fps;
  const s0 = itemStartFrame(item, fps);
  const n = itemFrames(item, fps);
  const candidates: { t: number; what: string }[] = [];
  if (opts.on) {
    for (const m of plan.markers) candidates.push({ t: m.t, what: m.kind === "drop" ? "drop" : m.label });
    if (opts.playhead !== undefined) candidates.push({ t: opts.playhead, what: "testina" });
    if (plan.beats) for (const b of beatTimes(plan.beats, planDuration(plan) + 1)) candidates.push({ t: b, what: "beat" });
  }
  let best: { t: number; what: string } | null = null;
  let bestD = opts.tolerance;
  for (const c of candidates) {
    const d = Math.abs(c.t - t);
    if (d < bestD - 1e-9) { best = c; bestD = d; }
  }
  const k = toFrame(best ? best.t : t, fps) - s0;
  const frame = Math.max(0, Math.min(n - 1, k));
  return { frame, snapped: best && frame === k ? best : null };
}
