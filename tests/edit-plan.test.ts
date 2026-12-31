import { describe, expect, test } from "bun:test";
import {
  EditError, beatTimes, canPlace, closeGap, findItem, itemFrames, itemStartFrame, liftItem, move,
  parsePlan, planFrames, rippleDelete, setSpeed, slip, slipItem, snapTargets, snapTime, sourceAtFrame, splitAt,
  timelineFrameToSource, timelineToSource, trimEnd, trimStart, updateItem, validatePlan,
  type EditPlan,
} from "../shared/editPlan.ts";

/**
 * Acceptance 1 of the montage editor: what `edit.json` accepts and refuses, and the pure
 * edit operations. The fixture is the dragon's first cut (the plan migrated from the
 * prototype), so the numbers below are the ones the render must reproduce: 96 + 77 + 77 +
 * 134 frames, the drop on frame 250.
 */
const DRAGO = {
  version: 1,
  fps: 24,
  width: 1080,
  height: 1920,
  tracks: [
    {
      id: "v1",
      kind: "video",
      items: [
        { id: "volo", source: 2, in: 0, out: 2, start: 0, speed: 0.5, effects: { pushIn: { from: 1, to: 1.06 } } },
        { id: "carezza", source: 1, in: 4.6, out: 6.2, start: 4, speed: 0.5, effects: {} },
        { id: "arrivo", source: 2, in: 12, out: 13.6, start: 7.208333, speed: 0.5, effects: {} },
        { id: "attacco", source: 1, in: 10.45, out: 16.03, start: 10.416667, speed: 1, effects: { flashIn: 0.25, punchIn: { scale: 1.15, duration: 0.3 } } },
      ],
    },
    { id: "a1", kind: "audio", items: [] },
  ],
  music: { source: "audio/song.wav", offset: 156, gain: 1, fadeIn: 0.15, fadeOut: 0.4 },
  markers: [{ t: 10.417, label: "drop", kind: "drop" }],
  beats: { bpm: 150, firstBeat: 0.02 },
};

const plan = (): EditPlan => parsePlan(structuredClone(DRAGO));
const frames = (p: EditPlan, id: string) => itemFrames(findItem(p, id)!, p.fps);
const startF = (p: EditPlan, id: string) => itemStartFrame(findItem(p, id)!, p.fps);
/** End of the video track: the music is a clip of its own now and keeps its length when the video ripples. */
const videoEnd = (p: EditPlan) => Math.max(0, ...p.tracks.find((t) => t.kind === "video")!.items.map((i) => itemStartFrame(i, p.fps) + itemFrames(i, p.fps)));
const errorsOf = (raw: unknown, ctx = {}) => {
  const r = validatePlan(raw, ctx);
  return r.ok ? [] : r.errors;
};
const mutate = (fn: (d: any) => void) => {
  const d = structuredClone(DRAGO) as any;
  fn(d);
  return d;
};

describe("edit.json: validation", () => {
  test("the dragon plan is valid and lands on whole frames", () => {
    const p = plan();
    expect(["volo", "carezza", "arrivo", "attacco"].map((id) => frames(p, id))).toEqual([96, 77, 77, 134]);
    expect(startF(p, "attacco")).toBe(250);
    expect(planFrames(p)).toBe(384);
    expect(planFrames(p) / p.fps).toBe(16);
  });

  test("overlapping pieces on the same track are refused, naming both", () => {
    const errs = errorsOf(mutate((d) => (d.tracks[0].items[1].start = 3.5)));
    expect(errs.join()).toContain('"volo" e "carezza" si sovrappongono (12 fotogrammi)');
  });

  test("pieces that touch exactly are fine", () => {
    expect(errorsOf(mutate((d) => (d.tracks[0].items[1].start = 96 / 24)))).toEqual([]);
  });

  test("in must come before out", () => {
    expect(errorsOf(mutate((d) => (d.tracks[0].items[0].in = 2))).join()).toContain("l'ingresso (2) deve venire prima dell'uscita (2)");
  });

  test("speed is 0.1..10", () => {
    expect(errorsOf(mutate((d) => (d.tracks[0].items[0].speed = 0.05))).join()).toContain("velocita' va da 0.1 a 10");
    expect(errorsOf(mutate((d) => (d.tracks[0].items[0].speed = 10.5))).join()).toContain("velocita' va da 0.1 a 10");
    expect(errorsOf(mutate((d) => (d.tracks[0].items[3].speed = 10)))).toEqual([]);
    expect(errorsOf(mutate((d) => (d.tracks[0].items[3].speed = 0.1)))).toEqual([]); // last piece: room to grow
  });

  test("every error is reported at once, readable", () => {
    const errs = errorsOf(mutate((d) => {
      d.fps = 0;
      d.tracks[0].items[0].speed = 11;
      d.tracks[0].items[1].effects = { sparkle: 1 };
      d.markers.push({ t: -1, label: "x", kind: "boom" });
    }));
    expect(errs.length).toBeGreaterThanOrEqual(4);
    expect(errs.join()).toContain('effetto sconosciuto "sparkle"');
  });

  test("a source path must stay inside the project", () => {
    expect(errorsOf(mutate((d) => (d.music.source = "/etc/passwd"))).join()).toContain("dentro il progetto");
    expect(errorsOf(mutate((d) => (d.music.source = "../altro/song.wav"))).join()).toContain("dentro il progetto");
  });

  test("with the real sources: a missing clip and an out past the end are refused", () => {
    const durations = (ref: unknown) => (ref === 1 ? 16.17 : ref === 2 ? 17.04 : ref === "audio/song.wav" ? 200 : undefined);
    expect(errorsOf(DRAGO, { sourceDuration: durations })).toEqual([]);
    expect(errorsOf(mutate((d) => (d.tracks[0].items[3].out = 17)), { sourceDuration: durations }).join()).toContain("supera la durata della sorgente");
    expect(errorsOf(mutate((d) => (d.tracks[0].items[0].source = 9)), { sourceDuration: durations }).join()).toContain("non esiste nel progetto");
  });

  test("starts are snapped to the frame grid", () => {
    const p = parsePlan(mutate((d) => (d.tracks[0].items[3].start = 10.42)));
    expect(findItem(p, "attacco")!.start).toBe(250 / 24);
  });

  test("parsePlan throws an EditError with every message", () => {
    expect(() => parsePlan({ version: 2 })).toThrow(EditError);
  });
});

describe("timeline -> source", () => {
  test("speed maps timeline seconds to source seconds", () => {
    const p = plan();
    const carezza = findItem(p, "carezza")!;
    // The piece lasts round(1.6 / 0.5 * 24) = 77 frames and plays its window exactly: in at
    // frame 0, out at frame 77. So 24 frames in = 24/77 of the 1.6 s window, not 0.5 s flat.
    expect(timelineToSource(carezza, 5, 24)).toBeCloseTo(4.6 + (1.6 * 24) / 77, 9);
    expect(sourceAtFrame(carezza, 77, 24)).toBeCloseTo(6.2, 12);
    const attacco = findItem(p, "attacco")!;
    // 5.58 s at 1x = 133.92 frames, rounded to 134: effective speed 5.58 * 24 / 134.
    expect(timelineToSource(attacco, 250 / 24 + 1, 24)).toBeCloseTo(10.45 + (5.58 * 24) / 134, 9);
    expect(timelineToSource(attacco, 10, 24)).toBeNull();
    expect(timelineToSource(attacco, 16, 24)).toBeNull();
  });

  test("frame-exact: frame 256 of the dragon is attacco's 7th frame", () => {
    const attacco = findItem(plan(), "attacco")!;
    expect(timelineFrameToSource(attacco, 256, 24)).toBeCloseTo(10.45 + (5.58 * 6) / 134, 9);
    expect(timelineFrameToSource(attacco, 249, 24)).toBeNull();
  });
});

describe("pure operations", () => {
  test("split at the playhead: two pieces, same total, source continues, input untouched", () => {
    const p = plan();
    const before = structuredClone(p);
    const q = splitAt(p, "carezza", 5);
    expect(p).toEqual(before);
    const left = findItem(q, "carezza")!;
    const right = findItem(q, "carezza-2")!;
    // The cut is where the playhead shows: frame 24 of 77 on the 1.6 s window.
    const cut = 4.6 + (1.6 * 24) / 77;
    expect(left.out).toBeCloseTo(cut, 6);
    expect(right.in).toBe(left.out);
    expect(frames(q, "carezza") + frames(q, "carezza-2")).toBe(77);
    expect(startF(q, "carezza-2")).toBe(120);
    expect(planFrames(q)).toBe(384);
    expect(q.tracks[0]!.items.map((i) => i.id)).toEqual(["volo", "carezza", "carezza-2", "arrivo", "attacco"]);
  });

  test("split keeps head effects on the head and shares the push", () => {
    const q = splitAt(plan(), "volo", 2);
    expect(findItem(q, "volo")!.effects.pushIn).toEqual({ from: 1, to: 1.03 });
    expect(findItem(q, "volo-2")!.effects.pushIn).toEqual({ from: 1.03, to: 1.06 });
    const r = splitAt(plan(), "attacco", 12);
    expect(findItem(r, "attacco")!.effects.flashIn).toBe(0.25);
    expect(findItem(r, "attacco-2")!.effects).toEqual({});
  });

  test("split on an edge is refused", () => {
    expect(() => splitAt(plan(), "carezza", 4)).toThrow(EditError);
    expect(() => splitAt(plan(), "carezza", 173 / 24)).toThrow(EditError);
  });

  test("trim end: plain leaves a gap, ripple closes up what follows", () => {
    const plain = trimEnd(plan(), "carezza", 6);
    expect(frames(plain, "carezza")).toBe(48);
    expect(startF(plain, "arrivo")).toBe(173);
    const ripple = trimEnd(plan(), "carezza", 6, { ripple: true });
    expect(startF(ripple, "arrivo")).toBe(144);
    expect(startF(ripple, "attacco")).toBe(221);
    expect(videoEnd(ripple)).toBe(384 - 29);
    // The music clip (the old `music`, to the old end) does not ripple with the video.
    expect(planFrames(ripple)).toBe(384);
  });

  test("trim end cannot run into the next piece or past the source", () => {
    expect(frames(trimEnd(plan(), "carezza", 9), "carezza")).toBe(77);
    const r = trimEnd(plan(), "attacco", 20, { sourceDuration: 16.17 });
    expect(findItem(r, "attacco")!.out).toBeLessThanOrEqual(16.17);
    expect(frames(r, "attacco")).toBe(137);
  });

  test("trim start: plain moves the head, ripple keeps the place and pulls the rest", () => {
    const plain = trimStart(plan(), "carezza", 5);
    expect(startF(plain, "carezza")).toBe(120);
    expect(findItem(plain, "carezza")!.in).toBeCloseTo(5.1, 9);
    expect(startF(plain, "arrivo")).toBe(173);
    const ripple = trimStart(plan(), "carezza", 5, { ripple: true });
    expect(startF(ripple, "carezza")).toBe(96);
    expect(findItem(ripple, "carezza")!.in).toBeCloseTo(5.1, 9);
    expect(startF(ripple, "arrivo")).toBe(149);
  });

  test("trim start cannot go before the previous piece nor before the source", () => {
    const p = plan();
    expect(trimStart(p, "carezza", 3)).toBe(p);
    const lifted = liftItem(p, "volo");
    const q = trimStart(lifted, "carezza", 0);
    expect(startF(q, "carezza")).toBe(0);
    expect(findItem(q, "carezza")!.in).toBeCloseTo(2.6, 9);
    // Ripple can reach further back than the timeline's 0, but never before the source's 0.
    const r = trimStart(lifted, "carezza", -20, { ripple: true });
    expect(startF(r, "carezza")).toBe(96);
    expect(findItem(r, "carezza")!.in).toBeGreaterThanOrEqual(0);
    expect(findItem(r, "carezza")!.in).toBeLessThan(1 / 24);
    expect(frames(r, "carezza")).toBe(77 + 220);
  });

  test("ripple delete closes the hole", () => {
    const q = rippleDelete(plan(), "carezza");
    expect(startF(q, "arrivo")).toBe(96);
    expect(startF(q, "attacco")).toBe(173);
    expect(videoEnd(q)).toBe(307);
  });

  test("close gap: a lifted piece leaves a hole that Delete closes", () => {
    const lifted = liftItem(plan(), "carezza");
    expect(startF(lifted, "arrivo")).toBe(173);
    const q = closeGap(lifted, "v1", 5);
    expect(startF(q, "arrivo")).toBe(96);
    expect(() => closeGap(plan(), "v1", 5)).toThrow(EditError);
  });

  test("slip moves the source window inside the source, length unchanged", () => {
    const a = findItem(plan(), "attacco")!;
    const fwd = slip(a, 1, 16.17);
    expect(fwd.in).toBeCloseTo(16.17 - 5.58, 6);
    expect(fwd.out).toBeCloseTo(16.17, 6);
    const back = slip(a, -20, 16.17);
    expect(back.in).toBe(0);
    expect(back.out).toBeCloseTo(5.58, 6);
    expect(slip(a, 0, 16.17)).toBe(a);
    const q = slipItem(plan(), "carezza", 0.5, 16.17);
    expect(frames(q, "carezza")).toBe(77);
    expect(startF(q, "carezza")).toBe(96);
  });

  test("move refuses overlaps and accepts free space", () => {
    expect(() => move(plan(), "attacco", 9)).toThrow(/sovrapporrebbe/);
    const lifted = liftItem(plan(), "carezza");
    expect(canPlace(lifted, "v1", 96, 134, "attacco")).toBe(false);
    expect(canPlace(lifted, "v1", 96, 77, "arrivo")).toBe(true);
    const q = move(lifted, "arrivo", 4);
    expect(q.tracks[0]!.items.map((i) => i.id)).toEqual(["volo", "arrivo", "attacco"]);
    expect(startF(q, "arrivo")).toBe(96);
    expect(() => move(plan(), "volo", 0, "a1")).toThrow(EditError);
  });

  test("speed change ripples the track", () => {
    const q = setSpeed(plan(), "carezza", 1);
    expect(frames(q, "carezza")).toBe(38);
    expect(startF(q, "arrivo")).toBe(134);
    expect(frames(setSpeed(plan(), "carezza", 10), "carezza")).toBe(Math.round((1.6 / 10) * 24));
    expect(() => setSpeed(plan(), "carezza", 10.5)).toThrow(EditError);
    expect(() => updateItem(plan(), "carezza", { speed: 0 })).toThrow(EditError);
  });

  test("snap: to the nearest target inside the tolerance, else unchanged", () => {
    expect(snapTime(10.4, [10.417, 11], 0.05)).toBe(10.417);
    expect(snapTime(10.4, [10.417], 0.01)).toBe(10.4);
    expect(snapTime(5, [4.9, 5.08], 0.1)).toBe(5.08);
    const targets = snapTargets(plan());
    expect(targets).toContain(10.417); // marker
    expect(targets).toContain(250 / 24); // edge
    expect(targets).toContain(10.42); // beat: 0.02 + 26 * 0.4
  });

  test("beat grid", () => {
    const b = beatTimes({ bpm: 150, firstBeat: 0.02 }, 16);
    expect(b[0]).toBe(0.02);
    expect(b[1]).toBe(0.42);
    expect(b.length).toBe(40);
  });
});
