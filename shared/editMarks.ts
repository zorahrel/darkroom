/**
 * Marks and anchors of the montage: the two tools that let a moment of the CLIP land on a
 * moment of the MUSIC without guessing speed points by hand.
 *
 * - A music mark (`plan.markers`) is a timeline instant: the drop, "they arrive".
 * - A clip mark (`item.marks`) is a SOURCE second of a piece: "the dragons show up", "the
 *   attack". Like the hits, it follows the action when the curve changes.
 * - An anchor pins a clip mark onto a music mark. `solveRetime` rebuilds the piece's speed
 *   curve so that every pinned source second shows exactly on its frame (After Effects'
 *   Time Remap keyframes, in CapCut's curve: the time map stays the one of
 *   shared/editPlan.ts, so preview and export need nothing new).
 *
 * The piece keeps its length in frames ("durata fissa"): an anchor is a timeline frame, so
 * nothing on the track may move under it. Between two anchors the speed is decided by
 * them; before the first and after the last one it is either "natural" (1x, which moves
 * `in` or `out` in the source) or what keeps `in` / `out` where they are.
 *
 * Pure and immutable like editPlan.ts. Messages are in Italian: they reach Attilio.
 */

import {
  EditError, MAX_SPEED, MIN_SPEED, curveMean, findItem, frameAtSource, itemEndFrame, itemFrames,
  itemStartFrame, speedAtFrame, timelineFrameToSource, toFrame, sourceKey,
  type Anchor, type ClipMark, type EditItem, type EditPlan, type MarkColor, type Marker, type SourceDurations,
} from "./editPlan.ts";
import { CURVE_MAX_POINTS, curveProgress, type SpeedPoint } from "./speedCurve.ts";

export type MarkRef = { kind: "music"; id: string } | { kind: "clip"; itemId: string; id: string };

export const sameMark = (a: MarkRef | null, b: MarkRef | null): boolean =>
  !!a && !!b && a.kind === b.kind && a.id === b.id && (a.kind === "music" || a.itemId === (b as { itemId: string }).itemId);

/** One mark as the bar and the timeline draw it. */
export type MarkView = {
  ref: MarkRef;
  label: string;
  color: MarkColor;
  /** Timeline frame where it is now; null for a clip mark whose second is outside the piece. */
  frame: number | null;
  /** Clip marks: the source second. */
  src?: number;
  isDrop: boolean;
  /** Clip marks: the music mark it is pinned to, and how far off it is now (frames). */
  anchor?: { to: string; label: string; off: number };
};

export const markColor = (m: { color?: MarkColor; kind?: string }, clip: boolean): MarkColor =>
  m.color ?? (clip ? "sky" : m.kind === "drop" ? "orange" : "yellow");

const fmt = (x: number, d = 2) => x.toFixed(d).replace(".", ",");
const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

function replaceItem(plan: EditPlan, item: EditItem): EditPlan {
  return { ...plan, tracks: plan.tracks.map((t) => (t.items.some((i) => i.id === item.id) ? { ...t, items: t.items.map((i) => (i.id === item.id ? item : i)) } : t)) };
}

function trackOf(plan: EditPlan, itemId: string) {
  return plan.tracks.find((t) => t.items.some((i) => i.id === itemId));
}

const musicMark = (plan: EditPlan, id: string): Marker => {
  const m = plan.markers.find((x) => x.id === id);
  if (!m) throw new EditError("questo mark della musica non c'e' piu'");
  return m;
};

const clipMark = (item: EditItem, id: string): ClipMark => {
  const m = item.marks?.find((x) => x.id === id);
  if (!m) throw new EditError("questo mark di clip non c'e' piu'");
  return m;
};

const itemName = (it: EditItem) => `«${it.label ?? it.id}»`;

// ---- Reading ----------------------------------------------------------------------

/** Every mark of the plan, music and clip, in timeline order (clip marks off the piece last). */
export function listMarks(plan: EditPlan): MarkView[] {
  const fps = plan.fps;
  const out: MarkView[] = plan.markers.map((m, i) => ({
    ref: { kind: "music", id: m.id ?? `m${i + 1}` },
    label: m.label,
    color: markColor(m, false),
    frame: toFrame(m.t, fps),
    isDrop: m.kind === "drop",
  }));
  for (const tr of plan.tracks) {
    if (tr.kind !== "video") continue;
    for (const it of tr.items) {
      const s0 = itemStartFrame(it, fps);
      const n = itemFrames(it, fps);
      for (const m of it.marks ?? []) {
        const x = frameAtSource(it, m.src, fps);
        const inside = m.src >= it.in - 1e-9 && m.src <= it.out + 1e-9 && x > -0.5 && x < n + 0.5;
        const a = it.retime?.anchors.find((x) => x.mark === m.id);
        const to = a ? plan.markers.find((x) => x.id === a.to) : undefined;
        out.push({
          ref: { kind: "clip", itemId: it.id, id: m.id },
          label: m.label,
          color: markColor(m, true),
          frame: inside ? Math.round(s0 + x) : null,
          src: m.src,
          isDrop: false,
          ...(a && to ? { anchor: { to: a.to, label: to.label, off: round6(s0 + x - markFrame(to.t, fps)) } } : {}),
        });
      }
    }
  }
  return out.sort((a, b) => (a.frame ?? Infinity) - (b.frame ?? Infinity));
}

/** The timeline second of the previous / next mark from `t` (null: none that way). */
export function neighbourMark(plan: EditPlan, t: number, dir: 1 | -1): number | null {
  const f = toFrame(t, plan.fps);
  const frames = [...new Set(listMarks(plan).map((m) => m.frame).filter((x): x is number => x !== null))].sort((a, b) => a - b);
  const hit = dir > 0 ? frames.find((x) => x > f) : [...frames].reverse().find((x) => x < f);
  return hit === undefined ? null : hit / plan.fps;
}

// ---- Editing marks ----------------------------------------------------------------

function freshMusicId(plan: EditPlan): string {
  const used = new Set(plan.markers.map((m) => m.id));
  for (let k = plan.markers.length + 1; ; k++) if (!used.has(`m${k}`)) return `m${k}`;
}

function freshClipId(plan: EditPlan): string {
  const used = new Set(plan.tracks.flatMap((t) => t.items.flatMap((i) => (i.marks ?? []).map((m) => m.id))));
  for (let k = used.size + 1; ; k++) if (!used.has(`c${k}`)) return `c${k}`;
}

/** A music mark on the frame of timeline second `t`. */
export function addMusicMark(plan: EditPlan, t: number, opts: { label?: string; color?: MarkColor } = {}): { plan: EditPlan; ref: MarkRef } {
  const f = toFrame(Math.max(0, t), plan.fps);
  const there = plan.markers.find((m) => toFrame(m.t, plan.fps) === f);
  if (there) throw new EditError(`c'e' gia' il mark «${there.label}» su questo fotogramma`);
  const id = freshMusicId(plan);
  const n = plan.markers.filter((m) => m.kind !== "drop").length + 1;
  const m: Marker = { id, t: f / plan.fps, label: opts.label ?? `mark ${n}`, kind: "note", ...(opts.color ? { color: opts.color } : {}) };
  return { plan: { ...plan, markers: [...plan.markers, m].sort((a, b) => a.t - b.t) }, ref: { kind: "music", id } };
}

/** The video piece that shows timeline second `t`, on the topmost video track that has one. */
export function videoItemAt(plan: EditPlan, t: number): EditItem | null {
  const f = toFrame(t, plan.fps);
  for (const tr of plan.tracks) {
    if (tr.kind !== "video") continue;
    const it = tr.items.find((i) => f >= itemStartFrame(i, plan.fps) && f < itemEndFrame(i, plan.fps));
    if (it) return it;
  }
  return null;
}

/** A clip mark on the source second the video shows at timeline second `t`. */
export function addClipMark(plan: EditPlan, t: number, opts: { itemId?: string; label?: string; color?: MarkColor } = {}): { plan: EditPlan; ref: MarkRef } {
  const fps = plan.fps;
  const it = opts.itemId ? findItem(plan, opts.itemId) : videoItemAt(plan, t);
  if (!it || trackOf(plan, it.id)?.kind !== "video") throw new EditError("sotto la testina non c'e' un pezzo video: il mark di clip segna un istante della clip");
  const src = timelineFrameToSource(it, toFrame(t, fps), fps);
  if (src === null) throw new EditError(`la testina e' fuori da ${itemName(it)}`);
  const s = round6(src);
  const there = it.marks?.find((m) => Math.abs(m.src - s) < 0.5 / fps);
  if (there) throw new EditError(`c'e' gia' il mark «${there.label}» su questo istante della clip`);
  const id = freshClipId(plan);
  const m: ClipMark = { id, src: s, label: opts.label ?? `clip ${fmt(s)} s`, ...(opts.color ? { color: opts.color } : {}) };
  const marks = [...(it.marks ?? []), m].sort((a, b) => a.src - b.src);
  return { plan: replaceItem(plan, { ...it, marks }), ref: { kind: "clip", itemId: it.id, id } };
}

/** Rename or recolour a mark. */
export function updateMark(plan: EditPlan, ref: MarkRef, patch: { label?: string; color?: MarkColor }): EditPlan {
  const clean = { ...patch, ...(patch.label !== undefined ? { label: patch.label.trim() || "mark" } : {}) };
  if (ref.kind === "music") {
    musicMark(plan, ref.id);
    return { ...plan, markers: plan.markers.map((m) => (m.id === ref.id ? { ...m, ...clean } : m)) };
  }
  const it = findItem(plan, ref.itemId);
  if (!it) throw new EditError("il pezzo di questo mark non c'e' piu'");
  clipMark(it, ref.id);
  return replaceItem(plan, { ...it, marks: it.marks!.map((m) => (m.id === ref.id ? { ...m, ...clean } : m)) });
}

/** Remove a mark; the anchors it held go with it (the curve stays as it is). */
export function removeMark(plan: EditPlan, ref: MarkRef): EditPlan {
  if (ref.kind === "music") {
    musicMark(plan, ref.id);
    let next: EditPlan = { ...plan, markers: plan.markers.filter((m) => m.id !== ref.id) };
    for (const tr of plan.tracks) for (const it of tr.items) {
      if (!it.retime?.anchors.some((a) => a.to === ref.id)) continue;
      next = replaceItem(next, withAnchors(it, it.retime.anchors.filter((a) => a.to !== ref.id)));
    }
    return next;
  }
  const it = findItem(plan, ref.itemId);
  if (!it) throw new EditError("il pezzo di questo mark non c'e' piu'");
  clipMark(it, ref.id);
  const marks = it.marks!.filter((m) => m.id !== ref.id);
  const { marks: _m, ...rest } = withAnchors(it, (it.retime?.anchors ?? []).filter((a) => a.mark !== ref.id));
  return replaceItem(plan, marks.length ? { ...rest, marks } : rest);
}

function withAnchors(it: EditItem, anchors: Anchor[]): EditItem {
  const { retime, ...rest } = it;
  if (!anchors.length && !retime?.head && !retime?.tail) return rest;
  return { ...rest, retime: { ...retime, anchors } };
}

export type MarkOpts = { sourceDuration?: SourceDurations };

/**
 * Move a music mark to timeline second `t`. The pieces anchored to it are solved again,
 * so the pinned action follows the mark; a position they cannot reach is refused.
 */
export function moveMusicMark(plan: EditPlan, id: string, t: number, opts: MarkOpts = {}): EditPlan {
  musicMark(plan, id);
  let next: EditPlan = { ...plan, markers: plan.markers.map((m) => (m.id === id ? { ...m, t: toFrame(Math.max(0, t), plan.fps) / plan.fps } : m)).sort((a, b) => a.t - b.t) };
  for (const tr of plan.tracks) for (const it of tr.items) {
    if (it.retime?.anchors.some((a) => a.to === id)) next = resolveItem(next, it.id, opts);
  }
  return next;
}

/**
 * Move a clip mark to the source second shown at local frame `frame` of its piece. When it
 * is anchored the curve is solved again: that new second lands on the music mark.
 */
export function moveClipMark(plan: EditPlan, itemId: string, id: string, frame: number, opts: MarkOpts = {}): EditPlan {
  const it = findItem(plan, itemId);
  if (!it) throw new EditError("il pezzo di questo mark non c'e' piu'");
  clipMark(it, id);
  const n = itemFrames(it, plan.fps);
  const k = Math.max(0, Math.min(n - 1, Math.round(frame)));
  const src = round6(timelineFrameToSource(it, itemStartFrame(it, plan.fps) + k, plan.fps)!);
  const next = replaceItem(plan, { ...it, marks: it.marks!.map((m) => (m.id === id ? { ...m, src } : m)).sort((a, b) => a.src - b.src) });
  return it.retime?.anchors.some((a) => a.mark === id) ? resolveItem(next, itemId, opts) : next;
}

// ---- Anchors ----------------------------------------------------------------------

/** Pin clip mark `markId` of a piece onto music mark `to` (null: let it go) and solve. */
export function setAnchor(plan: EditPlan, itemId: string, markId: string, to: string | null, opts: MarkOpts = {}): EditPlan {
  const it = findItem(plan, itemId);
  if (!it) throw new EditError("pezzo non trovato");
  clipMark(it, markId);
  const others = (it.retime?.anchors ?? []).filter((a) => a.mark !== markId && (to === null || a.to !== to));
  if (to === null) return replaceItem(plan, withAnchors(it, others));
  musicMark(plan, to);
  const next = replaceItem(plan, withAnchors(it, [...others, { mark: markId, to }]));
  return resolveItem(next, itemId, opts);
}

/** First ("head") or last ("tail") stretch at natural speed (1x) or computed. */
export function setRetimeEnd(plan: EditPlan, itemId: string, which: "head" | "tail", natural: boolean, opts: MarkOpts = {}): EditPlan {
  const it = findItem(plan, itemId);
  if (!it) throw new EditError("pezzo non trovato");
  const r = { anchors: [], ...it.retime };
  if (natural) r[which] = "natural";
  else delete r[which];
  return resolveItem(replaceItem(plan, { ...it, retime: r }), itemId, opts);
}

/** Solve the piece's curve again from its stored anchors ("riaggancia"). */
export function resolveItem(plan: EditPlan, itemId: string, opts: MarkOpts = {}): EditPlan {
  const it = findItem(plan, itemId);
  if (!it) throw new EditError("pezzo non trovato");
  const r = it.retime;
  if (!r) return plan;
  const fps = plan.fps;
  const s0 = itemStartFrame(it, fps);
  const targets = r.anchors.map((a) => {
    const m = clipMark(it, a.mark);
    const to = musicMark(plan, a.to);
    return { src: m.src, frame: markFrame(to.t, fps) - s0, name: m.label, toName: to.label };
  });
  const solved = solveRetime(it, fps, targets, r, opts.sourceDuration?.(it.source));
  return replaceItem(plan, { ...it, ...solved });
}

export type RetimeTarget = { src: number; frame: number; name: string; toName: string };
export type Solved = Pick<EditItem, "in" | "out" | "speed" | "speedCurve">;

/** One stretch of the solved piece, for the panel: frames a..b, source s0..s1. */
export type Stretch = { a: number; b: number; s0: number; s1: number; speed: number; mode: "natural" | "auto" | "pinned" };

/** The stretches the anchors cut the piece into (shared by the solver and the panel). */
export function stretches(item: EditItem, fps: number, targets: RetimeTarget[], mode: { head?: "natural"; tail?: "natural" }, sourceDuration?: number): Stretch[] {
  const n = itemFrames(item, fps);
  const ts = [...targets].sort((a, b) => a.frame - b.frame);
  const name = itemName(item);
  for (const t of ts) {
    if (t.frame < 1 || t.frame > n - 1) {
      throw new EditError(`«${t.toName}» cade al fotogramma ${Math.round(t.frame) + itemStartFrame(item, fps)}, fuori da ${name} (fotogrammi ${itemStartFrame(item, fps)}–${itemEndFrame(item, fps) - 1}): sposta il mark della musica dentro il pezzo`);
    }
  }
  for (let i = 1; i < ts.length; i++) {
    const p = ts[i - 1]!;
    const q = ts[i]!;
    if (p.frame === q.frame) throw new EditError(`«${p.name}» e «${q.name}» sono agganciati allo stesso fotogramma: sgancia uno dei due`);
    if (q.src <= p.src) {
      throw new EditError(`ordine invertito: nella clip «${q.name}» (${fmt(q.src)} s) viene prima di «${p.name}» (${fmt(p.src)} s), ma nella musica dopo: scambia i mark della musica o sgancia uno dei due`);
    }
  }
  const first = ts[0];
  const last = ts[ts.length - 1];
  let sIn = item.in;
  let sOut = item.out;
  if (mode.head === "natural") sIn = first ? first.src - first.frame / fps : item.in;
  if (mode.tail === "natural") sOut = last ? last.src + (n - last.frame) / fps : sIn + n / fps;
  if (sIn < -1e-9) {
    throw new EditError(`primo tratto a 1x: «${first!.name}» (${fmt(first!.src)} s) al fotogramma ${Math.round(first!.frame) + itemStartFrame(item, fps)} vorrebbe la clip da ${fmt(sIn)} s, prima del suo inizio: lascia calcolare il primo tratto o aggancia a un mark piu' avanti`);
  }
  if (sourceDuration !== undefined && sOut > sourceDuration + 1e-6) {
    throw new EditError(`ultimo tratto a 1x: servirebbe la clip fino a ${fmt(sOut)} s, ma finisce a ${fmt(sourceDuration)} s: lascia calcolare l'ultimo tratto, accorcia il pezzo o aggancia «${last ? last.name : "il mark"}» piu' avanti nella musica`);
  }
  if (first && first.src <= sIn + 1e-9) throw new EditError(`«${first.name}» (${fmt(first.src)} s) e' prima dell'inizio di ${name} nella clip (${fmt(sIn)} s): allunga il pezzo all'indietro o metti 1x il primo tratto`);
  if (last && last.src >= sOut - 1e-9) throw new EditError(`«${last.name}» (${fmt(last.src)} s) e' dopo la fine di ${name} nella clip (${fmt(sOut)} s): allunga il pezzo o metti 1x l'ultimo tratto`);
  const knots = [{ frame: 0, src: sIn, name: "l'inizio del pezzo" }, ...ts.map((t) => ({ frame: t.frame, src: t.src, name: `«${t.name}»` })), { frame: n, src: sOut, name: "la fine del pezzo" }];
  const out: Stretch[] = [];
  for (let i = 1; i < knots.length; i++) {
    const p = knots[i - 1]!;
    const q = knots[i]!;
    const speed = ((q.src - p.src) * fps) / (q.frame - p.frame);
    const natural = (i === 1 && mode.head === "natural") || (i === knots.length - 1 && mode.tail === "natural");
    const auto = !natural && (i === 1 || i === knots.length - 1) && !(i === 1 && i === knots.length - 1);
    if (speed < MIN_SPEED || speed > MAX_SPEED) {
      throw new EditError(`fra ${p.name} e ${q.name} la clip dovrebbe andare a ${fmt(speed)}× (si va da ${MIN_SPEED}× a ${MAX_SPEED}×): avvicina o allontana i mark nella musica`);
    }
    out.push({ a: p.frame, b: q.frame, s0: p.src, s1: q.src, speed, mode: natural ? "natural" : auto || ts.length === 0 ? "auto" : "pinned" });
  }
  return out;
}

/**
 * The speed curve that puts every target's source second on its local frame, keeping the
 * piece `itemFrames` long. The curve is piecewise LINEAR in speed (constant acceleration),
 * drawn with dense points so the PCHIP between them reads as a straight line:
 *
 * - A stretch faster than the one before it (and closing on an anchor) is a RISE: one
 *   straight ramp that starts already in the stretch before, as late as it can, and reaches
 *   its top exactly on the closing mark (the hit). Never a brake before that mark.
 * - Every other stretch is FLAT: it holds the speed it arrived with up to its opening mark,
 *   changes to its own level in EXIT_RAMP_S after the mark (inside the action), then holds
 *   it; when the next stretch is a rise, the ramp leaves this level at its start point.
 *
 * Where a rise starts ("quanto basta"): the latest frame that keeps the speed from jumping
 * more than STEEP_PER_FRAME between two frames. After a natural first stretch (1x) the start
 * is also what keeps the piece's first second in the clip (`in`) where it is, when that
 * means more clip than 1x would play: the 1x head then accelerates before the mark instead of
 * the window being cut (Attilio's hand-made curve, drago rev 191). A natural head never goes
 * under 1x and never moves `in` before the start of the clip. What these rules cannot do
 * without a jolt the panel declares (retimeReport `bumps`), never a hidden step.
 *
 * Solved on the ideal piecewise-linear model (linear in the levels), then corrected on the
 * curve the render plays (Newton, Jacobian from the model) until the anchors are exact.
 */
export function solveRetime(item: EditItem, fps: number, targets: RetimeTarget[], mode: { head?: "natural"; tail?: "natural" }, sourceDuration?: number): Solved {
  const n = itemFrames(item, fps);
  const parts = stretches(item, fps, targets, mode, sourceDuration);
  const N = parts.length;
  const sOut = parts[N - 1]!.s1;
  const headNatural = N > 1 && mode.head === "natural";
  const rise = riseFlags(parts);
  const head = parts[0]!;
  /** Source frames each stretch has to play. */
  const need = parts.map((s) => (s.s1 - s.s0) * fps);
  // One unknown level per stretch, one area per stretch: a natural head is 1x and its area is
  // free (it moves `in`), so it leaves both lists.
  const U = parts.map((_, j) => j).filter((j) => !(headNatural && j === 0));
  let stuck = -1;
  for (const scale of [1, 0.5, 0.25, 0.1]) {
    const r = attempt(scale);
    if ("solved" in r) return r.solved;
    stuck = r.stuck;
  }
  if (stuck >= 0) {
    const s = parts[stuck]!;
    const f0 = Math.round(s.a) + itemStartFrame(item, fps);
    const f1 = Math.round(s.b) + itemStartFrame(item, fps);
    throw new EditError(`fra i fotogrammi ${f0} e ${f1} la clip dovrebbe andare a ${fmt(s.speed)}×, troppo vicino al limite di ${s.speed < 1 ? MIN_SPEED : MAX_SPEED}× per raccordarsi col tratto accanto senza salti: ${s.speed < 1 ? "avvicina" : "allontana"} i mark nella musica o lascia calcolare il tratto accanto`);
  }
  throw new EditError("aggancio: la durata del pezzo cambierebbe, non lo applico");

  function attempt(scale: number): { solved: Solved } | { stuck: number } {
    /** Frames of the change of speed after the opening mark of a flat stretch. */
    const D = parts.map((s, j) => (j === 0 || rise[j] ? 0 : Math.max(1, Math.min((s.b - s.a) / 2, fps * EXIT_RAMP_S * scale))));
    const knots = (lv: number[], r0: number[]): Knot[] => {
      const k: Knot[] = [];
      const push = (f: number, v: number) => { if (!k.length || f > k[k.length - 1]!.f + 1e-3) k.push({ f, v }); };
      parts.forEach((s, j) => {
        if (rise[j]) { push(s.b, lv[j]!); return; }
        push(j === 0 ? 0 : s.a + D[j]!, lv[j]!);
        push(rise[j + 1] ? r0[j + 1]! : s.b, lv[j]!);
      });
      return k;
    };
    /** Levels for given ramp starts: the areas are linear in them, one solve is exact. */
    const levelsFor = (r0: number[]): number[] | null => {
      const base: number[] = parts.map((_, j) => (headNatural && j === 0 ? 1 : 0));
      const kb = knots(base, r0);
      const rhs = U.map((j) => need[j]! - knotArea(kb, parts[j]!.a, parts[j]!.b));
      const A = U.map(() => new Array<number>(U.length).fill(0));
      U.forEach((u, c) => {
        const lv = base.slice();
        lv[u] = 1;
        const kk = knots(lv, r0);
        U.forEach((j, r) => { A[r]![c] = knotArea(kk, parts[j]!.a, parts[j]!.b) - knotArea(kb, parts[j]!.a, parts[j]!.b); });
      });
      const x = solveLinear(A, rhs);
      if (!x) return null;
      const lv = base.slice();
      U.forEach((u, c) => { lv[u] = x[c]!; });
      return lv;
    };
    const headIn = (lv: number[], r0: number[]) => head.s1 - knotArea(knots(lv, r0), 0, head.b) / fps;
    const with_ = (r0: number[], j: number, x: number) => { const r = r0.slice(); r[j] = x; return r; };
    /** Latest x in [lo, hi] where ok holds (lo when it never does). */
    const latest = (lo: number, hi: number, ok: (x: number) => boolean) => {
      if (ok(hi)) return hi;
      if (!ok(lo)) return lo;
      for (let i = 0; i < 50; i++) { const m = (lo + hi) / 2; if (ok(m)) lo = m; else hi = m; }
      return lo;
    };

    // Where each rise starts. Gauss-Seidel: a start changes the levels the others see.
    const r0 = parts.map((s) => s.a);
    let pin: number | null = null; // the `in` the natural head must keep exactly
    for (let round = 0; round < 4; round++) {
      for (let j = 1; j < N; j++) {
        if (!rise[j] || rise[j - 1]) continue;
        const lo = j === 1 ? 0 : parts[j - 1]!.a + D[j - 1]!;
        const a = parts[j]!.a;
        const gentle = (x: number) => {
          const lv = levelsFor(with_(r0, j, x));
          return !!lv && (lv[j]! - lv[j - 1]!) / (parts[j]!.b - x) <= STEEP_PER_FRAME * RAMP_CORNER;
        };
        let x = latest(lo, a, gentle);
        if (j === 1) pin = null;
        if (j === 1 && headNatural) {
          const inAt = (y: number) => { const lv = levelsFor(with_(r0, 1, y)); return lv ? headIn(lv, with_(r0, 1, y)) : NaN; };
          // Less than a tenth of a millisecond more clip than 1x is noise, not a window to keep.
          const keep = item.in < head.s0 - 1e-4 ? item.in : head.s0;
          const kept = latest(lo, a, (y) => inAt(y) <= keep + 1e-9);
          if (kept < x) { x = kept; if (kept > lo) pin = keep; }
          if (inAt(x) < -1e-9) {
            // Never before the start of the clip: the earliest start that keeps `in` at 0.
            let bad = x;
            let good = a;
            for (let i = 0; i < 50; i++) { const m = (bad + good) / 2; if (inAt(m) >= 0) good = m; else bad = m; }
            // At the mark itself the head is plain 1x and `in` is already exact: nothing to pin.
            x = good > a - 0.05 ? a : good;
            pin = x < a ? 0 : null;
          }
        }
        r0[j] = x;
      }
    }
    const ideal = levelsFor(r0);
    if (!ideal) return { stuck: -1 };
    const out = ideal.findIndex((v) => !(v >= MIN_SPEED && v <= MAX_SPEED));
    if (out >= 0) return { stuck: out };
    const pinned = pin !== null && rise[1] && !rise[0];

    // The curve the render plays: correct the ideal model until every area is exact.
    const lv = ideal.slice();
    const vars = pinned ? U.length + 1 : U.length;
    const get = (l: number[], r: number[], i: number) => (i < U.length ? l[U[i]!]! : r[1]!);
    const set = (l: number[], r: number[], i: number, x: number) => { if (i < U.length) l[U[i]!] = x; else r[1] = Math.max(0, Math.min(parts[1]!.a, x)); };
    const residual = (areaOf: (a: number, b: number) => number) => {
      const res = U.map((j) => need[j]! - areaOf(parts[j]!.a, parts[j]!.b));
      if (pinned) res.push((head.s1 - pin!) * fps - areaOf(0, head.b));
      return res;
    };
    let pts: SpeedPoint[] = [];
    for (let iter = 0; iter < 40; iter++) {
      pts = dense(knots(lv, r0), n);
      const c = pts;
      const res = residual((a, b) => realArea(c, n, a, b));
      if (Math.max(...res.map(Math.abs)) < 1e-7) break;
      // Jacobian of the model at this state (exact in the levels, a small step for the start).
      const k0 = knots(lv, r0);
      const r0Res = residual((a, b) => knotArea(k0, a, b));
      const J = r0Res.map(() => new Array<number>(vars).fill(0));
      for (let i = 0; i < vars; i++) {
        const h = 1e-3;
        const l2 = lv.slice();
        const r2 = r0.slice();
        set(l2, r2, i, get(l2, r2, i) + h);
        const k2 = knots(l2, r2);
        const res2 = residual((a, b) => knotArea(k2, a, b));
        res2.forEach((x, r) => { J[r]![i] = -(x - r0Res[r]!) / h; });
      }
      const step = solveLinear(J, res);
      if (!step) break;
      for (let i = 0; i < vars; i++) set(lv, r0, i, get(lv, r0, i) + step[i]!);
    }
    if (lv.some((v) => !(v >= MIN_SPEED && v <= MAX_SPEED))) return { stuck: lv.findIndex((v) => !(v >= MIN_SPEED && v <= MAX_SPEED)) };
    const final = pts.map((p) => ({ t: round6(p.t), speed: round6(p.speed) }));
    // A pinned `in` is exact by construction; a ramp that starts on the mark leaves the head at 1x.
    const early = headNatural && rise[1] && r0[1]! < parts[1]!.a - 1e-6;
    const sIn = pinned ? pin! : early ? head.s1 - realArea(final, n, 0, head.b) / fps : head.s0;
    if (sIn < -1e-6) return { stuck: 0 };
    const solved: Solved = { in: round6(Math.max(0, sIn)) || 0, out: round6(sOut), speedCurve: final, speed: round6(curveMean(final)) };
    // The proof, on the very mapping the preview and the render use.
    const check: EditItem = { ...item, ...solved };
    if (itemFrames(check, fps) !== n) return { stuck: -1 };
    for (const t of targets) {
      const off = frameAtSource(check, t.src, fps) - t.frame;
      if (Math.abs(off) > 0.01) {
        throw new EditError(`non riesco a far cadere «${t.name}» su «${t.toName}» (resta a ${fmt(off, 1)} fotogrammi): i tratti fra gli agganci sono troppo corti per cambiare velocita', allontana i mark`);
      }
    }
    return { solved };
  }
}

/** A stretch that closes on an anchor and is faster than the one before it: a straight rise. */
function riseFlags(parts: Stretch[]): boolean[] {
  return parts.map((s, j) => j > 0 && j < parts.length - 1 && s.speed > parts[j - 1]!.speed * (1 + 1e-9));
}

type Knot = { f: number; v: number };

/** Integral of a piecewise-linear speed over frames a..b: source frames played. */
function knotArea(k: Knot[], a: number, b: number): number {
  let s = 0;
  for (let i = 1; i < k.length; i++) {
    const p = k[i - 1]!;
    const q = k[i]!;
    const x0 = Math.max(a, p.f);
    const x1 = Math.min(b, q.f);
    if (x1 <= x0) continue;
    const at = (x: number) => p.v + ((q.v - p.v) * (x - p.f)) / (q.f - p.f);
    s += ((x1 - x0) * (at(x0) + at(x1))) / 2;
  }
  return s;
}

/** Source frames the real curve plays over local frames a..b. */
function realArea(c: SpeedPoint[], n: number, a: number, b: number): number {
  return (curveProgress(c, b / n) - curveProgress(c, a / n)) * curveMean(c) * n;
}

/**
 * The knots as curve points, with points every RAMP_LOG_STEP of log-speed along each sloped
 * segment: PCHIP in log-speed between them then follows the straight line. Over the 32-point
 * cap the longest segments give points back first.
 */
function dense(k: Knot[], n: number): SpeedPoint[] {
  if (k.length > CURVE_MAX_POINTS) throw new EditError(`troppi agganci su un pezzo: al massimo ${Math.floor(CURVE_MAX_POINTS / 2) - 1}`);
  const want = k.slice(1).map((q, i) => {
    const d = Math.abs(Math.log(q.v / k[i]!.v));
    return d < 1e-9 ? 0 : Math.max(1, Math.ceil(d / RAMP_LOG_STEP)) - 1;
  });
  let extra = want.reduce((a, b) => a + b, 0) - (CURVE_MAX_POINTS - k.length);
  while (extra-- > 0) {
    let m = 0;
    want.forEach((w, i) => { if (w > want[m]!) m = i; });
    want[m]!--;
  }
  const out: SpeedPoint[] = [{ t: k[0]!.f / n, speed: k[0]!.v }];
  for (let i = 1; i < k.length; i++) {
    const p = k[i - 1]!;
    const q = k[i]!;
    const m = want[i - 1]! + 1;
    for (let s = 1; s <= m; s++) {
      const f = p.f + ((q.f - p.f) * s) / m;
      out.push({ t: f / n, speed: p.v + ((q.v - p.v) * s) / m });
    }
  }
  return out;
}

/** Gaussian elimination with partial pivoting; null when singular. */
function solveLinear(A: number[][], y: number[]): number[] | null {
  const m = y.length;
  const M = A.map((row, i) => [...row, y[i]!]);
  for (let c = 0; c < m; c++) {
    let p = c;
    for (let r = c + 1; r < m; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    if (Math.abs(M[p]![c]!) < 1e-12) return null;
    [M[c], M[p]] = [M[p]!, M[c]!];
    for (let r = 0; r < m; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / M[c]![c]!;
      for (let k = c; k <= m; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  return M.map((row, i) => row[m]! / row[i]!);
}

/**
 * A change of speed at an anchor: how many frames it takes, from which speed to which, and
 * whether it reads as a jolt (short AND big: 0,90x to 1x in 3 frames is invisible).
 */
export type Ramp = { frame: number; frames: number; from: number; to: number; jolt: boolean };

/**
 * A rise into a hit that the anchors force out of shape, measured on the curve: a jump of
 * more than STEEP_PER_FRAME between two frames ("steep"), a speed that goes down before the
 * hit ("brake"), or a stretch at 1x or more pushed under 1x to pay for the ramp ("under").
 * Frames are timeline frames; `to` is the hit.
 */
export type Bump = { kind: "steep" | "brake" | "under"; from: number; to: number; value: number };

/** Under this many frames a big change of speed (over JOLT_RATIO) reads as a jolt: the panel says so. */
export const SHORT_RAMP_FRAMES = 6;
/** Length of the change of speed after a mark into a flat stretch: 0,3 s, inside the action. */
export const EXIT_RAMP_S = 0.3;
export const JOLT_RATIO = 1.5;
/** Over this change of speed from one frame to the next, a rise reads as a step. */
export const STEEP_PER_FRAME = 0.1;
/**
 * Share of STEEP_PER_FRAME a computed ramp aims for. PCHIP has zero slope at a corner (where
 * the ramp leaves a flat level, and at the peak on the hit), so next to it the drawn curve is
 * up to 4/3 steeper than the straight line: 0,7 keeps the real frame-to-frame step under it.
 */
const RAMP_CORNER = 0.7;
/** Log-speed covered by one interval of a straight ramp: dense enough that PCHIP draws a line. */
const RAMP_LOG_STEP = 0.075;

/** Local frame a music mark falls on: on the grid when it is (within 0,01), else exact. */
function markFrame(t: number, fps: number): number {
  const f = t * fps;
  return Math.abs(f - Math.round(f)) < 0.01 ? Math.round(f) : f;
}

/**
 * What the panel shows: the stretches of an anchored piece as it is now, or why it cannot be
 * solved, the speed change at every anchor measured on the curve the render plays (the
 * solver shortens a ramp next to a stretch near 0,1x: a short one is declared, never hidden),
 * and the rises the anchors force out of shape (`bumps`).
 */
export function retimeReport(plan: EditPlan, item: EditItem, sourceDuration?: number): { stretches: Stretch[]; ramps: Ramp[]; bumps: Bump[]; error?: string } {
  const r = item.retime;
  if (!r) return { stretches: [], ramps: [], bumps: [] };
  const fps = plan.fps;
  const s0 = itemStartFrame(item, fps);
  try {
    const targets = r.anchors.map((a) => {
      const m = clipMark(item, a.mark);
      const to = musicMark(plan, a.to);
      return { src: m.src, frame: markFrame(to.t, fps) - s0, name: m.label, toName: to.label };
    });
    const raw = stretches(item, fps, targets, r, sourceDuration);
    // A natural last stretch after a computed one plays its flat part at the speed that pays
    // for the ramp after the mark: the panel shows that speed, not a nominal 1x. A natural
    // first stretch that accelerates before the mark shows where it really starts in the clip.
    const parts = raw.map((s, i, all) => {
      if (s.mode === "natural" && i > 0 && all[i - 1]!.mode !== "natural") return { ...s, speed: speedAtFrame(item, s.b - 1, fps) };
      if (s.mode === "natural" && i === 0 && Math.abs(item.in - s.s0) > 1e-6) return { ...s, s0: item.in, speed: ((s.s1 - item.in) * fps) / (s.b - s.a) };
      return s;
    });
    const ramps: Ramp[] = [];
    for (let i = 1; i < parts.length; i++) {
      const k = Math.round(parts[i]!.a);
      // A speed held (or still rising) right up to the mark means the change starts on it:
      // measure from the mark, or the stretch's own entry ramp would count as part of it.
      const held = Math.log(speedAtFrame(item, k, fps) / speedAtFrame(item, k - 1, fps)) > -0.01;
      const f0 = held ? k : Math.max(Math.round(parts[i - 1]!.a), k - 13);
      const f1 = Math.min(Math.round(parts[i]!.b) - 1, k + 13);
      const from = speedAtFrame(item, f0, fps);
      const to = speedAtFrame(item, f1, fps);
      const lo = Math.min(from, to) * 1.03;
      const hi = Math.max(from, to) / 1.03;
      let frames = 0;
      for (let f = f0; f <= f1; f++) {
        const v = speedAtFrame(item, f, fps);
        if (v > lo && v < hi) frames++;
      }
      const jolt = frames < SHORT_RAMP_FRAMES && Math.max(from, to) / Math.min(from, to) > JOLT_RATIO;
      ramps.push({ frame: k + s0, frames, from, to, jolt });
    }
    const bumps: Bump[] = [];
    const rise = riseFlags(raw);
    raw.forEach((s, j) => {
      if (!rise[j]) return;
      const prev = raw[j - 1]!;
      const a = Math.ceil(prev.a);
      const b = Math.floor(s.b);
      // The stretch before starts with its own change of speed after its mark: not part of this rise.
      const from = j === 1 ? a : Math.ceil(prev.a + EXIT_RAMP_S * fps);
      let step = 0;
      let drop = 0;
      let low = Infinity;
      for (let f = from; f < b; f++) {
        const d = speedAtFrame(item, f + 1, fps) - speedAtFrame(item, f, fps);
        step = Math.max(step, d);
        if (f >= s.a) drop = Math.min(drop, d);
        low = Math.min(low, speedAtFrame(item, f, fps));
      }
      if (step > STEEP_PER_FRAME + 1e-9) bumps.push({ kind: "steep", from: from + s0, to: b + s0, value: step });
      if (drop < -1e-3) bumps.push({ kind: "brake", from: Math.ceil(s.a) + s0, to: b + s0, value: -drop });
      if (prev.speed >= 1 - 1e-9 && low < 0.99) bumps.push({ kind: "under", from: from + s0, to: b + s0, value: low });
    });
    return { stretches: parts, ramps, bumps };
  } catch (e) {
    return { stretches: [], ramps: [], bumps: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/** Source durations from the editor's `sources` map. */
export const durationsOf = (sources: Record<string, { duration: number } | null>): SourceDurations =>
  (ref) => sources[sourceKey(ref)]?.duration;
