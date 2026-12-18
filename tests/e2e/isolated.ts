/**
 * A throw-away Darkroom for an editor e2e: THIS checkout's backend on its own port, with a
 * registry holding one video project in a temp folder (its only source a symlink to a
 * real clip), plus serve.ts for the client build in dist/. The drago's edit.json, which
 * Attilio uses live, is never touched. `stop()` removes everything.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../..", import.meta.url));
export const DRAGO_CLIP = join(homedir(), "Darkroom/projects/drago/data/video/drago-partenza/clip_higgsfield_1072p_17s_20261217190230.mp4");

async function waitUp(url: string, proc: ChildProcess, name: string) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`${name} uscito con ${proc.exitCode}`);
    try { if ((await fetch(url)).status < 500) return; } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error(`${name} non risponde su ${url}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

export type Isolated = { api: string; base: string; root: string; project: string; projectDir: string; stop: () => void };

export async function startIsolated(opts: {
  project: string; name: string; plan: unknown; apiPort: number; webPort: number; source?: string;
  /** More symlinks in the project, path inside it -> real file (the music of a plan). */
  links?: Record<string, string>;
}): Promise<Isolated> {
  const source = opts.source ?? DRAGO_CLIP;
  if (!existsSync(source)) throw new Error(`sorgente mancante: ${source}`);
  for (const abs of Object.values(opts.files ?? {})) if (!existsSync(abs)) throw new Error(`file mancante: ${abs}`);
  // E2E_DIST: another build to serve (a mutation run builds into its own folder).
  const dist = process.env.E2E_DIST ?? "dist";
  if (!existsSync(join(REPO, dist, "index.html"))) throw new Error(`manca ${dist}/: bun run build:client`);
  const root = mkdtempSync(join(tmpdir(), `darkroom-${opts.project}-`));
  const projectDir = join(root, opts.project);
  mkdirSync(join(projectDir, "media"), { recursive: true });
  symlinkSync(source, join(projectDir, "media/drago.mp4"));
  for (const [rel, target] of Object.entries(opts.links ?? {})) {
    if (!existsSync(target)) throw new Error(`file mancante: ${target}`);
    mkdirSync(dirname(join(projectDir, rel)), { recursive: true });
    symlinkSync(target, join(projectDir, rel));
  }
  writeFileSync(join(projectDir, "edit.json"), JSON.stringify(opts.plan, null, 2));
  writeFileSync(join(root, "projects.json"), JSON.stringify([
    { id: opts.project, name: opts.name, root: projectDir, kind: "video", views: ["video"], active: true, created_at: Date.now() },
  ]));
  const api = `http://127.0.0.1:${opts.apiPort}`;
  const base = `http://127.0.0.1:${opts.webPort}`;
  const bun = process.env.BUN_BIN ?? "bun";
  const env = {
    ...process.env,
    PORT: String(opts.apiPort),
    DARKROOM_REGISTRY: join(root, "projects.json"),
    DARKROOM_PROJECTS_DIR: root,
    GALLERY_ROOT: join(root, "default"),
    DARKROOM_DB: join(root, "default.db"),
    DARKROOM_WORKER_LOCK: join(root, "worker.lock"),
    DARKROOM_RUNNER_LOCK: join(root, "runner.lock"),
    CHATGPT_CDP_PORT: "19298",
    DARKROOM_NO_AUTOBUILD: "1",
  };
  const server = spawn(bun, ["run", "server/index.ts"], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  server.stderr?.on("data", (d) => process.stderr.write(`[server] ${d}`));
  const web = spawn(bun, ["run", "tests/e2e/serve.ts", "--dir", dist, "--port", String(opts.webPort), "--backend", api], { cwd: REPO, stdio: "ignore" });
  const stop = () => {
    server.kill();
    web.kill();
    rmSync(root, { recursive: true, force: true });
  };
  try {
    await waitUp(`${api}/api/edit?project=${opts.project}`, server, "backend");
    await waitUp(base, web, "serve.ts");
  } catch (e) {
    stop();
    throw e;
  }
  return { api, base, root, project: opts.project, projectDir, stop };
}
