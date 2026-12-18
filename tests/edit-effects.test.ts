/**
 * Effects as editable things (shared/editEffects.ts): the marks the timeline and the
 * inspector draw, adding/moving/removing a hit, the timeline frame <-> source second map
 * through the speed curve, and the snap of a dragged hit onto the drop.
 */
import { describe, expect, test } from "bun:test";
import {
  addHit, effectMarks, findEffect, hitFrame, moveEffect, removeEffect, setEdge, setPoint, snapEffectFrame, srcAtLocalFrame,
} from "../shared/editEffects";
import {
  findItem, flashAtFrame, hitZoomAtFrame, itemFrames, itemHits, itemStartFrame, sourceAtFrame, validatePlan,
  type EditItem, type EditPlan,
} from "../shared/editPlan";

const fps = 24;
const DROP = 250 / fps; // the drago's drop, frame 250

/** "attacco" ramps from slow to fast: the same source second lands on different frames with and without the curve. */
const attacco: EditItem = {
  id: "attacco", source: "media/drago.mp4", in: 6, out: 12, start: 6, speed: 1,
  speedCurve: [{ t: 0, speed: 0.5 }, { t: 0.6, speed: 0.5 }, { t: 1, speed: 2 }],
  effects: { pushIn: { from: 1, to: 1.06 }, hits: [{ src: 9.42, flash: 0.25, punch: { scale: 1.15, duration: 0.3 } }] },
};
const raw: EditPlan = {
  version: 1, revision: 0, fps, width: 1080, height: 1920, music: null,
  beats: { bpm: 120, firstBeat: 0 },
  markers: [{ t: DROP, label: "drop", kind: "drop" }],
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "volo", source: "media/drago.mp4", in: 0, out: 6, start: 0, speed: 1, effects: { flashIn: 0.2, fadeIn: 0.5 } },
      attacco,
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
};
const v = validatePlan(raw);
if (!v.ok) throw new Error(v.errors.join("; "));
const plan = v.plan;
const item = (p: EditPlan, id = "attacco") => findItem(p, id)!;

describe("segni degli effetti", () => {
  test("ogni effetto del pezzo ha un segno, col fotogramma in cui agisce", () => {
    const it = item(plan);
    const marks = effectMarks(it, fps);
    expect(marks.map((m) => [m.ref.kind, m.short])).toEqual([["hit", "flash + zoom"], ["pushIn", "spinta"]]);
    // The hit acts where the render and the preview put it.
    expect(marks[0]!.frame).toBe(itemHits(it, fps)[0]!.frame);
    expect(marks[0]!.frames).toBe(Math.round(0.3 * fps)); // the longer of flash and zoom
    const volo = effectMarks(item(plan, "volo"), fps);
    expect(volo.map((m) => [m.ref.kind, m.shape, m.frame])).toEqual([["head", "point", 0], ["fadeIn", "head", 0]]);
  });

  test("tempo sulla timeline <-> secondo della sorgente: ogni fotogramma del pezzo curvo torna su se stesso", () => {
    const it = item(plan);
    const n = itemFrames(it, fps);
    for (let k = 0; k < n; k++) {
      const s = srcAtLocalFrame(it, k, fps);
      expect(hitFrame(it, { src: s, flash: 0.1 }, fps)).toBe(k);
      expect(Math.abs(s - sourceAtFrame(it, k, fps))).toBeLessThan(1e-6);
    }
  });
});

describe("operazioni sui colpi", () => {
  test("spostare un colpo: src ricalcolato dalla curva, flash e zoom sul fotogramma nuovo", () => {
    const it = item(plan);
    const target = 40;
    const { plan: p2, ref } = moveEffect(plan, { itemId: "attacco", kind: "hit", index: 0 }, target);
    const moved = item(p2);
    expect(ref).toEqual({ itemId: "attacco", kind: "hit", index: 0 });
    expect(moved.effects.hits![0]!.src).toBeCloseTo(sourceAtFrame(it, target, fps), 6);
    expect(itemHits(moved, fps).map((h) => h.frame)).toEqual([target]);
    expect(flashAtFrame(moved, target, fps)).toBe(1);
    expect(flashAtFrame(moved, target - 1, fps)).toBe(0);
    expect(hitZoomAtFrame(moved, target, fps)).toBeCloseTo(1.15, 9);
    expect(hitZoomAtFrame(moved, target - 1, fps)).toBe(1);
    // Nothing else changed: flash, zoom, the slow push.
    expect(moved.effects.hits![0]!.flash).toBe(0.25);
    expect(moved.effects.pushIn).toEqual({ from: 1, to: 1.06 });
    // Clamped inside the piece.
    const end = item(moveEffect(plan, ref, 10_000).plan);
    expect(itemHits(end, fps)[0]!.frame).toBe(itemFrames(it, fps) - 1);
  });

  test("lo stesso secondo di sorgente cade altrove se la curva cambia: il colpo segue l'azione", () => {
    const flat = item(validatePlan({ ...raw, tracks: [{ ...raw.tracks[0]!, items: [{ ...attacco, speedCurve: undefined }] }] }).ok
      ? (validatePlan({ ...raw, tracks: [{ ...raw.tracks[0]!, items: [{ ...attacco, speedCurve: undefined }] }] }) as { plan: EditPlan }).plan : plan);
    expect(hitFrame(flat, attacco.effects.hits![0]!, fps)).not.toBe(hitFrame(item(plan), attacco.effects.hits![0]!, fps));
  });

  test("aggiungere alla testina: colpo nuovo, o la parte mancante su un colpo già lì", () => {
    const { plan: p1, ref } = addHit(plan, "attacco", 10, "flash");
    expect(ref.index).toBe(1);
    expect(item(p1).effects.hits![1]).toEqual({ src: srcAtLocalFrame(item(plan), 10, fps), flash: 0.25 });
    const { plan: p2, ref: r2 } = addHit(p1, "attacco", 10, "zoom");
    expect(r2.index).toBe(1);
    expect(item(p2).effects.hits).toHaveLength(2);
    expect(item(p2).effects.hits![1]!.punch).toEqual({ scale: 1.15, duration: 0.3 });
    const { plan: p3 } = addHit(plan, "attacco", 5, "both");
    expect(itemHits(item(p3), fps).find((h) => h.frame === 5)).toMatchObject({ flash: 0.25, punch: { scale: 1.15 } });
  });

  test("togliere: il colpo, il flash in testa, un effetto di bordo", () => {
    const p1 = removeEffect(plan, { itemId: "attacco", kind: "hit", index: 0 });
    expect(item(p1).effects.hits).toBeUndefined();
    expect(item(p1).effects.pushIn).toBeDefined();
    const p2 = removeEffect(plan, { itemId: "volo", kind: "head" });
    expect(item(p2, "volo").effects).toEqual({ fadeIn: 0.5 });
    const p3 = removeEffect(plan, { itemId: "attacco", kind: "pushIn" });
    expect(item(p3).effects.pushIn).toBeUndefined();
    expect(findEffect(p3, { itemId: "attacco", kind: "pushIn" })).toBeNull();
  });

  test("il flash in testa spostato via dal primo fotogramma diventa un colpo", () => {
    const { plan: p1, ref } = moveEffect(plan, { itemId: "volo", kind: "head" }, 12);
    const volo = item(p1, "volo");
    expect(ref).toEqual({ itemId: "volo", kind: "hit", index: 0 });
    expect(volo.effects.flashIn).toBeUndefined();
    expect(itemHits(volo, fps)).toEqual([{ frame: 12, flash: 0.2 }]);
    expect(() => moveEffect(plan, { itemId: "attacco", kind: "pushIn" }, 3)).toThrow();
  });

  test("durata e intensità: flash, zoom, e mai un colpo vuoto", () => {
    const ref = { itemId: "attacco", kind: "hit" as const, index: 0 };
    const p1 = setPoint(plan, ref, { flash: 0.5 });
    expect(item(p1).effects.hits![0]!.flash).toBe(0.5);
    const p2 = setPoint(p1, ref, { punch: { scale: 1.3, duration: 0.4 } });
    expect(item(p2).effects.hits![0]!.punch).toEqual({ scale: 1.3, duration: 0.4 });
    const p3 = setPoint(p2, ref, { flash: null });
    expect(item(p3).effects.hits![0]).toEqual({ src: 9.42, punch: { scale: 1.3, duration: 0.4 } });
    expect(() => setPoint(p3, ref, { punch: null })).toThrow();
    const p4 = setEdge(plan, "attacco", "fadeOut", 0.75);
    expect(item(p4).effects.fadeOut).toBe(0.75);
    expect(() => setPoint(plan, ref, { flash: 20 })).toThrow(); // validation: 0..10 s
  });
});

describe("aggancio di un colpo trascinato", () => {
  const it = item(plan);
  const s0 = itemStartFrame(it, fps);

  test("vicino al drop cade sul fotogramma del drop, e lo dice", () => {
    const r = snapEffectFrame(plan, it, DROP + 0.02, { on: true, tolerance: 0.1 }); // the beat at 10.5 s is farther
    expect(r.frame + s0).toBe(250);
    expect(r.snapped?.what).toBe("drop");
  });

  test("il drop vince sul beat a pari distanza; testina e beat agganciano", () => {
    const tie = { ...plan, beats: { bpm: 60, firstBeat: DROP } };
    expect(snapEffectFrame(tie, it, DROP, { on: true, tolerance: 0.1 }).snapped?.what).toBe("drop");
    expect(snapEffectFrame(plan, it, 9.03, { on: true, tolerance: 0.1 }).snapped).toEqual({ t: 9, what: "beat" });
    expect(snapEffectFrame(plan, it, 8.71, { on: true, tolerance: 0.1, playhead: 8.75 }).snapped?.what).toBe("testina");
  });

  test("fuori tolleranza o aggancio spento: fotogramma intero più vicino; sempre dentro il pezzo", () => {
    const r = snapEffectFrame(plan, it, DROP + 0.05, { on: false, tolerance: 0.1 });
    expect(r).toEqual({ frame: Math.round((DROP + 0.05) * fps) - s0, snapped: null });
    expect(snapEffectFrame(plan, it, 0, { on: true, tolerance: 0.1 }).frame).toBe(0);
    expect(snapEffectFrame(plan, it, 999, { on: true, tolerance: 0.1 }).frame).toBe(itemFrames(it, fps) - 1);
  });

  test("trascinato e lasciato sul drop: render e anteprima lo mettono al fotogramma 250", () => {
    const k = snapEffectFrame(plan, it, DROP + 0.03, { on: true, tolerance: 0.1 }).frame;
    const moved = item(moveEffect(plan, { itemId: "attacco", kind: "hit", index: 0 }, k).plan);
    expect(itemStartFrame(moved, fps) + itemHits(moved, fps)[0]!.frame).toBe(250);
  });
});
