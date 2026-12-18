/**
 * E2E of the timeline on a throw-away project:
 * - the speed curve: select a piece, drag a point of its curve up, read the SAVED plan back
 *   (speedCurve exists, that point is faster, the piece is shorter), undo it in one ⌘Z,
 *   then add a point with a double click and take it away with Canc (the piece stays);
 * - the end of the timeline: it scrolls to the end of the plan + 24 px and no further,
 *   grows only while a piece is dragged past the end, and a hole left behind is black;
 * - the zoom: ctrl + small wheel deltas (what a trackpad pinch sends) zoom gradually
 *   around the pointer, the plain wheel pans, zooming out stops at "the whole plan".
 * Each test records its own video.
 *
 * Isolated on purpose: the drago's edit.json is the one Attilio is looking at, and the
 * live backend may not know speed curves yet. This spec starts THIS checkout's backend
 * on its own port with a throw-away registry holding one project ("curva-e2e") in a temp
 * folder, whose only source is a symlink to a video; plus serve.ts for the client build
 * (dist/ of this checkout). Everything is removed at the end.
 *
 *   E2E_CURVE_SOURCE   the video to cut (default: the drago clip)
 *   E2E_CURVE_PORT     backend port (default 3547), E2E_CURVE_WEB client port (default 4527)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Browser, type BrowserContext, type Page } from "playwright/test";
import { filmstripsLoaded } from "./drago";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const BUN = process.env.BUN_BIN ?? "bun";
const SOURCE = process.env.E2E_CURVE_SOURCE
  ?? join(homedir(), "Darkroom/projects/drago/data/video/drago-partenza/clip_higgsfield_1072p_17s_20261217190230.mp4");
const API_PORT = Number(process.env.E2E_CURVE_PORT ?? 3547);
const WEB_PORT = Number(process.env.E2E_CURVE_WEB ?? 4527);
const API = `http://127.0.0.1:${API_PORT}`;
const BASE = `http://127.0.0.1:${WEB_PORT}`;
const PROJECT = "curva-e2e";
const MEDIA = join(homedir(), ".topics/media/drago-editor");
const END_MARGIN = 24; // client/src/pages/edit/logic.ts

type Point = { t: number; speed: number };
type Item = { id: string; in: number; out: number; start: number; speed: number; speedCurve?: Point[] };
type Plan = { fps: number; tracks: { kind: string; items: Item[] }[] };

const plan = {
  version: 1, revision: 0, fps: 24, width: 1080, height: 1920,
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "volo", label: "volo", source: "media/drago.mp4", in: 0, out: 3, start: 0, speed: 1, effects: {} },
      { id: "attacco", label: "attacco", source: "media/drago.mp4", in: 3, out: 6, start: 3, speed: 1, effects: {} },
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
  markers: [],
};

async function readPlan(): Promise<Plan> {
  const res = await fetch(`${API}/api/edit?project=${PROJECT}`);
  expect(res.ok).toBe(true);
  return (await res.json()).plan as Plan;
}
const volo = async () => (await readPlan()).tracks[0]!.items.find((i) => i.id === "volo")!;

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
let shared: Browser;

/** A page in a context of its own, recording at 1440×900. */
async function recorded(): Promise<{ context: BrowserContext; page: Page }> {
  const context = await shared.newContext({
    baseURL: BASE,
    viewport: { width: 1440, height: 900 },
    recordVideo: { dir: join(root, "video"), size: { width: 1440, height: 900 } },
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  return { context, page };
}
/**
 * Save the video as ~/.topics/media/drago-editor/<name>, from the gesture on: the page load
 * before it is cut (on a loaded Mac it alone can take 20 s), nothing else. The cut is
 * measured from the END of the recording (it stops when the page closes), because its
 * start does not line up with the test's clock.
 */
async function keepVideo(context: BrowserContext, page: Page, name: string, gestureAt = 0) {
  const keep = gestureAt ? (Date.now() - gestureAt) / 1000 + 1.5 : 0;
  const video = page.video();
  await page.close();
  await context.close();
  if (!video) return;
  mkdirSync(MEDIA, { recursive: true });
  const out = join(MEDIA, name);
  const raw = join(root, `raw-${name}`);
  const p = await video.path().catch(() => null);
  if (p && existsSync(p)) copyFileSync(p, raw);
  else await video.saveAs(raw);
  const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", raw], { encoding: "utf8" });
  const from = keep ? Math.max(0, Number(probe.stdout.trim()) - keep) : 0;
  // Re-encoded (fast VP8): a stream copy could only cut on a keyframe, every ~5 s here.
  const cut = from > 0 && spawnSync("ffmpeg", [
    "-v", "error", "-y", "-ss", from.toFixed(2), "-i", raw,
    "-c:v", "libvpx", "-b:v", "3M", "-deadline", "realtime", "-cpu-used", "8", "-an", out,
  ]).status === 0;
  if (!cut) copyFileSync(raw, out);
  console.log("VIDEO", out, cut ? `(da ${from.toFixed(1)} s della registrazione)` : "(intero)");
}
async function openProject(page: Page) {
  await page.goto(`/p/${PROJECT}/video`);
  await expect(page.getByTestId("edit-editor")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("piece-volo")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });
  // The filmstrips decode in the page's main thread: until they are in, every step of the
  // test waits behind them (seconds each on a loaded machine) and the video drags.
  await filmstripsLoaded(page);
}

/** The scrolling rows of the timeline: their width, scroll and where the last piece ends. */
const extent = (page: Page) => page.evaluate(() => {
  const grid = document.querySelector<HTMLElement>(".timeline-editor-edit-area .ReactVirtualized__Grid")!;
  const pieces = [...document.querySelectorAll<HTMLElement>('[data-testid^="piece-"]')];
  const end = Math.max(...pieces.map((p) => p.getBoundingClientRect().right));
  const r = grid.getBoundingClientRect();
  return {
    scrollLeft: grid.scrollLeft, scrollWidth: grid.scrollWidth, clientWidth: grid.clientWidth,
    maxScroll: grid.scrollWidth - grid.clientWidth,
    /** px between the end of the last piece and the right edge of the rows. */
    tail: r.left + grid.clientWidth - end,
  };
});

/** Scroll right with the wheel until it stops moving. */
async function wheelToEnd(page: Page) {
  const box = (await page.getByTestId("edit-timeline").boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.6, box.y + 80);
  // Stopped = three wheel turns in a row that did not move it (one can land mid-frame).
  let last = -1, still = 0;
  for (let i = 0; i < 30 && still < 3; i++) {
    await page.mouse.wheel(1500, 0);
    await page.waitForTimeout(100);
    const sl = (await extent(page)).scrollLeft;
    still = sl === last ? still + 1 : 0;
    last = sl;
  }
}

test.describe.serial("curva di velocità sulla timeline", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    expect(existsSync(SOURCE), `sorgente mancante: ${SOURCE}`).toBe(true);
    expect(existsSync(join(REPO, "dist/index.html")), "manca dist/: bun run build:client").toBe(true);
    root = mkdtempSync(join(tmpdir(), "darkroom-curve-e2e-"));
    const proj = join(root, PROJECT);
    mkdirSync(join(proj, "media"), { recursive: true });
    symlinkSync(SOURCE, join(proj, "media/drago.mp4"));
    writeFileSync(join(proj, "edit.json"), JSON.stringify(plan, null, 2));
    writeFileSync(join(root, "projects.json"), JSON.stringify([
      { id: PROJECT, name: "Curva e2e", root: proj, kind: "video", views: ["video"], active: true, created_at: Date.now() },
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
      CHATGPT_CDP_PORT: "19299",
      DARKROOM_NO_AUTOBUILD: "1",
    };
    server = spawn(BUN, ["run", "server/index.ts"], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
    server.stderr?.on("data", (d) => process.stderr.write(`[server] ${d}`));
    web = spawn(BUN, ["run", "tests/e2e/serve.ts", "--port", String(WEB_PORT), "--backend", API], { cwd: REPO, stdio: ["ignore", "ignore", "pipe"] });
    web.stderr?.on("data", (d) => process.stderr.write(`[serve] ${d}`));
    await waitUp(`${API}/api/edit?project=${PROJECT}`, server, "backend");
    await waitUp(BASE, web, "serve.ts");

    shared = browser;
  });

  test.afterAll(async () => {
    server?.kill();
    web?.kill();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test("trascina un punto in su, il piano salvato lo segue, ⌘Z lo riporta indietro", async () => {
    test.setTimeout(120_000);
    const { context, page } = await recorded();
    let gestureAt = 0;
    try {
    await openProject(page);
    gestureAt = Date.now();
    const piece = page.getByTestId("piece-volo");
    const before = await volo();
    expect(before.speedCurve).toBeUndefined();

    // Select: the flat curve of its constant speed appears on the piece.
    await piece.click({ position: { x: 30, y: 40 } });
    await expect(piece).toHaveAttribute("data-selected", "1");
    const editor = piece.getByTestId("curve-editor");
    await expect(editor).toBeVisible();
    await expect(editor).toHaveAttribute("data-points", "2");
    await page.waitForTimeout(350);

    // Drag the first point up: live, the piece gets shorter before the release.
    const w0 = (await piece.boundingBox())!.width;
    const pt = (await piece.getByTestId("curve-point-0").locator("circle").first().boundingBox())!;
    const x = pt.x + pt.width / 2, y = pt.y + pt.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let i = 1; i <= 14; i++) {
      await page.mouse.move(x, y - i);
      await page.waitForTimeout(45);
    }
    await expect(page.getByTestId("curve-label")).toContainText("×");
    const wLive = (await piece.boundingBox())!.width;
    await page.waitForTimeout(400);
    await page.mouse.up();
    expect(wLive, "durante il trascinamento il pezzo si accorcia dal vivo").toBeLessThan(w0 - 5);

    // The saved plan: a curve, its first point faster than 1x, the piece shorter.
    await expect.poll(async () => (await volo()).speedCurve?.[0]?.speed ?? 0, { timeout: 15_000 }).toBeGreaterThan(1.3);
    const after = await volo();
    expect(after.speedCurve!.length).toBe(2);
    expect(after.speedCurve![1]!.speed).toBe(1);
    expect(after.in).toBe(before.in);
    expect(after.out).toBe(before.out);
    await page.waitForTimeout(450);

    // One ⌘Z undoes the whole gesture: no curve left, not an intermediate one.
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await volo()).speedCurve === undefined, { timeout: 15_000 }).toBe(true);
    expect((await volo()).speed).toBe(1);
    await expect(editor).toHaveAttribute("data-points", "2");
    await page.waitForTimeout(400);

    // Double click on the line adds a point; Canc with it picked removes the point, not the piece.
    const box = (await piece.boundingBox())!;
    const line = (await piece.getByTestId("curve-point-1").locator("circle").first().boundingBox())!;
    await page.mouse.dblclick(box.x + box.width * 0.5, line.y + line.height / 2);
    await expect(editor).toHaveAttribute("data-points", "3");
    await expect.poll(async () => (await volo()).speedCurve?.length ?? 0, { timeout: 15_000 }).toBe(3);
    await page.waitForTimeout(400);
    await page.keyboard.press("Delete");
    await expect(editor).toHaveAttribute("data-points", "2");
    await expect.poll(async () => (await volo()).speedCurve?.length ?? 0, { timeout: 15_000 }).toBe(2);
    expect((await readPlan()).tracks[0]!.items.map((i) => i.id)).toEqual(["volo", "attacco"]);

    // The inspector offers "Lisci": the next piece continues the same take.
    await page.getByTestId("speed-mode-curve").click();
    await expect(page.getByTestId("speed-smooth")).toBeEnabled();
    await page.waitForTimeout(400);
    } finally {
      await keepVideo(context, page, "curva.webm", gestureAt);
    }
  });

  test("la timeline finisce col piano: si allunga solo trascinando oltre, il buco è nero", async () => {
    test.setTimeout(120_000);
    const { context, page } = await recorded();
    let gestureAt = 0;
    try {
      await openProject(page);
      // Zoom in: the plan gets wider than the window, so there is something to scroll.
      // +/− step 1.25× each: four presses ≈ 2.4×. That is the set-up: the video starts after
      // it, once the wider filmstrips are in.
      for (let i = 0; i < 4; i++) await page.keyboard.press("+");
      await expect.poll(async () => (await extent(page)).maxScroll).toBeGreaterThan(200);
      await filmstripsLoaded(page);
      gestureAt = Date.now();

      // 1. Scrolled all the way, the plan ends 24 px before the right edge: no empty seconds.
      await wheelToEnd(page);
      const rest = await extent(page);
      expect(rest.scrollLeft).toBeCloseTo(rest.maxScroll, 0);
      expect(rest.tail, "scrollando fino in fondo, dopo l'ultimo pezzo restano solo 24 px").toBeGreaterThanOrEqual(END_MARGIN - 2);
      expect(rest.tail, "scrollando fino in fondo, dopo l'ultimo pezzo restano solo 24 px").toBeLessThanOrEqual(END_MARGIN + 2);
      await page.waitForTimeout(500);

      // 2. Drag the last piece past the end: the area grows while the hand is down.
      const before = (await readPlan()).tracks[0]!.items.find((i) => i.id === "attacco")!;
      const pb = (await page.getByTestId("piece-attacco").boundingBox())!;
      // Grab it near its visible right end (clear of the trim handle).
      const x0 = pb.x + pb.width - Math.min(pb.width * 0.5, 120), y0 = pb.y + pb.height * 0.75;
      await page.mouse.move(x0, y0);
      await page.mouse.down();
      for (let i = 1; i <= 16; i++) {
        await page.mouse.move(x0 + i * 10, y0);
        await page.waitForTimeout(50);
      }
      const during = await extent(page);
      expect(during.scrollWidth, "durante il trascinamento oltre la fine l'area si allunga").toBeGreaterThan(rest.scrollWidth + 60);
      await page.waitForTimeout(300);
      await page.mouse.up();

      // 3. Let go: the piece moved, the hole behind it is black, the area ends with the new plan.
      await expect.poll(async () => (await readPlan()).tracks[0]!.items.find((i) => i.id === "attacco")!.start, { timeout: 15_000 })
        .toBeGreaterThan(before.start + 0.2);
      const gap = page.getByTestId("video-gap").first();
      await expect(gap).toBeVisible();
      // Bring the whole hole into view (it sits right before the piece, maybe off to the
      // left): this is not what is under test, so the scroll is set, not wheeled.
      await page.evaluate(() => {
        const grid = document.querySelector<HTMLElement>(".timeline-editor-edit-area .ReactVirtualized__Grid")!;
        const g = document.querySelector<HTMLElement>('[data-testid="video-gap"]')!.getBoundingClientRect();
        grid.scrollLeft = Math.max(0, grid.scrollLeft + g.left - grid.getBoundingClientRect().left - 120);
      });
      const rows = (await page.locator(".timeline-editor-edit-area").boundingBox())!;
      await expect.poll(async () => (await gap.boundingBox())!.x, { timeout: 10_000 }).toBeGreaterThan(rows.x + 60);
      const gb = (await gap.boundingBox())!;
      expect(gb.width, "il buco si vede largo abbastanza da misurarlo").toBeGreaterThan(8);
      expect(await gap.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(0, 0, 0)");
      // And on screen: the pixel in the middle of the hole.
      const shot = await page.screenshot({ clip: { x: Math.round(gb.x + gb.width / 2) - 1, y: Math.round(gb.y + gb.height / 2) - 1, width: 2, height: 2 } });
      expect(await page.evaluate(async (b64) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const c = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height });
        const g = c.getContext("2d")!;
        g.drawImage(img, 0, 0);
        return Math.max(...g.getImageData(0, 0, c.width, c.height).data.filter((_, i) => i % 4 !== 3));
      }, shot.toString("base64")), "il buco fra i pezzi è nero sullo schermo").toBeLessThan(12);
      await page.waitForTimeout(400);
      await wheelToEnd(page);
      const after = await extent(page);
      expect(after.scrollWidth).toBeLessThan(during.scrollWidth);
      expect(after.tail, "dopo il rilascio la timeline finisce alla nuova fine del piano").toBeGreaterThanOrEqual(END_MARGIN - 2);
      expect(after.tail, "dopo il rilascio la timeline finisce alla nuova fine del piano").toBeLessThanOrEqual(END_MARGIN + 2);
      await page.waitForTimeout(600);

      // 4. Undo: the hole closes and the timeline ends where it ended.
      await page.keyboard.press("ControlOrMeta+z");
      await expect(page.getByTestId("video-gap")).toHaveCount(0);
      await wheelToEnd(page);
      const back = await extent(page);
      expect(back.scrollWidth).toBeLessThan(after.scrollWidth);
      expect(back.tail).toBeGreaterThanOrEqual(END_MARGIN - 2);
      expect(back.tail).toBeLessThanOrEqual(END_MARGIN + 2);
      await page.waitForTimeout(600);
    } finally {
      await keepVideo(context, page, "fine-timeline.webm", gestureAt);
    }
  });

  test("zoom continuo attorno al puntatore: pinch a piccoli passi, rotella che scorre, limite al piano intero", async () => {
    test.setTimeout(120_000);
    const { context, page } = await recorded();
    let gestureAt = 0;
    try {
      await openProject(page);
      gestureAt = Date.now();
      const tl = page.getByTestId("edit-timeline");
      const box = tl.locator("[data-pps]");
      const pps = async () => Number(await box.getAttribute("data-pps"));
      const cutX = async () => (await page.getByTestId("piece-attacco").boundingBox())!.x;
      const fit = await pps();

      // The pointer on the cut between the two pieces: that instant must stay under it.
      const x0 = await cutX();
      const pb = (await page.getByTestId("piece-attacco").boundingBox())!;
      const y = pb.y + pb.height / 2;
      await page.mouse.move(x0, y);
      await page.waitForTimeout(400);

      // 1. Pinch in: 20 events of 10 px with ctrl (Chrome's pinch is a ctrl+wheel).
      await page.keyboard.down("Control");
      let prev = fit;
      for (let i = 0; i < 20; i++) {
        await page.mouse.wheel(0, -10);
        await page.waitForTimeout(90);
        const { now, cut } = await page.evaluate(() => ({
          now: Number(document.querySelector("[data-pps]")!.getAttribute("data-pps")),
          cut: document.querySelector('[data-testid="piece-attacco"]')!.getBoundingClientRect().x,
        }));
        expect(now / prev, `passo ${i + 1}: lo zoom sale a piccoli passi (≤ 1,3× per 10 px)`).toBeLessThanOrEqual(1.3);
        expect(Math.abs(cut - x0), `passo ${i + 1}: il taglio resta sotto il puntatore`).toBeLessThanOrEqual(2);
        prev = now;
      }
      await page.keyboard.up("Control");
      // 200 px of pinch at ln2/100: about 4×, gradual, not 1.5× per event (that would be 3000×).
      expect(prev / fit, "200 px di pinch ≈ 4×").toBeGreaterThan(3);
      expect(prev / fit, "200 px di pinch ≈ 4×").toBeLessThan(5);
      await page.waitForTimeout(500);

      // 2. The plain wheel pans the time, the zoom stays.
      const sl = async () => page.evaluate(() => document.querySelector<HTMLElement>(".timeline-editor-edit-area .ReactVirtualized__Grid")!.scrollLeft);
      const s0 = await sl();
      for (let i = 0; i < 5; i++) {
        await page.mouse.wheel(0, 60);
        await page.waitForTimeout(80);
      }
      expect(await sl(), "la rotella da sola scorre nel tempo").toBeGreaterThan(s0 + 100);
      expect(await pps()).toBe(prev);
      await page.waitForTimeout(400);

      // 3. Pinch out past the limit: it stops at "the whole plan", no bounce.
      const x1 = (await tl.boundingBox())!.x + 400;
      await page.mouse.move(x1, y);
      await page.keyboard.down("Control");
      let last = prev;
      for (let i = 0; i < 16; i++) {
        await page.mouse.wheel(0, 24);
        await page.waitForTimeout(70);
        const now = await pps();
        expect(now, "indietro non torna mai a salire").toBeLessThanOrEqual(last + 1e-9);
        expect(now, "mai sotto il piano intero").toBeGreaterThanOrEqual(fit - 1e-6);
        last = now;
      }
      await page.keyboard.up("Control");
      expect(last).toBeCloseTo(fit, 4);
      await page.waitForTimeout(400);

      // 4. + from the keyboard: one fixed 1.25× step, around the playhead (which stays put).
      const head = () => page.evaluate(() => document.querySelector(".timeline-editor-cursor")!.getBoundingClientRect().x);
      const h0 = await head();
      await page.keyboard.press("+");
      await expect.poll(pps).toBeGreaterThan(fit * 1.2);
      expect((await pps()) / fit).toBeCloseTo(1.25, 2);
      expect(Math.abs((await head()) - h0), "+ zooma attorno alla testina").toBeLessThanOrEqual(2);
      await page.waitForTimeout(500);
    } finally {
      await keepVideo(context, page, "zoom-timeline.webm", gestureAt);
    }
  });
});
