/**
 * E2E: RAISING a point of the speed curve on the dragon's single piece (in 0, out = the end of
 * the clip, 390 frames, durata fissa on by default). The piece already uses the whole clip, so a
 * faster point needs source past the end: the point must take EXACTLY the speed asked (finger or
 * typed number) and the OTHER points go down by the same factor, never "the point does not move".
 * Read back from the SAVED plan.
 *
 * Runs on a throw-away project (isolated.ts). E2E_RAISE_PORT (3550) backend, E2E_RAISE_WEB (4530) client.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { expect, test, type Locator, type Page } from "playwright/test";
import { openIsolated, type IsolatedPage } from "./isolatedPage";

const PROJECT = "alza-punto-e2e";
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
const center = async (l: Locator) => {
  const b = (await l.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
/** The visible status lines: none may be cut off (the note is what Attilio reads). */
const statusLines = () => page.getByTestId("edit-status").evaluateAll((els) =>
  els.filter((e) => (e as HTMLElement).offsetParent !== null)
    .map((e) => ({ text: e.textContent ?? "", cut: e.scrollWidth > e.clientWidth + 1 })));

test.describe.serial("alza un punto con durata fissa", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    app = await openIsolated(browser, {
      project: PROJECT, name: "Alza punto", plan,
      apiPort: Number(process.env.E2E_RAISE_PORT ?? 3550),
      webPort: Number(process.env.E2E_RAISE_WEB ?? 4530),
      video: join(MEDIA, "alza-punto-raw.webm"),
    });
    page = app.page;
  });
  test.afterAll(async () => { await app?.stop(); });

  test("pezzo che usa tutta la sorgente: il punto sale dalla timeline e dal campo, gli altri scendono", async () => {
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
    const c0 = it.speedCurve!;
    expect(frames(it)).toBe(390);
    expect(it.out).toBeGreaterThan(CLIP_END - 1e-4);
    const FAST = 4; // the fastest point: 3,07x

    // ---- 1. dragged up on the timeline piece (the overlay): no stop on the edge, the point follows the finger
    const dot = piece.getByTestId("curve-editor").getByTestId(`curve-point-${FAST}`).locator("circle").first();
    const from = await center(dot);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let i = 1; i <= 14; i++) {
      await page.mouse.move(from.x, from.y - i);
      await page.waitForTimeout(24);
    }
    await page.mouse.up();
    await expect.poll(async () => (await drago()).speedCurve![FAST]!.speed, { timeout: 15_000 }).toBeGreaterThan(c0[FAST]!.speed * 1.5);
    await saved();
    it = await drago();
    const c1 = it.speedCurve!;
    expect(frames(it), "i fotogrammi restano 390").toBe(390);
    expect(it.out, "la fine non passa la clip").toBeLessThanOrEqual(CLIP_END + 1e-6);
    const k = c1[0]!.speed / c0[0]!.speed;
    expect(k, "gli altri sono scesi").toBeLessThan(0.97);
    for (const i of [1, 2, 3, 5, 6]) expect(c1[i]!.speed / c0[i]!.speed, `punto ${i + 1}: stesso fattore`).toBeCloseTo(k, 2);
    expect(c1.map((p) => p.t), "i tempi dei punti non cambiano").toEqual(c0.map((p) => p.t));
    let lines = await statusLines();
    expect(lines.map((l) => l.text).join(" | ")).toContain("altri punti abbassati del");
    expect(lines.map((l) => l.text).join(" | "), "nessun avviso").not.toContain("⚠");
    expect(lines.filter((l) => l.text.includes("altri punti")).every((l) => !l.cut), "la nota non e' troncata").toBe(true);
    await page.waitForTimeout(600);

    // ---- 2. ⌘Z, then the number in the speed field: exactly 4x, the others go down
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await drago()).speedCurve![FAST]!.speed, { timeout: 15_000 }).toBeCloseTo(c0[FAST]!.speed, 3);
    await saved();
    await panel.getByTestId(`curve-panel-point-${FAST}`).click();
    await page.getByTestId("curve-point-speed").fill("4");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await drago()).speedCurve![FAST]!.speed, { timeout: 15_000 }).toBe(4);
    await saved();
    it = await drago();
    expect(frames(it)).toBe(390);
    expect(it.out).toBeLessThanOrEqual(CLIP_END + 1e-6);
    expect(it.speedCurve![0]!.speed).toBeLessThan(c0[0]!.speed);
    lines = await statusLines();
    expect(lines.map((l) => l.text).join(" | ")).toContain("punto a 4×");
    expect(lines.map((l) => l.text).join(" | ")).not.toContain("⚠");
    await page.waitForTimeout(800);
  });
});
