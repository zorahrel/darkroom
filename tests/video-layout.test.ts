import { describe, expect, test } from "bun:test";
import {
  clampSize, monitorPlacement, sideMonitorMax,
  MIN_MONITOR, MIN_REST, SIDE_PAD_X, SIDE_PAD_Y, SIDE_RESERVE,
} from "../client/src/pages/video/layout.ts";

describe("where the monitor sits", () => {
  test("a vertical preview goes in the side column", () => {
    expect(monitorPlacement(1080, 1920)).toBe("side");
  });

  test("a horizontal or square one keeps the strip", () => {
    expect(monitorPlacement(1920, 1080)).toBe("top");
    expect(monitorPlacement(1080, 1080)).toBe("top");
  });

  test("before the metadata arrives nothing moves", () => {
    expect(monitorPlacement(0, 0)).toBe("top");
  });
});

describe("how far the handle can go", () => {
  test("clamps both ways and rounds", () => {
    expect(clampSize(100, 240, 500)).toBe(240);
    expect(clampSize(900, 240, 500)).toBe(500);
    expect(clampSize(321.6, 240, 500)).toBe(322);
  });

  test("a max below the min (tiny window) gives the min, never less", () => {
    expect(clampSize(300, 240, 100)).toBe(240);
  });

  test("the side column stops where the picture fills its height", () => {
    const h = 752, aspect = 9 / 16;
    const fit = Math.floor((h - SIDE_PAD_Y - SIDE_RESERVE) * aspect + SIDE_PAD_X);
    expect(sideMonitorMax(h, 1408, aspect)).toBe(fit);
  });

  test("and never leaves the rest of the editor less than its minimum", () => {
    expect(sideMonitorMax(2000, 1000, 9 / 16)).toBe(1000 - MIN_REST);
  });

  test("never below the column's own minimum", () => {
    expect(sideMonitorMax(100, 600, 9 / 16)).toBe(MIN_MONITOR);
  });
});
