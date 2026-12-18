/**
 * E2E of the filmstrip inside the timeline pieces: zoom in, scroll, zoom out, scroll back,
 * and at no moment may a thumbnail slot inside a piece be black. A slot passes when it
 * shows a loaded image (an <img> with naturalWidth > 0, or a tile of the loaded sprite) or
 * a placeholder whose colour is clearly not black. The page is sampled every 100 ms during
 * the whole sequence, so a hole that lives for a fraction of a second is caught too.
 *
 * It also logs the numbers behind the defect: how many media requests the strip makes,
 * how many fail, and what one seek costs on this clip (two keyframes in 17 s).
 *
 * Runs on a throw-away project (isolated.ts): ~/Darkroom/projects/drago/edit.json is never touched.
 *   E2E_FILMSTRIP_PORT (3549) backend, E2E_FILMSTRIP_WEB (4529) client,
 *   E2E_FILMSTRIP_VIDEO: where the 1440x900 video goes (none by default).
 */
import { expect, test, type Page } from "playwright/test";
import { openIsolated, type IsolatedPage } from "./isolatedPage";

const PROJECT = "miniature-e2e";
const FPS = 24;
/** From the page load, how long the strip may take to fill for the first time. */
const FIRST_FILL_MS = 15_000;
/** After the last gesture, how long until every visible slot shows its own frame. */
const SETTLE_MS = 5_000;

const plan = {
  version: 1, revision: 0, fps: FPS, width: 1080, height: 1920,
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "volo", label: "volo", source: "media/drago.mp4", in: 0, out: 8, start: 0, speed: 1, effects: {} },
      { id: "attacco", label: "attacco", source: "media/drago.mp4", in: 8, out: 16.25, start: 8, speed: 1, effects: {} },
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
  markers: [],
};

type Census = { total: number; image: number; fallback: number; black: number };

let app: IsolatedPage;
let page: Page;
const media: { url: string; status: number | null; failed: boolean; ms: number }[] = [];

/** Installs `window.__strip()`: every thumbnail slot of a piece that is on screen, classified. */
async function installCensus() {
  await page.evaluate(() => {
    const luma = (c: string) => {
      const m = c.match(/rgba?\(([^)]+)\)/);
      if (!m) return 0;
      const [r = 0, g = 0, b = 0, a = 1] = m[1]!.split(",").map((x) => Number(x.trim()));
      // A transparent slot shows what is behind it: the piece itself (never black).
      if (a === 0) return 255;
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    (window as unknown as { __strip: () => unknown }).__strip = () => {
      const grid = document.querySelector(".edit-tl .timeline-editor-edit-area .ReactVirtualized__Grid");
      const view = grid?.getBoundingClientRect();
      const out = { total: 0, image: 0, fallback: 0, black: 0 };
      if (!view) return out;
      for (const piece of document.querySelectorAll('[data-testid^="piece-"]')) {
        const strip = piece.querySelector(":scope > div.absolute.inset-0.flex");
        if (!strip) continue;
        for (const el of strip.children) {
          const r = el.getBoundingClientRect();
          if (r.width < 2 || r.right <= view.left || r.left >= view.right) continue;
          out.total++;
          if (el instanceof HTMLImageElement) {
            if (el.complete && el.naturalWidth > 0) out.image++;
            else out.black++;
            continue;
          }
          if ((el as HTMLElement).dataset.thumb === "ready") { out.image++; continue; }
          if (luma(getComputedStyle(el).backgroundColor) > 40) out.fallback++;
          else out.black++;
        }
      }
      return out;
    };
  });
}
const census = () => page.evaluate(() => (window as unknown as { __strip: () => Census }).__strip());

/** Samples the census every 100 ms in the page until `stopSampling` is called. */
const startSampling = () => page.evaluate(() => {
  const w = window as unknown as { __samples: Census[]; __timer: number; __strip: () => Census };
  w.__samples = [];
  w.__timer = window.setInterval(() => w.__samples.push(w.__strip()), 100);
});
const stopSampling = () => page.evaluate(() => {
  const w = window as unknown as { __samples: Census[]; __timer: number };
  clearInterval(w.__timer);
  return w.__samples;
});

/** What one seek costs on this clip, measured the way the old grabber did it (diagnostic only). */
const seekCost = () => page.evaluate(async (src: string) => {
  const v = document.createElement("video");
  v.muted = true; v.preload = "auto"; v.src = src;
  await new Promise((r) => v.addEventListener("loadedmetadata", r, { once: true }));
  const out: number[] = [];
  for (const t of [1, 5, 9, 13, 3.5, 12]) {
    const t0 = performance.now();
    await new Promise<void>((r) => {
      const timer = setTimeout(r, 6000);
      v.addEventListener("seeked", () => { clearTimeout(timer); r(); }, { once: true });
      v.currentTime = t;
    });
    out.push(Math.round(performance.now() - t0));
  }
  v.removeAttribute("src"); v.load();
  return out;
}, `/api/edit/media?source=${encodeURIComponent("media/drago.mp4")}&project=${PROJECT}`);

async function wheelOverTimeline(dx: number, steps = 6) {
  const grid = page.locator(".edit-tl .timeline-editor-edit-area .ReactVirtualized__Grid").first();
  const b = (await grid.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + 30);
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(dx / steps, 0);
    await page.waitForTimeout(120);
  }
}

test.describe.serial("miniature della timeline: mai nero dentro un pezzo", () => {
  test.beforeAll(async ({ browser }) => {
    app = await openIsolated(browser, {
      project: PROJECT, name: "Miniature e2e", plan,
      apiPort: Number(process.env.E2E_FILMSTRIP_PORT ?? 3549),
      webPort: Number(process.env.E2E_FILMSTRIP_WEB ?? 4529),
      video: process.env.E2E_FILMSTRIP_VIDEO,
    });
    page = app.page;
    page.on("requestfinished", async (r) => {
      if (!/\/api\/edit\/(media|filmstrip)/.test(r.url())) return;
      const res = await r.response();
      media.push({ url: r.url(), status: res?.status() ?? null, failed: false, ms: Math.round(r.timing().responseEnd) });
    });
    page.on("requestfailed", (r) => {
      if (/\/api\/edit\/(media|filmstrip)/.test(r.url())) media.push({ url: r.url(), status: null, failed: true, ms: -1 });
    });
  });
  test.afterAll(async () => { await app?.stop(); });

  test("zoom e scroll: ogni miniatura visibile ha un'immagine o un segnaposto non nero", async () => {
    test.setTimeout(3 * 60_000);
    const t0 = Date.now();
    await page.goto(`/p/${PROJECT}/video`);
    await expect(page.getByTestId("piece-volo")).toBeVisible({ timeout: 30_000 });
    await installCensus();

    // First fill: from the load, the strip has FIRST_FILL_MS to show no black at all.
    const firstFill = await expect.poll(async () => {
      const c = await census();
      return c.total > 0 && c.black === 0;
    }, { timeout: FIRST_FILL_MS, intervals: [100] }).toBe(true).then(() => true, () => false);
    const firstFillMs = Date.now() - t0;

    await startSampling();
    const steps: string[] = [];
    for (let i = 0; i < 5; i++) { await page.keyboard.press("+"); steps.push("+"); await page.waitForTimeout(350); }
    await wheelOverTimeline(900);
    await page.waitForTimeout(400);
    await page.keyboard.press("+"); await page.waitForTimeout(350);
    await wheelOverTimeline(1400);
    await page.waitForTimeout(400);
    for (let i = 0; i < 3; i++) { await page.keyboard.press("-"); await page.waitForTimeout(350); }
    await wheelOverTimeline(-1600);
    await page.waitForTimeout(400);
    await page.keyboard.press("+"); await page.waitForTimeout(350);
    await wheelOverTimeline(700);
    const settleFrom = Date.now();
    await expect.poll(async () => {
      const c = await census();
      return c.total > 0 && c.image === c.total;
    }, { timeout: SETTLE_MS, intervals: [100] }).toBe(true).catch(() => undefined);
    const settleMs = Date.now() - settleFrom;
    const samples = await stopSampling();
    const last = await census();

    const withBlack = samples.filter((s) => s.black > 0);
    const worst = samples.reduce((m, s) => Math.max(m, s.black), 0);
    const failed = media.filter((m) => m.failed || (m.status !== null && m.status >= 400));
    const timed = media.filter((m) => m.ms >= 0).map((m) => m.ms).sort((a, b) => a - b);
    const seeks = await seekCost();
    console.log("MEASURE", JSON.stringify({
      firstFillMs,
      samples: samples.length,
      samplesWithBlack: withBlack.length,
      worstBlackSlots: worst,
      slotsPerSample: Math.round(samples.reduce((n, s) => n + s.total, 0) / Math.max(1, samples.length)),
      settleMs,
      last,
      // Before the probe below: the strip's own traffic (the player's <video> is in media too).
      stripRequests: media.filter((m) => m.url.includes("/api/edit/filmstrip")).length,
      mediaRequests: media.length,
      mediaFailed: failed.length,
      mediaMedianMs: timed[Math.floor(timed.length / 2)] ?? null,
      seekMs: seeks,
    }));

    expect(firstFill, `entro ${FIRST_FILL_MS} ms dal caricamento nessuna miniatura nera`).toBe(true);
    expect(withBlack.length, `campioni con miniature nere: ${withBlack.length}/${samples.length} (peggiore ${worst})`).toBe(0);
    expect(last.total).toBeGreaterThan(0);
    expect(last.image, `dopo ${SETTLE_MS} ms ogni miniatura visibile mostra il suo fotogramma`).toBe(last.total);
  });
});
