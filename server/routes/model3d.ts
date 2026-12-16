import { Hono } from "hono";
import { model3dFor } from "../model3d.ts";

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
