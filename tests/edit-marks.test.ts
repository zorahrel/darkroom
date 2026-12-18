/**
 * Marks and anchors (shared/editMarks.ts): a clip mark follows its source second when the
 * curve changes; an anchor puts a source second exactly on a music frame, alone or with
 * others, with the piece's length kept and a natural stretch really at 1x; the time map
 * stays monotone and smooth; impossible anchors say why.
 */
import { describe, expect, test } from "bun:test";
import {
  SHORT_RAMP_FRAMES, addClipMark, addMusicMark, listMarks, moveClipMark, moveMusicMark, neighbourMark, removeMark, resolveItem, retimeReport,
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
    // On the drago the ramp keeps its half second: nothing to declare.
    for (const q of retimeReport(anchored(), it).ramps) expect(q.frames).toBeGreaterThanOrEqual(SHORT_RAMP_FRAMES);
    for (let k = DROP_F; k < 390; k++) expect(Math.abs(speedAtFrame(it, k, fps) - 1)).toBeLessThan(0.01);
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
    for (let k = DROP_F; k < 390; k++) expect(Math.abs(speedAtFrame(it, k, fps) - 1)).toBeLessThan(0.01);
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

  test("primo tratto vicino a 0,1x prima di un 1x: la rampa si accorcia e l'aggancio resta esatto", () => {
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
    expect(itemFrames(it, fps)).toBe(n);
    expect(Math.abs(frameAtSource(it, src, fps) + 144 - DROP_F)).toBeLessThan(0.05);
    for (let k = DROP_F - 144; k < n; k++) expect(Math.abs(speedAtFrame(it, k, fps) - 1)).toBeLessThan(0.01);
    // The shortened ramp is declared, not hidden.
    const ramp = retimeReport(b, it).ramps.find((q) => q.frame === DROP_F)!;
    expect(ramp.frames).toBeLessThan(SHORT_RAMP_FRAMES);
    expect(ramp.to).toBeCloseTo(1, 2);
  });

  test("un aggancio a un mark che non c'e' non passa la validazione", () => {
    const p = anchored();
    const broken = { ...p, markers: [] };
    const r = validatePlan(broken);
    expect(r.ok).toBe(false);
  });
});
