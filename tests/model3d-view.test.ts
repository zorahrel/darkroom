import { describe, expect, test } from "bun:test";
import * as THREE from "three";
import { allowed, anglesOf, modelViewAngles, outside, pivotForView } from "../client/src/components/model3d/viewAngles.ts";

const center = new THREE.Vector3(0.01, -0.02, 0.07);
const cov = { yaw: [-45, 45] as [number, number], pitch: [-20, 20] as [number, number] };

describe("angoli di vista del visore", () => {
  test("camera davanti al viso: imbardata e beccheggio zero, y in giu' vuol dire camera sopra", () => {
    const a = anglesOf(new THREE.Vector3(0, 0, -1));
    expect(Math.abs(a.yaw)).toBeLessThan(1e-9);
    expect(Math.abs(a.pitch)).toBeLessThan(1e-9);
    expect(anglesOf(new THREE.Vector3(0, -1, -1)).pitch).toBeCloseTo(45, 6);
  });

  test("pivotForView porta la vista esattamente dove chiesto, da qualunque camera", () => {
    for (const cam of [new THREE.Vector3(0, 0, -0.5), new THREE.Vector3(0.2, -0.1, -0.4)]) {
      for (const t of [{ yaw: -40, pitch: 0 }, { yaw: 20, pitch: 0 }, { yaw: 0, pitch: 15 }, { yaw: 0, pitch: -15 }, { yaw: 30, pitch: -10 }]) {
        const pos = cam.clone().add(center);
        const got = modelViewAngles(pivotForView(t, pos, center), pos, center);
        expect(got.yaw).toBeCloseTo(t.yaw, 6);
        expect(got.pitch).toBeCloseTo(t.pitch, 6);
      }
    }
  });

  test("oltre la copertura il trascinamento si ferma, ma si puo' sempre rientrare", () => {
    expect(outside({ yaw: 30, pitch: 10 }, cov)).toBe(0);
    expect(outside({ yaw: 50, pitch: 0 }, cov)).toBeCloseTo(5, 9);
    expect(allowed({ yaw: 44, pitch: 0 }, { yaw: 46, pitch: 0 }, cov)).toBe(false);
    expect(allowed({ yaw: 60, pitch: 0 }, { yaw: 58, pitch: 0 }, cov)).toBe(true);
    expect(allowed({ yaw: 60, pitch: 0 }, { yaw: 61, pitch: 0 }, cov)).toBe(false);
    expect(allowed({ yaw: 44, pitch: 0 }, { yaw: 99, pitch: 0 }, null)).toBe(true);
  });
});
