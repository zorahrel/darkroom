/**
 * E2E of the effects on the timeline and in the inspector, on a throw-away project shaped
 * like the drago: a curved piece with a flash + zoom hit on the drop (frame 250).
 *
 *  1. the hit is a mark on the piece at frame 250; a click picks it, the inspector row too;
 *  2. a real mouse drag moves it onto a beat (frame 264), then back near the drop, where it
 *     snaps to frame 250: the SAVED plan carries the source second of that frame (curve);
 *  3. the flash duration changes from the inspector;
 *  4. Canc removes it, ⌘Z puts it back: all read from the saved plan.
 *
 * Isolated like editor-curve.spec.ts: this checkout's backend on its own port with a
 * registry holding one project in a temp folder, whose only source is a symlink to the
 * drago clip; serve.ts serves dist/. The drago's edit.json is never touched.
 * Video (≤20 s) and screenshot land in ~/.topics/media/drago-editor/effetti.{webm,png}.
 *
 *   E2E_FX_SOURCE   the video to cut (default: the drago clip)
 *   E2E_FX_PORT     backend port (default 3548), E2E_FX_WEB client port (default 4528)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "playwright/test";
import { findItem, itemFrames, itemStartFrame, validatePlan, type EditItem, type EditPlan } from "../../shared/editPlan";
import { hitFrame, srcAtLocalFrame } from "../../shared/editEffects";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const BUN = process.env.BUN_BIN ?? "bun";
const SOURCE = process.env.E2E_FX_SOURCE
  ?? join(homedir(), "Darkroom/projects/drago/data/video/drago-partenza/clip_higgsfield_1072p_17s_20261217190230.mp4");
const API_PORT = Number(process.env.E2E_FX_PORT ?? 3548);
const WEB_PORT = Number(process.env.E2E_FX_WEB ?? 4528);
const API = `http://127.0.0.1:${API_PORT}`;
const BASE = `http://127.0.0.1:${WEB_PORT}`;
const PROJECT = "effetti-e2e";
const MEDIA = process.env.E2E_FX_MEDIA ?? join(homedir(), ".topics/media/drago-editor");
const OUT_VIDEO = join(MEDIA, "effetti.webm");
const OUT_SHOT = join(MEDIA, "effetti.png");

const fps = 24;
const DROP_F = 250;
const BEAT_F = 264; // 11 s: a beat at 120 BPM
const draft = {
  version: 1, revision: 0, fps, width: 1080, height: 1920, music: null,
  beats: { bpm: 120, firstBeat: 0 },
  markers: [{ t: DROP_F / fps, label: "drop", kind: "drop" }],
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "volo", label: "volo", source: "media/drago.mp4", in: 0, out: 6, start: 0, speed: 1, effects: {} },
      { id: "attacco", label: "attacco", source: "media/drago.mp4", in: 6, out: 12, start: 6, speed: 1,
        speedCurve: [{ t: 0, speed: 0.5 }, { t: 0.6, speed: 0.5 }, { t: 1, speed: 2 }],
        effects: { pushIn: { from: 1, to: 1.06 }, hits: [] as { src: number; flash: number; punch: { scale: number; duration: number } }[] } },
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
};
// The hit on the drop, as the drago has it: the source second that shows on frame 250.
const pre = validatePlan({ ...draft, tracks: [{ ...draft.tracks[0]!, items: [draft.tracks[0]!.items[0]!, { ...draft.tracks[0]!.items[1]!, effects: { pushIn: { from: 1, to: 1.06 } } }] }, draft.tracks[1]!] });
if (!pre.ok) throw new Error(pre.errors.join("; "));
const shape = findItem(pre.plan, "attacco")!;
const S0 = itemStartFrame(shape, fps);
draft.tracks[0]!.items[1]!.effects.hits = [{ src: srcAtLocalFrame(shape, DROP_F - S0, fps), flash: 0.25, punch: { scale: 1.15, duration: 0.3 } }];

async function readPlan(): Promise<EditPlan> {
  const res = await fetch(`${API}/api/edit?project=${PROJECT}`);
  expect(res.ok).toBe(true);
  return (await res.json()).plan as EditPlan;
}
const attacco = async (): Promise<EditItem> => findItem(await readPlan(), "attacco")!;
/** Timeline frame of the first hit in the SAVED plan (null: no hit). */
const savedHitFrame = async () => {
  const it = await attacco();
  const h = it.effects.hits?.[0];
  return h ? itemStartFrame(it, fps) + hitFrame(it, h, fps) : null;
};

async function waitUp(url: string, proc: ChildProcess, name: string) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`${name} uscito con ${proc.exitCode}`);
    try { if ((await fetch(url)).status < 500) return; } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error(`${name} non risponde su ${url}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

let root: string;
let server: ChildProcess;
let web: ChildProcess;
let context: BrowserContext;
let page: Page;
let videoStart = 0;

test.describe.serial("effetti sulla timeline e nell'ispettore", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    expect(existsSync(SOURCE), `sorgente mancante: ${SOURCE}`).toBe(true);
    expect(existsSync(join(REPO, "dist/index.html")), "manca dist/: bun run build:client").toBe(true);
    root = mkdtempSync(join(tmpdir(), "darkroom-fx-e2e-"));
    const proj = join(root, PROJECT);
    mkdirSync(join(proj, "media"), { recursive: true });
    symlinkSync(SOURCE, join(proj, "media/drago.mp4"));
    writeFileSync(join(proj, "edit.json"), JSON.stringify(draft, null, 2));
    writeFileSync(join(root, "projects.json"), JSON.stringify([
      { id: PROJECT, name: "Effetti e2e", root: proj, kind: "video", views: ["video"], active: true, created_at: Date.now() },
    ]));
    const env = {
      ...process.env,
      PORT: String(API_PORT),
      DARKROOM_REGISTRY: join(root, "projects.json"),
      DARKROOM_PROJECTS_DIR: root,
      GALLERY_ROOT: join(root, "default"),
      DARKROOM_DB: join(root, "default.db"),
      DARKROOM_WORKER_LOCK: join(root, "worker.lock"),
      DARKROOM_RUNNER_LOCK: join(root, "runner.lock"),
      CHATGPT_CDP_PORT: "19298",
      DARKROOM_NO_AUTOBUILD: "1",
    };
    server = spawn(BUN, ["run", "server/index.ts"], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
    server.stderr?.on("data", (d) => process.stderr.write(`[server] ${d}`));
    web = spawn(BUN, ["run", "tests/e2e/serve.ts", "--port", String(WEB_PORT), "--backend", API], { cwd: REPO, stdio: "ignore" });
    await waitUp(`${API}/api/edit?project=${PROJECT}`, server, "backend");
    await waitUp(BASE, web, "serve.ts");

    context = await browser.newContext({
      baseURL: BASE,
      viewport: { width: 1440, height: 900 },
      recordVideo: { dir: join(root, "video"), size: { width: 1440, height: 900 } },
    });
    page = await context.newPage();
    videoStart = Date.now();
    page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  });

  test.afterAll(async () => {
    const video = page?.video();
    await page?.close();
    await context?.close();
    if (video) {
      mkdirSync(MEDIA, { recursive: true });
      const p = await video.path().catch(() => null);
      const tmp = join(root, "flow.webm");
      if (p && existsSync(p)) spawnSync("cp", [p, tmp]);
      else await video.saveAs(tmp);
      // The page load is not the flow: keep the last 20 s at most.
      const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", tmp], { encoding: "utf8" });
      const d = Number(probe.stdout.trim());
      const ss = Number.isFinite(d) && d > 20 ? (d - 20).toFixed(2) : "0";
      const r = spawnSync("ffmpeg", ["-y", "-v", "error", "-ss", ss, "-i", tmp, "-c:v", "libvpx-vp9", "-b:v", "1500k", "-an", OUT_VIDEO]);
      if (r.status !== 0) spawnSync("cp", [tmp, OUT_VIDEO]);
      console.log("VIDEO", OUT_VIDEO, `(${d.toFixed(1)} s registrati, tagliato da ${ss} s)`);
    }
    server?.kill();
    web?.kill();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test("il colpo sul drop si vede, si sposta col mouse, si modifica, si toglie e torna", async () => {
    test.setTimeout(90_000);
    await page.goto(`/p/${PROJECT}/video`);
    await expect(page.getByTestId("edit-editor")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("piece-attacco")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });
    expect(await savedHitFrame()).toBe(DROP_F);

    // 1. The hit is a mark on the piece, on frame 250, with its label and its two tails.
    const mark = page.locator('[data-testid="fx-mark"][data-kind="hit"][data-item="attacco"]');
    await expect(mark).toBeVisible();
    await expect(mark).toHaveAttribute("data-frame", String(DROP_F));
    await expect(mark).toContainText("flash + zoom");
    await expect(mark.getByTestId("fx-tail-flash")).toBeVisible();
    await expect(mark.getByTestId("fx-tail-zoom")).toBeVisible();
    // On the drop marker, to the pixel (both are drawn with the same time -> px map).
    const dropX = (await page.getByTestId("marker-drop").boundingBox())!.x;
    const markX = (await mark.boundingBox())!.x + 7;
    expect(Math.abs(markX - dropX)).toBeLessThanOrEqual(1.5);
    // The slow push is a mark too.
    await expect(page.locator('[data-testid="fx-mark"][data-kind="pushIn"][data-item="attacco"]')).toBeVisible();

    // Click: picked on the timeline and in the inspector.
    await mark.click({ position: { x: 7, y: 7 } });
    await expect(mark).toHaveAttribute("data-selected", "1");
    const row = page.locator('[data-testid="fx-row"][data-kind="hit"]');
    await expect(row).toHaveAttribute("data-selected", "1");
    await expect(row.getByTestId("fx-where")).toContainText(`f ${DROP_F}`);
    await page.waitForTimeout(500);

    // 2. Drag with the real mouse onto the beat at 11 s: snapped there, saved at that frame.
    const piece = page.getByTestId("piece-attacco");
    const pb = (await piece.boundingBox())!;
    const pps = pb.width / (itemFrames(shape, fps) / fps);
    const mb = (await mark.boundingBox())!;
    const x0 = mb.x + 7, y0 = mb.y + mb.height / 2;
    const dx = ((BEAT_F - DROP_F) / fps) * pps + 3; // a few px off: the snap brings it home
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) {
      await page.mouse.move(x0 + (dx * i) / 12, y0);
      await page.waitForTimeout(40);
    }
    await expect(page.getByTestId("fx-drag-label")).toContainText("beat");
    await page.mouse.up();
    await expect.poll(savedHitFrame, { timeout: 15_000 }).toBe(BEAT_F);
    const onBeat = await attacco();
    expect(onBeat.effects.hits![0]!.src).toBeCloseTo(srcAtLocalFrame(onBeat, BEAT_F - S0, fps), 6);
    await expect(mark).toHaveAttribute("data-frame", String(BEAT_F));
    await expect(row.getByTestId("fx-where")).toContainText(`f ${BEAT_F}`);
    await page.waitForTimeout(500);

    // Back near the drop (4 px off): it snaps onto frame 250.
    const mb2 = (await mark.boundingBox())!;
    const x1 = mb2.x + 7;
    const back = x1 - ((BEAT_F - DROP_F) / fps) * pps - 4;
    await page.mouse.move(x1, y0);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) {
      await page.mouse.move(x1 + ((back - x1) * i) / 12, y0);
      await page.waitForTimeout(40);
    }
    await expect(page.getByTestId("fx-drag-label")).toContainText("drop");
    await page.mouse.up();
    await expect.poll(savedHitFrame, { timeout: 15_000 }).toBe(DROP_F);
    await page.waitForTimeout(500);

    // 3. The flash lasts 0,5 s, typed in the inspector.
    await expect(row).toHaveAttribute("data-selected", "1");
    await row.getByTestId("fx-flash-duration").locator("input").fill("0.5");
    await expect.poll(async () => (await attacco()).effects.hits?.[0]?.flash, { timeout: 15_000 }).toBe(0.5);
    // The white tail on the timeline doubles with it.
    await expect.poll(async () => (await mark.getByTestId("fx-tail-flash").boundingBox())!.width, { timeout: 5000 }).toBeGreaterThan(0.45 * pps);
    await page.waitForTimeout(500);

    // 4. Canc on the picked mark removes it (the piece stays), ⌘Z puts it back as it was.
    await mark.click({ position: { x: 7, y: 7 } });
    await page.keyboard.press("Delete");
    await expect(mark).toHaveCount(0);
    await expect.poll(async () => (await attacco()).effects.hits ?? null, { timeout: 15_000 }).toBeNull();
    expect((await readPlan()).tracks[0]!.items.map((i) => i.id)).toEqual(["volo", "attacco"]);
    await page.waitForTimeout(500);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(mark).toHaveAttribute("data-frame", String(DROP_F));
    await expect.poll(savedHitFrame, { timeout: 15_000 }).toBe(DROP_F);
    expect((await attacco()).effects.hits![0]!.flash).toBe(0.5);

    // The picked state, for the screenshot.
    await mark.click({ position: { x: 7, y: 7 } });
    await expect(row).toHaveAttribute("data-selected", "1");
    // «vai qui» brings the playhead onto the hit; four frames later the flash is fading.
    await row.getByTestId("fx-goto").click();
    await expect(page.getByTestId("program-time")).toContainText(":10:10");
    for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId("program-time")).toContainText(":10:14");
    // The picture under a ~67% veil, never the flash frame left on the canvas.
    await expect.poll(() => page.evaluate(() => {
      const c = document.querySelector('[data-testid="edit-monitor"] canvas') as HTMLCanvasElement;
      return c.getContext("2d")!.getImageData(c.width / 2, c.height / 2, 1, 1).data[0];
    }), { timeout: 10_000 }).toBeLessThan(250);
    mkdirSync(MEDIA, { recursive: true });
    await page.screenshot({ path: OUT_SHOT });
    console.log("SCREENSHOT", OUT_SHOT, `flusso in ${((Date.now() - videoStart) / 1000).toFixed(1)} s`);
  });
});
