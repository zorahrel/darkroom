import { Hono, type Context } from "hono";
import { existsSync } from "node:fs";
import { extname, join } from "node:path";
import { EditError, mainMusicClip, planDuration } from "../../shared/editPlan.ts";
import {
  emptyPlan, enqueueRender, library, loadPlan, musicBeats, planSources, renderJobs, resolveSource, savePlan,
} from "../edit.ts";
import {
  headId, readHistory, readStep, recordAgentSave, recordEditorSave, restoreStep, syncFromDisk, RestoreError,
  type ClientStep,
} from "../editHistory.ts";
import { listProjects, currentProjectId, dataDir } from "../project.ts";
import { filmstrip, filmstripImage } from "../filmstrip.ts";
import { waveform } from "../waveform.ts";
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
    // `head` changes also when an agent rewrites edit.json without bumping the revision.
    return c.json({ revision: loadPlan()?.revision ?? 0, head: headId() });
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

/**
 * Save the plan. A bare plan (an agent, a script) is one step of the history, labelled
 * by the `x-edit-label` header if it has one. The editor wraps it:
 * `{ plan, history: { head, steps }, client }`, the steps it made since its last save.
 */
editRoutes.put("/api/edit", async (c) => {
  const body = await c.req.json().catch(() => undefined);
  if (body === undefined) return c.json({ error: "serve il piano in JSON" }, 400);
  const wrapped = !!body && typeof body === "object" && "history" in body && "plan" in body;
  try {
    // A plan written on disk since the last look becomes its own step before this one.
    syncFromDisk();
    if (!wrapped) {
      const plan = savePlan(body);
      const label = c.req.header("x-edit-label");
      const head = recordAgentSave(plan, label ? decodeURIComponent(label) : undefined);
      return c.json({ ok: true, plan, duration: planDuration(plan), head });
    }
    const h = (body as { history: { head?: unknown; steps?: unknown } }).history;
    const client = typeof (body as { client?: unknown }).client === "string" ? (body as { client: string }).client.slice(0, 64) : undefined;
    if (typeof h?.head !== "string") return c.json({ error: "history.head mancante" }, 400);
    const plan = savePlan((body as { plan: unknown }).plan);
    recordEditorSave(plan, h.head, Array.isArray(h.steps) ? (h.steps as ClientStep[]) : [], client);
    return c.json({ ok: true, plan, duration: planDuration(plan), head: h.head });
  } catch (e) {
    return fail(c, e);
  }
});

/** The history: every step of the line with its plan, the mark, and the dropped branches. */
editRoutes.get("/api/edit/history", (c) => {
  try {
    return c.json(readHistory());
  } catch (e) {
    return fail(c, e);
  }
});

editRoutes.get("/api/edit/history/:id", (c) => {
  const s = readStep(c.req.param("id"));
  return s ? c.json(s) : c.json({ error: "passo non trovato" }, 404);
});

/** Back to a step: `{ id }`. On the line the mark moves there; a dropped one comes back as a new step. */
editRoutes.post("/api/edit/history/restore", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { id?: unknown; client?: unknown };
  if (typeof body.id !== "string") return c.json({ error: "serve { id } del passo" }, 400);
  try {
    const client = typeof body.client === "string" ? body.client : undefined;
    const r = restoreStep(body.id, client ? "person" : "agent", client);
    return c.json({ ok: true, ...r, duration: planDuration(r.plan) });
  } catch (e) {
    return e instanceof RestoreError ? c.json({ error: e.message }, 404) : fail(c, e);
  }
});

editRoutes.get("/api/edit/beats", async (c) => {
  try {
    const plan = loadPlan();
    if (!plan || !mainMusicClip(plan)) return c.json({ error: "il piano non ha una musica" }, 404);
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

const filmstripDir = () => join(dataDir(), "cache", "filmstrip");

/** The timeline's thumbnails of a video source: layout of its sprite (made on first call). */
editRoutes.get("/api/edit/filmstrip", async (c) => {
  const raw = c.req.query("source") ?? "";
  const path = raw === "" ? null : resolveSource(/^\d+$/.test(raw) ? Number(raw) : raw);
  if (!path) return c.json({ error: "sorgente non trovata nel progetto" }, 404);
  try {
    return c.json(await filmstrip(path, filmstripDir()));
  } catch (e) {
    return fail(c, e);
  }
});

/** The waveform of an audio source (or a clip's sound): peaks of the whole file, made once. */
editRoutes.get("/api/edit/waveform", async (c) => {
  const raw = c.req.query("source") ?? "";
  const path = raw === "" ? null : resolveSource(/^\d+$/.test(raw) ? Number(raw) : raw);
  if (!path) return c.json({ error: "sorgente non trovata nel progetto" }, 404);
  try {
    return c.json(await waveform(path, join(dataDir(), "cache", "waveform")), 200, { "cache-control": "private, max-age=60" });
  } catch (e) {
    return fail(c, e);
  }
});

/** The sprite itself, by the key the layout named: the key changes with the file, so it never goes stale. */
editRoutes.get("/api/edit/filmstrip/image", (c) => {
  const key = c.req.query("key") ?? "";
  if (!/^[0-9a-f]{16}$/.test(key)) return c.json({ error: "chiave non valida" }, 400);
  const file = filmstripImage(filmstripDir(), key);
  if (!existsSync(file)) return c.json({ error: "anteprima non pronta" }, 404);
  return new Response(Bun.file(file), {
    headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=31536000, immutable" },
  });
});
