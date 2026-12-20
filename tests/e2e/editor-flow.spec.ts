/**
 * E2E of the edit editor on the "drago" project, the parts editor.spec.ts does not cover:
 * the live preview really plays (canvas not black, playhead moving, white flash on the
 * drop), "esporta" renders a clip of the right length whose audio does not fade at the
 * end. The review video of the flow is editor-video.spec.ts.
 *
 * Side effects are undone: edit.json is copied aside and restored byte for byte, every
 * clip a render of this spec created is taken off the list and its archived file removed.
 * Frames drawn per second during 1x play are written to $E2E_FPS_OUT (JSON) when set.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "playwright/test";
import {
  api, BASE, backupPlan, canvasLuma, cleanupRenders, clipIds, COUNT_FRAMES, DROP, END, ffprobeDuration, filmstripsLoaded,
  MEDIA, openEditor, ours, playheadFrame, renderJobs, restorePlan, rmsDb, scrubTo,
} from "./drago";

test.describe.serial("editor di montaggio, drago: anteprima ed export", () => {
  let tmp: string;
  let context: BrowserContext;
  let page: Page;
  let fps = 24;

  test.beforeAll(async ({ browser }) => {
    tmp = backupPlan();
    mkdirSync(MEDIA, { recursive: true });
    context = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 } });
    await context.addInitScript(COUNT_FRAMES);
    page = await context.newPage();
    page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") console.log(`[browser ${m.type()}]`, m.text()); });
    page.on("pageerror", (e) => console.log("[pageerror]", e.message));
    fps = (await api<{ plan: { fps: number } }>("/api/edit")).plan.fps;
  });

  test.afterEach(async ({}, info) => {
    if (info.status !== info.expectedStatus) await page.screenshot({ path: join(info.outputDir, "failure.png") }).catch(() => {});
  });

  test.afterAll(async () => {
    test.setTimeout(12 * 60_000); // waits for the render it started, to take it off the list
    await page?.close();
    await context?.close();
    await cleanupRenders();
    if (tmp) restorePlan(tmp, false);
  });

  test("play: il canvas non è nero e la testina avanza", async () => {
    await openEditor(page);
    await page.keyboard.press("Home");
    const f0 = await playheadFrame(page, fps);
    await page.keyboard.press(" ");
    await page.waitForTimeout(1000);
    const luma = await canvasLuma(page);
    const f1 = await playheadFrame(page, fps);
    await page.keyboard.press(" ");
    expect(luma.lit, JSON.stringify(luma)).toBeGreaterThan(0.2);
    expect(luma.mean).toBeGreaterThan(10);
    // One second at 1x: allow the start-up of the audio clock, never a stuck playhead.
    expect(f1 - f0).toBeGreaterThanOrEqual(Math.round(fps * 0.5));
  });

  test("fps a 1×: fotogrammi disegnati al secondo", async () => {
    await page.keyboard.press("Home");
    await page.waitForTimeout(500);
    await page.evaluate(() => { (window as unknown as { __frames: number[] }).__frames = []; });
    const f0 = await playheadFrame(page, fps);
    await page.keyboard.press(" ");
    await page.waitForTimeout(6000);
    await page.keyboard.press(" ");
    const f1 = await playheadFrame(page, fps);
    const stamps = await page.evaluate(() => (window as unknown as { __frames: number[] }).__frames);
    // Skip the first 0.5 s (decoder warm-up), count over the rest of the window.
    const t0 = stamps[0]! + 500;
    const steady = stamps.filter((s) => s >= t0);
    const span = (steady.at(-1)! - steady[0]!) / 1000;
    const out = {
      where: process.env.E2E_FPS_WHERE ?? "chromium headless, Mac",
      planFps: fps,
      drawn: stamps.length,
      drawnPerSecond: Number(((steady.length - 1) / span).toFixed(2)),
      playheadFramesPerSecond: Number(((f1 - f0) / 6).toFixed(2)),
      worstGapMs: Math.round(Math.max(...steady.slice(1).map((s, i) => s - steady[i]!))),
      ua: await page.evaluate(() => navigator.userAgent),
    };
    console.log("FPS", JSON.stringify(out));
    if (process.env.E2E_FPS_OUT) writeFileSync(process.env.E2E_FPS_OUT, JSON.stringify(out, null, 2));
    expect(stamps.length).toBeGreaterThan(fps * 2);
  });

  test("scrub sul drop: il flash bianco nel monitor", async () => {
    await scrubTo(page, DROP, fps);
    await expect.poll(async () => (await canvasLuma(page)).mean, { timeout: 15_000 }).toBeGreaterThan(200);
    await filmstripsLoaded(page);
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(MEDIA, "editor-drop.png") });
  });

  test("esporta: clip nuova di 16,25 s senza sfumare la coda", async () => {
    test.setTimeout(15 * 60_000);
    const before = new Set(await clipIds());
    const known = new Set((await renderJobs()).map((j) => j.id));
    await page.getByTestId("export").click({ timeout: 15_000 });
    const state = page.getByTestId("export-state");
    await expect(state).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("export")).toBeDisabled();
    // Follow the progress: the bar moves before it ends.
    let sawProgress = false;
    await expect.poll(async () => {
      const s = await state.getAttribute("data-state");
      if (s === "running" && /\d+\/\d+/.test((await state.textContent()) ?? "")) {
        const [done] = ((await state.textContent()) ?? "").match(/\d+/) ?? ["0"];
        if (Number(done) > 0) sawProgress = true;
      }
      return s;
    }, { timeout: 14 * 60_000, intervals: [500] }).toMatch(/done|error/);
    // The project is live: someone else may queue a render too, so take the one this click made.
    const mine = (await renderJobs()).filter((j) => !known.has(j.id));
    expect(mine.length).toBe(1);
    const job = mine[0]!;
    ours.add(job.id);
    expect(job.status, job.error ?? "").toBe("done");
    expect(sawProgress).toBe(true);
    await expect(state).toContainText(`clip ${job.clipId}`);
    await expect(page.getByTestId("export")).toBeEnabled();

    const after = await clipIds();
    expect(after).toContain(job.clipId);
    expect(before.has(job.clipId!)).toBe(false);
    expect(existsSync(job.file!)).toBe(true);

    const d = ffprobeDuration(job.file!);
    const tail = rmsDb(job.file!, END - 0.1, END);
    const ref = rmsDb(job.file!, 15.9, 16.0);
    console.log("EXPORT", JSON.stringify({ clip: job.clipId, duration: d, rmsRef: ref.toFixed(2), rmsTail: tail.toFixed(2) }));
    expect(Math.abs(d - END)).toBeLessThanOrEqual(1 / fps);
    expect(tail).toBeGreaterThan(ref - 6);
  });
});
