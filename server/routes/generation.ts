import { Hono } from "hono";
import { existsSync, statSync } from "node:fs";
import { db, type PhotoRow } from "../db.ts";
import { mergeConfig, type PromptConfig } from "../promptConfig.ts";
import { effectiveConfig, getPhoto, promptFor, withExtra, withSkyForTime } from "../photos.ts";
import { enqueueJob } from "../jobs.ts";
import { COLOR_REFERENCE_CLAUSE, colorReferenceFor } from "../colorReference.ts";
import {
  higgsfieldConfigured,
  balance as hfBalance,
  renewal as hfRenewal,
  listImageModels as hfModels,
  getCost as hfCost,
} from "../higgsfield.ts";

/** Queueing work: per-photo edits, Higgsfield, and from-zero generation. */
export const generationRoutes = new Hono();

// ---- API: generation -------------------------------------------------------

generationRoutes.post("/api/photos/:id/generate", async (c) => {
  const id = c.req.param("id");
  const photo = getPhoto(id);
  if (!photo) return c.json({ error: "not found" }, 404);

  // Accept optional one-shot config override in the body (does not persist on the photo).
  let oneShot: Partial<PromptConfig> | null = null;
  try {
    const body = await c.req.json().catch(() => null);
    if (body && typeof body === "object" && body.config) oneShot = body.config;
  } catch {}

  const cfg = withSkyForTime(
    withExtra(mergeConfig(effectiveConfig(photo), oneShot), photo),
    photo,
  );
  // If the post has a reference photo, it is attached with a request to match
  // it: the coherent colour is born with the render, instead of being corrected
  // afterwards with a filter.
  const ref = colorReferenceFor(id);
  const prompt = ref ? `${promptFor(cfg)}\n\n${COLOR_REFERENCE_CLAUSE}` : promptFor(cfg);
  const job = enqueueJob(
    id, prompt, JSON.stringify(cfg), "chatgpt", null, "edit", null,
    ref ? JSON.stringify([ref]) : null,
  );
  return c.json({ job });
});

// ---- Higgsfield -----------------------------------------------------------

generationRoutes.get("/api/higgsfield/status", async (c) => {
  if (!higgsfieldConfigured()) return c.json({ configured: false });
  try {
    const bal = await hfBalance();
    return c.json({ configured: true, ...bal });
  } catch (err) {
    return c.json({ configured: true, error: String(err) });
  }
});

generationRoutes.get("/api/higgsfield/models", async (c) => {
  if (!higgsfieldConfigured()) return c.json({ models: [] });
  // One retry: a transient token-refresh race or Cloudflare hiccup shouldn't
  // 500 and break the UI's Higgsfield button.
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const models = await hfModels();
      return c.json({ models });
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
    }
  }
  return c.json({ error: String(lastErr) }, 500);
});

/** Remaining credits on the plan. Without this the only way to know whether
 *  you could generate was to LAUNCH a job and watch it fail with "Out of
 *  credits": you discovered the wall by walking into it, one burned job at a
 *  time. */
generationRoutes.get("/api/higgsfield/balance", async (c) => {
  if (!higgsfieldConfigured()) return c.json({ error: "higgsfield non collegato" }, 400);
  try {
    return c.json(await hfBalance());
  } catch (err) {
    return c.json({ error: String(err) }, 500);
  }
});

/** Data stimata del prossimo accredito del piano (null se manca uno storico). */
generationRoutes.get("/api/higgsfield/renewal", async (c) => {
  if (!higgsfieldConfigured()) return c.json({ error: "higgsfield non collegato" }, 400);
  try {
    return c.json({ renewal: await hfRenewal() });
  } catch (err) {
    return c.json({ error: String(err) }, 500);
  }
});

generationRoutes.get("/api/higgsfield/cost", async (c) => {
  const model = c.req.query("model");
  if (!model) return c.json({ error: "model required" }, 400);
  const params: Record<string, unknown> = {};
  for (const k of ["resolution", "quality", "aspect_ratio", "mode"]) {
    const v = c.req.query(k);
    if (v) params[k] = v;
  }
  try {
    const cost = await hfCost(model, "subtle cinematic color grade", params);
    return c.json({ cost });
  } catch (err) {
    return c.json({ error: String(err) }, 500);
  }
});

generationRoutes.post("/api/photos/:id/generate-higgsfield", async (c) => {
  const id = c.req.param("id");
  const photo = getPhoto(id);
  if (!photo) return c.json({ error: "not found" }, 404);
  if (!higgsfieldConfigured()) return c.json({ error: "higgsfield non collegato" }, 400);

  const body = (await c.req.json().catch(() => null)) as {
    model?: string;
    params?: Record<string, unknown>;
    config?: Partial<PromptConfig>;
  } | null;
  const model = body?.model;
  if (!model) return c.json({ error: "model required" }, 400);

  // Reuse the structured prompt so Higgsfield gets the same cinematic intent.
  const cfg = withSkyForTime(
    withExtra(mergeConfig(effectiveConfig(photo), body?.config ?? null), photo),
    photo,
  );
  // Higgsfield attaches the post's colour reference too: it is the same set,
  // and the colour must be born coherent whichever engine it passes through.
  const ref = colorReferenceFor(id);
  const prompt = ref ? `${promptFor(cfg)}\n\n${COLOR_REFERENCE_CLAUSE}` : promptFor(cfg);
  const providerParams = JSON.stringify({ model, params: body?.params ?? {} });
  // Remember this selection so the picker prefills it next time for this photo.
  db().run("UPDATE photos SET higgsfield_selection=?, updated_at=? WHERE id=?", [
    providerParams,
    Date.now(),
    id,
  ]);
  const job = enqueueJob(
    id, prompt, JSON.stringify(cfg), "higgsfield", providerParams, "edit", null,
    ref ? JSON.stringify([ref]) : null,
  );
  return c.json({ job });
});

generationRoutes.post("/api/photos/reindex-times", async (c) => {
  const photos = db()
    .query<{ id: string; original_path: string }, []>(
      "SELECT id, original_path FROM photos",
    )
    .all();
  let updated = 0;
  let missed = 0;
  for (const p of photos) {
    if (!existsSync(p.original_path)) {
      missed++;
      continue;
    }
    try {
      const proc = Bun.spawn({
        cmd: ["mdls", "-name", "kMDItemContentCreationDate", "-raw", p.original_path],
        stdout: "pipe",
        stderr: "ignore",
      });
      await proc.exited;
      const out = (await new Response(proc.stdout).text()).trim();
      if (!out || out === "(null)") {
        // fallback to file mtime
        const ms = statSync(p.original_path).mtimeMs;
        db().run("UPDATE photos SET taken_at = ? WHERE id = ?", [Math.floor(ms), p.id]);
        updated++;
        continue;
      }
      // mdls returns ISO-ish "2026-03-07 20:56:32 +0000"
      const ms = new Date(out.replace(" +", "+").replace(" -", "-").replace(" ", "T")).getTime();
      if (!Number.isFinite(ms)) {
        missed++;
        continue;
      }
      db().run("UPDATE photos SET taken_at = ? WHERE id = ?", [ms, p.id]);
      updated++;
    } catch {
      missed++;
    }
  }
  return c.json({ updated, missed, total: photos.length });
});

/**
 * Queues every photo that does not have a version yet.
 *
 * It sits outside the route because it is no longer just a route: the home
 * calls it when a job is begun from a folder, and the MCP from the same place.
 * A second `for` queueing with an almost-identical prompt would be the road to
 * two behaviours diverging in silence.
 */
export function enqueueMissing(): number {
  const photos = db()
    .query<PhotoRow, []>(
      // Photos refused by ChatGPT stay without a version for ever: without this
      // filter they would be first in the list on every "generate missing", and
      // every round would spend a queue slot to collect the same no.
      `SELECT p.* FROM photos p
       WHERE (SELECT COUNT(*) FROM versions v WHERE v.photo_id = p.id) = 0
         AND p.skipped = 0
       ORDER BY p.id ASC`,
    )
    .all();
  let count = 0;
  for (const p of photos) {
    const cfg = withExtra(effectiveConfig(p), p);
    const refPath = colorReferenceFor(p.id);
    const text = refPath ? `${promptFor(cfg)}\n\n${COLOR_REFERENCE_CLAUSE}` : promptFor(cfg);
    enqueueJob(
      p.id, text, JSON.stringify(cfg), "chatgpt", null, "edit", null,
      refPath ? JSON.stringify([refPath]) : null,
    );
    count++;
  }
  return count;
}

generationRoutes.post("/api/generate-missing", (c) => c.json({ enqueued: enqueueMissing() }));

/**
 * Manda alla rifinitura gli scatti tenuti nel culling.
 *
 * È la giuntura che giustifica l'unione dei due mestieri. Senza, per portare
 * trecento scelte nel ramo AI servirebbe esportarle e reimportarle a mano — e
 * sarebbero rimasti due programmi dentro la stessa finestra.
 *
 * «Tenuto» è uno scatto con almeno una stella o un'etichetta. Uno a zero stelle è
 * stato guardato e scartato, e non ci va: la distinzione fra «non ancora giudicata»
 * e «scartata» esiste apposta perché a valle qualcuno la usi.
 */
export function accodaTenuti(soloSenzaVersioni = true): { accodati: number; saltati: number } {
  const condizioni = [
    "(p.culling_stelle > 0 OR p.culling_colore IS NOT NULL)",
    "p.skipped = 0",
  ];
  if (soloSenzaVersioni) {
    // Chi ha già un render è già passato di qui: rimetterlo in coda spenderebbe un
    // posto della fila per rifare una cosa fatta.
    condizioni.push("(SELECT COUNT(*) FROM versions v WHERE v.photo_id = p.id) = 0");
  }
  const tenuti = db()
    .query<PhotoRow, []>(
      `SELECT p.* FROM photos p WHERE ${condizioni.join(" AND ")} ORDER BY p.id ASC`,
    )
    .all();

  let accodati = 0;
  for (const p of tenuti) {
    const cfg = withExtra(effectiveConfig(p), p);
    const refPath = colorReferenceFor(p.id);
    const text = refPath ? `${promptFor(cfg)}\n\n${COLOR_REFERENCE_CLAUSE}` : promptFor(cfg);
    enqueueJob(
      p.id, text, JSON.stringify(cfg), "chatgpt", null, "edit", null,
      refPath ? JSON.stringify([refPath]) : null,
    );
    accodati++;
  }
  const giudicati = db()
    .query<{ n: number }, []>(
      `SELECT COUNT(*) AS n FROM photos p
       WHERE p.culling_stelle IS NOT NULL OR p.culling_colore IS NOT NULL`,
    )
    .get();
  return { accodati, saltati: (giudicati?.n ?? 0) - accodati };
}

generationRoutes.post("/api/culling/rifinisci", async (c) => {
  const body = await c.req
    .json<{ anche_con_versioni?: boolean }>()
    .catch(() => ({}) as { anche_con_versioni?: boolean });
  return c.json(accodaTenuti(!body.anche_con_versioni));
});

// Generate brand-new images from a text prompt (no source photo). Each creates
// a `kind='generated'` photo whose first render becomes its original.
/** Generate from nothing: N empty photos, one per variant, each already queued. */
export function createGenerations(prompt: string, count: number): { created: number; ids: string[] } {
  const howMany = Math.min(Math.max(Number(count) || 1, 1), 50);
  const now = Date.now();
  const ids: string[] = [];
  const insert = db().prepare(
    `INSERT INTO photos (id, original_path, original_ext, kind, created_at, updated_at)
     VALUES (?, '', '.png', 'generated', ?, ?)`,
  );
  for (let i = 0; i < count; i++) {
    // Unique, sortable id; index disambiguates within the same millisecond.
    const id = `gen_${now}_${String(i).padStart(2, "0")}`;
    insert.run(id, now, now);
    enqueueJob(id, prompt, null, "chatgpt", null, "generate");
    ids.push(id);
  }
  return { created: ids.length, ids };
}

generationRoutes.post("/api/generate-new", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return c.json({ error: "prompt required" }, 400);
  return c.json(createGenerations(prompt, Number(body.count) || 1));
});
