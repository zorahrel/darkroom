/**
 * E2E of the speed curve on the timeline: select a piece, drag a point of its curve up,
 * read the SAVED plan back (speedCurve exists, that point is faster, the piece is
 * shorter), undo it in one ⌘Z, then add a point with a double click and take it away with
 * Canc (the piece stays).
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
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "playwright/test";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const BUN = process.env.BUN_BIN ?? "bun";
const SOURCE = process.env.E2E_CURVE_SOURCE
  ?? join(homedir(), "Darkroom/projects/drago/data/video/drago-partenza/clip_higgsfield_1072p_17s_20261217190230.mp4");
const API_PORT = Number(process.env.E2E_CURVE_PORT ?? 3547);
const WEB_PORT = Number(process.env.E2E_CURVE_WEB ?? 4527);
const API = `http://127.0.0.1:${API_PORT}`;
const BASE = `http://127.0.0.1:${WEB_PORT}`;
const PROJECT = "curva-e2e";
const OUT = join(homedir(), ".topics/media/drago-editor/curva.webm");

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
let context: BrowserContext;
let page: Page;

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
    web = spawn(BUN, ["run", "tests/e2e/serve.ts", "--port", String(WEB_PORT), "--backend", API], { cwd: REPO, stdio: "ignore" });
    await waitUp(`${API}/api/edit?project=${PROJECT}`, server, "backend");
    await waitUp(BASE, web, "serve.ts");

    context = await browser.newContext({
      baseURL: BASE,
      viewport: { width: 1440, height: 900 },
      recordVideo: { dir: join(root, "video"), size: { width: 1440, height: 900 } },
    });
    // This spec pins the stretching behaviour (the piece gets shorter): durata fissa off.
    await context.addInitScript(() => localStorage.setItem("darkroom.edit.curveFixedLength", "0"));
    page = await context.newPage();
    page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  });

  test.afterAll(async () => {
    const video = page?.video();
    await page?.close();
    await context?.close();
    if (video) {
      mkdirSync(join(homedir(), ".topics/media/drago-editor"), { recursive: true });
      const p = await video.path().catch(() => null);
      if (p && existsSync(p)) copyFileSync(p, OUT);
      else await video.saveAs(OUT);
      console.log("VIDEO", OUT);
    }
    server?.kill();
    web?.kill();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test("trascina un punto in su, il piano salvato lo segue, ⌘Z lo riporta indietro", async () => {
    test.setTimeout(60_000);
    await page.goto(`/p/${PROJECT}/video`);
    await expect(page.getByTestId("edit-editor")).toBeVisible({ timeout: 30_000 });
    const piece = page.getByTestId("piece-volo");
    await expect(piece).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });
    const before = await volo();
    expect(before.speedCurve).toBeUndefined();

    // Select: the flat curve of its constant speed appears on the piece.
    await piece.click({ position: { x: 30, y: 40 } });
    await expect(piece).toHaveAttribute("data-selected", "1");
    const editor = piece.getByTestId("curve-editor");
    await expect(editor).toBeVisible();
    await expect(editor).toHaveAttribute("data-points", "2");
    await page.waitForTimeout(600);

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
    await page.waitForTimeout(900);

    // One ⌘Z undoes the whole gesture: no curve left, not an intermediate one.
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await volo()).speedCurve === undefined, { timeout: 15_000 }).toBe(true);
    expect((await volo()).speed).toBe(1);
    await expect(editor).toHaveAttribute("data-points", "2");
    await page.waitForTimeout(700);

    // Double click on the line adds a point; Canc with it picked removes the point, not the piece.
    const box = (await piece.boundingBox())!;
    const line = (await piece.getByTestId("curve-point-1").locator("circle").first().boundingBox())!;
    await page.mouse.dblclick(box.x + box.width * 0.5, line.y + line.height / 2);
    await expect(editor).toHaveAttribute("data-points", "3");
    await expect.poll(async () => (await volo()).speedCurve?.length ?? 0, { timeout: 15_000 }).toBe(3);
    await page.waitForTimeout(700);
    await page.keyboard.press("Delete");
    await expect(editor).toHaveAttribute("data-points", "2");
    await expect.poll(async () => (await volo()).speedCurve?.length ?? 0, { timeout: 15_000 }).toBe(2);
    expect((await readPlan()).tracks[0]!.items.map((i) => i.id)).toEqual(["volo", "attacco"]);

    // The inspector offers "Lisci": the next piece continues the same take.
    await page.getByTestId("speed-mode-curve").click();
    await expect(page.getByTestId("speed-smooth")).toBeEnabled();
    await page.waitForTimeout(800);
  });
});
