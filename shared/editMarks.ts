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
          ...(a && to ? { anchor: { to: a.to, label: to.label, off: round6(s0 + x - toFrame(to.t, fps)) } } : {}),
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
    return { src: m.src, frame: toFrame(to.t, fps) - s0, name: m.label, toName: to.label };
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
      throw new EditError(`«${t.toName}» cade al fotogramma ${t.frame + itemStartFrame(item, fps)}, fuori da ${name} (fotogrammi ${itemStartFrame(item, fps)}–${itemEndFrame(item, fps) - 1}): sposta il mark della musica dentro il pezzo`);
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
    throw new EditError(`primo tratto a 1x: «${first!.name}» (${fmt(first!.src)} s) al fotogramma ${first!.frame + itemStartFrame(item, fps)} vorrebbe la clip da ${fmt(sIn)} s, prima del suo inizio: lascia calcolare il primo tratto o aggancia a un mark piu' avanti`);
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
 * piece `itemFrames` long. Each stretch holds its own average speed; the change of speed
 * between two stretches is a smooth ramp (the curve is PCHIP in log-speed, never a jump),
 * half a second at most on each side of the anchor (shorter next to a stretch near the speed
 * limit), and the stretches' areas are corrected
 * until the anchors are exact (the ramps move area across them).
 *
 * Never brake before a hit: a computed stretch holds its speed right up to its closing mark
 * whenever the speed after it is lower or the next stretch is natural, so the change of speed
 * starts ON the mark and lives after it. Into a natural last stretch that is a short ramp
 * (EXIT_RAMP_S) to its flat speed; the ramp plays more (or less) source than 1x would, and
 * the piece's source window is kept, so the flat part after the ramp takes the difference
 * (0,96x after a 4x stretch on the drago) and the panel shows that speed. A natural first
 * stretch stays at exactly 1x: the ramp out of it lives in the computed stretch, after the
 * mark. Like After Effects' hold-then-ease keyframes, and with PCHIP between the points
 * (Fritsch-Carlson, monotone between knots) nothing overshoots.
 */
export function solveRetime(item: EditItem, fps: number, targets: RetimeTarget[], mode: { head?: "natural"; tail?: "natural" }, sourceDuration?: number): Solved {
  const n = itemFrames(item, fps);
  const parts = stretches(item, fps, targets, mode, sourceDuration);
  const sIn = parts[0]!.s0;
  const sOut = parts[parts.length - 1]!.s1;
  // A ramp eats area: next to a stretch near the speed limit (0.1x before a 1x stretch) the
  // flat part would have to go past the limit. Then the ramp gets shorter, down to a few frames,
  // before giving up with the stretch named.
  let stuck = -1;
  for (const scale of [1, 0.5, 0.25, 0.1]) {
    const r = attempt(scale);
    if ("solved" in r) return r.solved;
    stuck = r.stuck;
  }
  if (stuck >= 0) {
    const s = parts[stuck]!;
    const f0 = s.a + itemStartFrame(item, fps);
    const f1 = s.b + itemStartFrame(item, fps);
    throw new EditError(`fra i fotogrammi ${f0} e ${f1} la clip dovrebbe andare a ${fmt(s.speed)}×, troppo vicino al limite di ${s.speed < 1 ? MIN_SPEED : MAX_SPEED}× per raccordarsi col tratto accanto senza salti: ${s.speed < 1 ? "avvicina" : "allontana"} i mark nella musica o lascia calcolare il tratto accanto`);
  }
  throw new EditError("aggancio: la durata del pezzo cambierebbe, non lo applico");

  function attempt(scale: number): { solved: Solved } | { stuck: number } {
    // Points in frames, with the stretch that owns them (-1: natural, never scaled).
    const raw: { f: number; v: number; owner: number }[] = [];
    parts.forEach((s, j) => {
      const L = s.b - s.a;
      const prev = parts[j - 1];
      const next = parts[j + 1];
      if (s.mode === "natural") {
        if (prev && prev.mode !== "natural") {
          // Last stretch after a computed one: the ramp back to 1x starts on the mark, here.
          raw.push({ f: s.a + Math.max(1, Math.min(L / 2, fps * EXIT_RAMP_S)), v: 1, owner: j }, { f: s.b, v: 1, owner: j });
        } else raw.push({ f: s.a, v: 1, owner: -1 }, { f: s.b, v: 1, owner: -1 });
        return;
      }
      // Hold the speed up to the mark when what follows is slower or natural: no brake before it.
      // Then only one ramp lives inside the stretch, and it may take half of it instead of a quarter.
      const hold = !!next && (next.mode === "natural" || next.speed < s.speed);
      const inset = Math.max(1, Math.min(hold ? L / 2 : L / 4, (fps / 2) * scale));
      raw.push({ f: s.a === 0 ? 0 : s.a + inset, v: s.speed, owner: j });
      raw.push({ f: s.b === n ? n : hold ? s.b : s.b - inset, v: s.speed, owner: j });
    });
    raw.sort((a, b) => a.f - b.f || a.owner - b.owner);
    const pts: typeof raw = [];
    for (const p of raw) {
      const prev = pts[pts.length - 1];
      if (prev && Math.abs(prev.f - p.f) < 1e-6) {
        if (p.owner === -1) pts[pts.length - 1] = p; // a natural end wins: its stretch stays flat
        continue;
      }
      pts.push(p);
    }
    if (pts.length > CURVE_MAX_POINTS) throw new EditError(`troppi agganci su un pezzo: al massimo ${Math.floor(CURVE_MAX_POINTS / 2) - 1}`);
    const curve = (round: boolean): SpeedPoint[] =>
      pts.map((p) => ({ t: round6(p.f / n), speed: round ? round6(p.v) : p.v }));
    /** Source seconds the curve plays over frames a..b, in absolute speeds. */
    const area = (c: SpeedPoint[], a: number, b: number) => ((curveProgress(c, b / n) - curveProgress(c, a / n)) * curveMean(c) * n) / fps;
    let worstOwner = -1;
    for (let iter = 0; iter < 300; iter++) {
      const c = curve(false);
      let worst = 0;
      const k = parts.map((s, j) => {
        if (!pts.some((p) => p.owner === j)) return 1;
        const x = (s.s1 - s.s0) / area(c, s.a, s.b);
        if (Math.abs(Math.log(x)) > worst) { worst = Math.abs(Math.log(x)); worstOwner = j; }
        return x;
      });
      if (worst < 1e-10) { worstOwner = -1; break; }
      for (const p of pts) if (p.owner >= 0) p.v = Math.min(MAX_SPEED, Math.max(MIN_SPEED, p.v * k[p.owner]!));
    }
    const final = curve(true);
    const solved: Solved = { in: round6(sIn), out: round6(sOut), speedCurve: final, speed: round6(curveMean(final)) };
    // The proof, on the very mapping the preview and the render use.
    const check: EditItem = { ...item, ...solved };
    if (itemFrames(check, fps) !== n) return { stuck: worstOwner };
    for (const t of targets) {
      const off = frameAtSource(check, t.src, fps) - t.frame;
      if (Math.abs(off) > 0.01) {
        if (worstOwner >= 0) return { stuck: worstOwner };
        throw new EditError(`non riesco a far cadere «${t.name}» su «${t.toName}» (resta a ${fmt(off, 1)} fotogrammi): i tratti fra gli agganci sono troppo corti per cambiare velocita', allontana i mark`);
      }
    }
    return { solved };
  }
}

/**
 * A change of speed at an anchor: how many frames it takes, from which speed to which, and
 * whether it reads as a jolt (short AND big: 0,90x to 1x in 3 frames is invisible).
 */
export type Ramp = { frame: number; frames: number; from: number; to: number; jolt: boolean };

/** Under this many frames a big change of speed (over JOLT_RATIO) reads as a jolt: the panel says so. */
export const SHORT_RAMP_FRAMES = 6;
/** Length of the ramp from a computed stretch into a natural last one, after the mark: 8 frames at 24 fps. */
export const EXIT_RAMP_S = 1 / 3;
export const JOLT_RATIO = 1.5;

/**
 * What the panel shows: the stretches of an anchored piece as it is now, or why it cannot be
 * solved, and the speed change at every anchor measured on the curve the render plays (the
 * solver shortens a ramp next to a stretch near 0,1x: a short one is declared, never hidden).
 */
export function retimeReport(plan: EditPlan, item: EditItem, sourceDuration?: number): { stretches: Stretch[]; ramps: Ramp[]; error?: string } {
  const r = item.retime;
  if (!r) return { stretches: [], ramps: [] };
  const fps = plan.fps;
  const s0 = itemStartFrame(item, fps);
  try {
    const targets = r.anchors.map((a) => {
      const m = clipMark(item, a.mark);
      const to = musicMark(plan, a.to);
      return { src: m.src, frame: toFrame(to.t, fps) - s0, name: m.label, toName: to.label };
    });
    // A natural last stretch after a computed one plays its flat part at the speed that pays
    // for the ramp after the mark: the panel shows that speed, not a nominal 1x.
    const parts = stretches(item, fps, targets, r, sourceDuration).map((s, i, all) =>
      s.mode === "natural" && i > 0 && all[i - 1]!.mode !== "natural" ? { ...s, speed: speedAtFrame(item, s.b - 1, fps) } : s);
    const ramps: Ramp[] = [];
    for (let i = 1; i < parts.length; i++) {
      const k = parts[i]!.a;
      // A speed held right up to the mark means the ramp starts on it: measure from the mark,
      // or the end of the stretch's own entry ramp would count as part of this change.
      const held = Math.abs(Math.log(speedAtFrame(item, k, fps) / speedAtFrame(item, k - 1, fps))) < 0.01;
      const f0 = held ? k : Math.max(parts[i - 1]!.a, k - 13);
      const f1 = Math.min(parts[i]!.b - 1, k + 13);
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
    return { stretches: parts, ramps };
  } catch (e) {
    return { stretches: [], ramps: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/** Source durations from the editor's `sources` map. */
export const durationsOf = (sources: Record<string, { duration: number } | null>): SourceDurations =>
  (ref) => sources[sourceKey(ref)]?.duration;
