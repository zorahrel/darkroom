/**
 * E2E: Attilio's dragon plan (18/12 21:26, "ritmo giusto") played from the start to the end
 * TWICE, then from 12 s to the end: the page must not crash, throw, or stall, the decoded
 * frames must be closed as fast as they are opened, and the memory must stay under a bound.
 *
 * The defect it pins: on the fit zoom the playhead-follow asked the timeline to scroll past
 * the end it can reach, the "shrunk area" effect pulled it back, and the two ping-ponged
 * until React gave up (error #185, the editor unmounted) at 14.75 s, every play.
 *
 * Runs on a throw-away project (isolated.ts) with the real clip and the real music.
 * E2E_PLAYEND_PORT (3556) backend, E2E_PLAYEND_WEB (4536) client.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { expect, test, type CDPSession, type Page } from "playwright/test";
import { openIsolated, type IsolatedPage } from "./isolatedPage";

const PROJECT = "fine-riproduzione-e2e";
const MEDIA = join(homedir(), ".topics/media/drago-editor");
const MUSIC = "audio/Virtual Riot - Shit's On Fire.wav";
const FPS = 24;
const END = 16.25;
// Measured 18/12 in Chromium over 3 runs: ArrayBuffer backing up to 508 MB (the frame cache
// alone is 400 MB by design, frames.ts CACHE_BUDGET), JS heap 8-34 MB, at most 6 VideoFrames
// open (the one on screen plus what the running decoder holds ahead), also at rest; macOS
// WebKit holds up to 10. A leak grows with the ~3000 frames decoded per test instead.
const MAX_BACKING_MB = 650;
const MAX_HEAP_MB = 80;
const MAX_OPEN_FRAMES = 12;

// edit-ritmo-attilio-2126.json, the source pointed at the throw-away copy of clip 7.
const plan = {
  version: 1, revision: 0, fps: FPS, width: 1080, height: 1920, photoId: "drago-partenza",
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "drago", label: "volo → attacco → combattimento", source: "media/drago.mp4", in: 0, out: 15.49535, start: 0, speed: 0.95356,
        speedCurve: [{ t: 0, speed: 0.25 }, { t: 0.424391, speed: 1 }, { t: 0.625187, speed: 2.733 }, { t: 0.627751, speed: 1 }, { t: 1, speed: 1 }],
        effects: { pushIn: { from: 1, to: 1.06 } } },
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
  music: { source: MUSIC, offset: 156, gain: 1, fadeIn: 0.15, fadeOut: 0.01 },
  markers: [{ t: 10.417, label: "drop", kind: "drop" }],
  beats: { bpm: 150, firstBeat: 0.02 },
};

/** Counts every VideoFrame the page opens (constructor, decoder output) and closes. */
function instrument() {
  const w = window as unknown as Record<string, unknown>;
  const stats = { made: 0, decoded: 0, closed: 0, rafMax: 0, rafGaps: 0, longTasks: 0, longMax: 0 };
  w.__vf = stats;
  const closed = new WeakSet<object>();
  const VF = (w.VideoFrame as typeof VideoFrame | undefined);
  if (VF) {
    const close = VF.prototype.close;
    VF.prototype.close = function (this: VideoFrame) {
      if (!closed.has(this)) { closed.add(this); stats.closed++; }
      return close.call(this);
    };
    w.VideoFrame = new Proxy(VF, { construct(t, a, nt) { stats.made++; return Reflect.construct(t, a, nt); } });
  }
  const VD = w.VideoDecoder as typeof VideoDecoder | undefined;
  if (VD) {
    w.VideoDecoder = new Proxy(VD, {
      construct(t, a, nt) {
        const init = a[0] as VideoDecoderInit;
        const out = init.output;
        a[0] = { ...init, output: (f: VideoFrame) => { stats.decoded++; out(f); } };
        return Reflect.construct(t, a, nt);
      },
    });
  }
  let last = 0;
  const raf = (now: number) => {
    if (last) {
      const gap = now - last;
      stats.rafMax = Math.max(stats.rafMax, gap);
      if (gap > 100) stats.rafGaps++;
    }
    last = now;
    requestAnimationFrame(raf);
  };
  requestAnimationFrame(raf);
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) { stats.longTasks++; stats.longMax = Math.max(stats.longMax, e.duration); }
    }).observe({ type: "longtask", buffered: true });
  } catch { /* WebKit: no longtask */ }
}

type Sample = { t: number; time: string; heapMB: number; backingMB: number; open: number; made: number; decoded: number; closed: number; rafMax: number; longMax: number };

let app: IsolatedPage;
let page: Page;
let cdp: CDPSession | null = null;
const errors: string[] = [];
let crashed = false;

async function sample(t0: number): Promise<Sample> {
  type Vf = { made: number; decoded: number; closed: number; rafMax: number; longMax: number };
  const vf = await page.evaluate(() => (window as unknown as { __vf: Vf }).__vf);
  let heapMB = 0, backingMB = 0;
  if (cdp) {
    const h = await cdp.send("Runtime.getHeapUsage") as { usedSize: number; backingStorageSize?: number };
    heapMB = h.usedSize / 2 ** 20;
    backingMB = (h.backingStorageSize ?? 0) / 2 ** 20;
  } else {
    heapMB = await page.evaluate(() => ((performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0) / 2 ** 20);
  }
  const time = await page.getByTestId("program-time").textContent({ timeout: 3000 }).catch(() => "(sparito)") ?? "";
  return {
    t: Number(((Date.now() - t0) / 1000).toFixed(1)), time,
    heapMB: Math.round(heapMB), backingMB: Math.round(backingMB),
    open: vf.made + vf.decoded - vf.closed, made: vf.made, decoded: vf.decoded, closed: vf.closed,
    rafMax: Math.round(vf.rafMax), longMax: Math.round(vf.longMax),
  };
}

const playButton = () => page.getByTestId("program-transport").getByTitle("spazio");

/** Space, then samples until the transport is back on ▶ (the end) or the wall clock runs out. */
async function playToEnd(label: string): Promise<Sample[]> {
  const t0 = Date.now();
  const out: Sample[] = [];
  await page.keyboard.press(" ");
  // A loaded test PC can hold the first frame of a play for seconds (first decode, music).
  await expect(playButton()).toHaveText("❚❚", { timeout: 30_000 });
  for (;;) {
    await page.waitForTimeout(500);
    if (crashed || errors.some((e) => e.startsWith("pageerror"))) break;
    const s = await sample(t0);
    out.push(s);
    console.log(label, JSON.stringify(s));
    if ((await playButton().textContent({ timeout: 3000 }).catch(() => null)) === "▶") break;
    if (Date.now() - t0 > 60_000) break;
  }
  return out;
}

test.describe.serial("Montaggio: il piano di Attilio fino in fondo", () => {
  test.beforeAll(async ({ browser, browserName }) => {
    test.setTimeout(120_000);
    app = await openIsolated(browser, {
      project: PROJECT, name: "Fine riproduzione", plan,
      links: { [MUSIC]: join(homedir(), "Darkroom/projects/drago", MUSIC) },
      apiPort: Number(process.env.E2E_PLAYEND_PORT ?? 3556),
      webPort: Number(process.env.E2E_PLAYEND_WEB ?? 4536),
      video: join(MEDIA, `fine-riproduzione-raw-${browserName}.webm`),
    });
    page = app.page;
    await page.addInitScript(instrument);
    page.on("crash", () => { crashed = true; console.log("[crash] la scheda e' morta"); });
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error" || /garbage collected|VideoFrame/i.test(m.text())) errors.push(`${m.type()}: ${m.text()}`);
    });
    // The project is a copy: a write to it hurts nobody, but nothing here should write.
    await page.route("**/api/**", (r) => (r.request().method() === "GET" ? r.continue() : r.fulfill({ status: 200, body: "{}" })));
    if (browserName === "chromium") cdp = await app.context.newCDPSession(page);
  });
  test.afterAll(async () => { await app?.stop(); });

  test("da 0 alla fine due volte, poi da 12 s: niente crash, eccezioni o fotogrammi lasciati aperti", async () => {
    test.setTimeout(5 * 60_000);
    await page.goto(`/p/${PROJECT}/video`);
    await expect(page.getByTestId("piece-drago")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(1500);
    const runs: Sample[][] = [];
    const healthy = (label: string) => {
      expect(crashed, `${label}: la scheda e' morta`).toBe(false);
      expect(errors, `${label}: eccezioni o errori in console`).toEqual([]);
    };
    for (const label of ["giro-1", "giro-2"]) {
      await page.keyboard.press("Home");
      await page.waitForTimeout(800);
      runs.push(await playToEnd(label));
      healthy(label);
      await page.waitForTimeout(1500);
    }
    await page.keyboard.press("End");
    for (let i = 0; i < Math.round((END - 12) * FPS); i++) await page.keyboard.press("ArrowLeft");
    await page.waitForTimeout(800);
    runs.push(await playToEnd("da-12"));
    await page.waitForTimeout(2000);
    const after = await sample(Date.now());
    console.log("DOPO", JSON.stringify(after));
    console.log("ERRORI", JSON.stringify(errors.slice(0, 20)), errors.length);
    healthy("da-12");
    await expect(page.getByTestId("edit-editor"), "l'editor e' ancora montato").toBeVisible();
    for (const r of runs) {
      expect(r.at(-1)!.time, "arriva alla fine del piano").toBe("00:00:16:06");
      for (const s of r) {
        expect(s.open, "VideoFrame aperti").toBeLessThanOrEqual(MAX_OPEN_FRAMES);
        if (cdp) {
          expect(s.backingMB, "memoria ArrayBuffer").toBeLessThan(MAX_BACKING_MB);
          expect(s.heapMB, "heap JS").toBeLessThan(MAX_HEAP_MB);
        }
      }
    }
    expect(after.open, "a riposo i fotogrammi aperti non crescono con quelli decodificati").toBeLessThanOrEqual(MAX_OPEN_FRAMES);
  });
});
