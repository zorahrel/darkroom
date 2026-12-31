/**
 * isolated.ts plus the browser side most editor specs repeat: a 1440x900 context (with an
 * optional video copied out on stop), localStorage seeded before the app starts, a reader
 * of the SAVED plan, and a refusal to start on a busy port.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { expect, type Browser, type BrowserContext, type Page } from "playwright/test";
import { startIsolated } from "./isolated";

export type IsolatedPage = {
  page: Page;
  context: BrowserContext;
  api: string;
  base: string;
  plan: <T>() => Promise<T>;
  stop: () => Promise<void>;
};

/** A server left over by a killed run (or another worktree's run on the same port) would
 *  answer with ITS plan, and the spec would edit the wrong project without noticing. */
function portBusy(port: number): Promise<boolean> {
  return new Promise((done) => {
    const s = createConnection({ host: "127.0.0.1", port });
    s.once("connect", () => { s.destroy(); done(true); });
    s.once("error", () => done(false));
  });
}

export async function openIsolated(browser: Browser, o: {
  project: string;
  name: string;
  plan: unknown;
  apiPort: number;
  webPort: number;
  source?: string;
  /** More symlinks in the project (path inside it -> real file). */
  links?: Record<string, string>;
  /** Where the page's video goes (1440x900). */
  video?: string;
  /** localStorage set before the app starts. */
  storage?: Record<string, string>;
}): Promise<IsolatedPage> {
  for (const port of [o.apiPort, o.webPort]) {
    expect(await portBusy(port), `porta ${port} già occupata (un server di un'altra corsa?)`).toBe(false);
  }
  const iso = await startIsolated(o);
  const context = await browser.newContext({
    baseURL: iso.base,
    viewport: { width: 1440, height: 900 },
    ...(o.video ? { recordVideo: { dir: join(iso.root, "video"), size: { width: 1440, height: 900 } } } : {}),
  });
  if (o.storage) {
    await context.addInitScript((kv: Record<string, string>) => {
      for (const [k, v] of Object.entries(kv)) localStorage.setItem(k, v);
    }, o.storage);
  }
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));

  const plan = async <T>(): Promise<T> => {
    const res = await fetch(`${iso.api}/api/edit?project=${o.project}`);
    expect(res.ok).toBe(true);
    return (await res.json()).plan as T;
  };
  const stop = async () => {
    const video = page.video();
    await page.close();
    await context.close();
    if (video && o.video) {
      mkdirSync(dirname(o.video), { recursive: true });
      const p = await video.path().catch(() => null);
      if (p && existsSync(p)) copyFileSync(p, o.video);
      else await video.saveAs(o.video);
      console.log("VIDEO", o.video);
    }
    iso.stop();
  };
  return { page, context, api: iso.api, base: iso.base, plan, stop };
}
