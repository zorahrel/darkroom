/**
 * E2E of the montage editor's handles on "drago" (a 9:16 plan): the vertical player opens
 * filling the column's height (tabs in the header row, no empty band), the handle makes it
 * smaller for a wider library, the size survives a reload, and a double click goes back. The player is measured as the picture you
 * see: the canvas is object-contain, so its box is fitted to the plan's aspect.
 *
 * Nothing is saved: a resize is not an edit, and every PUT/POST to /api/edit is answered
 * here without reaching the server (and counted: there must be none). edit.json is
 * never written. The horizontal case runs on the same project with the plan's size
 * swapped in the GET response, so the row divider is tested where it feeds the player.
 *
 * The 1440×900 run leaves its video and a before/after pair in ~/.topics/media/drago-editor.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "playwright/test";
import { BASE, MEDIA } from "./drago";

const KEYS = /^darkroom\.edit\./;

/** The picture you see in the program monitor, in CSS pixels. */
const picture = (page: Page) => page.evaluate(() => {
  const c = document.querySelector<HTMLCanvasElement>('[data-testid="edit-preview-canvas"]')!;
  const r = c.getBoundingClientRect();
  const a = c.width / c.height;
  const w = Math.min(r.width, r.height * a);
  return { width: w, height: w / a };
});

/** A dot that follows the mouse: the recorded video does not draw the pointer. */
const SHOW_POINTER = () => {
  addEventListener("DOMContentLoaded", () => {
    const dot = document.createElement("div");
    dot.style.cssText = "position:fixed;z-index:99999;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;"
      + "background:rgba(255,170,40,.85);box-shadow:0 0 0 2px #000;pointer-events:none;left:-50px;top:-50px";
    document.body.appendChild(dot);
    addEventListener("pointermove", (e: PointerEvent) => { dot.style.left = `${e.clientX}px`; dot.style.top = `${e.clientY}px`; }, true);
    addEventListener("pointerdown", () => { dot.style.transform = "scale(.7)"; }, true);
    addEventListener("pointerup", () => { dot.style.transform = ""; }, true);
  });
};

type Plan = { width: number; height: number };
const landscape = <T extends Plan>(p: T): T => ({ ...p, width: Math.max(p.width, p.height), height: Math.min(p.width, p.height) });

type Opened = {
  page: Page;
  writes: () => number;
  /** Seconds since the recording started: where the gesture begins in the video. */
  clock: () => number;
  close: (videoTo?: string, from?: number) => Promise<void>;
};

async function open(browser: Browser, viewport: { width: number; height: number }, opts: { horizontal?: boolean; record?: boolean } = {}): Promise<Opened> {
  const context = await browser.newContext({
    baseURL: BASE, viewport,
    ...(opts.record ? { recordVideo: { dir: join(mkdtempSync(join(tmpdir(), "editor-resize-")), "video"), size: viewport } } : {}),
  });
  const started = Date.now();
  await context.addInitScript(SHOW_POINTER);
  let writes = 0;
  await context.route((u) => u.pathname === "/api/edit", async (route) => {
    const req = route.request();
    if (req.method() !== "GET") {
      writes++;
      const plan = JSON.parse(req.postData() ?? "{}");
      return route.fulfill({ json: { ok: true, plan, duration: 0 } });
    }
    if (!opts.horizontal) return route.continue();
    const res = await route.fetch();
    const state = await res.json();
    state.plan = landscape(state.plan);
    return route.fulfill({ response: res, json: state });
  });
  // The editor adopts the server's undo line at opening, whose head step carries the plan
  // too: it gets the same swap, or the vertical plan comes back a moment later.
  if (opts.horizontal) {
    await context.route((u) => u.pathname === "/api/edit/history" || u.pathname.startsWith("/api/edit/history/"), async (route) => {
      const res = await route.fetch();
      const view = await res.json();
      if (Array.isArray(view.steps)) view.steps = view.steps.map((st: { plan?: Plan }) => (st.plan ? { ...st, plan: landscape(st.plan) } : st));
      else if (view.plan) view.plan = landscape(view.plan);
      return route.fulfill({ response: res, json: view });
    });
  }
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  await page.goto("/p/drago/video");
  await page.evaluate((re) => {
    for (const k of Object.keys(localStorage)) if (new RegExp(re).test(k)) localStorage.removeItem(k);
  }, KEYS.source);
  await page.reload();
  await ready(page);
  return {
    page, writes: () => writes,
    clock: () => (Date.now() - started) / 1000,
    close: async (videoTo, from = 0) => {
      const video = page.video();
      // The page goes first: closing only the context left a 0-byte file with the remote browser.
      await page.close();
      await context.close();
      if (!video || !videoTo) return;
      const raw = join(mkdtempSync(join(tmpdir(), "editor-resize-raw-")), "raw.webm");
      // path() exists only with a local browser; with the browser on the PC the file is streamed back.
      const p = await video.path().catch(() => null);
      if (p && existsSync(p)) copyFileSync(p, raw);
      else await video.saveAs(raw);
      expect(statSync(raw).size, "il video registrato non è vuoto").toBeGreaterThan(10_000);
      // At most 20 s from just before the gesture: page loads on a busy Mac are not the proof.
      // Re-encoded, not stream-copied: a copy starts on the previous keyframe and ran to 23 s.
      const cut = spawnSync("ffmpeg", ["-v", "error", "-y", "-ss", Math.max(0, from).toFixed(2), "-i", raw, "-t", "20",
        "-c:v", "libvpx-vp9", "-b:v", "2M", "-deadline", "realtime", "-cpu-used", "8", "-an", videoTo]);
      if (cut.status !== 0) copyFileSync(raw, videoTo);
      console.log("VIDEO", videoTo, `da ${from.toFixed(1)} s, raw ${statSync(raw).size} B`);
    },
  };
}

async function ready(page: Page) {
  await expect(page.getByTestId("edit-editor")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("edit-preview-canvas")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-testid^="piece-"]').first()).toBeVisible({ timeout: 30_000 });
  // Header and layout settle (fonts, measured header) before anything is measured.
  await page.waitForTimeout(400);
}

/** Press on the handle's centre, move in visible steps, release: the real mouse, no events forged. */
async function drag(page: Page, testId: string, dx: number, dy: number, steps = 16) {
  const b = (await page.getByTestId(testId).boundingBox())!;
  const x = b.x + b.width / 2, y = b.y + b.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(x + (dx * i) / steps, y + (dy * i) / steps);
    await page.waitForTimeout(25);
  }
  await page.mouse.up();
  await page.waitForTimeout(150);
}

/** The handle says it is dragged, and the zone that takes the pointer is at least 8 px across. */
async function grip(page: Page, testId: string, cursor: "col-resize" | "row-resize") {
  const h = page.getByTestId(testId);
  expect(await h.evaluate((el) => getComputedStyle(el).cursor)).toBe(cursor);
  const b = (await h.boundingBox())!;
  const col = cursor === "col-resize";
  const hits = await page.evaluate(({ b, col, id }) => {
    const handle = document.querySelector(`[data-testid="${id}"]`)!;
    const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
    let n = 0;
    for (let d = -6; d <= 6; d++) {
      const el = document.elementFromPoint(col ? cx + d : cx, col ? cy : cy + d);
      if (el && handle.contains(el)) n++;
    }
    return n;
  }, { b, col, id: testId });
  expect(hits, `${testId}: pixel che prendono il puntatore`).toBeGreaterThanOrEqual(8);
}

const close = (a: number, b: number, tol = 2) => expect(Math.abs(a - b), `${a} vs ${b}`).toBeLessThanOrEqual(tol);

for (const viewport of [{ width: 1440, height: 900 }, { width: 1728, height: 1000 }]) {
  const record = viewport.width === 1440;
  test(`video verticale ${viewport.width}×${viewport.height}: il player riempie l'altezza, la maniglia lo restringe e torna`, async ({ browser }) => {
    test.setTimeout(240_000);
    const o = await open(browser, viewport, { record });
    const { page } = o;
    await expect(page.getByTestId("edit-editor")).toHaveAttribute("data-layout", "side");
    await grip(page, "handle-monitor", "col-resize");

    const before = await picture(page);
    // Opens filling the height: from under the tab bar (the header's line) to the transport.
    const header = (await page.locator('[data-testid="edit-editor"] header').first().boundingBox())!;
    const tabs = (await page.getByTestId("monitor-tabs-bar").boundingBox())!;
    close(tabs.y + tabs.height, header.y + header.height, 1);
    const canvas0 = (await page.getByTestId("edit-preview-canvas").boundingBox())!;
    expect(canvas0.y - (tabs.y + tabs.height), "niente fascia vuota sopra il player").toBeLessThanOrEqual(12);
    const transport0 = (await page.getByTestId("program-transport").boundingBox())!;
    expect(viewport.height - (transport0.y + transport0.height), "il player arriva in fondo").toBeLessThanOrEqual(24);
    const gesture = o.clock() - 1;
    if (record) {
      mkdirSync(MEDIA, { recursive: true });
      await page.screenshot({ path: join(MEDIA, "player-prima.png") });
    }
    // Towards the left it is already as tall as it can be: nothing breaks, nothing moves.
    await drag(page, "handle-monitor", -200, 0, 12);
    close((await picture(page)).height, before.height);
    // Towards the right: a narrower column, a smaller player, a wider library.
    await drag(page, "handle-monitor", 200, 0, 24);
    const after = await picture(page);
    console.log(`${viewport.width}×${viewport.height} monitor: ${before.width.toFixed(0)}×${before.height.toFixed(0)} → ${after.width.toFixed(0)}×${after.height.toFixed(0)}`);
    expect(after.height / before.height, "la maniglia restringe il player").toBeLessThanOrEqual(0.85);
    // The picture stays inside the window.
    const box = (await page.getByTestId("edit-preview-canvas").boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
    if (record) await page.screenshot({ path: join(MEDIA, "player-dopo.png") });

    // The size is remembered.
    await page.reload();
    await ready(page);
    const reloaded = await picture(page);
    close(reloaded.height, after.height);

    // Double click: back to the default.
    await page.getByTestId("handle-monitor").dblclick();
    await page.waitForTimeout(150);
    const reset = await picture(page);
    close(reset.height, before.height);
    await page.reload();
    await ready(page);
    close((await picture(page)).height, before.height);

    // The timeline divider (left of the column): shorter timeline, down to a readable minimum.
    await grip(page, "handle-timeline", "row-resize");
    const tl0 = (await page.getByTestId("handle-timeline").boundingBox())!;
    await drag(page, "handle-timeline", 0, 600);
    const tl1 = (await page.getByTestId("handle-timeline").boundingBox())!;
    expect(tl1.y).toBeGreaterThan(tl0.y);
    const tlHeight = viewport.height - (tl1.y + tl1.height);
    expect(tlHeight, "timeline mai sotto il minimo leggibile").toBeGreaterThanOrEqual(150);
    await expect(page.locator('[data-testid^="piece-"]').first()).toBeVisible();
    await page.getByTestId("handle-timeline").dblclick();
    await page.waitForTimeout(150);
    close((await page.getByTestId("handle-timeline").boundingBox())!.y, tl0.y);

    expect(o.writes(), "ridimensionare non salva il piano").toBe(0);
    await o.close(record ? join(MEDIA, "maniglia-player.webm") : undefined, gesture);
  });
}

test("video orizzontale 1440×900: il divisorio della timeline dà altezza al player", async ({ browser }) => {
  const o = await open(browser, { width: 1440, height: 900 }, { horizontal: true });
  const { page } = o;
  await expect(page.getByTestId("edit-editor")).toHaveAttribute("data-layout", "top");
  await grip(page, "handle-timeline", "row-resize");
  // Narrow side panels first: the picture is then bound by the height the divider gives.
  await drag(page, "handle-library", -300, 0);
  await drag(page, "handle-inspector", 400, 0);
  const before = await picture(page);
  await drag(page, "handle-timeline", 0, 400);
  const after = await picture(page);
  console.log(`orizzontale timeline: ${before.width.toFixed(0)}×${before.height.toFixed(0)} → ${after.width.toFixed(0)}×${after.height.toFixed(0)}`);
  // The timeline starts at 220 px under a 30 px mark bar and cannot go under 150 + the bar: the divider
  // frees 70 px for the picture (420 → 490, ×1.17 measured 19/12). It was ×1.24 (100 px) when it started at 250.
  expect(after.height / before.height).toBeGreaterThanOrEqual(1.1);
  await page.reload();
  await ready(page);
  close((await picture(page)).height, after.height);
  await page.getByTestId("handle-timeline").dblclick();
  await page.waitForTimeout(150);
  close((await picture(page)).height, before.height);
  expect(o.writes()).toBe(0);
  await o.close();
});

test("video verticale 1440×900: la cronologia aperta copre esattamente lo slot della libreria", async ({ browser }) => {
  const o = await open(browser, { width: 1440, height: 900 });
  const { page } = o;
  await expect(page.getByTestId("edit-editor")).toHaveAttribute("data-layout", "side");
  await page.getByTestId("history-toggle").click();
  const panel = page.getByTestId("history-panel");
  await expect(panel).toBeVisible();
  await page.waitForTimeout(300);
  const box = async (sel: string) => (await page.locator(sel).first().boundingBox())!;
  const p = await box('[data-testid="history-panel"]');
  // The library's slot: the <aside> left of the inspector handle, under the header, above the timeline divider.
  const lib = await page.getByTestId("handle-inspector").evaluate((h) => {
    const r = h.previousElementSibling!.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  const header = await box('[data-testid="edit-editor"] header');
  const inspector = await page.getByTestId("handle-inspector").evaluate((h) => h.nextElementSibling!.getBoundingClientRect().x);
  const divider = await box('[data-testid="handle-timeline"]');
  console.log(`cronologia ${p.x}/${p.y} ${p.width}×${p.height} · libreria ${lib.x}/${lib.y} ${lib.width}×${lib.height} · header fino a ${header.y + header.height} · divisorio da ${divider.y}`);
  close(p.x, lib.x, 1);
  close(p.y, lib.y, 1);
  close(p.width, lib.width, 1);
  close(p.height, lib.height, 1);
  expect(p.y, "non copre l'intestazione").toBeGreaterThanOrEqual(header.y + header.height - 1);
  expect(p.x + p.width, "non copre l'ispettore").toBeLessThanOrEqual(inspector + 1);
  expect(p.y + p.height, "non copre la timeline").toBeLessThanOrEqual(divider.y + 1);
  mkdirSync(MEDIA, { recursive: true });
  await page.screenshot({ path: join(MEDIA, "cronologia-aperta-side.png") });
  expect(o.writes(), "aprire la cronologia non salva il piano").toBe(0);
  await o.close();
});
