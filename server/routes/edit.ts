import { Hono, type Context } from "hono";
import { extname } from "node:path";
import { EditError, planDuration } from "../../shared/editPlan.ts";
import {
  emptyPlan, enqueueRender, library, loadPlan, musicBeats, planSources, renderJobs, resolveSource, savePlan,
} from "../edit.ts";
import { listProjects, currentProjectId } from "../project.ts";
import { serveClipFile } from "./clips.ts";

/**
 * Montage editor API: the plan (`edit.json`), the library it draws from, the beat grid of
 * the music and the render queue. The plan's rules live in `shared/editPlan.ts`.
 */
export const editRoutes = new Hono();

/** Same fence as /api/video: only a video project, or one with the video view switched on. */
editRoutes.use("/api/edit/*", async (c, next) => {
  const pid = currentProjectId();
  const p = listProjects().find((x) => x.id === pid);
  if (p && p.kind !== "video" && !(p.views ?? []).includes("video")) {
    return c.json({ error: `'${p.name}' non e' un progetto video` }, 404);
  }
  await next();
});

const fail = (c: Context, e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  return c.json({ error: msg }, e instanceof EditError ? 400 : 500);
};

/** Just the revision: the open editor polls it to follow a plan changed elsewhere
 *  (an agent, another window) without paying for sources and library every second. */
editRoutes.get("/api/edit/revision", (c) => {
  try {
    return c.json({ revision: loadPlan()?.revision ?? 0 });
  } catch (e) {
    return fail(c, e);
  }
});

editRoutes.get("/api/edit", (c) => {
  try {
    const plan = loadPlan();
    const current = plan ?? emptyPlan();
    return c.json({
      exists: !!plan,
      plan: current,
      duration: planDuration(current),
      sources: planSources(current),
      library: library(),
      render: renderJobs(),
    });
  } catch (e) {
    return fail(c, e);
  }
});

editRoutes.put("/api/edit", async (c) => {
  const body = await c.req.json().catch(() => undefined);
  if (body === undefined) return c.json({ error: "serve il piano in JSON" }, 400);
  try {
    const plan = savePlan(body);
    return c.json({ ok: true, plan, duration: planDuration(plan) });
  } catch (e) {
    return fail(c, e);
  }
});

editRoutes.get("/api/edit/beats", async (c) => {
  try {
    const plan = loadPlan();
    if (!plan?.music) return c.json({ error: "il piano non ha una musica" }, 404);
    return c.json(await musicBeats(plan));
  } catch (e) {
    return fail(c, e);
  }
});

editRoutes.get("/api/edit/render", (c) => {
  const jobs = renderJobs();
  return c.json({ current: jobs.find((j) => j.status === "running" || j.status === "queued") ?? null, jobs });
});

editRoutes.post("/api/edit/render", (c) => {
  try {
    return c.json({ ok: true, job: enqueueRender() }, 202);
  } catch (e) {
    return fail(c, e);
  }
});

const MIME: Record<string, string> = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac",
  ".flac": "audio/flac", ".ogg": "audio/ogg", ".aiff": "audio/aiff", ".aif": "audio/aiff",
};

/** A source file for the preview (with Range): `?source=12` for a clip, `?source=audio/x.wav` for a path. */
editRoutes.get("/api/edit/media", (c) => {
  const raw = c.req.query("source") ?? "";
  const ref = /^\d+$/.test(raw) ? Number(raw) : raw;
  if (ref === "") return c.json({ error: "source mancante" }, 400);
  const path = resolveSource(ref);
  if (!path) return c.json({ error: "sorgente non trovata nel progetto" }, 404);
  return serveClipFile(path, c.req.raw, MIME[extname(path).toLowerCase()] ?? "application/octet-stream");
});
