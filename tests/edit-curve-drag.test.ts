import { describe, expect, test } from "bun:test";
import { dragTarget, planFor, planTowards, solveT, type PointDrag } from "../client/src/pages/edit/curve/drag.ts";
import { speedToY } from "../client/src/pages/edit/curveView.ts";
import {
  addCurvePoint, applySpeedPreset, curveOf, findItem, itemFrames, moveCurvePoint, removeCurvePoint,
  type CurveOpts, type EditPlan,
} from "../shared/editPlan.ts";
import { curveMean } from "../shared/speedCurve.ts";

const plan = (): EditPlan => ({
  version: 1, revision: 0, fps: 24, width: 1080, height: 1920,
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "a", source: "media/a.mp4", in: 0, out: 2, start: 0, speed: 1, effects: {} },
      { id: "b", source: "media/a.mp4", in: 2, out: 4, start: 2, speed: 1, effects: {} },
    ] },
  ],
  markers: [],
});
/** "Personalizzata": five points at 1x, t = 0, .25, .5, .75, 1. */
const custom = () => applySpeedPreset(plan(), "a", "custom");
const band = { top: 4, height: 50 };
const pts = (p: EditPlan) => curveOf(findItem(p, "a")!);
const drag = (p: EditPlan, index: number, extra: Partial<PointDrag> = {}): PointDrag => {
  const q = pts(p)[index]!;
  return { base: p, itemId: "a", index, t0: q.t, speed0: q.speed, width: 200, band, opts: {}, ...extra };
};
/** Seconds the piece lasts, unrounded: what the timeline draws. */
const seconds = (p: EditPlan) => { const it = findItem(p, "a")!; return (it.out - it.in) / curveMean(curveOf(it)); };

describe("dragging a point on the graph", () => {
  test("the first drag on a constant piece creates the curve; up is faster, the piece shorter", () => {
    const next = planFor(drag(plan(), 0), dragTarget(drag(plan(), 0), 0, -band.height / 4));
    const it = findItem(next, "a")!;
    expect(it.speedCurve![0]!.speed).toBeCloseTo(10 ** 0.5, 3);
    expect(itemFrames(it, 24)).toBeLessThan(48);
    expect(findItem(next, "b")!.start).toBeLessThan(2);
  });
  test("horizontal = when: an inner point moves in time, an end point only up and down", () => {
    const p = custom();
    expect(dragTarget(drag(p, 2), 40, 0).t).toBeCloseTo(0.7, 9);
    expect(pts(planFor(drag(p, 2), dragTarget(drag(p, 2), 40, 0)))[2]!.t).toBeCloseTo(0.7, 5);
    expect(dragTarget(drag(p, 0), 80, 0).t).toBeUndefined();
    expect(pts(planFor(drag(p, 0), dragTarget(drag(p, 0), 80, 0)))[0]!.t).toBe(0);
  });
  test("an inner point never passes its neighbours", () => {
    const p = custom();
    const right = pts(planFor(drag(p, 2), dragTarget(drag(p, 2), 500, 0)))[2]!.t;
    expect(right).toBeLessThan(0.75);
    expect(right).toBeGreaterThan(0.7);
    const left = pts(planFor(drag(p, 2), dragTarget(drag(p, 2), -500, 0)))[2]!.t;
    expect(left).toBeGreaterThan(0.25);
  });
  test("Shift locks the dominant axis", () => {
    const g = drag(custom(), 2);
    const across = dragTarget(g, 40, 6, { shift: true });
    expect(across.axis).toBe("x");
    expect(across.speed).toBe(1);
    expect(across.t).toBeCloseTo(0.7, 9);
    const up = dragTarget(g, 3, -30, { shift: true });
    expect(up.axis).toBe("y");
    expect(up.t).toBeUndefined();
    expect(up.speed).toBeGreaterThan(1);
  });
  test("Alt moves ten times finer, both ways", () => {
    const g = drag(custom(), 2);
    const coarse = dragTarget(g, 40, -10);
    const fine = dragTarget(g, 40, -10, { alt: true });
    expect(Math.log10(coarse.speed)).toBeCloseTo(10 * Math.log10(fine.speed), 6);
    expect(fine.t).toBeCloseTo(0.5 + 0.02, 9);
  });
  test("the magnet sticks to 1x and the round guides, unless off or Alt", () => {
    const g = drag(custom(), 2);
    expect(dragTarget(g, 0, -2, { magnet: true })).toMatchObject({ speed: 1, snapped: 1 });
    expect(dragTarget(g, 0, -2).speed).toBeGreaterThan(1);
    const near2 = speedToY(1, band) - speedToY(2.09, band); // px from 1x to 2.09x
    expect(dragTarget(g, 0, -near2, { magnet: true })).toMatchObject({ speed: 2, snapped: 2 });
    expect(dragTarget(g, 0, -near2, { magnet: true, alt: true }).snapped).toBeNull();
  });
  test("every move starts from the gesture's plan: nothing accumulates", () => {
    const g = drag(custom(), 2);
    const once = planFor(g, dragTarget(g, 12, -12));
    planFor(g, dragTarget(g, 30, -30));
    expect(planFor(g, dragTarget(g, 12, -12))).toEqual(once);
  });
});

describe("dragging on the timeline: the point stays under the cursor", () => {
  test("while the piece stretches, t is solved so that t × new width = where the cursor is", () => {
    const pps = 100;
    const p = moveCurvePoint(custom(), "a", 3, { speed: 0.3 });
    const g = drag(p, 2, { pps, width: seconds(p) * pps });
    const dx = 30;
    const want = g.t0 * g.width + dx;
    const next = planFor(g, dragTarget(g, dx, 0));
    const t = pts(next)[2]!.t;
    expect(Math.abs(t * seconds(next) * pps - want)).toBeLessThan(0.01);
    // The naive mapping (t from the width at the start) would leave it off the cursor.
    const naive = planFor(g, { t: g.t0 + dx / g.width, speed: g.speed0, snapped: null, axis: null });
    expect(Math.abs((g.t0 + dx / g.width) * seconds(naive) * pps - want)).toBeGreaterThan(1);
  });
  test("a purely vertical drag keeps the point at the cursor's x while the piece shrinks", () => {
    const pps = 100;
    const p = custom();
    const g = drag(p, 2, { pps, width: seconds(p) * pps });
    const x = g.t0 * g.width;
    const to = dragTarget(g, 0, -10);
    expect(to.speed).toBeGreaterThan(1);
    const next = planFor(g, to);
    expect(seconds(next)).toBeLessThan(seconds(p));
    expect(Math.abs(pts(next)[2]!.t * seconds(next) * pps - x)).toBeLessThan(0.01);
    // On the graph (no pps) vertical means t stays.
    const flat = drag(p, 2);
    expect(dragTarget(flat, 0, -10).t).toBeUndefined();
  });
  test("a typed time lands the point at that second of the re-timed piece (within a frame)", () => {
    const p = moveCurvePoint(custom(), "a", 3, { speed: 0.3 });
    const t = solveT(p, "a", 2, 0.3, 1.5);
    const next = moveCurvePoint(p, "a", 2, { t, speed: 0.3 });
    expect(Math.abs(pts(next)[2]!.t * seconds(next) - 1.5)).toBeLessThan(1 / 24);
  });
});

describe("durata fissa", () => {
  const opts: CurveOpts = { keepFrames: 48, sourceDuration: 10 };
  test("a slower point keeps the piece at its frames: the end moves in the source, nothing ripples", () => {
    const p = custom();
    const g = drag(p, 2, { opts });
    const next = planFor(g, dragTarget(g, 0, 20));
    const it = findItem(next, "a")!;
    expect(itemFrames(it, 24)).toBe(48);
    expect(it.out).toBeLessThan(2);
    expect(findItem(next, "b")!.start).toBe(2);
  });
  test("fixed length is exact over many shapes, and the end never passes the source", () => {
    for (const s of [0.1, 0.37, 0.8, 1.3, 2.9, 4.6]) {
      const next = moveCurvePoint(custom(), "a", 2, { speed: s }, { keepFrames: 48, sourceDuration: 4 });
      const it = findItem(next, "a")!;
      expect(itemFrames(it, 24)).toBe(48);
      expect(it.out).toBeLessThanOrEqual(4);
    }
    expect(() => moveCurvePoint(custom(), "a", 2, { speed: 10 }, { keepFrames: 48, sourceDuration: 2.2 })).toThrow(/sorgente/);
  });
  test("a drag past the end of the source stops ON the edge, not where the last event was", () => {
    const p = custom();
    const g = drag(p, 2, { opts: { keepFrames: 48, sourceDuration: 2.2 } });
    const start = { t: g.t0, speed: g.speed0, snapped: null, axis: null };
    const r = planTowards(g, start, dragTarget(g, 0, -40));
    expect(r.limited).toMatch(/sorgente/);
    const it = findItem(r.plan, "a")!;
    expect(it.out).toBeLessThanOrEqual(2.2);
    expect(it.out).toBeGreaterThan(2.19);
    expect(itemFrames(it, 24)).toBe(48);
  });
  test("adding and removing a point keep the length too", () => {
    const p = applySpeedPreset(plan(), "a", "hero", { keepFrames: 48, sourceDuration: 10 });
    expect(itemFrames(findItem(p, "a")!, 24)).toBe(48);
    const added = addCurvePoint(p, "a", 0.42, { keepFrames: 48, sourceDuration: 10 });
    expect(pts(added).length).toBe(6);
    expect(itemFrames(findItem(added, "a")!, 24)).toBe(48);
    const removed = removeCurvePoint(added, "a", 2, { keepFrames: 48, sourceDuration: 10 });
    expect(pts(removed).length).toBe(5);
    expect(itemFrames(findItem(removed, "a")!, 24)).toBe(48);
  });
});

describe("durata fissa su un pezzo che usa gia' tutta la clip", () => {
  // Un punto lento accorcia la sorgente usata: la clip finisce proprio dove finisce il pezzo.
  const onFullClip = () => {
    const p = moveCurvePoint(custom(), "a", 2, { speed: 0.3 }, { keepFrames: 48, sourceDuration: 10 });
    const q = findItem(p, "a")!;
    return { p, q, clip: { keepFrames: 48, sourceDuration: q.out } };
  };
  test("senza fit togliere quel punto e' rifiutato, con un messaggio che dice cosa fare", () => {
    const { p, clip } = onFullClip();
    expect(() => removeCurvePoint(p, "a", 2, clip)).toThrow(/sorgente.*abbassa un altro punto o spegni/);
  });
  test("con fit la curva si abbassa, i fotogrammi restano e la fine non passa la clip", () => {
    const { p, q, clip } = onFullClip();
    const next = removeCurvePoint(p, "a", 2, { ...clip, fit: true });
    const it = findItem(next, "a")!;
    expect(pts(next).length).toBe(curveOf(q).length - 1);
    expect(itemFrames(it, 24)).toBe(48);
    expect(it.out).toBeLessThanOrEqual(q.out + 1e-9);
    expect(it.out).toBeGreaterThan(q.out - 0.01);
    expect(pts(next)[0]!.speed).toBeLessThan(1);
  });
  test("fit non cambia nulla quando la curva sta gia' nella clip", () => {
    const o = { keepFrames: 48, sourceDuration: 10 };
    const a = removeCurvePoint(custom(), "a", 2, o);
    const b = removeCurvePoint(custom(), "a", 2, { ...o, fit: true });
    expect(pts(b)).toEqual(pts(a));
  });
});

describe("alzare un punto su un pezzo che usa tutta la clip (durata fissa)", () => {
  // «custom» a 1x per 48 fotogrammi usa esattamente 2 s: la clip finisce dove finisce il pezzo.
  const clip: CurveOpts = { keepFrames: 48, sourceDuration: 2 };
  const keep = (i: number): CurveOpts => ({ ...clip, fit: { keep: i } });
  test("senza keep il punto non sale: serve piu' sorgente di quella che c'e'", () => {
    expect(() => moveCurvePoint(custom(), "a", 2, { speed: 3 }, clip)).toThrow(/sorgente/);
    expect(() => moveCurvePoint(custom(), "a", 2, { speed: 3 }, { ...clip, fit: true })).not.toThrow();
  });
  test("con keep il punto prende ESATTAMENTE il valore, gli altri scalano dello stesso fattore, la fine non passa la clip", () => {
    const next = moveCurvePoint(custom(), "a", 2, { speed: 3 }, keep(2));
    const it = findItem(next, "a")!;
    const q = pts(next);
    expect(q[2]!.speed).toBe(3);
    const k = q[0]!.speed;
    expect(k).toBeLessThan(1);
    for (const i of [0, 1, 3, 4]) expect(q[i]!.speed).toBeCloseTo(k, 3);
    expect(itemFrames(it, 24)).toBe(48);
    expect(it.out).toBeLessThanOrEqual(2 + 1e-9);
    expect(it.out).toBeGreaterThan(1.99);
  });
  test("vale anche sugli estremi e col tempo spostato insieme", () => {
    for (const [i, to] of [[0, { speed: 2 }], [4, { speed: 2 }], [2, { t: 0.4, speed: 4 }]] as const) {
      const next = moveCurvePoint(custom(), "a", i, to, keep(i));
      expect(pts(next)[i]!.speed).toBe(to.speed);
      expect(itemFrames(findItem(next, "a")!, 24)).toBe(48);
      expect(findItem(next, "a")!.out).toBeLessThanOrEqual(2 + 1e-9);
    }
  });
  test("abbassare un punto non tocca gli altri (basta accorciare la sorgente)", () => {
    const next = moveCurvePoint(custom(), "a", 2, { speed: 0.5 }, keep(2));
    expect(pts(next).filter((_, i) => i !== 2).every((p) => p.speed === 1)).toBe(true);
  });
  test("rifiutato solo se non ci sta nemmeno con gli altri al minimo", () => {
    // 2 s di clip, 0,5 s di sorgente soltanto nel punto: 10x al centro, gli altri a 0,1x usano comunque piu' di 0,2 s
    const tiny: CurveOpts = { keepFrames: 48, sourceDuration: 0.2, fit: { keep: 2 } };
    const p = { ...custom() };
    expect(() => moveCurvePoint(p, "a", 2, { speed: 10 }, tiny)).toThrow(/nemmeno con gli altri punti al minimo/);
  });
  test("trascinando in su: il punto segue il dito fino al valore chiesto, niente bordo", () => {
    const g = drag(custom(), 2, { opts: clip });
    const start = { t: g.t0, speed: g.speed0, snapped: null, axis: null };
    const r = planTowards(g, start, dragTarget(g, 0, -20));
    expect(r.limited).toBeNull();
    expect(pts(r.plan)[2]!.speed).toBeGreaterThan(1.5);
    expect(pts(r.plan)[2]!.speed).toBeCloseTo(dragTarget(g, 0, -20).speed, 3);
    expect(itemFrames(findItem(r.plan, "a")!, 24)).toBe(48);
  });
  test("sulla timeline (pps) un trascinamento verticale tiene il punto sotto il dito e il valore esatto", () => {
    const pps = 100;
    const base = custom();
    const g = drag(base, 2, { opts: clip, pps, width: 2 * pps });
    const to = dragTarget(g, 0, -15);
    const next = planFor(g, to);
    expect(pts(next)[2]!.speed).toBeCloseTo(to.speed, 3);
    expect(itemFrames(findItem(next, "a")!, 24)).toBe(48);
  });
});

describe("adding and removing", () => {
  test("add lands on the curve where it is drawn; remove takes it away", () => {
    const p = custom();
    const added = addCurvePoint(moveCurvePoint(p, "a", 2, { speed: 2 }), "a", 0.6);
    const q = pts(added).find((x) => Math.abs(x.t - 0.6) < 1e-6)!;
    expect(q.speed).toBeGreaterThan(1);
    expect(pts(removeCurvePoint(added, "a", 3)).length).toBe(5);
  });
  test("never under two points: the ends are not removable", () => {
    const two = moveCurvePoint(plan(), "a", 0, { speed: 2 });
    expect(pts(two).length).toBe(2);
    expect(() => removeCurvePoint(two, "a", 0)).toThrow();
    expect(() => removeCurvePoint(two, "a", 1)).toThrow();
  });
});
