/**
 * E2E of the precise speed-curve editing, with a real mouse, read back from the SAVED plan:
 *  - the big graph in the inspector: a point dragged sideways changes its t;
 *  - "durata fissa" (on by default): a point dragged down keeps the piece at 390 frames and
 *    moves its end in the source, and the preview follows live during the drag;
 *  - ⌘Z undoes a drag in one step; the number fields write the exact value;
 *  - double click adds, Canc removes, ⌘Z puts it back;
 *  - on the timeline piece, durata fissa off: during the drag the piece does not move,
 *    the timeline does not scroll, and the point stays under the cursor while the piece
 *    stretches; Alt-click removes a point.
 *
 * Runs on a throw-away project (isolated.ts): ~/Darkroom/projects/drago/edit.json is never touched.
 *   E2E_PRECISE_PORT (3548) backend, E2E_PRECISE_WEB (4528) client.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { expect, test, type Locator, type Page } from "playwright/test";
import { openIsolated, type IsolatedPage } from "./isolatedPage";

const PROJECT = "curva-precisa-e2e";
const MEDIA = join(homedir(), ".topics/media/drago-editor");
const FPS = 24;

type Point = { t: number; speed: number };
type Item = { id: string; in: number; out: number; start: number; speed: number; speedCurve?: Point[] };
type Plan = { fps: number; tracks: { kind: string; items: Item[] }[] };

const plan = {
  version: 1, revision: 0, fps: FPS, width: 1080, height: 1920,
  tracks: [
    { id: "v1", kind: "video", items: [
      // 390 frames: the dragon's length on the song.
      { id: "volo", label: "volo", source: "media/drago.mp4", in: 0, out: 16.25, start: 0, speed: 1, effects: {} },
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
  markers: [],
};

let app: IsolatedPage;
let page: Page;
const volo = async () => (await app.plan<Plan>()).tracks[0]!.items[0]!;
const frames = (it: Item) => Math.round(((it.out - it.in) / it.speed) * FPS);
const center = async (l: Locator) => {
  const b = (await l.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
/** Press, move in small steps (so the app sees a real drag), keep holding. */
async function pressAndMove(from: { x: number; y: number }, dx: number, dy: number, steps = 12) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(from.x + (dx * i) / steps, from.y + (dy * i) / steps);
    await page.waitForTimeout(16);
  }
}
const saved = () => expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });
/** A cheap fingerprint of what the preview canvas shows. */
const previewPrint = () => page.evaluate(() => {
  const c = document.querySelector<HTMLCanvasElement>("[data-testid=edit-preview-canvas]")!;
  const s = document.createElement("canvas");
  s.width = 54; s.height = 96;
  const g = s.getContext("2d")!;
  g.drawImage(c, 0, 0, 54, 96);
  const d = g.getImageData(0, 0, 54, 96).data;
  let h = 0;
  for (let i = 0; i < d.length; i += 4) h = (h * 31 + d[i]! + d[i + 1]! * 3 + d[i + 2]! * 7) >>> 0;
  return h;
});
const scrollLeft = () => page.evaluate(() =>
  document.querySelector(".edit-tl .timeline-editor-edit-area .ReactVirtualized__Grid")?.scrollLeft ?? -1);

test.describe.serial("curva di velocità: modifica precisa", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    app = await openIsolated(browser, {
      project: PROJECT, name: "Curva precisa", plan,
      apiPort: Number(process.env.E2E_PRECISE_PORT ?? 3548),
      webPort: Number(process.env.E2E_PRECISE_WEB ?? 4528),
      video: join(MEDIA, "curva-precisa-raw.webm"),
    });
    page = app.page;
  });
  test.afterAll(async () => { await app?.stop(); });

  test("pannello grande, timeline, durata fissa, annulla e numeri", async () => {
    test.setTimeout(120_000);
    await page.goto(`/p/${PROJECT}/video`);
    const piece = page.getByTestId("piece-volo");
    await expect(piece).toBeVisible({ timeout: 30_000 });
    await saved();

    // ---- the panel: select, Curva, "Personalizzata" (five points at 1x), durata fissa on
    await piece.click({ position: { x: 30, y: 40 } });
    await page.getByTestId("speed-mode-curve").click();
    const panel = page.getByTestId("curve-panel");
    await expect(panel).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "durata fissa" })).toHaveAttribute("aria-checked", "true");
    await page.getByTestId("speed-preset-custom").click();
    await expect.poll(async () => (await volo()).speedCurve?.length ?? 0, { timeout: 15_000 }).toBe(5);
    // Graph, point buttons and durata fissa visible together, no scrolling by hand.
    await expect(page.getByTestId("curve-panel-plot")).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("curve-add")).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("curve-length")).toBeInViewport();
    const plotBox = (await page.getByTestId("curve-panel-plot").boundingBox())!;
    expect(plotBox.width, "grafico largo quanto l'ispettore").toBeGreaterThan(250);
    expect(plotBox.height).toBeGreaterThanOrEqual(180);
    expect(plotBox.height).toBeLessThanOrEqual(240);

    // ---- 1. sideways in the panel: t changes, speed stays, still 390 frames
    const p2 = await center(panel.getByTestId("curve-panel-point-2").locator("circle").first());
    // A fraction of the plot, not fixed pixels: the inspector is ~760 px wide at 1440, so
    // 50 px were only +0.07 of t.
    const plotW = Number(await page.getByTestId("curve-panel-plot").getAttribute("data-plot-w"));
    await pressAndMove(p2, plotW * 0.15, 0);
    await page.mouse.up();
    await expect.poll(async () => (await volo()).speedCurve![2]!.t, { timeout: 15_000 }).toBeGreaterThan(0.6);
    let it = await volo();
    expect(it.speedCurve![2]!.speed).toBe(1);
    expect(frames(it)).toBe(390);

    // ---- 2. down in the panel, durata fissa: the preview follows live, 390 frames kept
    // Playhead near the end: a slower start changes which source frame shows there.
    await page.mouse.click(plotBox.x + plotBox.width * 0.9, plotBox.y + plotBox.height - 30);
    await page.waitForTimeout(600);
    const before = await previewPrint();
    const out0 = it.out;
    const p1 = await center(panel.getByTestId("curve-panel-point-1").locator("circle").first());
    await pressAndMove(p1, 0, 45);
    await expect(panel.getByTestId("curve-panel-label")).toContainText("×");
    await expect.poll(previewPrint, { timeout: 5_000, message: "l'anteprima segue il trascinamento" }).not.toBe(before);
    await expect(page.getByTestId("curve-length")).toHaveAttribute("data-frames", "390");
    await panel.screenshot({ path: join(MEDIA, "curva-pannello.png") });
    await page.mouse.up();
    await expect.poll(async () => (await volo()).out, { timeout: 15_000 }).toBeLessThan(out0 - 0.2);
    it = await volo();
    expect(frames(it), "durata fissa: 390 fotogrammi").toBe(390);
    expect(it.speedCurve![1]!.speed).toBeLessThan(0.7);
    await saved();

    // ---- 3. ⌘Z: the whole drag in one step
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await volo()).out, { timeout: 15_000 }).toBeCloseTo(out0, 5);
    expect((await volo()).speedCurve![1]!.speed).toBe(1);
    await saved();

    // ---- 4. the numbers: exact speed, time within a frame
    // The <g>, not its first circle: the visible dot drawn over the hit area takes the click.
    await panel.getByTestId("curve-panel-point-2").click();
    await page.getByTestId("curve-point-speed").fill("0,65");
    await page.getByTestId("curve-point-speed").press("Enter");
    await expect.poll(async () => (await volo()).speedCurve![2]!.speed, { timeout: 15_000 }).toBe(0.65);
    await page.getByTestId("curve-point-time").fill("9,5");
    await page.getByTestId("curve-point-time").press("Enter");
    await expect.poll(async () => {
      const v = await volo();
      return Math.abs(v.speedCurve![2]!.t * (frames(v) / FPS) - 9.5);
    }, { timeout: 15_000 }).toBeLessThan(1 / FPS);
    expect(frames(await volo())).toBe(390);
    await saved();

    // ---- 5. double click adds, Canc removes, ⌘Z puts it back
    await page.mouse.dblclick(plotBox.x + plotBox.width * 0.88, plotBox.y + plotBox.height * 0.47);
    await expect.poll(async () => (await volo()).speedCurve!.length, { timeout: 15_000 }).toBe(6);
    await saved();
    await page.keyboard.press("Delete");
    await expect.poll(async () => (await volo()).speedCurve!.length, { timeout: 15_000 }).toBe(5);
    await saved();
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await volo()).speedCurve!.length, { timeout: 15_000 }).toBe(6);
    await saved();

    // ---- 6. the timeline piece, durata fissa off: scale frozen, point under the cursor
    await page.getByRole("checkbox", { name: "durata fissa" }).click();
    await expect(page.getByRole("checkbox", { name: "durata fissa" })).toHaveAttribute("aria-checked", "false");
    await page.getByTestId("curve-panel-plot").focus();
    await page.keyboard.press("+");
    await page.keyboard.press("+");
    const editor = piece.getByTestId("curve-editor");
    const pt3 = editor.getByTestId("curve-point-3").locator("circle").first();
    const tl = (await page.getByTestId("edit-timeline").boundingBox())!;
    const c3 = await center(pt3);
    await page.evaluate((dx) => {
      const g = document.querySelector(".edit-tl .timeline-editor-edit-area .ReactVirtualized__Grid")!;
      g.scrollLeft += dx;
    }, c3.x - (tl.x + tl.width / 2));
    await page.waitForTimeout(300);
    const sl0 = await scrollLeft();
    expect(sl0).toBeGreaterThan(0);
    const left0 = (await piece.boundingBox())!.x;
    const w0 = (await piece.boundingBox())!.width;
    const t3 = (await volo()).speedCurve![3]!.t;
    const from = await center(pt3);
    await pressAndMove(from, 0, -5);
    const wLive = (await piece.boundingBox())!.width;
    expect(Math.abs(wLive - w0), "il pezzo si disegna lungo come sarà").toBeGreaterThan(3);
    expect((await piece.boundingBox())!.x, "il pezzo non si sposta sotto il dito").toBeCloseTo(left0, 0);
    expect(await scrollLeft(), "la timeline non scorre").toBe(sl0);
    // The piece shrank around it, yet the point did not slide away from the finger.
    expect(Math.abs((await center(pt3)).x - from.x), "in verticale il punto resta sotto il cursore").toBeLessThan(8);
    // Then sideways (away from the next point), still holding: it follows the cursor.
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(from.x - i * 4, from.y - 5);
      await page.waitForTimeout(16);
    }
    // Within one frame's width: the piece's length is whole frames, the cursor is not.
    const under = await center(pt3);
    expect(Math.abs(under.x - (from.x - 40)), "il punto resta sotto il cursore").toBeLessThan(8);
    expect(await scrollLeft()).toBe(sl0);
    await page.mouse.up();
    await expect.poll(async () => (await volo()).speedCurve![3]!.t, { timeout: 15_000 }).not.toBeCloseTo(t3, 3);
    it = await volo();
    expect(it.speedCurve![3]!.speed).toBeGreaterThan(1);
    expect(frames(it), "durata fissa spenta: il pezzo cambia lunghezza").not.toBe(390);
    await saved();

    // ---- 7. Alt-click on the timeline point takes it away
    const n = (await volo()).speedCurve!.length;
    await editor.getByTestId("curve-point-2").click({ modifiers: ["Alt"] });
    await expect.poll(async () => (await volo()).speedCurve!.length, { timeout: 15_000 }).toBe(n - 1);
    await saved();
  });
});
