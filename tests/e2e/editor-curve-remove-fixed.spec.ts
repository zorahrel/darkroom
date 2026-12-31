/**
 * E2E: "elimina punto" on the dragon's single piece (in 0, out = the end of the clip, 390 frames,
 * durata fissa on by default). The piece already uses the whole clip, so taking a slow point off
 * (which raises the mean speed) needs source past the end: the edit must lower the whole curve
 * instead of being refused with "⚠ durata fissa: ...". Read back from the SAVED plan.
 *
 * Runs on a throw-away project (isolated.ts). E2E_REMOVE_PORT (3549) backend, E2E_REMOVE_WEB (4529) client.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { expect, test, type Page } from "playwright/test";
import { openIsolated, type IsolatedPage } from "./isolatedPage";

const PROJECT = "elimina-punto-e2e";
const MEDIA = join(homedir(), ".topics/media/drago-editor");
const FPS = 24;
const CLIP_END = 17.041995; // ffprobe of the dragon clip

type Point = { t: number; speed: number };
type Item = { id: string; in: number; out: number; speed: number; speedCurve?: Point[] };
type Plan = { tracks: { items: Item[] }[] };

// The real piece: the curve of the drago on the song, ending where the clip ends.
const plan = {
  version: 1, revision: 0, fps: FPS, width: 1080, height: 1920,
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "drago", label: "volo → attacco → combattimento", source: "media/drago.mp4", in: 0, out: 17.041996, start: 0, speed: 1.048738, effects: {},
        speedCurve: [
          { t: 0, speed: 0.345 }, { t: 0.370131, speed: 0.5 }, { t: 0.519934, speed: 1.4456 }, { t: 0.555487, speed: 1.8734 },
          { t: 0.622883, speed: 3.0718 }, { t: 0.670615, speed: 2 }, { t: 1, speed: 1 },
        ] },
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
  markers: [],
};

let app: IsolatedPage;
let page: Page;
const drago = async () => (await app.plan<Plan>()).tracks[0]!.items[0]!;
const frames = (it: Item) => Math.round(((it.out - it.in) / it.speed) * FPS);
const saved = () => expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });
const statuses = () => page.getByTestId("edit-status").allTextContents();

test.describe.serial("elimina punto con durata fissa", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    app = await openIsolated(browser, {
      project: PROJECT, name: "Elimina punto", plan,
      apiPort: Number(process.env.E2E_REMOVE_PORT ?? 3549),
      webPort: Number(process.env.E2E_REMOVE_WEB ?? 4529),
      video: join(MEDIA, "elimina-punto-raw.webm"),
    });
    page = app.page;
  });
  test.afterAll(async () => { await app?.stop(); });

  test("un pezzo che usa tutta la clip: il punto va via, i fotogrammi restano, nessun avviso", async () => {
    test.setTimeout(120_000);
    await page.goto(`/p/${PROJECT}/video`);
    const piece = page.getByTestId("piece-drago");
    await expect(piece).toBeVisible({ timeout: 30_000 });
    await saved();
    await piece.click({ position: { x: 30, y: 40 } });
    await page.getByTestId("speed-mode-curve").click();
    const panel = page.getByTestId("curve-panel");
    await expect(panel).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "durata fissa" })).toHaveAttribute("aria-checked", "true");

    let it = await drago();
    expect(it.speedCurve!.length).toBe(7);
    expect(frames(it)).toBe(390);
    expect(it.out).toBeGreaterThan(CLIP_END - 1e-4);
    const before = it.speedCurve!.map((p) => p.t);

    // ---- the slow point (0.37, 0.5x) taken off with the button
    await panel.getByTestId("curve-panel-point-1").click();
    await page.getByTestId("curve-remove").click();
    await expect.poll(async () => (await drago()).speedCurve!.length, { timeout: 15_000 }).toBe(6);
    await saved();
    it = await drago();
    expect(it.speedCurve!.map((p) => p.t), "il punto 2 e' sparito").toEqual(before.filter((_, i) => i !== 1));
    expect(frames(it), "i fotogrammi restano 390").toBe(390);
    expect(it.out, "la fine non passa la clip").toBeLessThanOrEqual(CLIP_END + 1e-6);
    expect(it.speedCurve![0]!.speed, "la curva si e' abbassata").toBeLessThan(0.345);
    const texts = await statuses();
    expect(texts.join(" | "), "nessun avviso").not.toContain("⚠");
    expect(texts.join(" | ")).toContain("curva abbassata del");
    await page.waitForTimeout(800);

    // ---- ⌘Z puts it back, then the fast point (0.67, 2x) with Canc
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await drago()).speedCurve!.length, { timeout: 15_000 }).toBe(7);
    await saved();
    await panel.getByTestId("curve-panel-point-5").click();
    await page.keyboard.press("Delete");
    await expect.poll(async () => (await drago()).speedCurve!.length, { timeout: 15_000 }).toBe(6);
    await saved();
    it = await drago();
    expect(it.speedCurve!.map((p) => p.t)).toEqual(before.filter((_, i) => i !== 5));
    expect(frames(it)).toBe(390);
    expect(it.out).toBeLessThanOrEqual(CLIP_END + 1e-6);
    expect((await statuses()).join(" | ")).not.toContain("⚠");
    await page.waitForTimeout(800);
  });
});
