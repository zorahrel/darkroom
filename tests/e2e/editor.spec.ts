/**
 * E2E of the edit editor on the "drago" project: split (B), ripple trim end (W),
 * speed preset, ripple delete (Backspace), undo (Meta+Z) and the keys panel.
 * The plan is read back from the live API after every step. edit.json is copied
 * aside in beforeAll and restored byte for byte in afterAll.
 */
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "playwright/test";

const API = process.env.E2E_API ?? "http://localhost:3535";
const EDIT_JSON = join(homedir(), "Darkroom/projects/drago/edit.json");
const MEDIA = join(homedir(), ".topics/media/drago-editor");
const VIDEO_DIR = "/tmp/darkroom-editor-e2e/video";

type Item = { id: string; in: number; out: number; start: number; speed: number };
type Plan = { fps: number; revision?: number; tracks: { items: Item[] }[] };

async function readPlan(): Promise<Plan> {
  const res = await fetch(`${API}/api/edit?project=drago`);
  expect(res.ok).toBe(true);
  return (await res.json()).plan as Plan;
}
const items = async () => (await readPlan()).tracks[0]!.items;

const frame = (t: number, fps: number) => Math.round(t * fps);
const endOf = (it: Item) => it.start + (it.out - it.in) / it.speed;

/** Every piece starts on the frame where the previous one ends. Returns the gaps found. */
function gaps(list: Item[], fps: number): string[] {
  const s = [...list].sort((a, b) => a.start - b.start);
  const out: string[] = [];
  if (s.length && frame(s[0]!.start, fps) !== 0) out.push(`inizio a ${s[0]!.start}`);
  for (let i = 1; i < s.length; i++) {
    const prevEnd = frame(endOf(s[i - 1]!), fps);
    const start = frame(s[i]!.start, fps);
    if (prevEnd !== start) out.push(`${s[i - 1]!.id}→${s[i]!.id}: fine ${prevEnd} ≠ inizio ${start}`);
  }
  return out;
}

/** hh:mm:ss:ff → frame index. */
function tcFrames(tc: string, fps: number): number {
  const [h, m, s, f] = tc.trim().split(":").map(Number);
  return ((h! * 60 + m!) * 60 + s!) * fps + f!;
}

let tmp: string;
let context: BrowserContext;
let page: Page;
let fps = 24;

async function saved() {
  await expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });
}
async function playheadFrame(): Promise<number> {
  return tcFrames((await page.getByTestId("program-time").textContent()) ?? "", fps);
}
async function press(key: string, times = 1) {
  for (let i = 0; i < times; i++) await page.keyboard.press(key);
}

test.describe.serial("editor di montaggio, drago", () => {
  test.beforeAll(async ({ browser }) => {
    tmp = mkdtempSync(join(tmpdir(), "drago-edit-"));
    copyFileSync(EDIT_JSON, join(tmp, "edit.json"));
    mkdirSync(MEDIA, { recursive: true });
    context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:4517",
      viewport: { width: 1440, height: 900 },
      recordVideo: { dir: VIDEO_DIR, size: { width: 1440, height: 900 } },
    });
    page = await context.newPage();
    fps = (await readPlan()).fps;
  });

  test.afterAll(async () => {
    const video = page?.video();
    await page?.close();
    await context?.close();
    if (video) await video.saveAs(join(MEDIA, "editor-e2e.webm")).catch(() => {});
    await new Promise((r) => setTimeout(r, 1000));
    if (tmp) copyFileSync(join(tmp, "edit.json"), EDIT_JSON);
  });

  test("apre l'editor", async () => {
    await page.goto("/p/drago/video");
    await expect(page.getByTestId("edit-editor")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("piece-attacco")).toBeVisible({ timeout: 30_000 });
    await saved();
    const list = await items();
    expect(list.map((i) => i.id)).toEqual(["volo", "carezza", "arrivo", "attacco"]);
    expect(gaps(list, fps)).toEqual([]);
    // The program monitor and the filmstrips load after the plan: wait for the frame.
    await expect.poll(() => page.evaluate(() =>
      document.querySelector<HTMLVideoElement>('[data-testid="edit-monitor"] video')?.readyState ?? 0), { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(2500);
    await page.screenshot({ path: join(MEDIA, "editor-1440x900.png") });
  });

  let cutFrame = 0;
  let newId = "";

  test("B taglia attacco alla testina", async () => {
    await page.getByTestId("piece-attacco").click();
    await expect(page.getByTestId("piece-attacco")).toHaveAttribute("data-selected", "1");
    await press("End");
    await press("ArrowLeft", 72); // 3 s back: 13,25 s, inside attacco (10,417-16,25)
    cutFrame = await playheadFrame();
    expect(cutFrame).toBe(frame(16.25, fps) - 72);
    await press("b");
    await expect.poll(async () => (await items()).length, { timeout: 15_000 }).toBe(5);
    await saved();
    const list = await items();
    const fresh = list.find((i) => !["volo", "carezza", "arrivo", "attacco"].includes(i.id));
    expect(fresh, JSON.stringify(list)).toBeTruthy();
    newId = fresh!.id;
    expect(frame(fresh!.start, fps)).toBe(cutFrame);
    expect(frame(endOf(list.find((i) => i.id === "attacco")!), fps)).toBe(cutFrame);
    expect(gaps(list, fps)).toEqual([]);
  });

  test("W a metà del pezzo scelto lo accorcia senza buco", async () => {
    const before = (await items()).find((i) => i.id === "attacco")!;
    const s = frame(before.start, fps);
    const e = frame(endOf(before), fps);
    const mid = Math.round((s + e) / 2);
    await page.getByTestId("piece-attacco").click();
    await expect(page.getByTestId("piece-attacco")).toHaveAttribute("data-selected", "1");
    const now = await playheadFrame();
    await press(now > mid ? "ArrowLeft" : "ArrowRight", Math.abs(now - mid));
    expect(await playheadFrame()).toBe(mid);
    await press("w");
    await expect.poll(async () => frame(endOf((await items()).find((i) => i.id === "attacco")!), fps), { timeout: 15_000 }).toBe(mid);
    await saved();
    const list = await items();
    expect(list.length).toBe(5);
    expect(frame(list.find((i) => i.id === newId)!.start, fps)).toBe(mid);
    expect(gaps(list, fps)).toEqual([]);
  });

  test("velocità 0,5× sul pezzo scelto", async () => {
    await page.getByTestId(`piece-${newId}`).click();
    await expect(page.getByTestId(`piece-${newId}`)).toHaveAttribute("data-selected", "1");
    await page.getByTestId("speed-0.5").click();
    await expect.poll(async () => (await items()).find((i) => i.id === newId)!.speed, { timeout: 15_000 }).toBe(0.5);
    await saved();
    expect(gaps(await items(), fps)).toEqual([]);
  });

  let beforeDelete: Item[] = [];

  test("Backspace elimina il pezzo scelto e chiude il buco", async () => {
    beforeDelete = await items();
    await page.getByTestId("piece-arrivo").click();
    await expect(page.getByTestId("piece-arrivo")).toHaveAttribute("data-selected", "1");
    await press("Backspace");
    await expect.poll(async () => (await items()).length, { timeout: 15_000 }).toBe(beforeDelete.length - 1);
    await saved();
    const list = await items();
    expect(list.some((i) => i.id === "arrivo")).toBe(false);
    expect(gaps(list, fps)).toEqual([]);
  });

  test("Meta+Z riporta il pezzo eliminato", async () => {
    await press("Meta+z");
    await expect.poll(async () => (await items()).length, { timeout: 15_000 }).toBe(beforeDelete.length);
    await saved();
    const list = await items();
    const pick = (l: Item[]) => l.map((i) => ({ id: i.id, start: frame(i.start, fps), in: i.in, out: i.out, speed: i.speed }));
    expect(pick(list)).toEqual(pick(beforeDelete));
  });

  test("? apre il pannello tasti", async () => {
    await press("?");
    await expect(page.getByTestId("keys-panel")).toBeVisible();
    await press("Escape");
    await expect(page.getByTestId("keys-panel")).toBeHidden();
  });

  test("vista stretta 390×844", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    // The narrow layout is a scrolling column: the monitor must keep its height there
    // (it used to be squeezed to 12 px by flex-shrink).
    await expect(page.getByTestId("edit-editor")).toBeVisible();
    await expect(page.getByTestId("edit-timeline")).toBeVisible();
    await expect.poll(async () => (await page.getByTestId("edit-monitor").boundingBox())?.height ?? 0).toBeGreaterThan(300);
    await expect(page.getByTestId("edit-inspector")).toBeAttached();
    await page.waitForTimeout(800);
    await page.screenshot({ path: join(MEDIA, "editor-390x844.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
  });
});
