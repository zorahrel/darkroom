/**
 * E2E of the marks and of the anchor, with the real keyboard and mouse, read back from the
 * SAVED plan, on a throw-away project shaped like the drago (a curved piece «attacco» and
 * a «drop» music mark on frame 250, 24 fps):
 *
 *  a. M at the playhead leaves a music mark; a click elsewhere, then a click on the mark,
 *     brings the playhead back onto its frame;
 *  b. ⇧M on frame 180 marks the source second shown there; in its card «cade su» picks the
 *     drop: the saved curve puts that source second on frame 250 (frameAtSource, under
 *     0.01 frames off); after the drop the clip goes back to 1x and keeps its last second,
 *     so the piece takes the frames that needs (Attilio, 19/12: the speed changes only
 *     between anchors); «1× naturale» on the last stretch: the speed holds right up to the
 *     drop (never a brake before the hit), the ramp starts on the drop and is over 0,3 s
 *     later, then the clip plays at 1x exactly, and the piece keeps that length;
 *  c. ⌘Z gives the computed last stretch back, a second ⌘Z takes the anchor away: no
 *     retime in the saved plan, the second is off the drop;
 *  d. a clip mark on frame 170 (first stretch near 0,1x), anchored to the drop with the last
 *     stretch at 1x: still slow right up to the drop, the rise after it, no amber row;
 *  e. the drop dragged by one beat with the mouse: the saved curve follows it, the anchored
 *     second lands on the new frame and the speed still never drops before it.
 *
 * A second block records the same gestures at a readable pace (M, a click on the mark, ⇧M on
 * frame 170, anchor to the drop, «1× naturale» on the last stretch, ⌘Z) into ~/.topics/media/drago-editor/mark-aggancio.webm
 * (≤ 20 s) and a 1440x900 screenshot with the bar, the open card and the anchor panel.
 *
 * Isolated (isolatedPage.ts): this checkout's backend on its own port, a temp project whose
 * only source is a symlink to the drago clip. The drago's edit.json is never touched.
 *   E2E_MARKS_PORT (3548) / E2E_MARKS_WEB (4528): ports of the check block; the demo uses +10.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "playwright/test";
import {
  findItem, frameAtSource, itemFrames, itemStartFrame, speedAtFrame, timelineFrameToSource, validatePlan,
  type EditItem, type EditPlan,
} from "../../shared/editPlan";
import { timecode } from "../../client/src/pages/video/time";
import { openIsolated, type IsolatedPage } from "./isolatedPage";

const FPS = 24;
const DROP_F = 250;
/** Music mark of step a: inside «volo», far from everything. */
const MUSIC_F = 60;
/** Clip mark of step b: inside «attacco» (frames 144–335), 70 frames before the drop. */
const CLIP_F = 180;
/** Clip mark of the demo: the first stretch comes out near 0,1x, where «1× naturale» used to be refused. */
const DEMO_CLIP_F = 170;
const MEDIA = process.env.E2E_MARKS_MEDIA ?? join(homedir(), ".topics/media/drago-editor");
const OUT_VIDEO = join(MEDIA, "mark-aggancio.webm");
const OUT_SHOT = join(MEDIA, "mark-aggancio.png");
const PORT = Number(process.env.E2E_MARKS_PORT ?? 3548);
const WEB = Number(process.env.E2E_MARKS_WEB ?? 4528);

const draft = {
  version: 1, revision: 0, fps: FPS, width: 1080, height: 1920, music: null,
  beats: { bpm: 120, firstBeat: 0 },
  markers: [{ t: DROP_F / FPS, label: "drop", kind: "drop" }],
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "volo", label: "volo", source: "media/drago.mp4", in: 0, out: 6, start: 0, speed: 1, effects: {} },
      { id: "attacco", label: "attacco", source: "media/drago.mp4", in: 6, out: 12, start: 6, speed: 1,
        speedCurve: [{ t: 0, speed: 0.5 }, { t: 0.6, speed: 0.5 }, { t: 1, speed: 2 }], effects: {} },
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
};
const pre = validatePlan(draft);
if (!pre.ok) throw new Error(pre.errors.join("; "));
const shape = findItem(pre.plan, "attacco")!;
const S0 = itemStartFrame(shape, FPS);
const N0 = itemFrames(shape, FPS);
/** The instant X: the source second the program shows on CLIP_F before any anchor. */
const SRC_X = timelineFrameToSource(shape, CLIP_F, FPS)!;

const markButton = (page: Page, kind: "music" | "clip", frame?: number) =>
  page.locator(`[data-testid="mark-button"][data-kind="${kind}"]${frame === undefined ? "" : `[data-frame="${frame}"]`}`);
const saved = (page: Page) =>
  expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });

/** Playhead on timeline frame `f` with the keyboard: Home, ↓ onto attacco when past it, → frame by frame. */
async function seekFrame(page: Page, f: number, pause = 0) {
  await page.keyboard.press("Home");
  let at = 0;
  if (f >= S0) { await page.keyboard.press("ArrowDown"); at = S0; }
  for (; at < f; at++) {
    await page.keyboard.press("ArrowRight");
    if (pause) await page.waitForTimeout(pause);
  }
  await expect(page.getByTestId("program-time")).toHaveText(timecode(f / FPS, FPS));
}

/**
 * The rule Attilio set on 18/12: from the start of the piece up to the anchored mark (local
 * frame `mark`) the speed never goes down while approaching the mark. Sampled every quarter of
 * a frame over the last 2 seconds before it.
 */
function noBrakeBefore(it: EditItem, mark: number) {
  let prev = speedAtFrame(it, Math.max(0, mark - 2 * FPS), FPS);
  for (let x = Math.max(0, mark - 2 * FPS) + 0.25; x <= mark; x += 0.25) {
    const v = speedAtFrame(it, x, FPS);
    expect(v, `la velocita' scende prima del mark: ${prev.toFixed(4)} → ${v.toFixed(4)} al fotogramma ${S0 + x}`).toBeGreaterThanOrEqual(prev - 1e-6);
    prev = v;
  }
}

/** Where the clip mark's source second shows now, minus the drop (fractional frames). */
const offDrop = (it: EditItem, src: number) => itemStartFrame(it, FPS) + frameAtSource(it, src, FPS) - DROP_F;

test.describe.serial("mark e aggancio: verifiche sul piano salvato", () => {
  let app: IsolatedPage;
  let page: Page;
  const attacco = async () => findItem(await app.plan<EditPlan>(), "attacco")!;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    app = await openIsolated(browser, { project: "mark-e2e", name: "Mark e2e", plan: draft, apiPort: PORT, webPort: WEB });
    page = app.page;
  });
  test.afterAll(async () => { await app?.stop(); });

  test("M, clic sul mark, ⇧M, aggancio al drop, ⌘Z", async () => {
    test.setTimeout(120_000);
    await page.goto("/p/mark-e2e/video");
    await expect(page.getByTestId("edit-editor")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("piece-attacco")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("mark-bar")).toBeVisible();
    await saved(page);
    expect(N0).toBe(192);

    // a. M on frame 60: a music mark there; the drop's button moves the playhead away,
    //    a click on the new mark brings it back.
    await seekFrame(page, MUSIC_F);
    await page.keyboard.press("m");
    const music = markButton(page, "music", MUSIC_F);
    await expect(music).toHaveCount(1);
    await expect.poll(async () => (await app.plan<EditPlan>()).markers.map((m) => Math.round(m.t * FPS)), { timeout: 15_000 })
      .toEqual([MUSIC_F, DROP_F]);
    await saved(page);
    await markButton(page, "music", DROP_F).click();
    await expect(page.getByTestId("program-time")).toHaveText(timecode(DROP_F / FPS, FPS));
    await music.click();
    await expect(page.getByTestId("program-time")).toHaveText(timecode(MUSIC_F / FPS, FPS));
    await expect(music).toHaveAttribute("data-selected", "1");

    // b. ⇧M on frame 180: the clip mark holds the source second shown there.
    await seekFrame(page, CLIP_F);
    await page.keyboard.press("Shift+M");
    const clip = markButton(page, "clip");
    await expect(clip).toHaveCount(1);
    await expect(clip).toHaveAttribute("data-frame", String(CLIP_F));
    await expect.poll(async () => (await attacco()).marks?.length ?? 0, { timeout: 15_000 }).toBe(1);
    const mark = (await attacco()).marks![0]!;
    expect(mark.src).toBeCloseTo(SRC_X, 5);
    expect(Math.abs(offDrop(await attacco(), mark.src) - (CLIP_F - DROP_F))).toBeLessThan(0.1);
    await saved(page);

    // In its card, «cade su» = the drop.
    const card = page.getByTestId("mark-card");
    await expect(card).toHaveAttribute("data-kind", "clip");
    const dropId = (await app.plan<EditPlan>()).markers.find((m) => m.kind === "drop")!.id!;
    await card.getByTestId("anchor-select").selectOption(dropId);
    await expect.poll(async () => (await attacco()).retime?.anchors ?? [], { timeout: 15_000 })
      .toEqual([{ mark: mark.id, to: dropId }]);
    await saved(page);
    const pinned = await attacco();
    const off = offDrop(pinned, mark.src);
    expect(Math.abs(off), `il secondo ${mark.src} della clip cade a ${off.toFixed(3)} fotogrammi dal drop`).toBeLessThan(0.01);
    // The clip keeps its last second (or stops less than a frame before it) and plays it at
    // 1x: the piece takes the frames that needs.
    const N1 = itemFrames(pinned, FPS);
    expect(pinned.out, "la clip finisce dove finiva").toBeLessThanOrEqual(12);
    expect(pinned.out).toBeGreaterThan(12 - 1 / FPS);
    expect(Math.abs(speedAtFrame(pinned, N1 - 0.5, FPS) - 1), "dopo il drop 1x").toBeLessThan(0.002);
    expect(itemStartFrame(pinned, FPS)).toBe(S0);
    await expect(clip).toHaveAttribute("data-frame", String(DROP_F));
    await expect(card.getByTestId("anchor-state")).toHaveText("esatto");

    // «1× naturale» on the last stretch: after the drop the clip plays at real time.
    const panel = page.getByTestId("anchor-panel");
    await panel.getByTestId("natural-tail").click();
    await expect.poll(async () => (await attacco()).retime?.tail ?? null, { timeout: 15_000 }).toBe("natural");
    await saved(page);
    const natural = await attacco();
    const local = DROP_F - S0;
    noBrakeBefore(natural, local);
    const flat = speedAtFrame(natural, N1 - 0.5, FPS);
    expect(speedAtFrame(natural, local + 1, FPS), "la rampa parte sul drop").toBeGreaterThan(speedAtFrame(natural, local, FPS));
    for (const x of [local + 8, local + 10, (local + N1) / 2, N1 - 0.5]) {
      const v = speedAtFrame(natural, x, FPS);
      expect(Math.abs(v - flat), `velocità al fotogramma ${S0 + x}: ${v}`).toBeLessThan(1e-4);
    }
    expect(Math.abs(flat - 1)).toBeLessThan(0.002);
    expect(Math.abs(offDrop(natural, mark.src)), "con l'ultimo tratto a 1x il mark resta sul drop").toBeLessThan(0.01);
    expect(itemFrames(natural, FPS), "l'ultimo tratto naturale tiene la durata").toBe(N1);
    await expect(panel.getByTestId("stretch").last()).toHaveAttribute("data-mode", "natural");
    // The ramp after the drop lasts 0,3 s (7 frames): not declared as a jolt, no amber row.
    await expect(panel.getByTestId("short-ramp")).toHaveCount(0);
    await expect(panel.getByTestId("steep-ramp")).toHaveCount(0);

    // c. ⌘Z: the computed last stretch comes back, the anchor stays.
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await attacco()).retime?.tail ?? null, { timeout: 15_000 }).toBeNull();
    await saved(page);
    expect((await attacco()).retime?.anchors).toEqual([{ mark: mark.id, to: dropId }]);
    // ⌘Z again: the anchor goes, the curve comes back, the second is off the drop again.
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await attacco()).retime?.anchors.length ?? 0, { timeout: 15_000 }).toBe(0);
    await saved(page);
    const undone = await attacco();
    expect(undone.marks?.map((m) => m.id)).toEqual([mark.id]);
    expect(Math.abs(offDrop(undone, mark.src)), "dopo ⌘Z il mark non cade più sul drop").toBeGreaterThan(1);
    expect(undone.speedCurve).toEqual(shape.speedCurve);
    await expect(clip).toHaveAttribute("data-frame", String(CLIP_F));

    // d. A second clip mark on 170, anchored to the drop, last stretch at 1x: slow right up to
    //    the drop, the rise after it, nothing to declare.
    await seekFrame(page, DEMO_CLIP_F);
    await page.keyboard.press("Shift+M");
    await expect(clip).toHaveCount(2);
    await expect.poll(async () => (await attacco()).marks?.length ?? 0, { timeout: 15_000 }).toBe(2);
    const m170 = (await attacco()).marks!.find((m) => m.id !== mark.id)!;
    expect(m170.src).toBeCloseTo(timelineFrameToSource(shape, DEMO_CLIP_F, FPS)!, 5);
    await saved(page);
    await card.getByTestId("anchor-select").selectOption(dropId);
    await expect.poll(async () => (await attacco()).retime?.anchors ?? [], { timeout: 15_000 })
      .toEqual([{ mark: m170.id, to: dropId }]);
    await saved(page);
    const N2 = itemFrames(await attacco(), FPS);
    await panel.getByTestId("natural-tail").click();
    await expect.poll(async () => (await attacco()).retime?.tail ?? null, { timeout: 15_000 }).toBe("natural");
    await saved(page);
    const at170 = await attacco();
    expect(Math.abs(offDrop(at170, m170.src))).toBeLessThan(0.01);
    expect(itemFrames(at170, FPS)).toBe(N2);
    noBrakeBefore(at170, DROP_F - S0);
    expect(Math.abs(speedAtFrame(at170, N2 - 0.5, FPS) - 1)).toBeLessThan(0.002);
    await expect(panel.getByTestId("short-ramp")).toHaveCount(0);

    // e. The drop dragged one beat later (120 bpm: 12 frames) with the mouse, read back from
    //    the saved plan: the anchored second follows it and the speed never drops before it.
    // The drag lives on the chip in the timeline (mark-chip), not on the bar button.
    const chip = (frame: number) => page.locator(`[data-testid="mark-chip"][data-kind="music"][data-frame="${frame}"]`);
    const drop = chip(DROP_F);
    const other = chip(MUSIC_F);
    const xd = (await drop.boundingBox())!;
    const xo = (await other.boundingBox())!;
    const pxPerFrame = (xd.x - xo.x) / (DROP_F - MUSIC_F);
    const y = xd.y + xd.height / 2;
    // ⇧ held: free drag. Without it the mark snaps (within 8 px) to the nearest target, and
    // the unanchored clip mark of step c sits 3 frames before the beat, so the landing frame
    // would depend on which target wins; here the gesture is a plain move of 12 frames.
    await page.keyboard.down("Shift");
    await page.mouse.move(xd.x + xd.width / 2, y);
    await page.mouse.down();
    for (let i = 1; i <= 6; i++) await page.mouse.move(xd.x + xd.width / 2 + (pxPerFrame * 12 * i) / 6, y);
    await page.mouse.up();
    await page.keyboard.up("Shift");
    await expect.poll(async () => Math.round((await app.plan<EditPlan>()).markers.find((m) => m.id === dropId)!.t * FPS), { timeout: 15_000 })
      .not.toBe(DROP_F);
    await saved(page);
    const movedPlan = await app.plan<EditPlan>();
    const newDrop = Math.round(movedPlan.markers.find((m) => m.id === dropId)!.t * FPS);
    expect(Math.abs(newDrop - DROP_F - 12), `il drop e' finito sul fotogramma ${newDrop}`).toBeLessThanOrEqual(1);
    expect(movedPlan.markers.map((m) => Math.round(m.t * FPS))).toContain(MUSIC_F);
    const dragged = findItem(movedPlan, "attacco")!;
    expect(Math.abs(itemStartFrame(dragged, FPS) + frameAtSource(dragged, m170.src, FPS) - newDrop)).toBeLessThan(0.01);
    expect(itemFrames(dragged, FPS)).toBe(N2);
    noBrakeBefore(dragged, newDrop - S0);
  });
});

test.describe.serial("mark e aggancio: dimostrazione", () => {
  let app: IsolatedPage;
  let page: Page;
  let opened = 0;
  let demoAt = -1;
  let demoEnd = -1;
  const raw = join(tmpdir(), `darkroom-mark-aggancio-${process.pid}.webm`);

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    app = await openIsolated(browser, {
      project: "mark-demo-e2e", name: "Mark demo", plan: draft, apiPort: PORT + 10, webPort: WEB + 10, video: raw,
    });
    opened = Date.now();
    page = app.page;
  });
  test.afterAll(async () => {
    await app?.stop();
    if (demoAt < 0 || demoEnd < 0 || !existsSync(raw)) return;
    mkdirSync(MEDIA, { recursive: true });
    // The page load is not part of the gesture: cut from just before the first key.
    const ss = Math.max(0, (demoAt - opened) / 1000 - 0.5).toFixed(2);
    const dur = Math.min(20, (demoEnd - demoAt) / 1000 + 1).toFixed(2);
    const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-ss", ss, "-i", raw, "-t", dur,
      "-c:v", "libvpx-vp9", "-b:v", "1500k", "-deadline", "realtime", "-cpu-used", "8", "-an", OUT_VIDEO]);
    if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
    rmSync(raw, { force: true });
    console.log("VIDEO", OUT_VIDEO, `(${dur} s da ${ss} s)`);
  });

  test("dimostrazione a ritmo leggibile, con video e screenshot", async () => {
    test.setTimeout(120_000);
    await page.goto("/p/mark-demo-e2e/video");
    await expect(page.getByTestId("piece-attacco")).toBeVisible({ timeout: 30_000 });
    await saved(page);
    await page.waitForTimeout(800);
    demoAt = Date.now();

    // M on the music, then a click on the drop's button and one on the new mark's.
    await seekFrame(page, MUSIC_F);
    await page.keyboard.press("m");
    await expect(markButton(page, "music", MUSIC_F)).toHaveCount(1);
    await page.waitForTimeout(1000);
    await markButton(page, "music", DROP_F).click();
    await expect(page.getByTestId("program-time")).toHaveText(timecode(DROP_F / FPS, FPS));
    await page.waitForTimeout(700);
    await markButton(page, "music", MUSIC_F).click();
    await expect(page.getByTestId("program-time")).toHaveText(timecode(MUSIC_F / FPS, FPS));
    await page.waitForTimeout(900);

    // ⇧M on the clip, at frame 170.
    await seekFrame(page, DEMO_CLIP_F);
    await page.keyboard.press("Shift+M");
    const card = page.getByTestId("mark-card");
    await expect(card).toHaveAttribute("data-kind", "clip");
    await page.waitForTimeout(1200);

    // Anchored to the drop.
    const dropId = (await app.plan<EditPlan>()).markers.find((m) => m.kind === "drop")!.id!;
    await card.getByTestId("anchor-select").selectOption(dropId);
    await expect(markButton(page, "clip", DROP_F)).toHaveCount(1);
    await expect(card.getByTestId("anchor-state")).toHaveText("esatto");
    const panel = page.getByTestId("anchor-panel");
    await panel.scrollIntoViewIfNeeded();
    await expect(panel.getByTestId("stretch")).toHaveCount(2);
    await page.waitForTimeout(1500);

    // «1× naturale» on the last stretch.
    await panel.getByTestId("natural-tail").click();
    await expect(panel.getByTestId("stretch").last()).toHaveAttribute("data-mode", "natural");
    await expect(page.getByTestId("retime-error")).toHaveCount(0);
    await saved(page);
    const it = findItem(await app.plan<EditPlan>(), "attacco")!;
    expect(it.retime?.tail).toBe("natural");
    // No brake before the drop any more: nothing in amber.
    await expect(panel.getByTestId("short-ramp")).toHaveCount(0);
    // scrollIntoViewIfNeeded leaves a row that is 98,8% in view where it is (0,4 px under the aside's
    // edge, measured 18/12); the row is brought whole into the inspector's scroll area instead.
    const lastRow = panel.getByTestId("stretch").last();
    await lastRow.evaluate((e) => e.scrollIntoView({ block: "center" }));
    await expect(lastRow).toBeInViewport({ ratio: 1 });
    expect(Math.abs(offDrop(it, it.marks![0]!.src))).toBeLessThan(0.01);
    // After the drop 1x exactly, whatever length that takes.
    expect(Math.abs(speedAtFrame(it, itemFrames(it, FPS) - 0.5, FPS) - 1)).toBeLessThan(0.002);
    await page.waitForTimeout(400);
    await expect(card).toBeVisible();
    await expect(panel).toBeInViewport();
    mkdirSync(MEDIA, { recursive: true });
    await page.screenshot({ path: OUT_SHOT });
    console.log("SCREENSHOT", OUT_SHOT);
    await page.waitForTimeout(1200);

    // ⌘Z: back to the computed last stretch (the anchor stays).
    await page.keyboard.press("ControlOrMeta+z");
    await expect(panel.getByTestId("stretch").last()).toHaveAttribute("data-mode", "auto");
    await page.waitForTimeout(1500);
    demoEnd = Date.now();
  });
});
