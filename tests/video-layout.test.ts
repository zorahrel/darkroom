import { describe, expect, test } from "bun:test";
import {
  clampSize, monitorPlacement, sideMonitorMax, sidePicture, sideRow,
  INSPECTOR_MAX, INSPECTOR_MIN, LIBRARY_MIN, MIN_MONITOR, MIN_REST, SIDE_PAD_X, SIDE_PAD_Y, SIDE_RESERVE,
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

describe("the side column opens at the picture that fills the height", () => {
  // The montage editor at 1440×900: a column as tall as the editor, the header row
  // (tabs, 44 px) and the transport bar (34 px) above and under the picture.
  const H = 798, W = 1424, A = 9 / 16, CONTROLS = 44 + 34;
  const max = sideMonitorMax(H, W, A, CONTROLS);

  test("at the max the vertical picture fills the column's height under the controls", () => {
    const big = sidePicture(max, H, A, CONTROLS);
    expect(Math.abs(big.height - (H - SIDE_PAD_Y - CONTROLS))).toBeLessThanOrEqual(2);
  });

  test("past the fit, a wider column never makes the picture taller than the column", () => {
    const p = sidePicture(2000, H, A, CONTROLS);
    expect(p.height).toBe(H - SIDE_PAD_Y - CONTROLS);
  });

  test("a tiny window keeps the column at its minimum", () => {
    expect(sideMonitorMax(300, 800, A, CONTROLS)).toBe(MIN_MONITOR);
  });
});

describe("library and inspector share the rest of the top row", () => {
  test("the inspector never passes its ceiling: the library takes the rest", () => {
    const r = sideRow(1005, 900);
    expect(r.inspector).toBe(INSPECTOR_MAX);
    expect(r.library).toBe(1005 - 5 - INSPECTOR_MAX);
  });

  test("a wish under the floor gives the floor", () => {
    expect(sideRow(1005, 100).inspector).toBe(INSPECTOR_MIN);
  });

  test("a tight row shrinks the inspector before the library goes under its minimum", () => {
    const r = sideRow(INSPECTOR_MIN + LIBRARY_MIN + 5 + 40, 480);
    expect(r.library).toBe(LIBRARY_MIN);
    expect(r.inspector).toBe(INSPECTOR_MIN + 40);
  });

  test("the minimum rest (MIN_REST) holds both minimums", () => {
    expect(MIN_REST).toBeGreaterThanOrEqual(INSPECTOR_MIN + LIBRARY_MIN + 5);
  });
});
