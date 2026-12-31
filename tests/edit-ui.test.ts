import { describe, expect, test } from "bun:test";
import {
  addFromLibrary, applyCommand, clampSpeed, clientXToTime, editPoints, fitPps, keyCommand, neighbourCut,
  pxToTime, rulerLabel, rulerStep, snapEdge, snapMove, targetItem, timeToPx, transportTime,
  MIN_PPS, START_LEFT, setSourceWindow, type EditCtx,
} from "../client/src/pages/edit/logic.ts";
import { findItem, liftItem, itemEndFrame, itemFrames, itemStartFrame, planDuration, type EditPlan } from "../shared/editPlan.ts";

/** The drago plan as it is on disk (17/12), trimmed to what the editor reads. */
const drago = (): EditPlan => ({
  version: 1, revision: 2, fps: 24, width: 1080, height: 1920,
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "volo", source: 2, in: 0, out: 2, start: 0, speed: 0.5, effects: { pushIn: { from: 1, to: 1.06 } } },
      { id: "carezza", source: 1, in: 4.6, out: 6.2, start: 4, speed: 0.5, effects: {} },
      { id: "arrivo", source: 2, in: 12, out: 13.6, start: 7.208333333333333, speed: 0.5, effects: {} },
      { id: "attacco", source: 1, in: 10.33, out: 16.163333, start: 10.416666666666666, speed: 1, effects: { flashIn: 0.25 } },
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
  markers: [{ t: 10.417, label: "drop", kind: "drop" }],
  beats: { bpm: 150, firstBeat: 0.02 },
});

const durations: Record<string, number> = { "1": 16.168685, "2": 17.041995 };
const ctx = (time: number, selectedId: string | null = null): EditCtx => ({
  time, selectedId, sourceDuration: (r) => durations[String(r)],
});

describe("keys to commands", () => {
  test("transport keys", () => {
    expect(keyCommand({ key: " " })).toEqual({ kind: "playPause" });
    expect(keyCommand({ key: "J" })).toEqual({ kind: "shuttle", key: "j" });
    expect(keyCommand({ key: "k" })).toEqual({ kind: "shuttle", key: "k" });
    expect(keyCommand({ key: "ArrowLeft" })).toEqual({ kind: "step", frames: -1 });
    expect(keyCommand({ key: "ArrowRight", shiftKey: true })).toEqual({ kind: "cut", dir: 1 });
    expect(keyCommand({ key: "ArrowLeft", shiftKey: true })).toEqual({ kind: "cut", dir: -1 });
  });

  test("edit keys", () => {
    expect(keyCommand({ key: "b" })).toEqual({ kind: "split" });
    expect(keyCommand({ key: "q" })).toEqual({ kind: "rippleTrimStart" });
    expect(keyCommand({ key: "w" })).toEqual({ kind: "rippleTrimEnd" });
    expect(keyCommand({ key: "Backspace" })).toEqual({ kind: "rippleDelete" });
    expect(keyCommand({ key: "Delete" })).toEqual({ kind: "rippleDelete" });
    expect(keyCommand({ key: "i" })).toEqual({ kind: "markIn" });
    expect(keyCommand({ key: "o" })).toEqual({ kind: "markOut" });
    expect(keyCommand({ key: "n" })).toEqual({ kind: "toggleSnap" });
    expect(keyCommand({ key: "+" })).toEqual({ kind: "zoom", dir: 1 });
    expect(keyCommand({ key: "=" })).toEqual({ kind: "zoom", dir: 1 });
    expect(keyCommand({ key: "-" })).toEqual({ kind: "zoom", dir: -1 });
  });

  test("undo and redo with ⌘ or ctrl; other ⌘ combos stay the browser's", () => {
    expect(keyCommand({ key: "z", metaKey: true })).toEqual({ kind: "undo" });
    expect(keyCommand({ key: "z", metaKey: true, shiftKey: true })).toEqual({ kind: "redo" });
    expect(keyCommand({ key: "Z", ctrlKey: true, shiftKey: true })).toEqual({ kind: "redo" });
    expect(keyCommand({ key: "r", metaKey: true })).toBeNull();
    // ⌘B is the blade, as in Premiere and Resolve.
    expect(keyCommand({ key: "b", metaKey: true })).toEqual({ kind: "split" });
    expect(keyCommand({ key: "b", metaKey: true, shiftKey: true })).toBeNull();
    expect(keyCommand({ key: "x" })).toBeNull();
  });
});

describe("pixels and time", () => {
  test("round trip", () => {
    for (const pps of [8, 50, 333, 960]) for (const t of [0, 1.5, 10.417]) {
      expect(pxToTime(timeToPx(t, pps), pps)).toBeCloseTo(t, 9);
    }
    expect(timeToPx(0, 100)).toBe(START_LEFT);
    expect(pxToTime(0, 100)).toBe(0); // left of zero clamps
  });

  test("clientX with scroll", () => {
    // 100 px/s, timeline box at x=200, scrolled 500 px: a pointer at 216 is 5 s in.
    expect(clientXToTime(216, 200, 500, 100)).toBeCloseTo(5, 9);
  });

  // The zoom itself (continuous, anchored, limits): tests/timeline-zoom.test.ts.
  test("fit", () => {
    expect(fitPps(16.25, 1000)).toBeGreaterThan(MIN_PPS);
    expect(fitPps(16.25, 1000) * 16.25).toBeLessThan(1000);
  });

  test("ruler: frames close up, seconds from afar, labels readable", () => {
    const close = rulerStep(900, 24);
    expect(close.scale).toBeLessThan(1);
    expect(Math.round(close.scale * 24 * 1e9) / 1e9).toBe(Math.round(close.scale * 24)); // whole frames
    expect(close.scale * 900).toBeGreaterThanOrEqual(72);
    const far = rulerStep(10, 24);
    expect(far.scale).toBeGreaterThanOrEqual(5);
    expect(rulerLabel(2, 24)).toBe("0:02");
    expect(rulerLabel(2.5, 24)).toBe("0:02:12");
    expect(rulerLabel(65, 24)).toBe("1:05");
  });
});

describe("snapping", () => {
  const p = drago();
  test("lands on the drop marker within 8 px", () => {
    const r = snapEdge(p, 10.41, { on: true, pps: 100, playhead: 0 });
    expect(r.snapped!).toBeCloseTo(10.417, 2); // the drop (or the attack edge, one frame-third away)
    expect(r.t).toBeCloseTo(250 / 24, 9); // and then on the frame grid
  });
  test("lands on a beat", () => {
    const r = snapEdge(p, 2.44, { on: true, pps: 100, playhead: 0, excludeItemId: "volo" });
    expect(r.snapped).toBeCloseTo(2.42, 6);
  });
  test("off: only the frame rounding", () => {
    const r = snapEdge(p, 10.45, { on: false, pps: 100, playhead: 0 });
    expect(r.snapped).toBeNull();
    expect(r.t).toBeCloseTo(251 / 24, 9);
  });
  test("too far: no snap", () => {
    const r = snapEdge(p, 10.6, { on: true, pps: 1000, playhead: 0 });
    expect(r.snapped).toBeNull();
  });
  test("the playhead is a target", () => {
    const r = snapEdge(p, 5.31, { on: true, pps: 100, playhead: 5.3333 });
    expect(r.snapped).toBe(5.3333);
  });
  test("a move snaps by the nearer edge (tail onto the drop)", () => {
    const r = snapMove(p, 7.0, 3.41, { on: true, pps: 100, playhead: 0, excludeItemId: "arrivo" });
    expect(r.snapped!).toBeCloseTo(10.417, 2); // the drop (or the attack edge, one frame-third away)
    expect(r.start + 3.41).toBeCloseTo(250 / 24, 6);
  });
});

describe("selection and navigation", () => {
  const p = drago();
  test("the selected piece when the playhead is inside it, else the one under the playhead", () => {
    expect(targetItem(p, "carezza", 5, true)?.id).toBe("carezza");
    expect(targetItem(p, "carezza", 1, true)?.id).toBe("volo");
    expect(targetItem(p, null, 11, true)?.id).toBe("attacco");
    expect(targetItem(p, "carezza", 1, false)?.id).toBe("carezza");
  });
  test("edit points and prev / next cut", () => {
    const pts = editPoints(p);
    expect(pts[0]).toBe(0);
    expect(pts).toContain(4);
    expect(neighbourCut(p, 5, 1)).toBeCloseTo(173 / 24, 9);
    expect(neighbourCut(p, 5, -1)).toBe(4);
    expect(neighbourCut(p, 4, -1)).toBe(0);
    expect(neighbourCut(p, 16.25, 1)).toBe(planDuration(p));
  });
  test("transport stays on the frame grid and inside the plan", () => {
    expect(transportTime(p, { kind: "step", frames: 1 }, 0)).toBeCloseTo(1 / 24, 9);
    expect(transportTime(p, { kind: "step", frames: -1 }, 0)).toBe(0);
    expect(transportTime(p, { kind: "end" }, 3)).toBe(planDuration(p));
    expect(transportTime(p, { kind: "cut", dir: 1 }, 0)).toBe(4);
  });
});

describe("commands on the plan", () => {
  test("B splits the piece under the playhead", () => {
    const r = applyCommand(drago(), { kind: "split" }, ctx(12));
    if (!r.ok) throw new Error(r.error);
    const v = r.plan.tracks[0]!.items;
    expect(v.length).toBe(5);
    expect(v[3]!.id).toBe("attacco");
    expect(itemEndFrame(v[3]!, 24)).toBe(288);
    expect(itemStartFrame(v[4]!, 24)).toBe(288);
  });
  test("B on empty timeline says why", () => {
    const r = applyCommand(drago(), { kind: "split" }, ctx(20));
    expect(r.ok).toBe(false);
  });
  test("W ripples the tail away and what follows closes up", () => {
    const before = drago();
    const r = applyCommand(before, { kind: "rippleTrimEnd" }, ctx(8, "arrivo"));
    if (!r.ok) throw new Error(r.error);
    const arrivo = findItem(r.plan, "arrivo")!;
    expect(itemEndFrame(arrivo, 24)).toBe(192);
    const attacco = findItem(r.plan, "attacco")!;
    expect(itemStartFrame(attacco, 24)).toBe(250 - (250 - 192));
  });
  test("Q ripples the head away, the piece stays and the playhead goes to the edit point", () => {
    const r = applyCommand(drago(), { kind: "rippleTrimStart" }, ctx(5, "carezza"));
    if (!r.ok) throw new Error(r.error);
    const c = findItem(r.plan, "carezza")!;
    expect(itemStartFrame(c, 24)).toBe(96);
    expect(c.in).toBeCloseTo(4.6 + 0.5, 6);
    expect(r.time).toBe(4);
    expect(itemStartFrame(findItem(r.plan, "arrivo")!, 24)).toBe(173 - 24);
  });
  test("I / O on the program trim without ripple", () => {
    const r = applyCommand(drago(), { kind: "markOut" }, ctx(8, "arrivo"));
    if (!r.ok) throw new Error(r.error);
    expect(itemEndFrame(findItem(r.plan, "arrivo")!, 24)).toBe(193);
    expect(itemStartFrame(findItem(r.plan, "attacco")!, 24)).toBe(250);
  });
  test("Canc deletes the selected piece and closes the hole; on a gap closes the gap", () => {
    const r = applyCommand(drago(), { kind: "rippleDelete" }, ctx(5, "carezza"));
    if (!r.ok) throw new Error(r.error);
    expect(findItem(r.plan, "carezza")).toBeNull();
    expect(itemStartFrame(findItem(r.plan, "arrivo")!, 24)).toBe(173 - 77);
    expect(r.selectedId).toBeNull();
    // A hole left by a plain lift: Canc on it closes it.
    const holed = liftItem(drago(), "volo");
    const g = applyCommand(holed, { kind: "rippleDelete" }, ctx(1));
    if (!g.ok) throw new Error(g.error);
    expect(itemStartFrame(findItem(g.plan, "carezza")!, 24)).toBe(0);
  });
  test("the input plan is never mutated", () => {
    const p = drago();
    const snap = JSON.stringify(p);
    applyCommand(p, { kind: "split" }, ctx(12));
    applyCommand(p, { kind: "rippleDelete" }, ctx(5, "carezza"));
    expect(JSON.stringify(p)).toBe(snap);
  });
});

describe("adding from the library", () => {
  test("a clip lands in a gap with its I/O", () => {
    const r = addFromLibrary(drago(), { kind: "clip", id: 2, in: 1, out: 2, duration: 17.04, label: "volo b" }, 17.01);
    if (!r.ok) throw new Error(r.error);
    const it = findItem(r.plan, r.selectedId!)!;
    expect(it.source).toBe(2);
    expect(it.start).toBeCloseTo(408 / 24, 9);
    expect(it.out - it.in).toBe(1);
  });
  test("it refuses to overlap", () => {
    const r = addFromLibrary(drago(), { kind: "clip", id: 2, duration: 17.04 }, 2.05);
    expect(r.ok).toBe(false);
  });
  test("a song goes on the audio track", () => {
    const r = addFromLibrary(drago(), { kind: "audio", source: "audio/x.wav", duration: 3 }, 0);
    if (!r.ok) throw new Error(r.error);
    expect(r.plan.tracks[1]!.items.length).toBe(1);
  });
  test("ids stay unique", () => {
    let p = drago();
    for (let i = 0; i < 2; i++) {
      const r = addFromLibrary(p, { kind: "clip", id: 1, in: 0, out: 0.5, duration: 16, label: "volo" }, 20 + i);
      if (!r.ok) throw new Error(r.error);
      p = r.plan;
    }
    const ids = p.tracks.flatMap((t) => t.items.map((i) => i.id));
    expect(new Set(ids).size).toBe(ids.length);
  });
});

test("speed is clamped to the schema", () => {
  expect(clampSpeed(0)).toBe(0.1);
  expect(clampSpeed(9)).toBe(9);
  expect(clampSpeed(11)).toBe(10);
  expect(clampSpeed(Number.NaN)).toBe(1);
});

describe("inspector: source window", () => {
  test("a longer window ripples what follows, the piece stays put", () => {
    const p = setSourceWindow(drago(), "carezza", 4.6, 6.6, 16.17);
    const c = findItem(p, "carezza")!;
    expect(itemStartFrame(c, 24)).toBe(96);
    expect(itemFrames(c, 24)).toBe(96); // 2 s at 0.5x
    expect(itemStartFrame(findItem(p, "arrivo")!, 24)).toBe(173 + 19);
  });
  test("out is clamped to the source, in >= out refused", () => {
    const p = setSourceWindow(drago(), "attacco", 10.33, 99, 16.168685);
    expect(findItem(p, "attacco")!.out).toBeCloseTo(16.168685, 6);
    expect(() => setSourceWindow(drago(), "attacco", 12, 11)).toThrow();
  });
});
