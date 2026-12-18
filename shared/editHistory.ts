/**
 * The montage plan's history: one line of steps with a "you are here" mark (`head`),
 * shared by the editor (instant undo) and the server (the journal that survives a
 * reload). Pure functions, no I/O.
 *
 * The rule, as in Photoshop's and DaVinci's History panel:
 * - undo, redo and a click on a step only MOVE the mark; the steps after it stay in the
 *   line (greyed in the panel) and redo brings them back;
 * - a NEW gesture made while the mark is in the past starts from there: the greyed steps
 *   leave the line, so redo means one thing only. They are not deleted: they move to
 *   `dropped`, remembered with the step they branched from, and the panel can bring one
 *   back as a new step ("ripristinato").
 * - a step is identified by an id, so a gesture that keeps changing (a number typed digit
 *   by digit, a save that lands twice) updates its step in place instead of adding one.
 */

/** Who made a step: the editor's UI (a person), or anything else that wrote the plan. */
export type HistoryAuthor = "person" | "agent";

export type HistoryStep<P> = {
  id: string;
  /** What the gesture did, in words: "velocità 2× su «attacco»". */
  label: string;
  author: HistoryAuthor;
  /** The editor window that made it (person steps): tells "you" from "another window". */
  client?: string;
  at: number;
  plan: P;
};

export type DroppedStep<P> = HistoryStep<P> & {
  /** The step the line went on from when this one was dropped (null: from the start). */
  after: string | null;
  droppedAt: number;
};

export type HistoryLine<P> = {
  steps: HistoryStep<P>[];
  head: string | null;
  dropped: DroppedStep<P>[];
};

/**
 * How many steps the line keeps. A working day on the montage is a few hundred gestures
 * (a drag, a typed number, a cut is one each); 500 covers it with room, and at ~2 KB a
 * plan the whole line is ~1 MB, which the editor loads at once to undo without a round
 * trip. Older steps fall off the front.
 */
export const HISTORY_CAP = 500;
/** Branches left by a new gesture: the last 100 dropped steps, enough to change one's mind. */
export const DROPPED_CAP = 100;

export const emptyLine = <P>(): HistoryLine<P> => ({ steps: [], head: null, dropped: [] });

/** A plan's content, without the revision number the server bumps on every save. */
export const planBody = (p: unknown): string =>
  JSON.stringify(p && typeof p === "object" ? { ...(p as object), revision: undefined } : p);

export function headIndex<P>(line: HistoryLine<P>): number {
  if (line.head === null) return line.steps.length - 1;
  const i = line.steps.findIndex((s) => s.id === line.head);
  return i >= 0 ? i : line.steps.length - 1;
}

export const headStep = <P>(line: HistoryLine<P>): HistoryStep<P> | null =>
  line.steps[headIndex(line)] ?? null;

function trim<P>(line: HistoryLine<P>, cap: number, droppedCap: number): HistoryLine<P> {
  let { steps, dropped } = line;
  if (steps.length > cap) {
    // Never trim the head itself: the mark must stay on a step that exists.
    const over = Math.min(steps.length - cap, headIndex(line));
    steps = steps.slice(over);
  }
  if (dropped.length > droppedCap) dropped = dropped.slice(dropped.length - droppedCap);
  return { ...line, steps, dropped };
}

/**
 * Record a step. An id already in the line updates that step in place (same gesture,
 * newer value) and puts the mark on it. A new id goes after `base` (default: the mark):
 * the steps after `base` move to `dropped`.
 */
export function recordStep<P>(
  line: HistoryLine<P>,
  step: HistoryStep<P>,
  opts: { base?: string | null; cap?: number; droppedCap?: number; now?: number } = {},
): HistoryLine<P> {
  const cap = opts.cap ?? HISTORY_CAP;
  const droppedCap = opts.droppedCap ?? DROPPED_CAP;
  const at = line.steps.findIndex((s) => s.id === step.id);
  if (at >= 0) {
    const steps = line.steps.slice();
    steps[at] = { ...steps[at]!, ...step };
    return { ...line, steps, head: step.id };
  }
  const baseId = opts.base === undefined ? line.head : opts.base;
  let cut = baseId === null ? -1 : line.steps.findIndex((s) => s.id === baseId);
  // An unknown base (trimmed away, or never saved): after the mark.
  if (baseId !== null && cut < 0) cut = headIndex(line);
  const kept = line.steps.slice(0, cut + 1);
  const gone = line.steps.slice(cut + 1);
  const after = kept.length ? kept[kept.length - 1]!.id : null;
  const now = opts.now ?? step.at;
  const dropped = gone.length
    ? [...line.dropped, ...gone.map((s) => ({ ...s, after, droppedAt: now }))]
    : line.dropped;
  return trim({ steps: [...kept, step], head: step.id, dropped }, cap, droppedCap);
}

/** Put the mark on a step of the line (undo, redo, a click in the panel). */
export function moveHead<P>(line: HistoryLine<P>, id: string): HistoryLine<P> {
  return line.steps.some((s) => s.id === id) ? { ...line, head: id } : line;
}

export function undoTarget<P>(line: HistoryLine<P>): HistoryStep<P> | null {
  const i = headIndex(line);
  return i > 0 ? line.steps[i - 1]! : null;
}

export function redoTarget<P>(line: HistoryLine<P>): HistoryStep<P> | null {
  const i = headIndex(line);
  return i >= 0 && i < line.steps.length - 1 ? line.steps[i + 1]! : null;
}

/** What undoing / redoing does, for a button's tooltip: the gesture that comes off / back. */
export const undoLabel = <P>(line: HistoryLine<P>): string | null =>
  undoTarget(line) ? headStep(line)!.label : null;
export const redoLabel = <P>(line: HistoryLine<P>): string | null => redoTarget(line)?.label ?? null;
