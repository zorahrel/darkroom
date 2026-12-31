// Scansione «a orbita»: l'amico gira intorno a lui con la fotocamera posteriore.
// Arrivano un video lungo (anche oltre 1 GB in 4K) e decine di fotogrammi,
// dalla pagina guidata o dal rullino. Per reggere la rete del telefono i file
// arrivano a pezzi (PUT con offset) e si scrivono cosi' come sono, byte per
// byte: un pezzo perso si rimanda chiedendo al server quanto ha gia'.
// Stesso token e stessa scadenza del QR della scansione frontale.
import { Hono } from "hono";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join } from "node:path";
import { refsDir } from "../project.ts";
import { getSession, recordUpload, scanFolderName, sessionProblem } from "../faceScan.ts";

export const scanOrbitRoutes = new Hono();

export const ORBIT_MAX_CHUNK = 16 * 1024 * 1024;
const FOLDER_RE = /^scan-\d{8}-\d{4}-orbita(-\d+)?$/;

/** Estensione sicura: solo lettere e cifre, max 5 caratteri. */
function safeExt(name: string, fallback: string): string {
  const e = extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,5}$/.test(e) ? e : fallback;
}

/** Nome di destinazione, deterministico da tipo, indice e nome: un pezzo
 *  rimandato finisce sempre nello stesso file. */
export function orbitDestName(kind: "video" | "photo", index: number, name: string): string {
  if (kind === "video") return `orbita${index ? `-${index + 1}` : ""}${safeExt(name, ".mov")}`;
  const stem = basename(name, extname(name)).replace(/[^a-z0-9_-]/gi, "").slice(0, 40) || "foto";
  return join("frames", `${String(index + 1).padStart(3, "0")}-${stem}${safeExt(name, ".jpg")}`);
}

type Target = { dir: string; dest: string; part: string } | { error: string; status: 400 | 403 | 404 };

/** Token, cartella e file di destinazione di una richiesta, o il motivo per cui no. */
function target(token: string, folder: string, q: Record<string, string>): Target {
  const problem = sessionProblem(getSession(token));
  if (problem) return { error: problem, status: 403 };
  if (!FOLDER_RE.test(folder)) return { error: "cartella non valida", status: 400 };
  const dir = join(refsDir(), folder);
  if (!existsSync(dir)) return { error: "scansione sconosciuta", status: 404 };
  const index = Number(q.index);
  if (!Number.isInteger(index) || index < 0 || index > 999) return { error: "indice non valido", status: 400 };
  const dest = join(dir, orbitDestName(q.kind === "video" ? "video" : "photo", index, q.name ?? ""));
  return { dir, dest, part: `${dest}.part` };
}

scanOrbitRoutes.post("/api/scan/orbit/:token/start", (c) => {
  const problem = sessionProblem(getSession(c.req.param("token")));
  if (problem) return c.json({ error: problem }, 403);
  const refs = refsDir();
  const base = `${scanFolderName(new Date())}-orbita`;
  let folder = base;
  for (let i = 2; existsSync(join(refs, folder)); i++) folder = `${base}-${i}`;
  mkdirSync(join(refs, folder, "frames"), { recursive: true });
  return c.json({ folder });
});

/** Quanto e' gia' arrivato di un file: da qui riparte il telefono dopo un
 *  pezzo perso. `done` = file gia' chiuso. */
scanOrbitRoutes.get("/api/scan/orbit/:token/:folder/status", (c) => {
  const t = target(c.req.param("token"), c.req.param("folder"), c.req.query());
  if ("error" in t) return c.json({ error: t.error }, t.status);
  if (existsSync(t.dest)) return c.json({ have: statSync(t.dest).size, done: true });
  return c.json({ have: existsSync(t.part) ? statSync(t.part).size : 0, done: false });
});

/** Un pezzo. `offset` e' dove va scritto: se e' minore di quanto c'e' (pezzo
 *  rimandato) il file si tronca li', se e' maggiore manca qualcosa e si
 *  rifiuta. Con `last=1` il file si chiude solo se la dimensione e' `total`. */
scanOrbitRoutes.put("/api/scan/orbit/:token/:folder/chunk", async (c) => {
  const q = c.req.query();
  const t = target(c.req.param("token"), c.req.param("folder"), q);
  if ("error" in t) return c.json({ error: t.error }, t.status);
  const offset = Number(q.offset);
  if (!Number.isInteger(offset) || offset < 0) return c.json({ error: "offset non valido" }, 400);
  if (existsSync(t.dest)) return c.json({ error: "file gia' completo", have: statSync(t.dest).size, done: true }, 409);
  const have = existsSync(t.part) ? statSync(t.part).size : 0;
  if (offset > have) return c.json({ error: "pezzo mancante", have }, 409);
  const body = Buffer.from(await c.req.arrayBuffer());
  if (body.length > ORBIT_MAX_CHUNK) return c.json({ error: "pezzo troppo grande" }, 413);
  if (offset === 0) writeFileSync(t.part, body);
  else {
    if (offset < have) truncateSync(t.part, offset);
    appendFileSync(t.part, body);
  }
  const size = offset + body.length;
  if (q.last === "1") {
    const total = Number(q.total);
    if (Number.isInteger(total) && total !== size) return c.json({ error: "dimensione diversa dall'attesa", have: size }, 409);
    renameSync(t.part, t.dest);
  }
  return c.json({ size, done: q.last === "1" });
});

type FinishFrame = {
  index: number;
  landmarks?: unknown;
  [k: string]: unknown;
};

/** Chiude la scansione: scan.json sempre, landmarks.json se la pagina li ha
 *  misurati (scansione guidata; dal rullino non ci sono). */
scanOrbitRoutes.post("/api/scan/orbit/:token/:folder/finish", async (c) => {
  const token = c.req.param("token");
  const problem = sessionProblem(getSession(token));
  if (problem) return c.json({ error: problem }, 403);
  const folder = c.req.param("folder");
  if (!FOLDER_RE.test(folder)) return c.json({ error: "cartella non valida" }, 400);
  const dir = join(refsDir(), folder);
  if (!existsSync(dir)) return c.json({ error: "scansione sconosciuta" }, 404);
  const b = (await c.req.json().catch(() => ({}))) as {
    user_agent?: string;
    source?: string;
    video_mime?: string;
    frames?: FinishFrame[];
    [k: string]: unknown;
  };
  const top = readdirSync(dir);
  const frameFiles = readdirSync(join(dir, "frames")).sort();
  const pending = [...top, ...frameFiles].filter((f) => f.endsWith(".part"));
  if (pending.length) return c.json({ error: "file non completi", pending }, 409);
  const videos = top.filter((f) => /^orbita(-\d+)?\.[a-z0-9]+$/.test(f)).sort();
  const files = [...videos, ...frameFiles.map((f) => `frames/${f}`)];
  if (!files.length) return c.json({ error: "nessun file arrivato" }, 400);

  const conventions = {
    yaw: "gradi, dove sta la fotocamera attorno alla testa; positivo = alla sinistra di lui",
    pitch: "gradi, altezza della fotocamera rispetto agli occhi; positivo = sopra",
    zero: "posa presa all'inizio, amico davanti all'altezza degli occhi",
  };
  const frames = Array.isArray(b.frames) ? b.frames.filter((f) => Number.isInteger(f?.index)) : [];
  const withFiles = frames.map((f) => {
    const prefix = `${String(f.index + 1).padStart(3, "0")}-`;
    const file = frameFiles.find((x) => x.startsWith(prefix));
    return { ...f, file: file ? `frames/${file}` : null };
  });
  if (withFiles.some((f) => f.landmarks)) {
    writeFileSync(
      join(dir, "landmarks.json"),
      JSON.stringify({ version: 1, mode: "orbit", user_agent: b.user_agent ?? null, ...conventions, frames: withFiles }),
    );
  }
  const { frames: _frames, user_agent, source, video_mime, ...rest } = b;
  // I campi in piu' della pagina (copertura, calibrazione) vanno prima: mode,
  // cartella e file li decide il server.
  const scan = {
    ...rest,
    mode: "orbit",
    folder,
    created_at: new Date().toISOString(),
    source: source === "rullino" ? "rullino" : "guidata",
    user_agent: user_agent ?? null,
    video: videos[0] ?? null,
    video_mime: video_mime ?? null,
    files,
    frames: withFiles.map(({ landmarks: _l, ...f }) => f),
    landmarks: existsSync(join(dir, "landmarks.json")) ? "landmarks.json" : null,
    mirrored: false,
    ...conventions,
  };
  writeFileSync(join(dir, "scan.json"), JSON.stringify(scan, null, 2));
  recordUpload(token, folder);
  return c.json({ folder, files, video: scan.video, frames: frameFiles.length });
});
