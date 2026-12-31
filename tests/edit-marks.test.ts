/**
 * Marks and anchors (shared/editMarks.ts): a clip mark follows its source second when the
 * curve changes; an anchor puts a source second exactly on a music frame, alone or with
 * others; outside the stretches between anchors the clip plays at 1x exactly and the piece
 * takes the frames that needs (Attilio, 19/12); the time map stays monotone and smooth;
 * impossible anchors say why.
 */
import { describe, expect, test } from "bun:test";
import {
  EXIT_RAMP_S, SHORT_RAMP_FRAMES, addClipMark, addMusicMark, listMarks, moveClipMark, moveMusicMark, neighbourMark, removeMark, resolveItem, retimeReport,
  setAnchor, setRetimeEnd, updateMark,
} from "../shared/editMarks";
import {
  findItem, frameAtSource, itemFrames, setSpeedCurve, sourceAtFrame, speedAtFrame, splitAt, validatePlan,
  type EditItem, type EditPlan,
} from "../shared/editPlan";

const fps = 24;
const DROP_F = 250;
const SRC_DUR = 17.042;
/** Last whole frame of the clip: where a 1x tail stops when the clip runs out. */
const CLIP_END = 409 / fps;
const ATTACK = 9.42;
const dur = () => SRC_DUR;

/** The drago as it is in its edit.json (rev 82): one piece, 390 frames, a hand-made curve. */
const drago: EditItem = {
  id: "drago", label: "volo → attacco → combattimento", source: 7, in: 0, out: 17.041996, start: 0, speed: 1.048738,
  speedCurve: [{ t: 0, speed: 0.345 }, { t: 0.370131, speed: 0.5 }, { t: 0.519934, speed: 1.4456 }, { t: 0.555487, speed: 1.8734 },
    { t: 0.622883, speed: 3.0718 }, { t: 0.670615, speed: 2 }, { t: 1, speed: 1 }],
  effects: { pushIn: { from: 1, to: 1.06 } },
};
const raw = {
  version: 1, revision: 82, fps, width: 1080, height: 1920, music: null,
  beats: { bpm: 150, firstBeat: 0.02 },
  markers: [{ t: 10.417, label: "drop", kind: "drop" }],
  tracks: [{ id: "v1", kind: "video", items: [drago] }, { id: "a1", kind: "audio", items: [] }],
};
const v = validatePlan(raw);
if (!v.ok) throw new Error(v.errors.join("; "));
const plan = v.plan;
const piece = (p: EditPlan) => findItem(p, "drago")!;
const opts = { sourceDuration: dur };

/** Clip mark at the source second `src` (placed at the frame that shows it now). */
function clipMarkAt(p: EditPlan, src: number, label: string) {
  const it = piece(p);
  const t = Math.round(frameAtSource(it, src, fps)) / fps;
  const r = addClipMark(p, t, { label });
  // Pin it to the exact second (the frame grid rounds it): what Attilio does by dragging.
  const id = (r.ref as { id: string }).id;
  const next = { ...r.plan, tracks: r.plan.tracks.map((tr) => ({ ...tr, items: tr.items.map((i) => (i.id === "drago" ? { ...i, marks: i.marks!.map((m) => (m.id === id ? { ...m, src } : m)) } : i)) })) };
  return { plan: next, id };
}

describe("mark", () => {
  test("i piani vecchi: il drop prende un id, e il piano salvato lo tiene", () => {
    expect(plan.markers[0]!.id).toBe("m1");
    const again = validatePlan(JSON.parse(JSON.stringify(plan)));
    expect(again.ok && again.plan.markers[0]!.id).toBe("m1");
  });

  test("M sulla testina: mark della musica sul fotogramma, con nome e colore modificabili", () => {
    const r = addMusicMark(plan, 5.01);
    expect(r.plan.markers.map((m) => m.label)).toEqual(["mark 1", "drop"]);
    expect(r.plan.markers[0]!.t).toBe(120 / fps);
    const named = updateMark(r.plan, r.ref, { label: "arrivano", color: "green" });
    expect(named.markers[0]).toMatchObject({ label: "arrivano", color: "green" });
    expect(() => addMusicMark(r.plan, 5)).toThrow("c'e' gia'");
    expect(validatePlan(named).ok).toBe(true);
  });

  test("il mark di clip segue la sorgente quando cambia la curva", () => {
    const { plan: p, id } = clipMarkAt(plan, ATTACK, "attacco");
    const before = listMarks(p).find((m) => m.ref.kind === "clip")!;
    expect(before.frame).toBe(Math.round(frameAtSource(piece(p), ATTACK, fps)));
    const flat = setSpeedCurve(p, "drago", [{ t: 0, speed: 1 }, { t: 1, speed: 1 }]);
    const after = listMarks(flat).find((m) => m.ref.kind === "clip")!;
    expect(piece(flat).marks!.find((m) => m.id === id)!.src).toBe(ATTACK);
    expect(after.frame).toBe(Math.round(frameAtSource(piece(flat), ATTACK, fps)));
    expect(after.frame).not.toBe(before.frame);
  });

  test("mark precedente e successivo, da tutti e due i tipi", () => {
    const { plan: p } = clipMarkAt(plan, ATTACK, "attacco");
    const f = listMarks(p).find((m) => m.ref.kind === "clip")!.frame!;
    expect(neighbourMark(p, 0, 1)).toBe(Math.min(f, DROP_F) / fps);
    expect(neighbourMark(p, 16, -1)).toBe(Math.max(f, DROP_F) / fps);
    expect(neighbourMark(p, 0, -1)).toBeNull();
  });

  test("tagliando il pezzo i mark di clip restano dalla parte del loro secondo", () => {
    const { plan: p } = clipMarkAt(plan, ATTACK, "attacco");
    const cut = splitAt(p, "drago", 2);
    expect(findItem(cut, "drago")!.marks).toBeUndefined();
    expect(cut.tracks[0]!.items[1]!.marks!.map((m) => m.label)).toEqual(["attacco"]);
  });
});

describe("aggancio", () => {
  const anchored = () => {
    const { plan: p, id } = clipMarkAt(plan, ATTACK, "attacco");
    const a = setAnchor(p, "drago", id, "m1", opts);
    return setRetimeEnd(a, "drago", "tail", true, opts);
  };

  test("un aggancio: 9,42 s della clip cade esattamente sul fotogramma del drop; dopo, 1x fino alla fine della clip", () => {
    // Computed last stretch: `out` stays, 1x after the drop, the piece takes the frames that needs.
    const { plan: q, id } = clipMarkAt(plan, ATTACK, "attacco");
    const pinned = piece(setAnchor(q, "drago", id, "m1", opts));
    const n = itemFrames(pinned, fps);
    // `out` stays, or stops less than a frame before it when the return cannot pay the
    // fraction a whole number of frames leaves: never another speed.
    expect(pinned.out).toBeLessThanOrEqual(drago.out);
    expect(pinned.out).toBeGreaterThan(drago.out - 1 / fps);
    expect(Math.abs(frameAtSource(pinned, ATTACK, fps) - DROP_F)).toBeLessThan(0.01);
    for (let k = Math.ceil(DROP_F + EXIT_RAMP_S * fps); k < n; k++) expect(Math.abs(speedAtFrame(pinned, k, fps) - 1), `fotogramma ${k}`).toBeLessThan(0.002);
    expect(Math.abs(n - (DROP_F + (drago.out - ATTACK) * fps))).toBeLessThan(2);
    const p = anchored();
    const it = piece(p);
    expect(itemFrames(it, fps)).toBe(n);
    expect(Math.abs(frameAtSource(it, ATTACK, fps) - DROP_F)).toBeLessThan(0.05);
    expect(Math.abs(sourceAtFrame(it, DROP_F, fps) - ATTACK)).toBeLessThan(0.05 / fps);
    expect(validatePlan(p, { sourceDuration: dur }).ok).toBe(true);
    // The mark now sits on the drop, and says it is pinned.
    const m = listMarks(p).find((x) => x.ref.kind === "clip")!;
    expect(m.frame).toBe(DROP_F);
    expect(Math.abs(m.anchor!.off)).toBeLessThan(0.05);
  });

  test("dopo l'aggancio, a velocita' naturale: 1x davvero (±1%) e la clip finisce dove deve", () => {
    const it = piece(anchored());
    // On the drago the speed change at the drop is small (about 0,9x to 1x): nothing to declare.
    for (const q of retimeReport(anchored(), it).ramps) expect(q.jolt).toBe(false);
    // The ramp to 1x starts on the drop and is over 8 frames later; then 1x exactly, and the
    // natural tail keeps the length: `out` is where 1x gets to.
    const n = itemFrames(it, fps);
    const from = Math.ceil(DROP_F + EXIT_RAMP_S * fps);
    for (let k = from; k < n; k++) expect(Math.abs(speedAtFrame(it, k, fps) - 1)).toBeLessThan(0.002);
    expect(it.out).toBeCloseTo(sourceAtFrame(it, from, fps) + (n - from) / fps, 4);
    expect(it.out).toBeLessThanOrEqual(CLIP_END + 1e-6);
  });

  test("due agganci: draghi visibili su «arrivano», attacco sul drop, poi 1x", () => {
    let p = anchored();
    const m = addMusicMark(p, 120 / fps, { label: "arrivano" });
    p = m.plan;
    const d = clipMarkAt(p, 4.1, "draghi visibili");
    p = setAnchor(d.plan, "drago", d.id, (m.ref as { id: string }).id, opts);
    const it = piece(p);
    // The natural tail keeps the length, unless the clip runs out first: the snap after the new
    // rise into the drop plays a few frames more than the old exit, so the piece ends earlier.
    const n = itemFrames(it, fps);
    expect(n).toBeLessThanOrEqual(itemFrames(piece(anchored()), fps));
    expect(it.out).toBeLessThanOrEqual(CLIP_END + 1e-6);
    expect(Math.abs(frameAtSource(it, 4.1, fps) - 120)).toBeLessThan(0.05);
    expect(Math.abs(frameAtSource(it, ATTACK, fps) - DROP_F)).toBeLessThan(0.05);
    expect(it.in).toBe(0);
    for (let k = Math.ceil(DROP_F + EXIT_RAMP_S * fps); k < n; k++) expect(Math.abs(speedAtFrame(it, k, fps) - 1)).toBeLessThan(0.002);
    // Slow before the dragons, faster from the dragons to the attack.
    expect(4.1 / (120 / fps)).toBeLessThan((ATTACK - 4.1) / (130 / fps));
  });

  test("la mappa resta monotona e liscia: niente salti di velocita' agli agganci", () => {
    let p = anchored();
    const m = addMusicMark(p, 120 / fps, { label: "arrivano" });
    const d = clipMarkAt(m.plan, 4.1, "draghi visibili");
    p = setAnchor(d.plan, "drago", d.id, (m.ref as { id: string }).id, opts);
    const it = piece(p);
    let prev = sourceAtFrame(it, 0, fps);
    let worst = 0;
    for (let x = 0.25; x <= 390; x += 0.25) {
      const s = sourceAtFrame(it, x, fps);
      expect(s).toBeGreaterThan(prev);
      prev = s;
      const a = speedAtFrame(it, x - 0.25, fps);
      const b = speedAtFrame(it, x, fps);
      worst = Math.max(worst, Math.abs(Math.log(b / a)));
    }
    // A quarter of a frame never changes the speed by more than 3%: a ramp, not a step.
    expect(worst).toBeLessThan(0.03);
  });

  test("spostare il mark della musica agganciato porta con se' l'azione; ⌘Z e' il piano di prima", () => {
    const p = anchored();
    const moved = moveMusicMark(p, "m1", 240 / fps, opts);
    expect(Math.abs(frameAtSource(piece(moved), ATTACK, fps) - 240)).toBeLessThan(0.05);
    expect(Math.abs(frameAtSource(piece(p), ATTACK, fps) - DROP_F)).toBeLessThan(0.05); // immutable
  });

  test("spostare il mark di clip agganciato: il nuovo secondo cade sul drop", () => {
    const p = anchored();
    const id = piece(p).marks![0]!.id;
    const next = moveClipMark(p, "drago", id, 200, opts);
    const src = piece(next).marks![0]!.src;
    expect(src).not.toBe(ATTACK);
    expect(Math.abs(frameAtSource(piece(next), src, fps) - DROP_F)).toBeLessThan(0.05);
  });

  test("togliere il mark della musica scioglie l'aggancio, la curva resta", () => {
    const p = anchored();
    const off = removeMark(p, { kind: "music", id: "m1" });
    expect(piece(off).retime?.anchors ?? []).toEqual([]);
    expect(piece(off).speedCurve).toEqual(piece(p).speedCurve);
    expect(validatePlan(off).ok).toBe(true);
  });

  test("impossibile: ordine invertito, mark fuori dal pezzo; la sorgente che non basta accorcia il pezzo, non la velocita'", () => {
    let p = anchored();
    const early = addMusicMark(p, 300 / fps, { label: "dopo il drop" });
    const d = clipMarkAt(early.plan, 4.1, "draghi visibili");
    expect(() => setAnchor(d.plan, "drago", d.id, (early.ref as { id: string }).id, opts)).toThrow("ordine invertito");
    // 1x after an attack at 16 s: the clip ends a second later, so the piece ends there too.
    const late = clipMarkAt(plan, 16, "fine");
    const a = setAnchor(late.plan, "drago", late.id, "m1", opts);
    const short = piece(setRetimeEnd(a, "drago", "tail", true, opts));
    const ns = itemFrames(short, fps);
    expect(short.out).toBeLessThanOrEqual(CLIP_END);
    expect(short.out).toBeGreaterThan(CLIP_END - 1 / fps);
    expect(ns).toBeLessThan(DROP_F + 30);
    for (let k = Math.ceil(DROP_F + EXIT_RAMP_S * fps); k < ns; k++) expect(speedAtFrame(short, k, fps)).toBeGreaterThanOrEqual(1 - 0.002);
    expect(Math.abs(speedAtFrame(short, ns - 1, fps) - 1)).toBeLessThan(0.01);
    expect(Math.abs(frameAtSource(short, 16, fps) - DROP_F)).toBeLessThan(0.01);
    // Not even a second of clip after the mark: too little to go back to 1x, and it says why.
    const edge = clipMarkAt(plan, 16.95, "ultimo istante");
    expect(() => setAnchor(edge.plan, "drago", edge.id, "m1", opts)).toThrow("troppo pochi per tornare a 1x");
    const out = addMusicMark(plan, 20, { label: "fuori" });
    const c = clipMarkAt(out.plan, ATTACK, "attacco");
    expect(() => setAnchor(c.plan, "drago", c.id, (out.ref as { id: string }).id, opts)).toThrow("fuori da");
    p = resolveItem(p, "drago", opts);
    expect(Math.abs(frameAtSource(piece(p), ATTACK, fps) - DROP_F)).toBeLessThan(0.05);
  });

  test("primo tratto vicino a 0,1x prima di un 1x: lento fino al drop, la salita dopo, aggancio esatto", () => {
    // The e2e's case: a mark 26 frames into a 6 s piece, dropped 80 frames later, then 1x after.
    const r0 = validatePlan({
      ...raw, markers: [{ t: DROP_F / fps, label: "drop", kind: "drop" }],
      tracks: [{ id: "v1", kind: "video", items: [
        { id: "volo", source: 7, in: 0, out: 6, start: 0, speed: 1 },
        { id: "attacco", source: 7, in: 6, out: 12, start: 6, speed: 1, speedCurve: [{ t: 0, speed: 0.5 }, { t: 0.6, speed: 0.5 }, { t: 1, speed: 2 }] },
      ] }, { id: "a1", kind: "audio", items: [] }],
    });
    if (!r0.ok) throw new Error(r0.errors.join("; "));
    const att = (p: EditPlan) => findItem(p, "attacco")!;
    const m = addClipMark(r0.plan, 170 / fps, { itemId: "attacco" });
    const id = (m.ref as { id: string }).id;
    const src = att(m.plan).marks![0]!.src;
    const a = setAnchor(m.plan, "attacco", id, "m1", opts);
    // Computed last stretch: `out` stays, 1x after the drop, the length is what that takes.
    expect(att(a).out).toBeLessThanOrEqual(12);
    expect(att(a).out).toBeGreaterThan(12 - 1 / fps);
    const n = itemFrames(att(a), fps);
    const b = setRetimeEnd(a, "attacco", "tail", true, opts);
    const it = att(b);
    const local = DROP_F - 144;
    expect(itemFrames(it, fps)).toBe(n);
    expect(Math.abs(frameAtSource(it, src, fps) - local)).toBeLessThan(0.01);
    // Flat near 0,1x right up to the drop: no rise before it.
    const slow = speedAtFrame(it, local, fps);
    expect(slow).toBeLessThan(0.2);
    for (let x = 0; x <= local; x += 0.25) expect(Math.abs(speedAtFrame(it, x, fps) - slow)).toBeLessThan(1e-6);
    // After the 8-frame ramp: 1x exactly (the natural tail moves `out`, not the speed).
    const flat = speedAtFrame(it, n - 1, fps);
    for (let k = Math.ceil(local + EXIT_RAMP_S * fps); k < n; k++) expect(Math.abs(speedAtFrame(it, k, fps) - 1)).toBeLessThan(0.002);
    // The panel reads the ramp from the drop, and shows the real speed of the last stretch.
    const report = retimeReport(b, it);
    const ramp = report.ramps.find((q) => q.frame === DROP_F)!;
    expect(ramp.from).toBeCloseTo(slow, 3);
    expect(ramp.to).toBeCloseTo(flat, 3);
    expect(ramp.frames).toBeGreaterThanOrEqual(SHORT_RAMP_FRAMES);
    expect(report.stretches[report.stretches.length - 1]!.speed).toBeCloseTo(flat, 4);
  });

  test("un aggancio a un mark che non c'e' non passa la validazione", () => {
    const p = anchored();
    const broken = { ...p, markers: [] };
    const r = validatePlan(broken);
    expect(r.ok).toBe(false);
  });
});

/**
 * Never brake before a hit (Attilio, 18/12): inside a computed stretch the speed only rises or
 * holds up to its closing mark; the change of speed into a natural stretch starts ON the mark
 * and lives after it. On the drago as it is in revision 186: 354 frames, «draghi» at 6,58 s and
 * «attacco» at 9,67 s of the clip, music marks on frames 119, 158 and the drop on 177.
 */
describe("niente frenata prima del colpo", () => {
  const SRC_END = 17.041667;
  const DRAGHI = 6.58333334;
  const ATTACCO = 9.666666666666666;
  const rev = validatePlan({
    version: 1, revision: 186, fps, width: 1080, height: 1920,
    markers: [
      { id: "m4", t: 119 / fps, label: "mark 3", kind: "note" },
      { id: "m2", t: 158 / fps, label: "all I do is", kind: "note" },
      { id: "m3", t: 177 / fps, label: "drop", kind: "drop" },
      { id: "m9", t: 250 / fps, label: "piu' tardi", kind: "note" },
      { id: "m10", t: 344 / fps, label: "quasi alla fine", kind: "note" },
    ],
    tracks: [{ id: "v1", kind: "video", items: [{
      id: "drago", source: 7, in: 1.625, out: SRC_END, start: 0, speed: 1.045196,
      marks: [{ id: "c1", src: DRAGHI, label: "draghi" }, { id: "c2", src: ATTACCO, label: "attacco" }],
      retime: { anchors: [], head: "natural", tail: "natural" },
    }] }, { id: "a1", kind: "audio", items: [] }],
  });
  if (!rev.ok) throw new Error(rev.errors.join("; "));
  const o = { sourceDuration: () => SRC_END };
  const solve = (c1: string, c2: string) => setAnchor(setAnchor(rev.plan, "drago", "c1", c1, o), "drago", "c2", c2, o);
  const exact = (it: EditItem, src: number, f: number) => expect(Math.abs(frameAtSource(it, src, fps) - f)).toBeLessThan(0.01);
  /** Speed sampled every quarter of a frame over [a, b]: never lower than the sample before it. */
  const neverDown = (it: EditItem, a: number, b: number) => {
    let worst = 0;
    for (let x = a + 0.25; x <= b; x += 0.25) worst = Math.max(worst, speedAtFrame(it, x - 0.25, fps) - speedAtFrame(it, x, fps));
    expect(worst).toBeLessThan(1e-6);
  };

  test("tratto veloce che chiude sul drop, poi 1x: nessuna frenata prima del 177, rampa dopo", () => {
    const p = solve("m4", "m3");
    const it = piece(p);
    neverDown(it, 119, 177);
    const peak = speedAtFrame(it, 177, fps);
    expect(peak).toBeGreaterThan(1.2);
    // The ramp to the flat speed starts on the mark and is over within EXIT_RAMP_S.
    expect(speedAtFrame(it, 178, fps)).toBeLessThan(peak);
    const flat = speedAtFrame(it, 177 + EXIT_RAMP_S * fps, fps);
    for (let k = 177 + EXIT_RAMP_S * fps; k < 354; k++) expect(Math.abs(speedAtFrame(it, k, fps) - flat)).toBeLessThan(1e-6);
    expect(Math.abs(flat - 1)).toBeLessThan(0.03);
    // The panel measures that same ramp after the mark: 8 frames, no jolt.
    const ramp = retimeReport(p, it, SRC_END).ramps.find((q) => q.frame === 177)!;
    expect(ramp.from).toBeCloseTo(peak, 3);
    expect(ramp.jolt).toBe(false);
  });

  test("i mark restano esatti al centesimo di fotogramma; la clip finisce prima: il pezzo si accorcia, l'1x resta", () => {
    for (const [c1, f1, frames] of [["m4", 119, 353], ["m2", 158, 348]] as const) {
      const it = piece(solve(c1, "m3"));
      exact(it, DRAGHI, f1);
      exact(it, ATTACCO, 177);
      // 177 frames of 1x after the hit were the whole clip; the snap after the hit plays a few
      // more (more after the steeper rise from 158), so the clip ends earlier and the piece with it.
      const n = itemFrames(it, fps);
      expect(n).toBe(frames);
      expect(it.in).toBeCloseTo(DRAGHI - f1 / fps, 6);
      expect(it.out).toBeLessThanOrEqual(SRC_END);
      expect(it.out).toBeGreaterThan(SRC_END - 1 / fps);
      for (let k = 180; k < n; k++) expect(Math.abs(speedAtFrame(it, k, fps) - 1), `fotogramma ${k}`).toBeLessThan(0.002);
    }
  });

  test("draghi da «all I do is»: 1x fino al 158, poi sale e basta fino al 177", () => {
    const p = solve("m2", "m3");
    const it = piece(p);
    for (let k = 0; k < 158; k++) expect(Math.abs(speedAtFrame(it, k, fps) - 1)).toBeLessThan(1e-6);
    neverDown(it, 158, 177);
    expect(speedAtFrame(it, 177, fps)).toBeLessThan(10);
    for (const q of retimeReport(p, it, SRC_END).ramps) expect(q.jolt).toBe(false);
  });

  test("tratto piu' lento prima del mark: resta lento fino al mark e sale dopo, non prima", () => {
    // «attacco» on frame 250: from 119 the clip goes at about 0,56x, then 1x.
    const it = piece(solve("m4", "m9"));
    exact(it, ATTACCO, 250);
    const slow = speedAtFrame(it, 250, fps);
    expect(slow).toBeLessThan(0.7);
    // Held right up to the mark: no rise (and no dip) before it.
    for (let x = 200; x <= 250; x += 0.25) expect(Math.abs(speedAtFrame(it, x, fps) - slow)).toBeLessThan(1e-6);
    expect(speedAtFrame(it, 250 + EXIT_RAMP_S * fps, fps)).toBeGreaterThan(0.95);
    expect(itemFrames(it, fps)).toBe(354);
  });

  test("un ultimo tratto troppo corto per la rampa: la riga ambra lo dice", () => {
    // 10 frames of 1x after «attacco» on 344: the ramp after the mark gets 5 frames, 0,33x to 1x.
    const p = solve("m4", "m10");
    const it = piece(p);
    exact(it, ATTACCO, 344);
    const ramp = retimeReport(p, it, SRC_END).ramps.find((q) => q.frame === 344)!;
    expect(ramp.frames).toBeLessThan(SHORT_RAMP_FRAMES);
    expect(ramp.jolt).toBe(true);
  });
});

/**
 * A faster stretch into a hit is ONE straight ramp (Attilio, 19/12, drago rev 191 made by
 * hand): constant acceleration that peaks exactly on the hit, never a hold-then-step. After a
 * natural head it starts ON the opening mark (the rule of the evening of 19/12: the speed
 * changes only between the two anchors); after a computed head it starts in it, as late as it
 * can. The drago as it is in rev 191: «draghi» (141/24 s) on «barra draghi» (5,066634 s,
 * between frames 121 and 122) and «attacco» (232/24 s) on the drop (frame 160).
 */
describe("rampa dritta fino al colpo", () => {
  const SRC_END = 17.041667;
  const DRAGHI = 141 / fps;
  const ATTACCO = 232 / fps;
  /** The curve Attilio approved (rev 191), as saved. */
  const REV191 = [[0, 1], [0.242909, 1], [0.263071, 1.15032], [0.283232, 1.30063], [0.303393, 1.45095], [0.323555, 1.60126],
    [0.343716, 1.75158], [0.363878, 1.90189], [0.384039, 2.05221], [0.4042, 2.20252], [0.424362, 2.35284], [0.444523, 2.50315],
    [0.464685, 2.65347], [0.484846, 2.80378], [0.492119, 2.20252], [0.499392, 1.60126], [0.506664, 1], [1, 1]].map(([t, speed]) => ({ t: t!, speed: speed! }));
  const make = (markers: { id: string; t: number; label: string; kind: string }[], retime: object, extra: Partial<EditItem> = {}) => {
    const r = validatePlan({
      version: 1, revision: 191, fps, width: 1080, height: 1920, markers,
      tracks: [{ id: "v1", kind: "video", items: [{
        id: "drago", source: 7, in: 0, out: SRC_END, start: 0, speed: 1.23777, speedCurve: REV191,
        marks: [{ id: "c1", src: DRAGHI, label: "draghi" }, { id: "c2", src: ATTACCO, label: "attacco" }],
        retime, ...extra,
      }] }, { id: "a1", kind: "audio", items: [] }],
    });
    if (!r.ok) throw new Error(r.errors.join("; "));
    return r.plan;
  };
  const rev191 = make(
    [{ id: "m3", t: 6.666634, label: "drop", kind: "drop" }, { id: "m4", t: 5.066634, label: "barra draghi", kind: "note" }],
    { anchors: [{ mark: "c2", to: "m3" }, { mark: "c1", to: "m4" }], head: "natural" },
  );
  const o = { sourceDuration: () => SRC_END };
  const solved = () => piece(resolveItem(rev191, "drago", o));
  /** Largest change of speed from one frame to the next over frames a..b. */
  const maxStep = (it: EditItem, a: number, b: number) => {
    let worst = 0;
    for (let f = a; f < b; f++) worst = Math.max(worst, Math.abs(speedAtFrame(it, f + 1, fps) - speedAtFrame(it, f, fps)));
    return worst;
  };

  test("la 191 con la regola del 19/12: 1x esatto fino a «barra draghi» (si sposta l'inizio della clip), poi una retta fino al drop", () => {
    const p = resolveItem(rev191, "drago", o);
    const it = piece(p);
    const m4 = 5.066634 * fps;
    expect(it.in).toBeCloseTo(DRAGHI - 5.066634, 5);
    expect(Math.abs(frameAtSource(it, DRAGHI, fps) - m4)).toBeLessThan(0.01);
    expect(Math.abs(frameAtSource(it, ATTACCO, fps) - 160)).toBeLessThan(0.01);
    for (let f = 0; f <= 121; f++) expect(Math.abs(speedAtFrame(it, f, fps) - 1), `fotogramma ${f}`).toBeLessThan(0.002);
    const peak = speedAtFrame(it, 160, fps);
    expect(peak).toBeGreaterThan(3.5);
    for (let f = Math.ceil(m4) + 3; f <= 157; f++) {
      const line = 1 + ((peak - 1) * (f - m4)) / (160 - m4);
      expect(Math.abs(speedAtFrame(it, f, fps) / line - 1), `fotogramma ${f}`).toBeLessThan(0.02);
    }
    let prev = speedAtFrame(it, 0, fps);
    for (let x = 0.25; x <= 160; x += 0.25) {
      const v = speedAtFrame(it, x, fps);
      expect(v).toBeGreaterThanOrEqual(prev - 1e-9);
      expect(v).toBeGreaterThanOrEqual(1 - 1e-9);
      prev = v;
    }
    expect(maxStep(it, 0, 160)).toBeLessThan(0.1);
    // Back to 1x within 3 frames of the hit, then 1x exactly up to the end of the clip.
    const n = itemFrames(it, fps);
    expect(it.out).toBe(SRC_END);
    for (let f = 163; f < n; f++) expect(Math.abs(speedAtFrame(it, f, fps) - 1), `fotogramma ${f}`).toBeLessThan(0.002);
    expect(it.speedCurve!.length).toBeLessThanOrEqual(32);
    expect(validatePlan(p, o).ok).toBe(true);
    const report = retimeReport(p, it, SRC_END);
    expect(report.bumps).toEqual([]);
    expect(report.ramps.map((q) => q.jolt)).toEqual([false, false]);
  });

  test("primo tratto calcolato: la rampa parte prima del mark quanto basta per non superare 0,1x a fotogramma", () => {
    // «draghi» on frame 130, the hit on 160: 91 source frames in 30 (3x), the head keeps in = 0.
    // A ramp from the mark would climb 0,13x a frame: it starts earlier, the head stays over 1x.
    const p = resolveItem(make(
      [{ id: "m3", t: 160 / fps, label: "drop", kind: "drop" }, { id: "m5", t: 130 / fps, label: "tardi", kind: "note" }],
      { anchors: [{ mark: "c2", to: "m3" }, { mark: "c1", to: "m5" }] },
    ), "drago", o);
    const it = piece(p);
    expect(it.in).toBe(0);
    expect(Math.abs(frameAtSource(it, DRAGHI, fps) - 130)).toBeLessThan(0.01);
    expect(Math.abs(frameAtSource(it, ATTACCO, fps) - 160)).toBeLessThan(0.01);
    expect(maxStep(it, 0, 160)).toBeLessThan(0.1);
    // Already climbing before the dragons' mark, never under 1x, and only climbing up to the hit.
    const level = speedAtFrame(it, 0, fps);
    expect(level).toBeGreaterThanOrEqual(1);
    expect(speedAtFrame(it, 130, fps)).toBeGreaterThan(level + 0.2);
    let prev = level;
    for (let x = 0.25; x <= 160; x += 0.25) { const v = speedAtFrame(it, x, fps); expect(v).toBeGreaterThanOrEqual(prev - 1e-9); prev = v; }
    expect(retimeReport(p, it, SRC_END).bumps).toEqual([]);
  });

  test("impossibile senza scatto (1x fino al mark, la clip non ha un prima): la curva resta una retta e il pannello lo dice", () => {
    // The head at 1x from the very start of the clip up to frame 141: the 91 frames to the hit
    // must fit in 19 frames, and no earlier start is possible without leaving 1x or the clip.
    const p = resolveItem(make(
      [{ id: "m3", t: 160 / fps, label: "drop", kind: "drop" }, { id: "m2", t: 141 / fps, label: "all I do is", kind: "note" }],
      { anchors: [{ mark: "c2", to: "m3" }, { mark: "c1", to: "m2" }], head: "natural" },
    ), "drago", o);
    const it = piece(p);
    for (let f = 0; f < 141; f++) expect(Math.abs(speedAtFrame(it, f, fps) - 1)).toBeLessThan(1e-6);
    expect(Math.abs(frameAtSource(it, ATTACCO, fps) - 160)).toBeLessThan(0.01);
    const bumps = retimeReport(p, it, SRC_END).bumps;
    expect(bumps.map((b) => b.kind)).toEqual(["steep"]);
    expect(bumps[0]!.to).toBe(160);
    expect(bumps[0]!.value).toBeGreaterThan(0.1);
  });
});

/**
 * Attilio's rule (19/12, final): «non deve cambiare velocità, solo fra draghi e attacco al
 * massimo possiamo cambiarla, così esce naturale senza storpiare l'originale». Outside the
 * stretch between the two anchors the clip plays at 1x exactly; inside it, one straight rise
 * from 1x to the peak on the hit; after the hit back to 1x in at most 3 frames, then 1x to
 * the end; when 1x does not fit the piece, the piece takes the frames it needs. The drago as
 * saved in revision 200, with the curve Attilio made by hand: 1x to 141, rise to 3,74x on the
 * drop (179,4), 1x again by 182,4, 353 frames, the clip to its last frame.
 */
describe("1x fuori dal tratto dei draghi (rev 200)", () => {
  const CLIP = 17.041995;
  const OUT = 409 / fps;
  const DRAGHI = 5.875;
  const ATTACCO = 9.666666666666666;
  const BEAT = 60 / 150;
  /** The curve of rev 200, as saved. */
  const REV200 = [[0, 1], [0.399433, 1], [0.408499, 1.2283], [0.417564, 1.4565], [0.426629, 1.6848], [0.435694, 1.9131],
    [0.444759, 2.1413], [0.453824, 2.3696], [0.46289, 2.5979], [0.471955, 2.8261], [0.48102, 3.0544], [0.490085, 3.2827],
    [0.49915, 3.511], [0.508215, 3.7392], [0.516714, 1], [1, 1]].map(([t, speed]) => ({ t: t!, speed: speed! }));
  const markers = [
      {id: "m1", t: 1.075249499187522, label: "(vecchio) slowmo", kind: "note"},
      {id: "m5", t: 3.9752821658541886, label: "mark 4", kind: "note"},
      {id: "m6", t: 4.516948832520855, label: "mark 5", kind: "note"},
      {id: "m4", t: 5.875249499187522, label: "barra draghi", kind: "note"},
      {id: "m2", t: 6.683615499187522, label: "«all I do is» (165,63 s)", kind: "note"},
      {id: "m3", t: 7.475249499187522, label: "drop (166,423 s) = attacco", kind: "drop"},
  ];
  const make = (shift: { id: string; dt: number } | null = null) => {
    const r = validatePlan({
      version: 1, revision: 200, fps, width: 1080, height: 1920, beats: { bpm: 150, firstBeat: 1.075249499187522 },
      markers: markers.map((m) => (shift && m.id === shift.id ? { ...m, t: m.t + shift.dt } : m)),
      tracks: [{ id: "v1", kind: "video", items: [{
        id: "drago", source: 7, in: 0, out: OUT, start: 0, speed: 1.158689, speedCurve: REV200, effects: { pushIn: { from: 1, to: 1.06 } },
        marks: [{ id: "c1", src: DRAGHI, label: "draghi" }, { id: "c2", src: ATTACCO, label: "attacco" }],
        retime: { anchors: [{ mark: "c2", to: "m3" }, { mark: "c1", to: "m4" }], head: "natural" },
      }] }, { id: "a1", kind: "audio", items: [] }],
    });
    if (!r.ok) throw new Error(r.errors.join("; "));
    return r.plan;
  };
  const o = { sourceDuration: () => CLIP };
  const rev200 = make();
  const saved = piece(rev200);
  /** Local frame of a music mark of the plan (on the grid when it is within 0,01). */
  const at = (p: EditPlan, id: string) => { const f = p.markers.find((m) => m.id === id)!.t * fps; return Math.abs(f - Math.round(f)) < 0.01 ? Math.round(f) : f; };
  /** Largest |speed - 1| over the frames of the piece outside [a, b]. */
  const off1x = (it: EditItem, a: number, b: number) => {
    let worst = 0;
    for (let f = 0; f < itemFrames(it, fps); f++) if (f < a || f > b) worst = Math.max(worst, Math.abs(speedAtFrame(it, f, fps) - 1));
    return worst;
  };

  test("gli agganci della 200 ridanno la curva fatta a mano: entro l'1% a ogni fotogramma, 1x esatto fuori da 141-183", () => {
    const p = resolveItem(rev200, "drago", o);
    const it = piece(p);
    expect(itemFrames(it, fps)).toBe(353);
    expect(it.in).toBe(0);
    expect(it.out).toBeCloseTo(OUT, 6);
    expect(Math.abs(frameAtSource(it, DRAGHI, fps) - 141)).toBeLessThan(0.01);
    expect(Math.abs(frameAtSource(it, ATTACCO, fps) - at(rev200, "m3"))).toBeLessThan(0.01);
    for (let f = 0; f < 353; f++) {
      const v = speedAtFrame(it, f, fps);
      const ref = speedAtFrame(saved, f, fps);
      expect(Math.abs(v / ref - 1), `fotogramma ${f}: ${v.toFixed(4)}× contro ${ref.toFixed(4)}× della 200`).toBeLessThan(0.01);
    }
    expect(off1x(it, 141, 183)).toBeLessThan(0.002);
    expect(it.speedCurve!.length).toBeLessThanOrEqual(32);
    expect(validatePlan(p, o).ok).toBe(true);
  });

  test("dentro il tratto sale e basta fino al colpo; dopo il colpo e' di nuovo 1x entro 3 fotogrammi", () => {
    const it = piece(resolveItem(rev200, "drago", o));
    const hit = at(rev200, "m3");
    let prev = speedAtFrame(it, 141, fps);
    for (let x = 141.25; x <= hit; x += 0.25) { const v = speedAtFrame(it, x, fps); expect(v, `${x}`).toBeGreaterThanOrEqual(prev - 1e-9); prev = v; }
    expect(speedAtFrame(it, hit, fps)).toBeGreaterThan(3.7);
    for (let x = hit + 3; x < hit + 20; x += 0.25) expect(Math.abs(speedAtFrame(it, x, fps) - 1), `${x}`).toBeLessThan(0.002);
    // The panel: the snap after the hit is the shape asked for, not a jolt; the tail reads 1x.
    const report = retimeReport(resolveItem(rev200, "drago", o), it, CLIP);
    expect(report.bumps).toEqual([]);
    expect(report.ramps.every((q) => !q.jolt)).toBe(true);
    expect(report.stretches.map((s) => +s.speed.toFixed(3))).toEqual([1, report.stretches[1]!.speed > 2 ? +report.stretches[1]!.speed.toFixed(3) : -1, 1]);
  });

  test("m4 o m3 spostati di un battito: cambiano il picco o la durata, mai l'1x fuori dal tratto", () => {
    const peaks = new Set<number>();
    const lengths = new Set<number>();
    for (const shift of [{ id: "m4", dt: -BEAT }, { id: "m3", dt: -BEAT }, { id: "m3", dt: BEAT }]) {
      const p = resolveItem(make(shift), "drago", o);
      const it = piece(p);
      const a = at(p, "m4");
      const b = at(p, "m3");
      expect(Math.abs(frameAtSource(it, DRAGHI, fps) - a), `${shift.id} ${shift.dt}`).toBeLessThan(0.01);
      expect(Math.abs(frameAtSource(it, ATTACCO, fps) - b), `${shift.id} ${shift.dt}`).toBeLessThan(0.01);
      expect(off1x(it, Math.floor(a), b + 3), `${shift.id} ${shift.dt}`).toBeLessThan(0.002);
      // The head at 1x moves `in`; the tail at 1x keeps the clip to its last frame.
      expect(it.in).toBeCloseTo(DRAGHI - a / fps, 5);
      expect(it.out).toBeCloseTo(OUT, 6);
      peaks.add(+speedAtFrame(it, b, fps).toFixed(2));
      lengths.add(itemFrames(it, fps));
    }
    // Earlier dragons: a longer, gentler rise. Drop a beat earlier or later: the length follows it.
    expect(peaks.size).toBeGreaterThan(1);
    expect([...lengths].sort()).toEqual([342, 355, 364]);
  });

  test("draghi un battito piu' tardi: a 1x servirebbe la clip prima del suo inizio, e lo dice invece di rallentare", () => {
    expect(() => resolveItem(make({ id: "m4", dt: BEAT }), "drago", o)).toThrow("prima del suo inizio");
  });
});

// ---- Dragon speed rules as options of the anchor (card 55e0252c) -----------------------

/** The v9 curve of the dragon (rev 213), drawn by hand: the target the options must give back. */
const V9_CURVE: Array<[number, number]> = [[0, 1], [0.467836, 1], [0.470468, 1.2479], [0.473099, 1.9539], [0.475731, 3.0106], [0.478363, 4.257], [0.480994, 5.5034], [0.483626, 6.56], [0.486257, 7.266], [0.488889, 7.514], [0.501029, 7.514], [0.502667, 5.8855], [0.504304, 2.6285], [0.505942, 1], [0.514713, 1], [0.518222, 1.0065], [0.521731, 1.0234], [0.52524, 1.0443], [0.528749, 1.0612], [0.532257, 1.0677], [1, 1.0677]];

type DragonOpts = { rampIn?: number; minSpeed?: number; lead?: number; endAt?: number; drop?: number };

/** The dragon piece with two clip marks (the faces, the hit) anchored on «all I do is» and the drop. */
function dragon(o: DragonOpts = {}): EditPlan {
  const retime: Record<string, unknown> = { anchors: [{ mark: "c1", to: "m2" }, { mark: "c2", to: "m3", ...(o.lead ? { lead: o.lead } : {}) }], head: "natural" };
  if (o.rampIn) retime.rampIn = o.rampIn;
  if (o.minSpeed) retime.minSpeed = o.minSpeed;
  if (o.endAt !== undefined) retime.end = "m9";
  const item = {
    id: "drago", label: "drago", source: 7, in: 0, out: 17.041667, start: 0, speed: 1,
    marks: [{ id: "c1", src: 6.6681, label: "draghi" }, { id: "c2", src: 9.666667, label: "colpo" }], retime,
  };
  const r = {
    version: 1, revision: 1, fps, width: 1080, height: 1920, music: null, beats: { bpm: 150, firstBeat: 0.02 },
    markers: [
      { id: "m2", t: 6.668003, label: "all I do is", kind: "note" }, { id: "m3", t: o.drop ?? 7.459637, label: "drop", kind: "drop" },
      { id: "m9", t: (o.endAt ?? 342) / fps, label: "Luigi", kind: "note" },
    ],
    tracks: [{ id: "v1", kind: "video", items: [item] }, { id: "a1", kind: "audio", items: [] }],
  };
  const x = validatePlan(r);
  if (!x.ok) throw new Error(x.errors.join("; "));
  return x.plan;
}
const solved = (o: DragonOpts) => piece(resolveItem(dragon(o), "drago", opts));

describe("opzioni dell'aggancio (regole di velocita' del drago)", () => {
  test("rampIn: la salita entra morbida in 0,3 s e poi tiene il livello fino al colpo", () => {
    const it = solved({ rampIn: 0.3 });
    const v = (f: number) => speedAtFrame(it, f, fps);
    expect(v(160)).toBeCloseTo(1, 2);
    expect(v(163)).toBeGreaterThan(v(162));
    expect(v(165)).toBeGreaterThan(v(163));
    // After the 7 frames of the entry the level is held: a plateau, not a ramp up to the hit.
    expect(Math.abs(v(172) - v(170)) / v(170)).toBeLessThan(0.01);
    expect(solved({}).speedCurve).not.toEqual(it.speedCurve);
  });

  test("lead: il colpo cade 3 fotogrammi prima del drop e gli ultimi 3 sono a 1x", () => {
    const it = solved({ lead: 3, rampIn: 0.3 });
    expect(frameAtSource(it, 9.666667, fps)).toBeCloseTo(179 - 3, 1);
    for (const f of [174, 175, 176]) expect(speedAtFrame(it, f, fps)).toBeCloseTo(1, 1);
    // A mark moved by the person solves again with the same rule: the lead follows.
    const moved = moveMusicMark(resolveItem(dragon({ lead: 3, rampIn: 0.3 }), "drago", opts), "m3", 7.459637 + 2 / fps, opts);
    expect(frameAtSource(piece(moved), 9.666667, fps)).toBeCloseTo(181 - 3, 1);
    expect(piece(moved).retime!.anchors[1]!.lead).toBe(3);
  });

  test("minSpeed: mai sotto 1x, i mark che chiederebbero meno vengono rifiutati", () => {
    // The drop 3,5 s later than the hit needs: the clip would crawl below natural speed.
    const slow = { drop: 7.459637 + 3.5 };
    expect(() => solved({ ...slow })).not.toThrow();
    expect(() => solved({ ...slow, minSpeed: 1 })).toThrow("×");
  });

  test("end: il pezzo finisce sul mark della musica con la clip tutta; se non basta, taglia la canzone e non scende sotto 1x", () => {
    const it = solved({ endAt: 342, minSpeed: 1 });
    expect(itemFrames(it, fps)).toBe(342);
    expect(it.out).toBeCloseTo(17.0417, 3);
    expect(speedAtFrame(it, 330, fps)).toBeGreaterThan(1);
    // The mark is far: at 1x the clip runs out first, so the piece stops there, never below 1x.
    const late = solved({ endAt: 420, minSpeed: 1 });
    expect(itemFrames(late, fps)).toBeLessThan(420);
    expect(Math.min(...Array.from({ length: itemFrames(late, fps) }, (_, f) => speedAtFrame(late, f, fps)))).toBeGreaterThan(0.99);
  });

  test("end: spostare il mark finale rifa' la curva, cancellarlo toglie la regola", () => {
    const base = resolveItem(dragon({ endAt: 342, minSpeed: 1 }), "drago", opts);
    const moved = moveMusicMark(base, "m9", 330 / fps, opts);
    expect(itemFrames(piece(moved), fps)).toBe(330);
    const gone = removeMark(base, { kind: "music", id: "m9" });
    expect(piece(gone).retime!.end).toBeUndefined();
    expect(() => resolveItem(gone, "drago", opts)).not.toThrow();
    expect(validatePlan(JSON.parse(JSON.stringify(gone))).ok).toBe(true);
  });

  test("rev 213: con le quattro opzioni il solutore rifa' la curva della v9 entro l'1%", () => {
    const v9 = { ...piece(dragon()), speedCurve: V9_CURVE.map(([t, speed]) => ({ t, speed })), speed: 1.195752 };
    const it = solved({ rampIn: 0.296, minSpeed: 1, lead: 3, endAt: 342 });
    expect(itemFrames(it, fps)).toBe(itemFrames(v9, fps));
    // 1% of the clip: the largest gap in the second shown on any frame.
    const gap = Math.max(...Array.from({ length: 342 }, (_, f) => Math.abs(sourceAtFrame(it, f, fps) - sourceAtFrame(v9, f, fps))));
    expect(gap).toBeLessThan(0.01 * SRC_DUR);
    expect(Math.abs(speedAtFrame(it, 300, fps) / 1.0677 - 1)).toBeLessThan(0.01);
    // The speed frame by frame, not just where the clip is: the soft entry is an S (half cosine),
    // the plateau sits at the v9 level, the settle before the hit is as short as the v9's.
    for (let f = 0; f < 342; f++) {
      const a = speedAtFrame(it, f, fps);
      const b = speedAtFrame(v9, f, fps);
      expect(Math.abs(a / b - 1), `fotogramma ${f}: ${a} contro ${b}`).toBeLessThan(0.01);
    }
  });
});
