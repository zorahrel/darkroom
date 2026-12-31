import { Hono } from "hono";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { initSchema } from "./db.ts";
import { currentProjectId, getProject, withProject } from "./project.ts";
import { photoRoutes } from "./routes/photos.ts";
import { generationRoutes } from "./routes/generation.ts";
import { settingsRoutes } from "./routes/settings.ts";
import { jobRoutes } from "./routes/jobs.ts";
import { orphanRoutes } from "./routes/orphans.ts";
import { pipelineRoutes } from "./routes/pipeline.ts";
import { storyboardRoutes } from "./routes/storyboard.ts";
import { verifyRoutes } from "./routes/verify.ts";
import { studioRoutes } from "./routes/studio.ts";
import { toolRoutes } from "./routes/tools.ts";
import { videoRoutes } from "./routes/video.ts";
import { editRoutes } from "./routes/edit.ts";
import { lineageRoutes } from "./routes/lineage.ts";
import { referenceRoutes } from "./routes/reference.ts";
import { mediaRoutes } from "./routes/media.ts";
import { branchRoutes } from "./routes/branches.ts";
import { clipRoutes } from "./routes/clips.ts";
import { annotationRoutes } from "./routes/annotations.ts";
import { model3dRoutes } from "./routes/model3d.ts";
import { collectionRoutes } from "./routes/collections.ts";
import { cullingRoutes } from "./routes/culling.ts";
import { giratoRoutes } from "./routes/girato.ts";
import { mcpLogRoutes } from "./routes/mcpLog.ts";
import { instagramRoutes } from "./routes/instagram.ts";
import { scanRoutes } from "./routes/scan.ts";
import { scanOrbitRoutes } from "./routes/scanOrbit.ts";

/**
 * The Darkroom HTTP app: middleware + every route module, with no side effects
 * beyond opening the DB. Boot (listening, starting the job runner) lives in
 * index.ts, so tests can exercise the real app without a server or a worker.
 *
 * Route modules declare absolute paths and are mounted in the original
 * registration order — Hono matches in that order, and a few routes depend on
 * it (`/api/photos/counts` must be seen before `/api/photos/:id`). `media`
 * comes last: it owns the SPA catch-all.
 */

initSchema();

export const app = new Hono();

app.use("*", cors());
// Le risposte JSON sono grandi e ripetitive (il dettaglio di una foto con 600
// versioni porta 3,3 MB di prompt): compresse diventano una frazione. Solo /api,
// le immagini sono gia' compresse.
app.use("/api/*", compress());

// Resolve the active project for every request from `?project=` or the
// `x-darkroom-project` header, and run the handler inside that project's ALS
// context so db()/genDir()/… resolve to it. Unknown/absent → the default
// project (single-project back-compat). Static SPA assets are project-agnostic.
app.use("*", async (c, next) => {
  const pid = c.req.query("project") ?? c.req.header("x-darkroom-project") ?? "";
  const run = async () => {
    // MCP registra il progetto realmente risolto qui, senza una seconda cache.
    c.header("x-darkroom-project", currentProjectId());
    await next();
  };
  if (pid && getProject(pid)) {
    return withProject(pid, run);
  }
  return run();
});

app.route("/", cullingRoutes);
app.route("/", mcpLogRoutes);
app.route("/", giratoRoutes);
app.route("/", photoRoutes);
app.route("/", generationRoutes);
app.route("/", settingsRoutes);
app.route("/", jobRoutes);
app.route("/", orphanRoutes);
app.route("/", pipelineRoutes);
app.route("/api/storyboard", storyboardRoutes);
app.route("/api/verify", verifyRoutes);
app.route("/", collectionRoutes);
app.route("/", videoRoutes);
app.route("/", editRoutes);
app.route("/", studioRoutes);
app.route("/", toolRoutes);
app.route("/", lineageRoutes);
app.route("/", referenceRoutes);
app.route("/", annotationRoutes);
app.route("/", model3dRoutes);
app.route("/", clipRoutes);
app.route("/", branchRoutes);
app.route("/", instagramRoutes);
app.route("/", scanRoutes);
app.route("/", scanOrbitRoutes);
// Ultimo: mediaRoutes chiude con il fallback dell'interfaccia (qualunque GET non riconosciuta).
app.route("/", mediaRoutes);

export default app;
