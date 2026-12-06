import { describe, expect, test } from "bun:test";
import { clampView, fitBox, fitView, zoomAround } from "../client/src/lib/panZoom";

// Il riquadro della pagina foto e una tavola alta (1254x8000): il caso che a "adatta" sta
// sotto il 100%, quello per cui lo zoom e' nato.
const stage = { w: 1000, h: 800 };

describe("panZoom", () => {
  test("adatta: una tavola alta sta intera e centrata", () => {
    const fit = fitBox(stage, 1254 / 8000);
    expect(fit.h).toBe(800);
    expect(fit.w).toBeCloseTo(125.4, 5);
    const v = fitView(stage, fit);
    expect(v).toEqual({ z: 1, x: (1000 - fit.w) / 2, y: 0 });
  });

  test("lo zoom tiene fermo il punto sotto il cursore", () => {
    const fit = fitBox(stage, 1254 / 1672);
    const v0 = fitView(stage, fit);
    const cx = 520;
    const cy = 300;
    const v = zoomAround(v0, 4, cx, cy, stage, fit);
    // Lo stesso punto del contenuto, prima e dopo, cade sullo stesso pixel dello schermo.
    const before = { x: (cx - v0.x) / v0.z, y: (cy - v0.y) / v0.z };
    expect(v.x + before.x * v.z).toBeCloseTo(cx, 6);
    expect(v.y + before.y * v.z).toBeCloseTo(cy, 6);
  });

  test("non si trascina oltre il bordo della foto", () => {
    const fit = fitBox(stage, 1);
    const v = clampView({ z: 3, x: 500, y: -99999 }, stage, fit);
    expect(v.x).toBe(0);
    expect(v.y).toBe(stage.h - fit.h * 3);
  });

  test("con riquadro = contenuto e' lo zoom del lettore video di prima", () => {
    // Il lettore teneva il pan in [stage*(1-z), 0] e a z = 1 tornava a (0, 0).
    const v = clampView({ z: 2, x: -1500, y: 10 }, stage, stage);
    expect(v).toEqual({ z: 2, x: -1000, y: 0 });
    expect(zoomAround({ z: 2, x: -300, y: -200 }, 1, 400, 300, stage, stage)).toEqual({ z: 1, x: 0, y: 0 });
  });
});
