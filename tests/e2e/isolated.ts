/**
 * A throw-away Darkroom for an editor e2e: THIS checkout's backend on its own port with a
 * temp registry holding one project whose only source is a symlink to a real video, plus
 * serve.ts for the client build (dist/ of this checkout). The drago's edit.json, the one
 * Attilio works on live, is never read nor written. Everything is removed by `stop()`,
 * and the page's video is copied to `video` when given.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Browser, type BrowserContext, type Page } from "playwright/test";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const BUN = process.env.BUN_BIN ?? "bun";
export const DRAGO_SOURCE = process.env.E2E_CURVE_SOURCE
  ?? join(homedir(), "Darkroom/projects/drago/data/video/drago-partenza/clip_higgsfield_1072p_17s_20261217190230.mp4");

export type Isolated = {
  page: Page;
  context: BrowserContext;
  api: string;
  base: string;
  plan: <T>() => Promise<T>;
  stop: () => Promise<void>;
};

async function waitUp(url: string, proc: ChildProcess, name: string) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`${name} uscito con ${proc.exitCode}`);
    try { if ((await fetch(url)).status < 500) return; } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error(`${name} non risponde su ${url}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** True when something already listens on the port: a server left over by a killed run
 *  would answer with ITS plan, and the spec would edit the wrong project without noticing. */
function portBusy(port: number): Promise<boolean> {
  return new Promise((done) => {
    const s = createConnection({ host: "127.0.0.1", port });
    s.once("connect", () => { s.destroy(); done(true); });
    s.once("error", () => done(false));
  });
}

export async function startIsolated(browser: Browser, o: {
  project: string;
  name: string;
  plan: unknown;
  apiPort: number;
  webPort: number;
  source?: string;
  /** Where the page's video goes (1440×900). */
  video?: string;
  /** localStorage set before the app starts. */
  storage?: Record<string, string>;
}): Promise<Isolated> {
  const source = o.source ?? DRAGO_SOURCE;
  expect(existsSync(source), `sorgente mancante: ${source}`).toBe(true);
  expect(existsSync(join(REPO, "dist/index.html")), "manca dist/: bun run build:client").toBe(true);
  for (const port of [o.apiPort, o.webPort]) {
    expect(await portBusy(port), `porta ${port} già occupata (un server di una corsa precedente?)`).toBe(false);
  }
  const api = `http://127.0.0.1:${o.apiPort}`;
  const base = `http://127.0.0.1:${o.webPort}`;
  const root = mkdtempSync(join(tmpdir(), `darkroom-${o.project}-`));
  const proj = join(root, o.project);
  mkdirSync(join(proj, "media"), { recursive: true });
  symlinkSync(source, join(proj, "media/drago.mp4"));
  writeFileSync(join(proj, "edit.json"), JSON.stringify(o.plan, null, 2));
  writeFileSync(join(root, "projects.json"), JSON.stringify([
    { id: o.project, name: o.name, root: proj, kind: "video", views: ["video"], active: true, created_at: Date.now() },
  ]));
  const env = {
    ...process.env,
    PORT: String(o.apiPort),
    DARKROOM_REGISTRY: join(root, "projects.json"),
    DARKROOM_PROJECTS_DIR: root,
    GALLERY_ROOT: join(root, "default"),
    DARKROOM_DB: join(root, "default.db"),
    DARKROOM_WORKER_LOCK: join(root, "worker.lock"),
    DARKROOM_RUNNER_LOCK: join(root, "runner.lock"),
    CHATGPT_CDP_PORT: "19299",
    DARKROOM_NO_AUTOBUILD: "1",
  };
  const server = spawn(BUN, ["run", "server/index.ts"], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  server.stderr?.on("data", (d) => process.stderr.write(`[server] ${d}`));
  const web = spawn(BUN, ["run", "tests/e2e/serve.ts", "--port", String(o.webPort), "--backend", api], { cwd: REPO, stdio: "ignore" });
  await waitUp(`${api}/api/edit?project=${o.project}`, server, "backend");
  await waitUp(base, web, "serve.ts");

  const context = await browser.newContext({
    baseURL: base,
    viewport: { width: 1440, height: 900 },
    ...(o.video ? { recordVideo: { dir: join(root, "video"), size: { width: 1440, height: 900 } } } : {}),
  });
  if (o.storage) {
    await context.addInitScript((kv: Record<string, string>) => {
      for (const [k, v] of Object.entries(kv)) localStorage.setItem(k, v);
    }, o.storage);
  }
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));

  const plan = async <T>(): Promise<T> => {
    const res = await fetch(`${api}/api/edit?project=${o.project}`);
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
    server.kill();
    web.kill();
    rmSync(root, { recursive: true, force: true });
  };
  return { page, context, api, base, plan, stop };
}
