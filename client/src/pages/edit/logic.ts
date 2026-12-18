/**
 * The montage editor's pure logic: keys to commands, commands to new plans, pixels to
 * time, snapping, the ruler. No React and no DOM here, so `tests/edit-ui.test.ts` can
 * pin every rule down; the components only wire events to these functions.
 *
 * The plan operations themselves (split, trim, ripple delete, slip, move) live in
 * `shared/editPlan.ts`, shared with the server: this file decides WHICH one a gesture
 * means and on which piece, never how the plan changes.
 */
import {
  EditError, MAX_SPEED, MIN_SPEED, canPlace, closeGap, findItem, itemAt, itemEndFrame, itemFrames,
  isMusicItem, itemStartFrame, planDuration, planFrames, rippleDelete, snapTargets, snapTime, sourceKey, splitAt, toFrame,
  trimEnd, trimStart,
  type EditItem, type EditPlan, type EditTrack, type SourceInfo, type SourceRef,
} from "../../../../shared/editPlan";
import { shuttle } from "../video/time";

// ---- Pixels and time ------------------------------------------------------------

/** Left padding the timeline component keeps before second 0. */
export const START_LEFT = 16;
export const MIN_PPS = 8;
export const MAX_PPS = 960;

export const timeToPx = (t: number, pps: number, startLeft = START_LEFT): number => startLeft + t * pps;
export const pxToTime = (x: number, pps: number, startLeft = START_LEFT): number => Math.max(0, (x - startLeft) / pps);

/** Time under a pointer, from its clientX, the timeline's left edge and its scroll. */
export function clientXToTime(clientX: number, rectLeft: number, scrollLeft: number, pps: number): number {
  return pxToTime(clientX - rectLeft + scrollLeft, pps);
}

/** Zoom by a factor, clamped, so that +/- never run off either end. */
/** The zoom at which the whole plan (plus a little air) fits the visible width. */
export function fitPps(duration: number, width: number): number {
  // The plan ends where the scroll ends: END_MARGIN px before the right edge.
  const usable = Math.max(100, width - START_LEFT - END_MARGIN);
  return Math.max(MIN_PPS, Math.min(MAX_PPS, usable / Math.max(1, duration)));
}

// ---- How far the timeline scrolls ---------------------------------------------------
// The timeline ends with the plan: past the last frame there is no video, so there is no
// timeline to scroll into. Only a piece being dragged (or trimmed) past the end makes room,
// and only while the hand is down.

/** Visual margin past the end of the plan, in px: the same at every zoom. */
export const END_MARGIN = 24;
/** While a piece is dragged past the end, the area runs this far ahead of it (px). */
export const DRAG_LEAD = 160;

/**
 * Width (px, after START_LEFT) the timeline can scroll over. `planEnd` is the end of the
 * last piece on any track (s); `dragEnd` the end of the piece under the hand, if a drag or
 * trim is under way. Past the plan's end the area follows the piece, otherwise it stops at
 * the plan, drag or not.
 */
export function timelineContentWidth(planEnd: number, pps: number, dragEnd: number | null = null): number {
  const rest = planEnd * pps + END_MARGIN;
  if (dragEnd === null || dragEnd <= planEnd) return rest;
  return Math.max(rest, dragEnd * pps + DRAG_LEAD);
}

/** The largest scrollLeft of a timeline `viewport` px wide over `contentWidth`. */
export const maxScrollLeft = (contentWidth: number, viewport: number): number =>
  Math.max(0, START_LEFT + contentWidth - viewport);

/**
 * Where the timeline scrolls so the playhead stays in view while playing, or null when it
 * stays put. `rightEdge` is how far from the left the playhead may go before the view moves.
 * The target is clamped to [0, maxScrollLeft]: near the end the view cannot follow any
 * further, and asking for more made the "shrunk area" effect pull it back every render,
 * a setState ping-pong that React stops with error #185 (the editor went blank at 14.75 s
 * of a 16.25 s plan). Applying the answer and asking again always returns null.
 */
export function followScroll(time: number, pps: number, scrollLeft: number, viewport: number, rightEdge: number, contentWidth: number): number | null {
  const x = timeToPx(time, pps) - scrollLeft;
  if (x >= 0 && x <= rightEdge) return null;
  const target = Math.min(maxScrollLeft(contentWidth, viewport), Math.max(0, timeToPx(time, pps) - 80));
  return Math.abs(target - scrollLeft) > 1 ? target : null;
}

/**
 * Stretches of the plan (s, frame-exact) where no video track has a piece: the render and
 * the preview show black there, so the timeline draws them black too.
 */
export function videoGaps(plan: EditPlan): { start: number; end: number }[] {
  const fps = plan.fps;
  const spans = plan.tracks
    .filter((t) => t.kind === "video")
    .flatMap((t) => t.items.map((it) => [itemStartFrame(it, fps), itemEndFrame(it, fps)] as const))
    .sort((a, b) => a[0] - b[0]);
  const end = planFrames(plan);
  const out: { start: number; end: number }[] = [];
  let at = 0;
  for (const [s, e] of spans) {
    if (s > at) out.push({ start: at / fps, end: s / fps });
    at = Math.max(at, e);
  }
  if (at < end) out.push({ start: at / fps, end: end / fps });
  return out;
}

/**
 * Ruler: seconds per labelled tick and how many minor ticks between two labels. Close
 * up the unit is the frame (a cut is argued at the frame), from far away whole seconds.
 */
export function rulerStep(pps: number, fps: number): { scale: number; split: number } {
  const frameSteps = [1, 2, 3, 4, 6, 8, 12].filter((f) => fps % f === 0).map((f) => f / fps);
  const steps = [...frameSteps, 1, 2, 5, 10, 15, 30, 60];
  const scale = steps.find((s) => s * pps >= 72) ?? 60;
  // Minor ticks: one per frame when a frame is wide enough to see, else the biggest
  // split that keeps them at least 8 px apart.
  const frames = Math.round(scale * fps);
  const split = frames <= 60 && (scale * pps) / frames >= 6
    ? frames
    : [10, 5, 4, 2, 1].find((n) => (scale / n) * pps >= 8) ?? 1;
  return { scale, split };
}

/** Ruler label: `0:02` on whole seconds, `0:02:12` (seconds:frame) in between. */
export function rulerLabel(t: number, fps: number): string {
  const tot = Math.round(t * fps);
  const f = tot % fps;
  const sec = Math.floor(tot / fps);
  const head = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  return f ? `${head}:${String(f).padStart(2, "0")}` : head;
}

// ---- Snapping --------------------------------------------------------------------

/** Snap distance on screen: what a hand can aim at, whatever the zoom. */
export const SNAP_PX = 8;

export type SnapOpts = { on: boolean; pps: number; playhead: number; excludeItemId?: string };

/**
 * Where a dragged edge lands: on a beat, a marker, another piece's edge or the playhead
 * when one is within SNAP_PX, then always on the frame grid. With snapping off only
 * the frame rounding applies.
 */
export function snapEdge(plan: EditPlan, t: number, o: SnapOpts): { t: number; snapped: number | null } {
  const fps = plan.fps;
  if (o.on) {
    const targets = snapTargets(plan, { extra: [o.playhead], excludeItemId: o.excludeItemId });
    const s = snapTime(t, targets, SNAP_PX / o.pps);
    if (s !== t) return { t: toFrame(s, fps) / fps, snapped: s };
  }
  return { t: Math.max(0, toFrame(t, fps) / fps), snapped: null };
}

/**
 * A moved piece snaps by whichever of its two edges is closer to a target: dragging
 * the tail onto the drop is as natural as dragging the head onto it.
 */
export function snapMove(plan: EditPlan, start: number, length: number, o: SnapOpts): { start: number; snapped: number | null } {
  const head = snapEdge(plan, start, o);
  const tail = snapEdge(plan, start + length, o);
  const dh = head.snapped === null ? Infinity : Math.abs(head.snapped - start);
  const dt = tail.snapped === null ? Infinity : Math.abs(tail.snapped - (start + length));
  if (dt < dh) return { start: Math.max(0, tail.t - length), snapped: tail.snapped };
  return { start: head.t, snapped: head.snapped };
}

// ---- Selection and navigation ----------------------------------------------------

export const videoTrack = (plan: EditPlan): EditTrack | undefined => plan.tracks.find((t) => t.kind === "video");

export function trackOf(plan: EditPlan, itemId: string): EditTrack | undefined {
  return plan.tracks.find((t) => t.items.some((i) => i.id === itemId));
}

/**
 * The piece a command acts on: the selected one when the playhead is inside it (or the
 * command does not need the playhead), else the piece under the playhead on the
 * selected piece's track, else on the video track.
 */
export function targetItem(plan: EditPlan, selectedId: string | null, time: number, needsPlayhead: boolean): EditItem | null {
  const sel = selectedId ? findItem(plan, selectedId) : null;
  if (sel && !needsPlayhead) return sel;
  const f = Math.floor(time * plan.fps + 1e-6);
  if (sel && f >= itemStartFrame(sel, plan.fps) && f < itemEndFrame(sel, plan.fps)) return sel;
  const track = (sel && trackOf(plan, sel.id)) || videoTrack(plan);
  return track ? itemAt(track, time, plan.fps) : null;
}

/** Every edit point (piece edges, both ends of the plan), sorted, in seconds. */
export function editPoints(plan: EditPlan): number[] {
  const s = new Set<number>([0]);
  for (const tr of plan.tracks) for (const it of tr.items) {
    s.add(itemStartFrame(it, plan.fps));
    s.add(itemEndFrame(it, plan.fps));
  }
  return [...s].sort((a, b) => a - b).map((f) => (f === 0 ? 0 : f / plan.fps));
}

/** Previous / next edit point strictly before / after `t` (by at least half a frame). */
export function neighbourCut(plan: EditPlan, t: number, dir: 1 | -1): number {
  const pts = editPoints(plan);
  const eps = 0.5 / plan.fps;
  if (dir > 0) return pts.find((p) => p > t + eps) ?? planDuration(plan);
  for (let i = pts.length - 1; i >= 0; i--) if (pts[i]! < t - eps) return pts[i]!;
  return 0;
}

// ---- Keys -----------------------------------------------------------------------

export type Command =
  | { kind: "playPause" }
  | { kind: "shuttle"; key: "j" | "k" | "l" }
  | { kind: "step"; frames: number }
  | { kind: "cut"; dir: 1 | -1 }
  | { kind: "home" }
  | { kind: "end" }
  | { kind: "split" }
  | { kind: "rippleTrimStart" }
  | { kind: "rippleTrimEnd" }
  | { kind: "rippleDelete" }
  | { kind: "markIn" }
  | { kind: "markOut" }
  | { kind: "zoom"; dir: 1 | -1 }
  | { kind: "fit" }
  | { kind: "toggleSnap" }
  | { kind: "undo" }
  | { kind: "redo" }
  | { kind: "help" }
  | { kind: "escape" }
  | { kind: "toggleMonitor" }
  | { kind: "addMark"; clip: boolean }
  | { kind: "markNav"; dir: 1 | -1 };

export type KeyInput = { key: string; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean; ctrlKey?: boolean };

/** The key map, Final Cut / Premiere style. null = not ours, let the browser have it. */
export function keyCommand(e: KeyInput): Command | null {
  const mod = !!(e.metaKey || e.ctrlKey);
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (mod) {
    if (k === "z") return e.shiftKey ? { kind: "redo" } : { kind: "undo" };
    if (k === "y" && e.ctrlKey) return { kind: "redo" };
    // ⌘B: the blade of Premiere and Resolve (B alone does the same here).
    if (k === "b" && !e.shiftKey && !e.altKey) return { kind: "split" };
    return null; // ⌘C, ⌘R, ⌘L… stay the browser's
  }
  if (e.altKey) return null;
  switch (k) {
    case " ": return { kind: "playPause" };
    case "j": case "k": case "l": return { kind: "shuttle", key: k };
    case "ArrowLeft": return e.shiftKey ? { kind: "cut", dir: -1 } : { kind: "step", frames: -1 };
    case "ArrowRight": return e.shiftKey ? { kind: "cut", dir: 1 } : { kind: "step", frames: 1 };
    case "ArrowUp": return { kind: "cut", dir: -1 };
    case "ArrowDown": return { kind: "cut", dir: 1 };
    case "Home": return { kind: "home" };
    case "End": return { kind: "end" };
    case "b": return { kind: "split" };
    case "q": return { kind: "rippleTrimStart" };
    case "w": return { kind: "rippleTrimEnd" };
    case "Backspace": case "Delete": return { kind: "rippleDelete" };
    case "i": return { kind: "markIn" };
    case "o": return { kind: "markOut" };
    case "+": case "=": return { kind: "zoom", dir: 1 };
    case "-": case "_": return { kind: "zoom", dir: -1 };
    case "\\": return { kind: "fit" };
    case "n": return { kind: "toggleSnap" };
    case "?": return { kind: "help" };
    case "Escape": return { kind: "escape" };
    case "s": return { kind: "toggleMonitor" };
    case "m": return { kind: "addMark", clip: !!e.shiftKey };
    case ";": return { kind: "markNav", dir: -1 };
    case "'": return { kind: "markNav", dir: 1 };
    default: return null;
  }
}

/** The keys panel: one list, so the panel and the map cannot drift apart. */
export const KEY_HELP: [string, string][] = [
  ["spazio", "avvia e ferma"],
  ["j · k · l", "navetta indietro · ferma · avanti (premi più volte)"],
  ["← →", "un fotogramma"],
  ["⇧← ⇧→  ↑ ↓", "taglio precedente / successivo"],
  ["inizio · fine", "capo e coda"],
  ["m · ⇧m", "mark della musica · mark della clip alla testina (il secondo della clip segue l'azione se cambi velocità)"],
  ["; · '", "mark precedente · successivo"],
  ["b · ⌘B", "taglia alla testina il pezzo scelto (anche la musica), o quello sotto la testina"],
  ["q", "toglie l'inizio del pezzo fino alla testina, il resto scorre"],
  ["w", "toglie la fine del pezzo dalla testina, il resto scorre"],
  ["⌫ · canc", "elimina il pezzo scelto e chiude il buco (sul vuoto: chiude il buco; su un punto della curva: toglie il punto; su un mark: toglie il mark e il suo aggancio)"],
  ["i · o", "sorgente: ingresso e uscita · programma: inizio e fine del pezzo alla testina"],
  ["+ · −", "zoom della timeline, a passi, attorno alla testina"],
  ["pinch · ⌘/ctrl + rotella", "zoom continuo attorno al puntatore · rotella da sola: scorre nel tempo"],
  ["\\", "adatta la timeline alla finestra"],
  ["n", "aggancio a beat, marker, bordi e testina"],
  ["s", "monitor: sorgente o programma"],
  ["⌘Z · ⇧⌘Z", "annulla · rifai"],
  ["trascina un pezzo", "lo sposta (rosso: si sovrapporrebbe)"],
  ["tira un bordo", "accorcia o allunga il pezzo"],
  ["musica: clic", "la sceglie: volume in dB e dissolvenze nell'ispettore"],
  ["musica: angoli in alto", "trascina il quadratino: dissolvenza in entrata o in uscita"],
  ["altoparlante della traccia", "silenzia o riaccende una traccia audio (la musica compresa)"],
  ["⌥ trascina dentro", "slip: cambia cosa si vede, il pezzo resta fermo"],
  ["curva sul pezzo scelto", "trascina un punto: su e giù la velocità, ⇧ fine · doppio clic sulla linea: un punto · ⌥-clic: lo toglie"],
  ["trascina dalla libreria", "aggiunge un pezzo dove lo lasci"],
  ["doppio clic in libreria", "apre la clip nel monitor sorgente"],
  ["esc", "toglie la scelta, chiude"],
  ["?", "questo elenco"],
];

// ---- Commands on the plan ---------------------------------------------------------

export type EditCtx = {
  time: number;
  selectedId: string | null;
  /** Duration of a source, when the server measured it. */
  sourceDuration: (ref: SourceRef) => number | undefined;
};

export type EditResult =
  | { ok: true; plan: EditPlan; time?: number; selectedId?: string | null; message?: string }
  | { ok: false; error: string };

const fail = (e: unknown): EditResult => ({ ok: false, error: e instanceof Error ? e.message : String(e) });

/**
 * One of the plan-changing commands (B, Q, W, Canc, I and O on the program).
 * Returns the new plan plus where the playhead and the selection go, or the reason
 * nothing happened, in words for the status line.
 */
export function applyCommand(plan: EditPlan, cmd: Command, ctx: EditCtx): EditResult {
  const fps = plan.fps;
  try {
    switch (cmd.kind) {
      case "split": {
        const it = targetItem(plan, ctx.selectedId, ctx.time, true);
        if (!it) return { ok: false, error: "nessun pezzo sotto la testina da tagliare" };
        const next = splitAt(plan, it.id, ctx.time);
        return { ok: true, plan: next, selectedId: it.id };
      }
      case "rippleTrimStart":
      case "markIn": {
        const it = targetItem(plan, ctx.selectedId, ctx.time, true);
        if (!it) return { ok: false, error: "nessun pezzo sotto la testina" };
        const s = itemStartFrame(it, fps);
        if (toFrame(ctx.time, fps) <= s) return { ok: false, error: "la testina è già sull'inizio del pezzo" };
        const ripple = cmd.kind === "rippleTrimStart";
        const next = trimStart(plan, it.id, ctx.time, { ripple });
        // Ripple: the piece keeps its place, so the playhead goes back to the edit point.
        return { ok: true, plan: next, selectedId: it.id, time: ripple ? s / fps : ctx.time };
      }
      case "rippleTrimEnd":
      case "markOut": {
        const it = targetItem(plan, ctx.selectedId, ctx.time, true);
        if (!it) return { ok: false, error: "nessun pezzo sotto la testina" };
        // O keeps the frame under the playhead, W cuts it away (as Premiere does).
        const t = cmd.kind === "markOut" ? ctx.time + 1 / fps : ctx.time;
        if (toFrame(t, fps) <= itemStartFrame(it, fps)) return { ok: false, error: "la testina è sull'inizio del pezzo: niente da togliere" };
        const next = trimEnd(plan, it.id, t, { ripple: cmd.kind === "rippleTrimEnd", sourceDuration: ctx.sourceDuration(it.source) });
        return { ok: true, plan: next, selectedId: it.id };
      }
      case "rippleDelete": {
        const sel = ctx.selectedId ? findItem(plan, ctx.selectedId) : null;
        if (sel) {
          const next = rippleDelete(plan, sel.id);
          return { ok: true, plan: next, selectedId: null, time: Math.min(ctx.time, itemStartFrame(sel, fps) / fps) };
        }
        const track = videoTrack(plan);
        if (!track) return { ok: false, error: "nessuna traccia video" };
        if (itemAt(track, ctx.time, fps)) return { ok: false, error: "scegli prima il pezzo da eliminare (clic sul pezzo)" };
        return { ok: true, plan: closeGap(plan, track.id, ctx.time) };
      }
      default:
        return { ok: false, error: `${cmd.kind} non cambia il piano` };
    }
  } catch (e) {
    return fail(e);
  }
}

/** Playhead after a transport command (step, cut, home, end), on the frame grid. */
export function transportTime(plan: EditPlan, cmd: Command, t: number): number | null {
  const d = planDuration(plan);
  const fps = plan.fps;
  const clamp = (x: number) => Math.max(0, Math.min(d, toFrame(x, fps) / fps));
  switch (cmd.kind) {
    case "step": return clamp(t + cmd.frames / fps);
    case "cut": return clamp(neighbourCut(plan, t, cmd.dir));
    case "home": return 0;
    case "end": return d;
    default: return null;
  }
}

export { shuttle };

// ---- Adding from the library ------------------------------------------------------

export type DragPayload =
  | { kind: "clip"; id: number; in?: number; out?: number; duration: number; label?: string }
  | { kind: "audio"; source: string; duration: number | null };

export const DRAG_TYPE = "application/x-darkroom-edit";

function freshId(plan: EditPlan, base: string): string {
  const taken = new Set(plan.tracks.flatMap((t) => t.items.map((i) => i.id)));
  const clean = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "pezzo";
  if (!taken.has(clean)) return clean;
  for (let n = 2; ; n++) if (!taken.has(`${clean}-${n}`)) return `${clean}-${n}`;
}

/**
 * Add a dragged clip or song as a new piece at `start` on a track of the right kind.
 * The piece keeps its real length: if it does not fit there, nothing moves and the
 * reason comes back (overwriting a neighbour by accident is the worst thing a drop
 * can do).
 */
export function addFromLibrary(plan: EditPlan, p: DragPayload, start: number, trackId?: string): EditResult {
  const fps = plan.fps;
  const kind = p.kind === "clip" ? "video" : "audio";
  const track = (trackId && plan.tracks.find((t) => t.id === trackId && t.kind === kind)) || plan.tracks.find((t) => t.kind === kind);
  if (!track) return { ok: false, error: `nessuna traccia ${kind === "video" ? "video" : "audio"} su cui metterlo` };
  const srcDur = p.duration ?? 0;
  const inS = p.kind === "clip" ? Math.max(0, p.in ?? 0) : 0;
  const outS = p.kind === "clip" ? Math.min(p.out ?? srcDur, srcDur) : srcDur;
  if (!(outS > inS)) return { ok: false, error: "la sorgente non ha una durata leggibile" };
  const item: EditItem = {
    id: freshId(plan, p.kind === "clip" ? p.label || `clip-${p.id}` : p.source.split("/").pop()!.replace(/\.[^.]+$/, "")),
    label: p.kind === "clip" ? p.label || `clip ${p.id}` : p.source.split("/").pop(),
    source: p.kind === "clip" ? p.id : p.source,
    in: Math.round(inS * 1e6) / 1e6,
    out: Math.round(outS * 1e6) / 1e6,
    start: toFrame(Math.max(0, start), fps) / fps,
    speed: 1,
    effects: {},
  };
  const n = itemFrames(item, fps);
  if (n < 1) return { ok: false, error: "il pezzo dura meno di un fotogramma" };
  if (!canPlace(plan, track.id, toFrame(item.start, fps), n)) {
    return { ok: false, error: "qui si sovrapporrebbe a un altro pezzo: lascialo in un tratto vuoto (o alla fine)" };
  }
  const tracks = plan.tracks.map((t) =>
    t.id === track.id
      ? { ...t, items: [...t.items, item].sort((a, b) => itemStartFrame(a, fps) - itemStartFrame(b, fps)) }
      : t,
  );
  return { ok: true, plan: { ...plan, tracks }, selectedId: item.id };
}

/** End of a track, for "lascialo alla fine". */
export function trackEnd(plan: EditPlan, trackId: string): number {
  const tr = plan.tracks.find((t) => t.id === trackId);
  return tr ? Math.max(0, ...tr.items.map((i) => itemEndFrame(i, plan.fps))) / plan.fps : 0;
}

// ---- Misc -------------------------------------------------------------------------

export function sourceInfo(sources: Record<string, SourceInfo | null>, ref: SourceRef): SourceInfo | null {
  return sources[sourceKey(ref)] ?? null;
}

/** Speed parsed from the inspector field, clamped to what the schema allows. */
export function clampSpeed(v: number): number {
  if (!Number.isFinite(v)) return 1;
  return Math.round(Math.max(MIN_SPEED, Math.min(MAX_SPEED, v)) * 1000) / 1000;
}

/** Item at a timeline second on a track id. */
export function itemOnTrackAt(plan: EditPlan, trackId: string, t: number): EditItem | null {
  const tr = plan.tracks.find((x) => x.id === trackId);
  return tr ? itemAt(tr, t, plan.fps) : null;
}

/** Source window of a piece in frames of the plan (what the inspector shows). */
export const srcFrame = (sec: number, fps: number): number => Math.round(sec * fps);

/** Is an error one the person caused (a rule of the plan) rather than a fault? */
export const isRuleError = (e: unknown): boolean => e instanceof EditError;

/**
 * Inspector edit of a piece's source window (in and out, source seconds). The piece
 * keeps its place, its length follows, and what comes after on the track ripples, the
 * same rule as speed. Out past the source is clamped; in >= out is refused.
 */
export function setSourceWindow(plan: EditPlan, itemId: string, inS: number, outS: number, sourceDuration?: number): EditPlan {
  const fps = plan.fps;
  const track = trackOf(plan, itemId);
  const item = track?.items.find((i) => i.id === itemId);
  if (!track || !item) throw new EditError(`pezzo "${itemId}" non trovato`);
  const nIn = Math.max(0, Math.round(inS * 1e6) / 1e6);
  const nOut = Math.round((sourceDuration !== undefined ? Math.min(outS, sourceDuration) : outS) * 1e6) / 1e6;
  if (!(nOut > nIn)) throw new EditError("l'ingresso deve venire prima dell'uscita");
  const changed: EditItem = { ...item, in: nIn, out: nOut };
  const n = itemFrames(changed, fps);
  if (n < 1) throw new EditError("il pezzo dura meno di un fotogramma");
  const oldEnd = itemEndFrame(item, fps);
  const delta = n - itemFrames(item, fps);
  const items = track.items.map((x) => {
    if (x.id === itemId) return changed;
    if (delta && itemStartFrame(x, fps) >= oldEnd) return { ...x, start: (itemStartFrame(x, fps) + delta) / fps };
    return x;
  });
  return { ...plan, tracks: plan.tracks.map((t) => (t.id === track.id ? { ...t, items } : t)) };
}

// ---- Names of the steps --------------------------------------------------------------
// Every gesture is one step of the history with a name in Attilio's words: the music is
// «la musica», a piece is its name in «», an instant reads 0:05.20, a shift +0,25 s.

/** "0:05.20": minutes, seconds and hundredths. */
export function clock(t: number): string {
  const cs = Math.max(0, Math.round(t * 100));
  const sec = Math.floor(cs / 100);
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
}

/** "+0,25 s" / "−1,50 s". */
export const signedSec = (d: number): string => `${d >= 0 ? "+" : "−"}${Math.abs(d).toFixed(2).replace(".", ",")} s`;

/** How a step names a piece: «la musica» for a clip of the music track, «name» otherwise. */
export function pieceName(plan: EditPlan, itemId: string): string {
  if (isMusicItem(plan, itemId)) return "la musica";
  const it = findItem(plan, itemId);
  return `«${it?.label ?? itemId}»`;
}

/** The feminine past participle for the music, the masculine for a piece: «tagliata la musica», «tagliato «volo»». */
export function stepVerb(plan: EditPlan, itemId: string, masc: string): string {
  return isMusicItem(plan, itemId) ? `${masc.replace(/o$/, "a")} ${pieceName(plan, itemId)}` : `${masc} ${pieceName(plan, itemId)}`;
}
