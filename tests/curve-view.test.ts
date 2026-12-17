import { describe, expect, test } from "bun:test";
import {
  clampCurveSpeed, curvePath, gridLabels, dragCurvePoint, presetOf, speedLabel, speedTag, speedToY, yToSpeed, type CurveDrag,
} from "../client/src/pages/edit/curveView.ts";
import { applySpeedPreset, findItem, itemFrames, moveCurvePoint, type EditPlan } from "../shared/editPlan.ts";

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

const band = { top: 4, height: 50 };

describe("curve geometry", () => {
  test("log scale: 10x on top, 0.1x at the bottom, 1x in the middle", () => {
    expect(speedToY(10, band)).toBeCloseTo(4);
    expect(speedToY(0.1, band)).toBeCloseTo(54);
    expect(speedToY(1, band)).toBeCloseTo(29);
    // 2x and 0.5x are symmetric around 1x.
    expect(speedToY(2, band) - 29).toBeCloseTo(29 - speedToY(0.5, band));
  });
  test("y back to speed, clamped to 0.1..10", () => {
    for (const s of [0.1, 0.37, 1, 2.5, 10]) expect(yToSpeed(speedToY(s, band), band)).toBeCloseTo(s, 6);
    expect(yToSpeed(-100, band)).toBe(10);
    expect(yToSpeed(500, band)).toBe(0.1);
    expect(clampCurveSpeed(42)).toBe(10);
  });
  test("the path follows the curve, not straight segments between points", () => {
    const pts = [{ t: 0, speed: 1 }, { t: 0.5, speed: 4 }, { t: 1, speed: 1 }];
    const d = curvePath(pts, 300, band);
    const ys = [...d.matchAll(/[ML][\d.]+ ([\d.]+)/g)].map((m) => Number(m[1]));
    expect(ys.length).toBe(101);
    // The peak sits at 4x exactly, the ends at 1x.
    expect(Math.min(...ys)).toBeCloseTo(speedToY(4, band), 0);
    expect(ys[0]).toBeCloseTo(29, 0);
  });
  test("grid labels never overlap; on a 60 px piece 5x is the one left out", () => {
    const labels = gridLabels(band, 7.5);
    expect(labels.map((l) => l.speed)).toEqual([10, 2, 1, 0.5, 0.1]);
    for (let i = 1; i < labels.length; i++) expect(labels[i]!.y - 7.5 * 0.75).toBeGreaterThan(labels[i - 1]!.y);
    // A taller band has room for all six.
    expect(gridLabels({ top: 4, height: 120 }, 7.5).length).toBe(6);
  });
  test("labels: two significant digits, decimal comma", () => {
    expect(speedLabel(0.8)).toBe("0,8");
    expect(speedLabel(0.777143)).toBe("0,78");
    expect(speedLabel(10)).toBe("10");
    expect(speedLabel(1.25)).toBe("1,3");
    expect(speedLabel(0.1)).toBe("0,1");
  });
});

describe("dragging a point", () => {
  const drag = (p: EditPlan, index: number): CurveDrag => {
    const it = findItem(p, "a")!;
    const pts = it.speedCurve ?? [{ t: 0, speed: it.speed }, { t: 1, speed: it.speed }];
    return { base: p, itemId: "a", index, t0: pts[index]!.t, speed0: pts[index]!.speed, width: 200, band };
  };
  test("the first drag on a constant piece creates the curve; up is faster", () => {
    const p = plan();
    const next = dragCurvePoint(drag(p, 0), 0, -band.height / 4); // half a decade up
    const it = findItem(next, "a")!;
    expect(it.speedCurve).toBeTruthy();
    expect(it.speedCurve![0]!.speed).toBeCloseTo(10 ** 0.5, 3);
    // The source window is kept: faster means a shorter piece, and b slides back.
    expect(itemFrames(it, 24)).toBeLessThan(48);
    expect(findItem(next, "b")!.start).toBeLessThan(2);
  });
  test("an end point only moves vertically; an inner one also in time", () => {
    const p = moveCurvePoint(applySpeedPreset(plan(), "a", "custom"), "a", 2, { speed: 1 });
    const end = findItem(dragCurvePoint(drag(p, 0), 80, 0), "a")!.speedCurve!;
    expect(end[0]!.t).toBe(0);
    const inner = findItem(dragCurvePoint(drag(p, 2), 40, 0), "a")!.speedCurve!;
    expect(inner[2]!.t).toBeCloseTo(0.7, 3);
  });
  test("near 1x it sticks to 1x, Shift is five times finer", () => {
    const p = plan();
    expect(findItem(dragCurvePoint(drag(p, 0), 0, -1), "a")!.speedCurve![0]!.speed).toBe(1);
    const coarse = findItem(dragCurvePoint(drag(p, 0), 0, -10), "a")!.speedCurve![0]!.speed;
    const fine = findItem(dragCurvePoint(drag(p, 0), 0, -10, true), "a")!.speedCurve![0]!.speed;
    expect(Math.log10(coarse)).toBeCloseTo(5 * Math.log10(fine), 2);
  });
  test("every move starts from the plan of the gesture start: nothing accumulates", () => {
    const g = drag(plan(), 0);
    const once = dragCurvePoint(g, 0, -12);
    dragCurvePoint(g, 0, -30);
    expect(dragCurvePoint(g, 0, -12)).toEqual(once);
  });
});

describe("tags and presets", () => {
  test("a curved piece reads ~mean, a constant one as before", () => {
    const p = applySpeedPreset(plan(), "a", "hero");
    expect(speedTag(findItem(p, "a")!)).toMatch(/^~\d(,\d)?×$/);
    expect(speedTag({ ...findItem(plan(), "a")!, speed: 0.777143 })).toBe("0,78×");
    expect(speedTag(findItem(plan(), "a")!)).toBe("");
  });
  test("presetOf recognises an applied preset until a point moves", () => {
    const p = applySpeedPreset(plan(), "a", "bullet");
    expect(presetOf(findItem(p, "a")!)).toBe("bullet");
    expect(presetOf(findItem(applySpeedPreset(plan(), "a", "custom"), "a")!)).toBe("custom");
    expect(presetOf(findItem(moveCurvePoint(p, "a", 2, { speed: 1 }), "a")!)).toBeNull();
    expect(presetOf(findItem(plan(), "a")!)).toBeNull();
  });
});
