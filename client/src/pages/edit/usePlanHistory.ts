import { useCallback, useMemo, useRef, useState } from "react";
import type { EditPlan } from "../../../../shared/editPlan";
import {
  headStep, moveHead, planBody, recordStep, redoLabel, redoTarget, undoLabel, undoTarget,
  type HistoryLine, type HistoryStep,
} from "../../../../shared/editHistory";

/**
 * The montage plan's undo history, as one line of named steps shared with the server
 * (`shared/editHistory.ts` has the rule). Every gesture names its step; undo, redo and a
 * click in the History panel move the mark; the server keeps the line, so it survives a
 * reload and shows what an agent changed as steps of its own.
 *
 * Steps made here are "dirty" until a save carries them: `pending()` hands them to the
 * save, `ack()` clears the ones that landed unchanged.
 */

export type PlanStep = HistoryStep<EditPlan>;
export type PlanLine = HistoryLine<EditPlan>;
export type SetOpts = {
  /** The step's name in words: "velocità 2× su «attacco»". */
  label: string;
  /** Edits with the same group, one right after the other, are ONE step (a number typed
   *  digit by digit in the same field). A different group or any other gesture closes it. */
  group?: string;
};
export type Pending = {
  head: string;
  steps: { id: string; label: string; at: number; base: string | null; plan: EditPlan }[];
  versions: Map<string, number>;
};

const CLIENT_KEY = "darkroom.edit.client";
/** This window: survives a reload of the same tab, so its steps stay "yours". */
export const CLIENT_ID: string = (() => {
  try {
    const v = sessionStorage.getItem(CLIENT_KEY);
    if (v) return v;
    const id = newId();
    sessionStorage.setItem(CLIENT_KEY, id);
    return id;
  } catch {
    return newId();
  }
})();

export function newId(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** The line an editor starts with before the server's arrives: the plan it opened. */
export const openingLine = (plan: EditPlan): PlanLine => ({
  steps: [{ id: `open-${plan.revision ?? 0}`, label: "piano aperto", author: "agent", at: Date.now(), plan }],
  head: `open-${plan.revision ?? 0}`,
  dropped: [],
});

export function usePlanHistory(initial: EditPlan) {
  const [line, setLine] = useState<PlanLine>(() => openingLine(initial));
  const lineRef = useRef(line);
  lineRef.current = line;
  /** Step id -> version: bumped on every change, so an ack never clears a newer one. */
  const dirty = useRef(new Map<string, number>());
  const group = useRef<{ group: string; id: string } | null>(null);
  /** The server's line has not arrived yet: local steps wait to be put on top of it. */
  const opening = useRef(true);

  const touch = (id: string) => dirty.current.set(id, (dirty.current.get(id) ?? 0) + 1);

  const set = useCallback((next: EditPlan, opts: SetOpts) => {
    const cur = lineRef.current;
    const h = headStep(cur);
    if (h && planBody(next) === planBody(h.plan)) return;
    const g = group.current;
    let updated: PlanLine;
    if (opts.group && g && g.group === opts.group && h && g.id === h.id && !redoTarget(cur)) {
      updated = recordStep(cur, { ...h, label: opts.label, plan: next, at: Date.now() });
      touch(h.id);
    } else {
      const id = newId();
      updated = recordStep(cur, { id, label: opts.label, author: "person", client: CLIENT_ID, at: Date.now(), plan: next });
      touch(id);
      group.current = opts.group ? { group: opts.group, id } : null;
    }
    lineRef.current = updated;
    setLine(updated);
  }, []);

  const go = useCallback((target: PlanStep | null): PlanStep | null => {
    if (!target) return null;
    group.current = null;
    const updated = moveHead(lineRef.current, target.id);
    lineRef.current = updated;
    setLine(updated);
    return target;
  }, []);

  /** Undo: returns the step that came off (its label is what the status line says). */
  const undo = useCallback(() => {
    const cur = lineRef.current;
    const off = undoTarget(cur) ? headStep(cur) : null;
    go(undoTarget(cur));
    return off;
  }, [go]);
  const redo = useCallback(() => go(redoTarget(lineRef.current)), [go]);
  const jump = useCallback((id: string) => go(lineRef.current.steps.find((s) => s.id === id) ?? null), [go]);
  const closeGroup = useCallback(() => { group.current = null; }, []);

  /**
   * The server's line replaces ours: at opening (local steps made meanwhile go on top
   * of it) and when the plan changed elsewhere while we were in sync.
   */
  const adopt = useCallback((server: PlanLine) => {
    let next = server;
    if (opening.current) {
      opening.current = false;
      for (const s of lineRef.current.steps) if (dirty.current.has(s.id)) next = recordStep(next, s);
    } else {
      dirty.current.clear();
    }
    group.current = null;
    lineRef.current = next;
    setLine(next);
  }, []);

  /** What the next save carries: the plan's step and the steps not yet on the server. */
  const pending = useCallback((): Pending => {
    const cur = lineRef.current;
    const head = headStep(cur)!;
    const steps: Pending["steps"] = [];
    cur.steps.forEach((s, i) => {
      if (dirty.current.has(s.id)) {
        steps.push({ id: s.id, label: s.label, at: s.at, base: i > 0 ? cur.steps[i - 1]!.id : null, plan: s.plan });
      }
    });
    return { head: head.id, steps, versions: new Map(dirty.current) };
  }, []);

  const ack = useCallback((sent: Pending) => {
    for (const [id, v] of sent.versions) if (dirty.current.get(id) === v) dirty.current.delete(id);
  }, []);

  const hasDirty = useCallback(() => dirty.current.size > 0, []);

  const head = headStep(line)!;
  return useMemo(() => ({
    plan: head.plan,
    head: head.id,
    line,
    set, undo, redo, jump, adopt, closeGroup, pending, ack, hasDirty,
    canUndo: !!undoTarget(line),
    canRedo: !!redoTarget(line),
    undoLabel: undoLabel(line),
    redoLabel: redoLabel(line),
    opening,
  }), [line, head, set, undo, redo, jump, adopt, closeGroup, pending, ack, hasDirty]);
}

export type PlanHistory = ReturnType<typeof usePlanHistory>;
