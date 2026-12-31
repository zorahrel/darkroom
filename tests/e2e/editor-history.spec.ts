/**
 * E2E of undo and the History panel, with the real mouse and keyboard on an isolated
 * project (tests/e2e/isolated.ts): five different gestures (a curve point dragged, a cut
 * with B, an effect switched on, a piece dragged, a speed typed in the inspector), then
 * ⌘Z five times — the first with the focus still in the number field — must bring the
 * SAVED plan back to the start, and redo must put all five back. After a reload ⌘Z still
 * works, the panel lists the steps by name, a click on a step goes back to it without
 * losing the ones after, and a plan written by an agent is one more step that ⌘Z undoes.
 *
 *   E2E_HISTORY_PORT backend port (default 3548), E2E_HISTORY_WEB client port (default 4528)
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "playwright/test";
import { startIsolated, type Isolated } from "./isolated";

const PROJECT = "cronologia-e2e";
const MEDIA = join(homedir(), ".topics/media/drago-editor");
const VIDEO_OUT = join(MEDIA, "cronologia-raw.webm");
const SHOT = join(MEDIA, "cronologia.png");

type Item = { id: string; start: number; speed: number; speedCurve?: unknown[]; effects: Record<string, unknown> };
type Plan = { revision?: number; tracks: { kind: string; items: Item[] }[]; markers: unknown[] };

const startPlan = {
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

let iso: Isolated;
let context: BrowserContext;
let page: Page;

const readPlan = async (): Promise<Plan> => {
  const res = await fetch(`${iso.api}/api/edit?project=${PROJECT}`);
  expect(res.ok).toBe(true);
  return (await res.json()).plan as Plan;
};
/** The plan's content: the revision grows on every save and says nothing about it. */
const strip = (p: Plan) => JSON.stringify({ ...p, revision: undefined });
const savedIs = async (want: Plan, what: string) =>
  expect.poll(async () => strip(await readPlan()), { timeout: 10_000, message: what }).toBe(strip(want));
const waitSaved = async () => {
  await expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 10_000 });
};
/** A gesture landed: the saved plan moved away from `prev`. */
async function landed(prev: Plan): Promise<Plan> {
  await expect.poll(async () => strip(await readPlan()), { timeout: 10_000 }).not.toBe(strip(prev));
  await waitSaved();
  return readPlan();
}
const videoItems = (p: Plan) => p.tracks.find((t) => t.kind === "video")!.items;

test.describe.serial("annulla e cronologia del montaggio", () => {
  const snaps: Plan[] = [];

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    iso = await startIsolated({
      project: PROJECT, name: "Cronologia e2e", plan: startPlan,
      apiPort: Number(process.env.E2E_HISTORY_PORT ?? 3548), webPort: Number(process.env.E2E_HISTORY_WEB ?? 4528),
    });
    context = await browser.newContext({
      baseURL: iso.base,
      viewport: { width: 1440, height: 900 },
      recordVideo: { dir: join(iso.root, "video"), size: { width: 1440, height: 900 } },
    });
    page = await context.newPage();
    page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  });

  test.afterAll(async () => {
    const video = page?.video();
    await page?.close();
    await context?.close();
    if (video) {
      mkdirSync(MEDIA, { recursive: true });
      const p = await video.path().catch(() => null);
      if (p && existsSync(p)) copyFileSync(p, VIDEO_OUT);
      else await video.saveAs(VIDEO_OUT).catch(() => {});
      console.log("VIDEO", VIDEO_OUT);
    }
    iso?.stop();
  });

  test("cinque gesti, ⌘Z cinque volte torna al piano di partenza, ⇧⌘Z li rimette", async () => {
    test.setTimeout(90_000);
    await page.goto(`/p/${PROJECT}/video`);
    await expect(page.getByTestId("edit-editor")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("piece-volo")).toBeVisible({ timeout: 30_000 });
    await waitSaved();
    snaps.push(await readPlan());

    // 1. Drag the first point of volo's curve up (mouse).
    const volo = page.getByTestId("piece-volo");
    await volo.click({ position: { x: 30, y: 40 } });
    await expect(volo.getByTestId("curve-editor")).toBeVisible();
    const pt = (await volo.getByTestId("curve-point-0").locator("circle").first().boundingBox())!;
    const x = pt.x + pt.width / 2, y = pt.y + pt.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) { await page.mouse.move(x, y - i); await page.waitForTimeout(25); }
    await page.mouse.up();
    snaps.push(await landed(snaps[0]!));
    expect(videoItems(snaps[1]!).find((i) => i.id === "volo")!.speedCurve).toBeTruthy();

    // 2. Cut attacco at the playhead with B (keyboard).
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowDown");
    for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowRight");
    await page.keyboard.press("b");
    snaps.push(await landed(snaps[1]!));
    expect(videoItems(snaps[2]!).length).toBe(3);

    // 3. Add a fade in to the selected piece (a click in the inspector's «Effetti»).
    await page.getByTestId("piece-attacco").click({ position: { x: 12, y: 40 } });
    await page.getByTestId("fx-add-fadeIn").click();
    snaps.push(await landed(snaps[2]!));
    expect(videoItems(snaps[3]!).find((i) => i.id === "attacco")!.effects.fadeIn).toBeTruthy();

    // 4. Drag the last piece to the right (mouse).
    const last = videoItems(snaps[3]!).at(-1)!;
    const box = (await page.getByTestId(`piece-${last.id}`).boundingBox())!;
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) { await page.mouse.move(cx + i * 10, cy); await page.waitForTimeout(25); }
    await page.mouse.up();
    snaps.push(await landed(snaps[3]!));
    expect(videoItems(snaps[4]!).at(-1)!.start).toBeGreaterThan(last.start);

    // 5. Type a speed into the inspector (keyboard): the focus stays in the field.
    await page.getByTestId("piece-attacco").click({ position: { x: 12, y: 40 } });
    const speed = page.getByTestId("speed-section").locator("input").first();
    await speed.click({ clickCount: 3 });
    await page.keyboard.type("2");
    snaps.push(await landed(snaps[4]!));
    expect(videoItems(snaps[5]!).find((i) => i.id === "attacco")!.speed).toBe(2);
    await expect(speed).toBeFocused();

    // ⌘Z five times, the first one from inside the number field.
    for (let i = 0; i < 5; i++) {
      await page.keyboard.press("Meta+z");
      await page.waitForTimeout(220);
    }
    await savedIs(snaps[0]!, "⌘Z ×5 riporta il piano salvato a quello di partenza");
    await waitSaved();

    // Redo: ⇧⌘Z three times and ctrl+Y twice (the Windows way).
    for (let i = 0; i < 3; i++) { await page.keyboard.press("Meta+Shift+z"); await page.waitForTimeout(220); }
    for (let i = 0; i < 2; i++) { await page.keyboard.press("Control+y"); await page.waitForTimeout(220); }
    await savedIs(snaps[5]!, "⇧⌘Z ×3 + ctrl+Y ×2 rimettono i cinque gesti");
    await waitSaved();
  });

  test("dopo un ricaricamento ⌘Z va ancora, la cronologia nomina i passi e un clic ci torna", async () => {
    test.setTimeout(60_000);
    await page.reload();
    await expect(page.getByTestId("piece-volo")).toBeVisible({ timeout: 30_000 });
    await waitSaved();
    await expect(page.getByTestId("undo")).toBeEnabled({ timeout: 10_000 });
    await expect(page.getByTestId("undo")).toHaveAttribute("title", /^Annulla: velocità/);

    await page.keyboard.press("Meta+z");
    await savedIs(snaps[4]!, "⌘Z dopo il ricaricamento toglie la velocità scritta");
    await waitSaved();

    await page.keyboard.press("h");
    const panel = page.getByTestId("history-panel");
    await expect(panel).toBeVisible();
    const labels = panel.getByTestId("history-label");
    await expect(labels).toHaveCount(6);
    // The full label lives in data-label: the row shows what changed first and the piece apart.
    const text = (await labels.evaluateAll((els) => els.map((e) => e.getAttribute("data-label") ?? ""))).join(" | ");
    for (const w of ["piano di partenza", "curva di «volo»", "tagliato «attacco» a 0:03.50", "aggiunto fade in", "spostato", "velocità 2"]) {
      expect(text, `la cronologia nomina «${w}»`).toContain(w);
    }
    const rows = panel.getByTestId("history-row");
    await expect(rows.nth(4)).toHaveAttribute("data-head", "1");
    await expect(rows.nth(5)).toHaveAttribute("data-future", "1");

    // A click on the curve's step: the plan goes back there, the later steps stay, greyed.
    await rows.nth(1).click();
    await savedIs(snaps[1]!, "il clic sul passo della curva ripristina quel piano");
    await expect(rows).toHaveCount(6);
    await expect(rows.nth(1)).toHaveAttribute("data-head", "1");
    for (const i of [2, 3, 4, 5]) await expect(rows.nth(i)).toHaveAttribute("data-future", "1");
    await waitSaved();

    // Nothing lost: redo walks forward from there.
    await page.keyboard.press("Meta+Shift+z");
    await savedIs(snaps[2]!, "⇧⌘Z dopo il clic rimette il taglio");
    await waitSaved();
  });

  test("un piano scritto da un agente è un passo in più, e ⌘Z lo toglie", async () => {
    test.setTimeout(60_000);
    const before = await readPlan();
    const agent = { ...before, markers: [{ t: 1, label: "nota dell'agente", kind: "note" }] };
    const res = await fetch(`${iso.api}/api/edit?project=${PROJECT}`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(agent),
    });
    expect(res.ok).toBe(true);
    const panel = page.getByTestId("history-panel");
    await expect(panel.getByTestId("history-label").last()).toHaveText("piano cambiato da un agente", { timeout: 10_000 });
    await expect(panel.getByTestId("history-row").last()).toContainText("agente");
    // The agent's step came from the mark: the greyed steps left the line, kept as a branch.
    await expect(panel.getByTestId("history-dropped-toggle")).toContainText("3 passi scartati");

    await page.locator("h1, h2").filter({ hasText: "Montaggio" }).first().click();
    await page.keyboard.press("Meta+z");
    await savedIs(before, "⌘Z toglie il passo dell'agente");
    await waitSaved();
    await panel.getByTestId("history-dropped-toggle").click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: SHOT });
    console.log("SHOT", SHOT);
  });
});
