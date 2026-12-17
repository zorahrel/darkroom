/**
 * Speed curves (time remapping) in the montage plan: the curve itself (shared/speedCurve.ts)
 * and what the plan does with it (shared/editPlan.ts): the one time map, split and trim of
 * a curved piece, "Lisci" on the dragon's three steps, hits inside a piece, validation.
 * Pure: no files, no ffmpeg. The render side is tests/edit-motion.test.ts.
 */
import { describe, expect, test } from "bun:test";
import {
  applySpeedPreset, findItem, flashAtFrame, frameAtSource, hitZoomAtFrame, itemFrames, itemHits, itemStartFrame,
  parsePlan, planFrames, setSpeedCurve, smoothRun, sourceAtFrame, speedAtFrame, splitAt, trimEnd, trimStart,
  validatePlan, type EditItem, type EditPlan,
} from "../shared/editPlan";
import {
  SPEED_PRESETS, curveMean, curveProgress, curveProgressInverse, curveSpeedAt, type SpeedPoint,
} from "../shared/speedCurve";

const FPS = 24;
const plan = (items: unknown[], extra: unknown[] = []): EditPlan =>
  parsePlan({ version: 1, fps: FPS, width: 1080, height: 1920, markers: [], tracks: [{ id: "v1", kind: "video", items }, ...extra] });
const piece = (o: Partial<EditItem> = {}) => ({ id: "x", source: 7, in: 2, out: 8, start: 0, speed: 1, effects: {}, ...o });
const montage = () => findItem(applySpeedPreset(plan([piece()]), "x", "montage"), "x")!;

describe("curva: media, avanzamento e forma", () => {
  test("una curva piatta ha la sua velocità come media", () => {
    expect(curveMean([{ t: 0, speed: 2 }, { t: 1, speed: 2 }])).toBeCloseTo(2, 9);
  });

  test("media di una rampa = integrale calcolato a parte (smoothstep in log-velocità)", () => {
    // Two points: zero slope at both ends, so log-speed is a smoothstep between them.
    const a = 0.5;
    const b = 3;
    const N = 200_000;
    let sum = 0;
    for (let i = 0; i < N; i++) {
      const s = (i + 0.5) / N;
      const h = s * s * (3 - 2 * s);
      sum += Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * h);
    }
    expect(curveMean([{ t: 0, speed: a }, { t: 1, speed: b }])).toBeCloseTo(sum / N, 6);
  });

  test("avanzamento: da 0 a 1, crescente, e l'inversa lo riporta indietro", () => {
    for (const p of SPEED_PRESETS) {
      const c = p.points;
      expect(curveProgress(c, 0)).toBe(0);
      expect(curveProgress(c, 1)).toBe(1);
      let prev = 0;
      for (let i = 1; i <= 400; i++) {
        const u = i / 400;
        const v = curveProgress(c, u);
        expect(v).toBeGreaterThan(prev);
        prev = v;
        expect(curveProgressInverse(c, v)).toBeCloseTo(u, 6);
        expect(curveProgress(c, curveProgressInverse(c, u))).toBeCloseTo(u, 6);
      }
    }
  });

  test("PCHIP: fra due punti la velocità resta fra i loro valori, i tratti piatti restano piatti", () => {
    for (const p of SPEED_PRESETS) {
      const c = p.points;
      expect(curveSpeedAt(c, 0)).toBeCloseTo(c[0]!.speed, 9);
      expect(curveSpeedAt(c, 1)).toBeCloseTo(c[c.length - 1]!.speed, 9);
      for (let i = 0; i < c.length - 1; i++) {
        const lo = Math.min(c[i]!.speed, c[i + 1]!.speed);
        const hi = Math.max(c[i]!.speed, c[i + 1]!.speed);
        for (let j = 0; j <= 50; j++) {
          const v = curveSpeedAt(c, c[i]!.t + ((c[i + 1]!.t - c[i]!.t) * j) / 50);
          expect(v).toBeGreaterThanOrEqual(lo - 1e-9);
          expect(v).toBeLessThanOrEqual(hi + 1e-9);
        }
      }
    }
    // "Proiettile" holds 0.2x from 0.45 to 0.65.
    const bullet = SPEED_PRESETS.find((p) => p.id === "bullet")!.points;
    for (let u = 0.45; u <= 0.65; u += 0.01) expect(curveSpeedAt(bullet, u)).toBeCloseTo(0.2, 9);
  });
});

describe("mappa tempo con la curva", () => {
  test("parte da in, arriva esattamente a out, sempre in avanti", () => {
    const it = montage();
    const n = itemFrames(it, FPS);
    // The window is fixed: length = window / mean speed, to the frame.
    expect(n).toBe(Math.round((6 / curveMean(it.speedCurve!)) * FPS));
    expect(it.speed).toBeCloseTo(curveMean(it.speedCurve!), 6);
    expect(sourceAtFrame(it, 0, FPS)).toBe(2);
    expect(sourceAtFrame(it, n, FPS)).toBe(8);
    let prev = -Infinity;
    for (let x = 0; x <= n; x += 0.25) {
      const s = sourceAtFrame(it, x, FPS);
      expect(s).toBeGreaterThan(prev);
      prev = s;
      expect(frameAtSource(it, s, FPS)).toBeCloseTo(x, 3);
    }
    // The speed at each frame is the curve's shape, scaled to the window and the frames.
    const k = (6 * FPS) / n / curveMean(it.speedCurve!);
    for (const x of [0, n / 5, n / 2, n]) expect(speedAtFrame(it, x, FPS)).toBeCloseTo(curveSpeedAt(it.speedCurve!, x / n) * k, 9);
  });
});

describe("split e trim di un pezzo curvo", () => {
  const it = montage();
  const n = itemFrames(it, FPS);
  const p = setSpeedCurve(plan([piece()]), "x", it.speedCurve!);

  for (const k of [17, 40, 77, 100]) {
    test(`split al fotogramma ${k}: stessi fotogrammi, sorgente e velocità continue al taglio`, () => {
      const q = splitAt(p, "x", k / FPS);
      const L = findItem(q, "x")!;
      const R = findItem(q, "x-2")!;
      expect(itemFrames(L, FPS) + itemFrames(R, FPS)).toBe(n);
      expect(itemFrames(L, FPS)).toBe(k);
      expect(planFrames(q)).toBe(planFrames(p));
      expect(R.in).toBe(L.out);
      expect(sourceAtFrame(L, k, FPS)).toBe(sourceAtFrame(R, 0, FPS));
      expect(L.out).toBeCloseTo(sourceAtFrame(it, k, FPS), 6);
      // Speed at the cut: the same on both sides, and the one the piece had there.
      const vl = speedAtFrame(L, k, FPS);
      const vr = speedAtFrame(R, 0, FPS);
      expect(Math.abs(vl / vr - 1)).toBeLessThan(0.01);
      expect(Math.abs(vl / speedAtFrame(it, k, FPS) - 1)).toBeLessThan(0.01);
      // Every frame shows (nearly) what it showed before the split: half a source frame.
      for (let j = 0; j < n; j++) {
        const s = j < k ? sourceAtFrame(L, j, FPS) : sourceAtFrame(R, j - k, FPS);
        expect(Math.abs(s - sourceAtFrame(it, j, FPS))).toBeLessThan(0.5 / FPS);
      }
    });
  }

  test("trim della coda (ripple): resta ciò che si vedeva, out dove la testina lo mostrava", () => {
    const cut = n - 30;
    const T = findItem(trimEnd(p, "x", cut / FPS, { ripple: true }), "x")!;
    expect(itemFrames(T, FPS)).toBe(cut);
    expect(T.in).toBe(2);
    expect(T.out).toBeCloseTo(sourceAtFrame(it, cut, FPS), 6);
    expect(Math.abs(speedAtFrame(T, 0, FPS) / speedAtFrame(it, 0, FPS) - 1)).toBeLessThan(0.01);
    for (let j = 0; j < cut; j++) expect(Math.abs(sourceAtFrame(T, j, FPS) - sourceAtFrame(it, j, FPS))).toBeLessThan(0.5 / FPS);
  });

  test("trim della testa: il pezzo parte più tardi, i fotogrammi rimasti non si muovono", () => {
    const S = findItem(trimStart(p, "x", 25 / FPS), "x")!;
    expect(itemStartFrame(S, FPS)).toBe(25);
    expect(itemFrames(S, FPS)).toBe(n - 25);
    expect(S.out).toBe(8);
    expect(S.in).toBeCloseTo(sourceAtFrame(it, 25, FPS), 6);
    expect(Math.abs(speedAtFrame(S, n - 25, FPS) / speedAtFrame(it, n, FPS) - 1)).toBeLessThan(0.01);
    for (let j = 0; j < n - 25; j++) expect(Math.abs(sourceAtFrame(S, j, FPS) - sourceAtFrame(it, j + 25, FPS))).toBeLessThan(0.5 / FPS);
  });
});

describe("Lisci sul drago a tre pezzi", () => {
  // The dragon at revision 8: flight at 0.777x, monsters at 2x, attack at 1x on the drop.
  const drago = () => plan([
    { id: "volo", source: 7, in: 0, out: 7.253333, start: 0, speed: 0.777143, effects: { pushIn: { from: 1, to: 1.06 } } },
    { id: "mostri", source: 7, in: 7.253333, out: 9.42, start: 9.333333333333334, speed: 2, effects: {} },
    { id: "attacco", source: 7, in: 9.42, out: 17.003333, start: 10.416666666666666, speed: 1, effects: { flashIn: 0.25, punchIn: { scale: 1.15, duration: 0.3 } } },
  ]);

  test("un pezzo solo, stessa durata, il colpo dell'attacco diventa un hit su 9,42", () => {
    const d = drago();
    expect(d.tracks[0]!.items.map((i) => itemFrames(i, FPS))).toEqual([224, 26, 182]);
    const q = smoothRun(d, "mostri");
    expect(q.tracks[0]!.items.length).toBe(1);
    const M = q.tracks[0]!.items[0]!;
    expect(itemFrames(M, FPS)).toBe(224 + 26 + 182);
    expect(planFrames(q)).toBe(planFrames(d));
    expect([M.in, M.out, M.start]).toEqual([0, 17.003333, 0]);
    expect(M.effects.hits).toEqual([{ src: 9.42, flash: 0.25, punch: { scale: 1.15, duration: 0.3 } }]);
    expect(M.effects.flashIn).toBeUndefined();
    expect(M.effects.punchIn).toBeUndefined();
    expect(validatePlan(q).ok).toBe(true);
  });

  test("le azioni restano sui loro fotogrammi: 7,253 al 224, il salto (9,42) sul drop al 250", () => {
    const M = smoothRun(drago(), "volo").tracks[0]!.items[0]!;
    expect(Math.abs(frameAtSource(M, 7.253333, FPS) - 224)).toBeLessThan(0.25);
    expect(Math.abs(frameAtSource(M, 9.42, FPS) - 250)).toBeLessThan(0.25);
    expect(itemHits(M, FPS).map((h) => h.frame)).toEqual([250]);
  });

  test("lontano dai tagli ogni pezzo tiene la sua velocità (entro il 5%)", () => {
    const M = smoothRun(drago(), "attacco").tracks[0]!.items[0]!;
    for (const [x, v] of [[30, 0.777143], [112, 0.777143], [190, 0.777143], [237, 2], [300, 1], [420, 1]] as const) {
      expect(Math.abs(speedAtFrame(M, x, FPS) / v - 1)).toBeLessThan(0.05);
    }
    // The ramps are monotone: no dip under the flight's speed before the monsters' rise.
    for (let x = 190; x < 237; x++) expect(speedAtFrame(M, x + 1, FPS)).toBeGreaterThanOrEqual(speedAtFrame(M, x, FPS) - 1e-9);
  });

  test("un pezzo che non continua la stessa ripresa non si liscia", () => {
    expect(() => smoothRun(plan([piece()]), "x")).toThrow(/gradini/);
  });
});

describe("hits: flash e colpo di zoom dentro il pezzo", () => {
  const it = findItem(plan([piece({ effects: { hits: [{ src: 5, flash: 0.25, punch: { scale: 1.15, duration: 0.3 } }] } })]), "x")!;
  const h = Math.round(frameAtSource(it, 5, FPS));

  test("cadono sul fotogramma dove la sorgente arriva a quel secondo", () => {
    expect(h).toBe(72); // 3 s into a 1x piece from 2 s
    expect(itemHits(it, FPS)).toEqual([{ frame: 72, flash: 0.25, punch: { scale: 1.15, duration: 0.3 } }]);
  });

  test("flash: bianco pieno sul colpo, poi lineare a zero in 0,25 s", () => {
    expect(flashAtFrame(it, h - 1, FPS)).toBe(0);
    expect(flashAtFrame(it, h, FPS)).toBe(1);
    expect(flashAtFrame(it, h + 3, FPS)).toBeCloseTo(1 - 3 / FPS / 0.25, 9);
    expect(flashAtFrame(it, h + 6, FPS)).toBe(0);
  });

  test("zoom: 1,15 sul colpo, lineare a 1 in 0,3 s", () => {
    expect(hitZoomAtFrame(it, h - 1, FPS)).toBe(1);
    expect(hitZoomAtFrame(it, h, FPS)).toBeCloseTo(1.15, 9);
    expect(hitZoomAtFrame(it, h + 3.6, FPS)).toBeCloseTo(1.075, 9);
    expect(hitZoomAtFrame(it, h + 7.2, FPS)).toBe(1);
  });

  test("un flash in testa e uno su un colpo: il colpo fa ripartire il bianco", () => {
    const two = findItem(plan([piece({ effects: { flashIn: 0.5, hits: [{ src: 2.5, flash: 0.25 }] } })]), "x")!;
    expect(flashAtFrame(two, 11, FPS)).toBeCloseTo(1 - 11 / FPS / 0.5, 9);
    expect(flashAtFrame(two, 12, FPS)).toBe(1);
    expect(flashAtFrame(two, 15, FPS)).toBeCloseTo(0.5, 9);
  });

  test("un hit fuori dal pezzo non cade da nessuna parte", () => {
    const out = findItem(plan([piece({ effects: { hits: [{ src: 9, flash: 0.2 }] } })]), "x")!;
    expect(itemHits(out, FPS)).toEqual([]);
    expect(flashAtFrame(out, 140, FPS)).toBe(0);
  });
});

describe("validazione della curva", () => {
  const errors = (items: unknown[], extra: unknown[] = []) => {
    const r = validatePlan({ version: 1, fps: FPS, width: 1080, height: 1920, markers: [], tracks: [{ id: "v1", kind: "video", items }, ...extra] });
    return r.ok ? [] : r.errors;
  };
  const curve = (pts: [number, number][]): SpeedPoint[] => pts.map(([t, speed]) => ({ t, speed }));

  test("su un pezzo audio è rifiutata", () => {
    const audio = { id: "a1", kind: "audio", items: [{ ...piece({ id: "s", source: "audio/x.wav" }), speedCurve: curve([[0, 1], [1, 2]]) }] };
    expect(errors([piece()], [audio]).join()).toContain("la curva di velocita' vale solo sui pezzi video");
    expect(() => setSpeedCurve(plan([piece()], [{ id: "a1", kind: "audio", items: [piece({ id: "s", source: "audio/x.wav" })] }]), "s", curve([[0, 1], [1, 2]]))).toThrow(/solo sui pezzi video/);
  });

  test("punti fuori ordine, ripetuti, fuori da 0..1 o da 0,1..10: rifiutati", () => {
    expect(errors([{ ...piece(), speedCurve: curve([[0, 1], [0.6, 2], [0.4, 1], [1, 1]]) }]).join()).toContain("in ordine di tempo");
    expect(errors([{ ...piece(), speedCurve: curve([[0, 1], [0.5, 2], [0.5, 1], [1, 1]]) }]).join()).toContain("senza ripetizioni");
    expect(errors([{ ...piece(), speedCurve: curve([[0.1, 1], [1, 1]]) }]).join()).toContain("iniziare a t=0");
    expect(errors([{ ...piece(), speedCurve: curve([[0, 1], [1.2, 1]]) }]).join()).toContain("t va da 0 a 1");
    expect(errors([{ ...piece(), speedCurve: curve([[0, 1], [1, 11]]) }]).join()).toContain("va da 0.1 a 10");
    expect(errors([{ ...piece(), speedCurve: curve([[0, 1]]) }]).join()).toContain("da 2 a 32 punti");
  });

  test("la velocità di un pezzo curvo è la media della curva: riscritta, mai presa per buona", () => {
    const p = parsePlan({ version: 1, fps: FPS, width: 1080, height: 1920, markers: [], tracks: [{ id: "v1", kind: "video", items: [{ ...piece({ speed: 7 }), speedCurve: curve([[0, 1], [1, 2]]) }] }] });
    const it = findItem(p, "x")!;
    expect(it.speed).toBeCloseTo(curveMean(it.speedCurve!), 6);
    expect(itemFrames(it, FPS)).toBe(Math.round((6 / curveMean(it.speedCurve!)) * FPS));
  });
});
