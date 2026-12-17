import { Hono } from "hono";
import { frameOptics, listModels, listScans, model3dFor, scanFramePath } from "../model3d.ts";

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
    return c.json(model3dFor(photo, version, { align: c.req.query("align") === "1", model }));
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

model3dRoutes.get("/api/model3d/frame/:scan/:frame", (c) => {
  const p = scanFramePath(c.req.param("scan"), c.req.param("frame"));
  if (!p) return new Response("not found", { status: 404 });
  return new Response(Bun.file(p), { headers: { "cache-control": "private, max-age=3600" } });
});
