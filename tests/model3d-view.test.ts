import { describe, expect, test } from "bun:test";
import * as THREE from "three";
import { allowed, anglesOf, clampToCoverage, modelViewAngles, outside, pivotForView } from "../client/src/components/model3d/viewAngles.ts";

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

  test("il giro di immagini si ferma ai limiti della copertura, senza girare oltre", () => {
    const lim = { yaw: [-60, 60] as [number, number], pitch: [-10, 25] as [number, number] };
    expect(clampToCoverage({ yaw: 30, pitch: 10 }, lim)).toEqual({ angles: { yaw: 30, pitch: 10 }, blocked: false });
    expect(clampToCoverage({ yaw: 75, pitch: -15 }, lim)).toEqual({ angles: { yaw: 60, pitch: -10 }, blocked: true });
    expect(clampToCoverage({ yaw: 0, pitch: -10 }, lim)).toEqual({ angles: { yaw: 0, pitch: -10 }, blocked: false });
    expect(clampToCoverage({ yaw: -200, pitch: 40 }, lim)).toEqual({ angles: { yaw: -60, pitch: 25 }, blocked: true });
    expect(clampToCoverage({ yaw: 170, pitch: 0 }, null)).toEqual({ angles: { yaw: 170, pitch: 0 }, blocked: false });
  });

  test("ruotando attorno al centro della testa la camera non entra mai nella testa (?view=40 e 180 sul predefinito)", () => {
    // Misure vere del predefinito 3d-scan-20261208-studio: camera della foto frontale a 0,277 m dal centro dei punti
    // del viso, testa che arriva fino a 0,28 m dietro quel centro. Testa sintetica: ellissoide attorno al suo centro,
    // 0,10 m dietro il centro dei punti del viso (stessa distanza misurata fra i due centri).
    const face = new THREE.Vector3(0, 0, 0);
    const head = new THREE.Vector3(0, 0, 0.1);
    const camera = new THREE.Vector3(0, 0, -0.277);
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i < 400; i++) {
      const u = Math.acos(1 - (2 * (i + 0.5)) / 400), v = i * 2.399963;
      pts.push(new THREE.Vector3(0.08 * Math.sin(u) * Math.cos(v), 0.12 * Math.cos(u), 0.18 * Math.sin(u) * Math.sin(v)).add(head));
    }
    const nearest = (pivotAt: THREE.Vector3, yaw: number) => {
      const q = pivotForView({ yaw, pitch: 0 }, camera, pivotAt);
      return Math.min(...pts.map((p) => p.clone().sub(pivotAt).applyQuaternion(q).add(pivotAt).distanceTo(camera)));
    };
    // il difetto: attorno al centro dei punti del viso la nuca arriva sulla camera
    expect(nearest(face, 180)).toBeLessThan(0.05);
    // la correzione: attorno al centro della testa resta sempre davanti, a distanza da ritratto
    for (const yaw of [0, 40, 90, 180, -90]) expect(nearest(head, yaw)).toBeGreaterThan(0.15);
    // e la vista chiesta e' quella che la camera vede davvero
    const q = pivotForView({ yaw: 40, pitch: 0 }, camera, head);
    expect(modelViewAngles(q, camera, head).yaw).toBeCloseTo(40, 6);
  });
});

describe("maschera della mascella (overlay del giro sulla foto)", () => {
  test("segue la mascella misurata, piena sopra e sfumata sotto", async () => {
    const { jawMaskUrl } = await import("../client/src/components/detail/jawMask.ts");
    const fade = 25.6; // sigma 10, il bordo scende di 12,8 px
    const svg = decodeURIComponent(jawMaskUrl([[30, 50], [50, 70], [70, 50]], 100, 100, fade).replace(/^url\("data:image\/svg\+xml;utf8,|"\)$/g, ""));
    expect(svg).toContain('stdDeviation="10.0"');
    // ordinata da destra a sinistra e abbassata di 1,28 sigma: il mento (50,70) diventa (50,82.8)
    expect(svg).toContain("L70.0,62.8 L50.0,82.8 L30.0,62.8");
    // frontale e lato vicino: dagli estremi in diagonale per il 40% della strada fino al mento (spalle via, lobo salvo)
    expect(svg).toContain("L140.0,70.8 L70.0,62.8");
    expect(svg).toContain("L30.0,62.8 L-40.0,70.8");
    // vista girata, lato lontano a destra: MediaPipe mette l'ovale in verticale dentro la guancia; lo si lascia dove
    // diventa ripido e si prosegue in orizzontale, mai su verso gli occhi. Il lato vicino resta intero.
    const turned = decodeURIComponent(jawMaskUrl([[70, 20], [70, 50], [50, 70], [30, 50], [30, 20]], 100, 100, fade, "right"));
    expect(turned).toContain("L140.0,62.8 L70.0,62.8 L50.0,82.8 L30.0,62.8 L30.0,32.8 L-40.0,52.8");
    expect(turned).not.toContain("70.0,32.8");
    // sotto la mascella: il pile (verde o grigio scuro) e le macchie brune molto scure spariscono, la pelle illuminata
    // resta; sopra la mascella non si tocca nulla
    const { cleanBelowJaw } = await import("../client/src/components/detail/jawMask.ts");
    const px = new Uint8ClampedArray([30, 33, 26, 255, 40, 40, 40, 255, 120, 80, 60, 255, 43, 29, 23, 255, 30, 60, 30, 255]);
    const head = new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, 255, 255]);
    cleanBelowJaw(px, head);
    expect([px[3], px[7], px[11], px[19]]).toEqual([0, 0, 255, 255]);
    expect(px[15]).toBeLessThan(64);
    // oltre i bordi dell'immagine, cosi' la sfocatura non spegne i capelli in alto
    expect(svg).toContain("M-40.0,-40.0");
  });
});
