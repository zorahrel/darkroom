// Scansione del volto dal telefono: il QR, la sessione e il caricamento.
//
// Il telefono non ha il login di nessuno: arriva da un QR e porta solo il token
// che c'e' scritto dentro. Il token e' quindi la chiave del caricamento, e
// scade. La pagina di scansione e' la stessa interfaccia di Darkroom, servita
// in HTTPS da `tailscale serve` (vedi faceScan.publicBaseUrl).
import { Hono } from "hono";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import QRCode from "qrcode";
import { db } from "../db.ts";
import { currentProjectId, refsDir } from "../project.ts";
import {
  computeProportions,
  createSession,
  frontalFrames,
  getSession,
  publicBaseUrl,
  recordUpload,
  refPrefix,
  scanFolderName,
  scanUrl,
  sessionProblem,
  type ScanMeta,
} from "../faceScan.ts";

export const scanRoutes = new Hono();

const MAX_FRAMES = 80;
const MAX_FRAME_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

function sessionView(token: string) {
  const s = getSession(token);
  const problem = sessionProblem(s);
  let proportions: unknown = null;
  if (s?.last_folder) {
    const p = join(refsDir(), s.last_folder, "proportions.json");
    if (existsSync(p)) {
      try {
        proportions = JSON.parse(readFileSync(p, "utf8"));
      } catch {
        // un file rovinato non deve far sparire lo stato della sessione
      }
    }
  }
  const base = publicBaseUrl();
  return {
    valid: !problem,
    problem,
    expires_at: s?.expires_at ?? null,
    uploads: s?.uploads ?? 0,
    last_folder: s?.last_folder ?? null,
    url: s && base ? scanUrl(base, currentProjectId(), s.token) : null,
    proportions,
  };
}

/** Nuovo QR. Senza un indirizzo HTTPS raggiungibile il telefono non aprirebbe
 *  la fotocamera: lo si dice qui invece di stampare un QR che non funziona. */
scanRoutes.post("/api/scan/session", async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { ttl_hours?: unknown };
  const base = publicBaseUrl();
  if (!base) {
    return c.json(
      {
        error: "nessun indirizzo HTTPS per il telefono",
        how: "attiva `tailscale serve --bg --https=8443 http://127.0.0.1:3535` oppure imposta DARKROOM_PUBLIC_URL",
      },
      503,
    );
  }
  const s = createSession(typeof b.ttl_hours === "number" ? b.ttl_hours : undefined);
  return c.json({ token: s.token, expires_at: s.expires_at, url: scanUrl(base, currentProjectId(), s.token) });
});

scanRoutes.get("/api/scan/session/:token", (c) => c.json(sessionView(c.req.param("token"))));

scanRoutes.get("/api/scan/session/:token/qr.svg", async (c) => {
  const v = sessionView(c.req.param("token"));
  if (!v.url) return c.json({ error: v.problem ?? "indirizzo non disponibile" }, 404);
  const svg = await QRCode.toString(v.url, { type: "svg", margin: 2, errorCorrectionLevel: "M" });
  return c.body(svg, 200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
});

function uniquePath(dir: string, base: string, ext: string): string {
  let p = join(dir, `${base}${ext}`);
  for (let i = 2; existsSync(p); i++) p = join(dir, `${base}-${i}${ext}`);
  return p;
}

/** Il caricamento di una scansione intera: fotogrammi, video, landmark.
 *  Non sovrascrive niente: ogni scansione ha la sua cartella e le reference
 *  copiate prendono un suffisso se il nome c'e' gia'. */
scanRoutes.post("/api/scan/upload/:token", async (c) => {
  const token = c.req.param("token");
  const problem = sessionProblem(getSession(token));
  if (problem) return c.json({ error: problem }, 403);

  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "caricamento illeggibile" }, 400);
  }
  let meta: ScanMeta;
  try {
    meta = JSON.parse(String(form.get("meta") ?? "")) as ScanMeta;
  } catch {
    return c.json({ error: "metadati mancanti" }, 400);
  }
  if (!Array.isArray(meta.frames) || meta.frames.length === 0) return c.json({ error: "nessun fotogramma" }, 400);
  if (meta.frames.length > MAX_FRAMES) return c.json({ error: `troppi fotogrammi (${meta.frames.length})` }, 400);

  const files = new Map<string, File>();
  for (const f of meta.frames) {
    if (!/^frame_\d{2,3}$/.test(f.field)) return c.json({ error: `campo non valido: ${f.field}` }, 400);
    const file = form.get(f.field);
    if (!(file instanceof File) || file.size === 0) return c.json({ error: `fotogramma mancante: ${f.field}` }, 400);
    if (file.size > MAX_FRAME_BYTES) return c.json({ error: `fotogramma troppo grande: ${f.field}` }, 400);
    files.set(f.field, file);
  }
  const video = form.get("video");
  if (video instanceof File && video.size > MAX_VIDEO_BYTES) return c.json({ error: "video troppo grande" }, 400);
  const overlay = form.get("overlay");

  const now = new Date();
  const refs = refsDir();
  const folderPath = uniquePath(refs, scanFolderName(now), "");
  const folder = basename(folderPath);
  const framesDir = join(folderPath, "frames");
  mkdirSync(framesDir, { recursive: true });

  const saved = new Map<string, string>();
  let n = 0;
  for (const f of meta.frames) {
    const name = `${String(++n).padStart(2, "0")}-${f.label.replace(/[^a-z0-9-]/gi, "")}.jpg`;
    writeFileSync(join(framesDir, name), Buffer.from(await files.get(f.field)!.arrayBuffer()));
    saved.set(f.field, name);
  }
  let videoName: string | null = null;
  if (video instanceof File && video.size > 0) {
    // Safari registra in mp4, Chrome in webm; il tipo a volte arriva vuoto
    // nel multipart, e allora vale quello che la pagina ha dichiarato.
    videoName = /webm/.test(video.type || meta.video_mime || "") ? "rotazione.webm" : "rotazione.mp4";
    writeFileSync(join(folderPath, videoName), Buffer.from(await video.arrayBuffer()));
  }
  if (overlay instanceof File && overlay.size > 0 && overlay.size < MAX_FRAME_BYTES) {
    writeFileSync(join(folderPath, "misure.jpg"), Buffer.from(await overlay.arrayBuffer()));
  }

  // Il file dei landmark porta anche il nome con cui ogni fotogramma e' finito
  // su disco: senza, i 478 punti non si riattaccano piu' all'immagine giusta.
  const withFiles = { ...meta, frames: meta.frames.map((f) => ({ ...f, file: `frames/${saved.get(f.field)}` })) };
  writeFileSync(join(folderPath, "landmarks.json"), JSON.stringify(withFiles));
  const proportions = computeProportions(meta, folder);
  writeFileSync(join(folderPath, "proportions.json"), JSON.stringify(proportions, null, 2));

  // Reference del progetto: i frontali piu' nitidi e i quattro lati che servono
  // a controllare un viso girato. Ruolo «identita'»: tengono il viso.
  const picks: { field: string; suffix: string }[] = [];
  frontalFrames(meta.frames)
    .sort((a, b) => b.sharpness - a.sharpness)
    .slice(0, 3)
    .forEach((f, i) => picks.push({ field: f.field, suffix: `frontale-${i + 1}` }));
  for (const id of ["y30", "y-30", "y60", "y-60"]) {
    const f = meta.frames.find((x) => x.target === id);
    if (f) picks.push({ field: f.field, suffix: f.label });
  }
  const prefix = refPrefix(now);
  const references: string[] = [];
  for (const p of picks) {
    const dest = uniquePath(refs, `${prefix}-${p.suffix}`, ".jpg");
    copyFileSync(join(framesDir, saved.get(p.field)!), dest);
    const file = basename(dest);
    db().run(
      `INSERT INTO reference_meta (file, role, updated_at) VALUES (?, 'identita', ?)
       ON CONFLICT(file) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`,
      [file, Date.now()],
    );
    references.push(file);
  }
  writeFileSync(
    join(folderPath, "scan.json"),
    JSON.stringify(
      {
        folder,
        created_at: now.toISOString(),
        user_agent: meta.user_agent ?? null,
        frames: [...saved.values()],
        video: videoName,
        references,
        mirrored: false,
        yaw: "gradi, positivo = testa girata verso la propria sinistra",
        pitch: "gradi, positivo = sguardo in su",
      },
      null,
      2,
    ),
  );
  recordUpload(token, folder);
  return c.json({ folder, frames: saved.size, video: videoName, references, proportions });
});
