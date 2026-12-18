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
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "playwright/test";
import { openIsolated, type IsolatedPage } from "./isolatedPage";

const API_PORT = Number(process.env.E2E_CURVE_PORT ?? 3547);
const WEB_PORT = Number(process.env.E2E_CURVE_WEB ?? 4527);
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

let app: IsolatedPage;
let page: Page;
const readPlan = () => app.plan<Plan>();
const volo = async () => (await readPlan()).tracks[0]!.items.find((i) => i.id === "volo")!;

test.describe.serial("curva di velocità sulla timeline", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    // This spec pins the stretching behaviour (the piece gets shorter): durata fissa off.
    app = await openIsolated(browser, {
      project: PROJECT, name: "Curva e2e", plan, apiPort: API_PORT, webPort: WEB_PORT, video: OUT,
      storage: { "darkroom.edit.curveFixedLength": "0" },
    });
    page = app.page;
  });
  test.afterAll(async () => { await app?.stop(); });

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
