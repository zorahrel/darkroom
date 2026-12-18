import { describe, expect, test } from "bun:test";
import {
  clampSize, monitorPlacement, sideMonitorDefault, sideMonitorMax, sidePicture,
  MIN_MONITOR, MIN_REST, SIDE_DEFAULT_SHARE, SIDE_PAD_X, SIDE_PAD_Y, SIDE_RESERVE,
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

describe("the side column opens with room to grow", () => {
  // The montage editor at 1440×900: a column as tall as the editor, 60 px of controls.
  const H = 756, W = 1408, A = 9 / 16, CONTROLS = 60;
  const max = sideMonitorMax(H, W, A, CONTROLS);
  const open = sideMonitorDefault(max);

  test("the default is below the max (the regression: it opened AT the max, so the handle had nothing to give)", () => {
    expect(open).toBeLessThan(max);
  });

  test("dragging to the max grows the picture by at least 30%", () => {
    const small = sidePicture(open, H, A, CONTROLS);
    const big = sidePicture(max, H, A, CONTROLS);
    expect(big.height / small.height).toBeGreaterThanOrEqual(1.3);
    expect(big.width / small.width).toBeGreaterThanOrEqual(1.3);
  });

  test("at the max the vertical picture fills the column's height under the controls", () => {
    const big = sidePicture(max, H, A, CONTROLS);
    expect(Math.abs(big.height - (H - SIDE_PAD_Y - CONTROLS))).toBeLessThanOrEqual(2);
  });

  test("the default is the declared share of the picture", () => {
    const share = (open - SIDE_PAD_X) / (max - SIDE_PAD_X);
    expect(Math.abs(share - SIDE_DEFAULT_SHARE)).toBeLessThan(0.01);
  });

  test("a tiny window keeps min = default = max, never a width under the minimum", () => {
    const m = sideMonitorMax(300, 800, A, CONTROLS);
    expect(m).toBe(MIN_MONITOR);
    expect(sideMonitorDefault(m)).toBe(MIN_MONITOR);
  });

  test("past the fit, a wider column never makes the picture taller than the column", () => {
    const p = sidePicture(2000, H, A, CONTROLS);
    expect(p.height).toBe(H - SIDE_PAD_Y - CONTROLS);
  });
});
