/**
 * Marks and anchors (shared/editMarks.ts): a clip mark follows its source second when the
 * curve changes; an anchor puts a source second exactly on a music frame, alone or with
 * others, with the piece's length kept and a natural stretch really at 1x; the time map
 * stays monotone and smooth; impossible anchors say why.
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

  test("un aggancio: 9,42 s della clip cade esattamente sul fotogramma del drop, durata invariata", () => {
    const p = anchored();
    const it = piece(p);
    expect(itemFrames(it, fps)).toBe(390);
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
    // The ramp to 1x starts on the drop and is over 8 frames later.
    for (let k = DROP_F + EXIT_RAMP_S * fps; k < 390; k++) expect(Math.abs(speedAtFrame(it, k, fps) - 1)).toBeLessThan(0.01);
    expect(it.out).toBeCloseTo(ATTACK + (390 - DROP_F) / fps, 5);
  });

  test("due agganci: draghi visibili su «arrivano», attacco sul drop, poi 1x", () => {
    let p = anchored();
    const m = addMusicMark(p, 120 / fps, { label: "arrivano" });
    p = m.plan;
    const d = clipMarkAt(p, 4.1, "draghi visibili");
    p = setAnchor(d.plan, "drago", d.id, (m.ref as { id: string }).id, opts);
    const it = piece(p);
    expect(itemFrames(it, fps)).toBe(390);
    expect(Math.abs(frameAtSource(it, 4.1, fps) - 120)).toBeLessThan(0.05);
    expect(Math.abs(frameAtSource(it, ATTACK, fps) - DROP_F)).toBeLessThan(0.05);
    expect(it.in).toBe(0);
    for (let k = DROP_F + EXIT_RAMP_S * fps; k < 390; k++) expect(Math.abs(speedAtFrame(it, k, fps) - 1)).toBeLessThan(0.01);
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

  test("impossibile: ordine invertito, sorgente che non basta, mark fuori dal pezzo", () => {
    let p = anchored();
    const early = addMusicMark(p, 300 / fps, { label: "dopo il drop" });
    const d = clipMarkAt(early.plan, 4.1, "draghi visibili");
    expect(() => setAnchor(d.plan, "drago", d.id, (early.ref as { id: string }).id, opts)).toThrow("ordine invertito");
    // 1x after an attack at 16 s would need the clip up to 21.8 s.
    const late = clipMarkAt(plan, 16, "fine");
    const a = setAnchor(late.plan, "drago", late.id, "m1", opts);
    expect(() => setRetimeEnd(a, "drago", "tail", true, opts)).toThrow("finisce a 17,04 s");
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
    const n = itemFrames(att(r0.plan), fps);
    const m = addClipMark(r0.plan, 170 / fps, { itemId: "attacco" });
    const id = (m.ref as { id: string }).id;
    const src = att(m.plan).marks![0]!.src;
    const a = setAnchor(m.plan, "attacco", id, "m1", opts);
    const b = setRetimeEnd(a, "attacco", "tail", true, opts);
    const it = att(b);
    const local = DROP_F - 144;
    expect(itemFrames(it, fps)).toBe(n);
    expect(Math.abs(frameAtSource(it, src, fps) - local)).toBeLessThan(0.01);
    // Flat near 0,1x right up to the drop: no rise before it.
    const slow = speedAtFrame(it, local, fps);
    expect(slow).toBeLessThan(0.2);
    for (let x = 0; x <= local; x += 0.25) expect(Math.abs(speedAtFrame(it, x, fps) - slow)).toBeLessThan(1e-6);
    // After the 8-frame ramp the flat part pays for the source the ramp did not play.
    const flat = speedAtFrame(it, n - 1, fps);
    for (let k = local + EXIT_RAMP_S * fps; k < n; k++) expect(Math.abs(speedAtFrame(it, k, fps) - flat)).toBeLessThan(1e-6);
    expect(flat).toBeGreaterThan(1);
    expect(flat).toBeLessThan(1.1);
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

  test("i mark restano esatti al centesimo di fotogramma; durata e sorgente invariate", () => {
    for (const [c1, f1] of [["m4", 119], ["m2", 158]] as const) {
      const it = piece(solve(c1, "m3"));
      exact(it, DRAGHI, f1);
      exact(it, ATTACCO, 177);
      expect(itemFrames(it, fps)).toBe(354);
      expect(it.in).toBeCloseTo(DRAGHI - f1 / fps, 6);
      expect(it.out).toBeCloseTo(ATTACCO + (354 - 177) / fps, 6);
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
