import { describe, expect, test } from "bun:test";
import { START_LEFT, fitPps } from "../client/src/pages/edit/logic.ts";
import {
  K_PINCH, K_WHEEL, KEY_STEP, keyAnchor, wheelPx, zoomAt, zoomFactor, zoomInput, zoomLimits,
  type ZoomFrame, type ZoomView,
} from "../client/src/pages/edit/timelineZoom.ts";

const viewport = 1000;
const planEnd = 60; // a long plan: the anchor never meets the edges in the middle of it
const fit = fitPps(planEnd, viewport);
const frame: ZoomFrame = { viewport, planEnd, limits: zoomLimits(fit, viewport, 24) };
/** Where second t is on screen (px from the rows' left edge). */
const xOf = (v: ZoomView, t: number) => START_LEFT + t * v.pps - v.scrollLeft;
const timeAt = (v: ZoomView, x: number) => (v.scrollLeft + x - START_LEFT) / v.pps;

describe("wheel deltas", () => {
  test("pixels whatever the mode", () => {
    expect(wheelPx({ deltaY: 100, deltaMode: 0 })).toBe(100);
    expect(wheelPx({ deltaY: 3, deltaMode: 1 })).toBe(99);
    expect(wheelPx({ deltaY: 1, deltaMode: 2 })).toBe(800);
  });
  test("pinch or wheel notch", () => {
    expect(zoomInput({ deltaY: -4.5, deltaMode: 0 })).toBe("pinch");
    expect(zoomInput({ deltaY: 12, deltaMode: 0 })).toBe("pinch");
    expect(zoomInput({ deltaY: -100, deltaMode: 0 })).toBe("wheel");
    expect(zoomInput({ deltaY: 1, deltaMode: 1 })).toBe("wheel");
  });
  test("gains: ~100 px of pinch doubles, a notch is 1.25×", () => {
    expect(zoomFactor(-100, "pinch")).toBeCloseTo(2, 6);
    expect(zoomFactor(-100, "wheel")).toBeCloseTo(1.25, 6);
    expect(zoomFactor(100, "wheel")).toBeCloseTo(0.8, 6);
    expect(K_PINCH).toBeGreaterThan(K_WHEEL);
  });
});

describe("zoom around the pointer", () => {
  const start: ZoomView = { pps: 100, scrollLeft: 1500 };

  test("the time under the pointer stays under it after many events (within 1 px)", () => {
    const x = 437;
    const t0 = timeAt(start, x);
    let v = start;
    // In and out, pinch and notches, uneven deltas.
    for (const [px, input] of [[-3, "pinch"], [-7.5, "pinch"], [-100, "wheel"], [2, "pinch"], [-12, "pinch"], [100, "wheel"], [-1, "pinch"]] as const) {
      v = zoomAt(v, zoomFactor(px, input), x, frame);
      expect(Math.abs(xOf(v, t0) - x)).toBeLessThan(1);
    }
    expect(v.pps).not.toBe(start.pps);
  });

  test("10 pinch events of 10 px = 1 of 100 px (within 1%)", () => {
    let many = start;
    for (let i = 0; i < 10; i++) many = zoomAt(many, zoomFactor(-10, "pinch"), 500, frame);
    const one = zoomAt(start, zoomFactor(-100, "pinch"), 500, frame);
    expect(Math.abs(many.pps / one.pps - 1)).toBeLessThan(0.01);
    expect(Math.abs(many.scrollLeft - one.scrollLeft)).toBeLessThan(1);
  });

  test("no single pinch step of 10 px goes past 1.3×", () => {
    expect(zoomFactor(-10, "pinch")).toBeLessThan(1.3);
    expect(zoomFactor(-10, "pinch")).toBeGreaterThan(1);
  });

  test("limits: past them it stays there, no bounce", () => {
    let v = start;
    const seen: number[] = [];
    for (let i = 0; i < 40; i++) {
      v = zoomAt(v, zoomFactor(100, "wheel"), 500, frame);
      seen.push(v.pps);
    }
    expect(v.pps).toBe(frame.limits.min);
    // Monotone down to the limit, then flat: never under it and back.
    for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeLessThanOrEqual(seen[i - 1]!);
    expect(Math.min(...seen)).toBe(frame.limits.min);
    // At "fit" the whole plan is in the window: nothing to scroll.
    expect(v.scrollLeft).toBe(0);

    for (let i = 0; i < 80; i++) v = zoomAt(v, zoomFactor(-100, "wheel"), 500, frame);
    expect(v.pps).toBe(frame.limits.max);
    // The closest zoom: 8 frames across the window.
    expect((viewport / v.pps) * 24).toBeCloseTo(8, 6);
  });

  test("near the start the scroll stops at 0 (the anchor yields, the view does not jump)", () => {
    const v = zoomAt({ pps: 100, scrollLeft: 0 }, zoomFactor(100, "wheel"), 300, frame);
    expect(v.scrollLeft).toBe(0);
  });
});

describe("+/− from the keys", () => {
  test("fixed 1.25× steps around the playhead", () => {
    const v: ZoomView = { pps: 100, scrollLeft: 800 };
    const playhead = 12; // on screen at 16 + 1200 - 800 = 416 px
    const x = keyAnchor(v, playhead, viewport);
    expect(x).toBe(416);
    const n = zoomAt(v, KEY_STEP, x, frame);
    expect(n.pps).toBe(125);
    expect(xOf(n, playhead)).toBeCloseTo(416, 6);
  });
  test("a playhead off screen: around the middle", () => {
    expect(keyAnchor({ pps: 100, scrollLeft: 800 }, 50, viewport)).toBe(viewport / 2);
  });
});
