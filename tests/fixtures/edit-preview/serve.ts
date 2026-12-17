/**
 * Node side of the preview tests: bundles the harness (the real preview engine) for the
 * browser, serves it with the project's sources and the archived render (with Range, as
 * the backend does), and opens it in headless Chrome. No backend and no Vite needed.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { parsePlan, sourceKey, type EditPlan, type SourceInfo, type SourceRef } from "../../../shared/editPlan";

export const DRAGO_ROOT = process.env.DRAGO_ROOT ?? join(process.env.HOME ?? "", "Darkroom/projects/drago");

export type Montage = { clipId: number; file: string; plan: EditPlan; revision: number };

/** The newest "Montaggio" clip of the project, with the exact plan it was rendered from. */
export function latestMontage(root = DRAGO_ROOT): Montage | null {
  const dbPath = join(root, "photos.db");
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db
      .query<{ id: number; file: string; params: string | null }, []>(
        "SELECT id, file, params FROM clips WHERE model = 'Montaggio' AND params LIKE '{%' ORDER BY created_at DESC LIMIT 1",
      )
      .get();
    if (!row || !existsSync(row.file)) return null;
    const plan = parsePlan(JSON.parse(row.params!));
    return { clipId: row.id, file: row.file, plan, revision: plan.revision ?? 0 };
  } finally {
    db.close();
  }
}

export function resolveRef(ref: SourceRef, root = DRAGO_ROOT): string | null {
  if (typeof ref === "number") {
    const db = new Database(join(root, "photos.db"), { readonly: true });
    try {
      return db.query<{ file: string }, [number]>("SELECT file FROM clips WHERE id = ?").get(ref)?.file ?? null;
    } finally {
      db.close();
    }
  }
  const abs = resolve(root, ref);
  return abs.startsWith(root) && existsSync(abs) ? abs : null;
}

export function probe(path: string): SourceInfo {
  const r = Bun.spawnSync(["ffprobe", "-v", "error", "-print_format", "json", "-show_streams", "-show_format", path]);
  const j = JSON.parse(r.stdout.toString()) as {
    streams?: { codec_type: string; width?: number; height?: number; avg_frame_rate?: string }[];
    format?: { duration?: string };
  };
  const v = j.streams?.find((s) => s.codec_type === "video" && (s.width ?? 0) > 0);
  const [n, d] = (v?.avg_frame_rate ?? "0/1").split("/").map(Number);
  return {
    path, duration: Number(j.format?.duration ?? 0), width: v?.width ?? null, height: v?.height ?? null,
    fps: d ? (n ?? 0) / d : null, hasVideo: !!v, hasAudio: !!j.streams?.some((s) => s.codec_type === "audio"),
  };
}

export function planSourceInfos(plan: EditPlan, root = DRAGO_ROOT): Record<string, SourceInfo> {
  const out: Record<string, SourceInfo> = {};
  const refs = plan.tracks.flatMap((t) => t.items.map((i) => i.source));
  if (plan.music) refs.push(plan.music.source);
  for (const ref of refs) {
    const p = resolveRef(ref, root);
    if (!p) throw new Error(`sorgente ${String(ref)} non trovata`);
    out[sourceKey(ref)] = probe(p);
  }
  return out;
}

function fileResponse(path: string, req: Request): Response {
  const f = Bun.file(path);
  const size = f.size;
  const type = path.endsWith(".wav") ? "audio/wav" : "video/mp4";
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.get("range") ?? "");
  if (!m) return new Response(f, { headers: { "content-type": type, "accept-ranges": "bytes", "content-length": String(size) } });
  const a = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const b = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  return new Response(f.slice(a, b + 1), {
    status: 206,
    headers: { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${a}-${b}/${size}`, "content-length": String(b - a + 1) },
  });
}

export type Harness = { page: Page; close: () => Promise<void>; url: string };

/** Bundle, serve and open the harness. `renderFile` is what /render serves. */
export async function openHarness(opts: { root?: string; renderFile?: string; unthrottled?: boolean } = {}): Promise<Harness> {
  const root = opts.root ?? DRAGO_ROOT;
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "harness.ts")],
    target: "browser",
    format: "esm",
    minify: false,
  });
  if (!build.success) throw new Error(build.logs.map(String).join("\n"));
  const js = await build.outputs[0]!.text();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/") return new Response(`<!doctype html><meta charset=utf-8><body style="margin:0"><script type=module src="/harness.js"></script>`, { headers: { "content-type": "text/html" } });
      if (u.pathname === "/harness.js") return new Response(js, { headers: { "content-type": "text/javascript" } });
      if (u.pathname === "/render" && opts.renderFile) return fileResponse(opts.renderFile, req);
      if (u.pathname === "/media") {
        const raw = u.searchParams.get("source") ?? "";
        const p = resolveRef(/^\d+$/.test(raw) ? Number(raw) : raw, root);
        return p ? fileResponse(p, req) : new Response("not found", { status: 404 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  let browser: Browser;
  try {
    // Google Chrome: the bundled Chromium has no H.264 decoder.
    // Headless Chrome paces requestAnimationFrame at ~20 Hz on this Mac; for a playback
    // measurement the frame-rate limit is lifted, so the engine and not vsync is the limit.
    const args = ["--autoplay-policy=no-user-gesture-required", ...(opts.unthrottled ? ["--disable-frame-rate-limit", "--disable-gpu-vsync"] : [])];
    browser = await chromium.launch({ channel: "chrome", headless: true, args });
  } catch {
    browser = await chromium.launch({ headless: true });
  }
  const page = await browser.newPage({ viewport: { width: 600, height: 400 } });
  const url = `http://127.0.0.1:${server.port}/`;
  await page.goto(url);
  await page.waitForFunction(() => document.title === "ready");
  return {
    page,
    url,
    close: async () => {
      await browser.close();
      server.stop(true);
    },
  };
}
