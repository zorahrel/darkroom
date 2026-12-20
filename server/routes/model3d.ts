import { Hono } from "hono";
import { frameOptics, imageGridAssetPath, imageGridForFrame, listModels, listScans, model3dFor, scanFramePath } from "../model3d.ts";

/** GET /api/model3d?photo_id&version[&align=1][&model=<nome>]: c'e' il modello 3D? Con align=1 anche la
 *  similarita' che lo posa sul viso della versione (calcolata una volta, poi dalla cache). */
export const model3dRoutes = new Hono();

model3dRoutes.get("/api/model3d", (c) => {
  const photo = c.req.query("photo_id");
  const version = Number(c.req.query("version"));
  if (!photo || photo.includes("/") || !Number.isInteger(version) || version <= 0) {
    return c.json({ error: "servono photo_id e version" }, 400);
  }
  try {
    const model = c.req.query("model");
    if (model && !/^[\w.-]+$/.test(model)) return c.json({ error: "model non valido" }, 400);
    // dyaw/dpitch: rotazione chiesta dall'overlay rispetto alla posa della foto (solo per il giro di immagini)
    const deg = (q: string | undefined) => (Number.isFinite(Number(q)) ? Math.max(-180, Math.min(180, Number(q))) : 0);
    const offset = { yaw: deg(c.req.query("dyaw")), pitch: deg(c.req.query("dpitch")) };
    return c.json(model3dFor(photo, version, { align: c.req.query("align") === "1", model, offset }));
  } catch (e) {
    return c.json({ available: true, error: (e as Error).message }, 500);
  }
});

/** Visore a schermo intero: i modelli `3d-*` del progetto e le scansioni con le foto vere. */
model3dRoutes.get("/api/model3d/viewer", (c) => c.json({ models: listModels(), scans: listScans() }));

/** Posa e focale di una foto vera della scansione contro un modello (in cache dopo la prima volta). */
model3dRoutes.get("/api/model3d/frame-pose", (c) => {
  const model = c.req.query("model") ?? "", scan = c.req.query("scan") ?? "", frame = c.req.query("frame") ?? "";
  try {
    const r = frameOptics(model, scan, frame);
    return c.json(r, r.error && !r.optics && r.error !== "viso non trovato nella foto" ? 400 : 200);
  } catch (e) {
    return c.json({ optics: null, error: (e as Error).message }, 500);
  }
});

/** Posa e allineamento della vista image-grid piu' vicina a una foto reale. */
model3dRoutes.get("/api/model3d/grid-frame", (c) => {
  const model = c.req.query("model") ?? "", scan = c.req.query("scan") ?? "", frame = c.req.query("frame") ?? "";
  const result = imageGridForFrame(model, scan, frame);
  return c.json(result, "error" in result ? 400 : 200);
});

/** Serve solo file dichiarati nel folder image-grid, senza consentire traversal. */
model3dRoutes.get("/api/model3d/image/:name/:asset{.+}", (c) => {
  const path = imageGridAssetPath(c.req.param("name"), c.req.param("asset"));
  return path ? new Response(Bun.file(path), { headers: { "cache-control": "private, max-age=3600" } }) : new Response("not found", { status: 404 });
});

model3dRoutes.get("/api/model3d/frame/:scan/:frame", (c) => {
  const p = scanFramePath(c.req.param("scan"), c.req.param("frame"));
  if (!p) return new Response("not found", { status: 404 });
  return new Response(Bun.file(p), { headers: { "cache-control": "private, max-age=3600" } });
});
