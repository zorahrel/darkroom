import { describe, expect, test } from "bun:test";
import {
  emptyLine, headStep, moveHead, planBody, recordStep, redoLabel, redoTarget, undoLabel, undoTarget,
  type HistoryLine, type HistoryStep,
} from "../shared/editHistory.ts";
import { historyKey } from "../client/src/pages/edit/historyKeys.ts";

type P = { n: number; revision?: number };
const step = (id: string, n: number, label = `passo ${id}`): HistoryStep<P> =>
  ({ id, label, author: "person", at: n, plan: { n } });
const build = (...ids: string[]): HistoryLine<P> =>
  ids.reduce((l, id, i) => recordStep(l, step(id, i)), emptyLine<P>());
const ids = (l: HistoryLine<P>) => l.steps.map((s) => s.id);
/** Undo as the editor does it: the mark one step back. */
const undo = (l: HistoryLine<P>) => moveHead(l, undoTarget(l)!.id);
const redo = (l: HistoryLine<P>) => moveHead(l, redoTarget(l)!.id);

describe("history line", () => {
  test("undo and redo move the mark, the steps stay", () => {
    let l = build("a", "b", "c");
    expect(headStep(l)!.id).toBe("c");
    l = undo(undo(l));
    expect(headStep(l)!.plan.n).toBe(0);
    expect(ids(l)).toEqual(["a", "b", "c"]);
    expect(undoTarget(l)).toBeNull();
    l = redo(redo(l));
    expect(headStep(l)!.id).toBe("c");
    expect(redoTarget(l)).toBeNull();
  });

  test("the buttons' labels name the step that comes off and the one that comes back", () => {
    let l = build("a", "b", "c");
    expect(undoLabel(l)).toBe("passo c");
    expect(redoLabel(l)).toBeNull();
    l = undo(l);
    expect(undoLabel(l)).toBe("passo b");
    expect(redoLabel(l)).toBe("passo c");
  });

  test("a jump to a step is non destructive: the later ones stay until a new gesture", () => {
    let l = moveHead(build("a", "b", "c", "d"), "b");
    expect(ids(l)).toEqual(["a", "b", "c", "d"]);
    expect(headStep(l)!.id).toBe("b");
    l = moveHead(l, "d");
    expect(headStep(l)!.id).toBe("d");
    // Unknown id: nothing moves.
    expect(moveHead(l, "zzz")).toBe(l);
  });

  test("a new gesture from the past drops the greyed steps into a branch, never deletes them", () => {
    let l = moveHead(build("a", "b", "c", "d"), "b");
    l = recordStep(l, step("e", 9), { now: 100 });
    expect(ids(l)).toEqual(["a", "b", "e"]);
    expect(headStep(l)!.id).toBe("e");
    expect(l.dropped.map((d) => [d.id, d.after, d.droppedAt])).toEqual([["c", "b", 100], ["d", "b", 100]]);
    expect(redoTarget(l)).toBeNull();
  });

  test("the same id updates its step in place: a number typed digit by digit is one step", () => {
    let l = build("a");
    l = recordStep(l, { ...step("b", 1), label: "velocità 1×" });
    l = recordStep(l, { ...step("b", 12), label: "velocità 12×" });
    expect(ids(l)).toEqual(["a", "b"]);
    expect(headStep(l)!.label).toBe("velocità 12×");
    expect(headStep(l)!.plan.n).toBe(12);
  });

  test("a base names where a save's step goes, an unknown base falls back to the mark", () => {
    let l = build("a", "b", "c");
    l = recordStep(l, step("x", 5), { base: "a" });
    expect(ids(l)).toEqual(["a", "x"]);
    l = recordStep(l, step("y", 6), { base: "never-saved" });
    expect(ids(l)).toEqual(["a", "x", "y"]);
    l = recordStep(emptyLine<P>(), step("first", 0), { base: null });
    expect(ids(l)).toEqual(["first"]);
  });

  test("cap: the oldest steps fall off, the mark never does; dropped have their own cap", () => {
    let l = emptyLine<P>();
    for (let i = 0; i < 12; i++) l = recordStep(l, step(`s${i}`, i), { cap: 5 });
    expect(ids(l)).toEqual(["s7", "s8", "s9", "s10", "s11"]);
    // The mark on the oldest kept step: a new gesture drops 4, then trims nothing that holds the mark.
    l = moveHead(l, "s7");
    l = recordStep(l, step("n", 99), { cap: 5, droppedCap: 3 });
    expect(ids(l)).toEqual(["s7", "n"]);
    expect(l.dropped.map((d) => d.id)).toEqual(["s9", "s10", "s11"]);
  });

  test("planBody ignores the revision the server bumps", () => {
    expect(planBody({ n: 1, revision: 3 })).toBe(planBody({ n: 1, revision: 9 }));
    expect(planBody({ n: 1 })).not.toBe(planBody({ n: 2 }));
  });
});

describe("history keys", () => {
  test("⌘Z, ⇧⌘Z, ⌘Y and their Ctrl twins", () => {
    expect(historyKey({ key: "z", metaKey: true })).toBe("undo");
    expect(historyKey({ key: "z", ctrlKey: true })).toBe("undo");
    expect(historyKey({ key: "Z", metaKey: true, shiftKey: true })).toBe("redo");
    expect(historyKey({ key: "z", ctrlKey: true, shiftKey: true })).toBe("redo");
    expect(historyKey({ key: "y", ctrlKey: true })).toBe("redo");
    expect(historyKey({ key: "y", metaKey: true })).toBe("redo");
    // A layout where KeyZ does not type "z": the physical key decides.
    expect(historyKey({ key: "w", code: "KeyZ", metaKey: true })).toBe("undo");
  });

  test("H opens the panel; plain letters, ⌥ and other shortcuts are not ours", () => {
    expect(historyKey({ key: "h" })).toBe("panel");
    expect(historyKey({ key: "H", shiftKey: true })).toBeNull();
    expect(historyKey({ key: "z" })).toBeNull();
    expect(historyKey({ key: "z", metaKey: true, altKey: true })).toBeNull();
    expect(historyKey({ key: "c", metaKey: true })).toBeNull();
    expect(historyKey({ key: "h", metaKey: true })).toBeNull();
  });
});
