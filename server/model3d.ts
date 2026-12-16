import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { db } from "./db.ts";
import { dirs, refsDir } from "./project.ts";

/**
 * Il modello 3D di Attilio sopra una versione, in trasparenza: un render frontale (PNG con
 * alpha in refs/, nome `3d-<qualcosa>-frontale.png`) posato sul viso della versione con una
 * similarita' (scala, rotazione, spostamento) calcolata da occhi e mento MediaPipe di entrambi.
 * Serve a confrontare collo e spalle con la sua anatomia vera, non con un'altra generata.
 */

export type Pt = [number, number];
export type FacePoints = { w: number; h: number; eye_l: Pt; eye_r: Pt; chin: Pt };
/** x' = a·x − b·y + tx, y' = b·x + a·y + ty: dai pixel del modello a quelli della versione. */
export type Similarity = { a: number; b: number; tx: number; ty: number };
/** Ottica della versione rispetto al modello: camera OpenCV (R riga per riga, t) e focale. */
export type Optics = { ok: boolean; reason: string | null; f35: number; f_px: number; R: number[]; t: number[]; rms_px: number; w: number; h: number };

const REPO = resolve(import.meta.dir, "..");
const PY = () => process.env.DARKROOM_MEDIAPIPE_PY ?? join(REPO, "tmp-lab", "venv-seg", "bin", "python");
const SCRIPT = join(REPO, "scripts", "face_landmarks.py");
const POSE_SCRIPT = join(REPO, "scripts", "face_pose.py");
const MODEL_RE = /^3d-.+-frontale\.png$/;

/** Similarita' ai minimi quadrati (Umeyama 2D) che porta `src` su `dst`. */
export function similarity(src: Pt[], dst: Pt[]): Similarity {
  const n = src.length;
  const mean = (ps: Pt[]): Pt => [ps.reduce((s, p) => s + p[0], 0) / n, ps.reduce((s, p) => s + p[1], 0) / n];
  const [sx, sy] = mean(src);
  const [dx, dy] = mean(dst);
  let num = 0, cross = 0, den = 0;
  for (let i = 0; i < n; i++) {
    const ux = src[i]![0] - sx, uy = src[i]![1] - sy;
    const vx = dst[i]![0] - dx, vy = dst[i]![1] - dy;
    num += ux * vx + uy * vy;
    cross += ux * vy - uy * vx;
    den += ux * ux + uy * uy;
  }
  const a = num / den, b = cross / den;
  return { a, b, tx: dx - (a * sx - b * sy), ty: dy - (b * sx + a * sy) };
}

const facePts = (f: FacePoints): Pt[] => [f.eye_l, f.eye_r, f.chin];

/** Il render del modello nei refs del progetto corrente, se c'e'. Con `name` quello
 *  (`3d-<name>-frontale.png`), altrimenti il piu' recente: un modello nuovo (`bun run lab head3d`)
 *  diventa il predefinito appena installato, senza togliere i vecchi. */
export function findModel(name?: string): string | null {
  const dir = refsDir();
  if (!existsSync(dir)) return null;
  const all = readdirSync(dir).filter((n) => MODEL_RE.test(n));
  if (name) return all.find((n) => n === `3d-${name}-frontale.png`) ?? null;
  return all.map((n) => [n, statSync(join(dir, n)).mtimeMs] as const).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
}

/** Posa e focale della foto contro i 478 punti 3D del modello (scripts/face_pose.py). */
export function estimatePose(image: string, landmarks3d: string): Optics | null {
  const r = spawnSync(PY(), [POSE_SCRIPT, image, landmarks3d], { encoding: "utf8", timeout: 120_000 });
  if (r.status !== 0) throw new Error(`face_pose.py: ${(r.stderr || r.error?.message || "").slice(-400)}`);
  const o = JSON.parse(r.stdout.trim().split("\n").pop()!);
  return o.R ? (o as Optics) : null;
}

export function detectFaces(paths: string[]): Record<string, FacePoints | null> {
  const r = spawnSync(PY(), [SCRIPT, ...paths], { encoding: "utf8", timeout: 120_000 });
  if (r.status !== 0) throw new Error(`face_landmarks.py: ${(r.stderr || r.error?.message || "").slice(-400)}`);
  return JSON.parse(r.stdout.trim().split("\n").pop()!);
}

type Cached = { model: string; model_mtime: number; version_mtime: number; version: FacePoints; render: FacePoints; transform: Similarity; optics?: Optics | null };

/** Accanto al PNG: lo splat per il viewer e i punti 3D per l'ottica (scripts/model3d_prepare.py). */
function companions(file: string) {
  const stem = file.replace(/-frontale\.png$/, "");
  const splat = `${stem}.splat`, lm = `${stem}-landmarks.json`;
  const has = (f: string) => existsSync(join(refsDir(), f));
  const center = has(lm) ? (JSON.parse(readFileSync(join(refsDir(), lm), "utf8")).center as number[]) : undefined;
  return { splat: has(splat) ? splat : null, landmarks: has(lm) ? join(refsDir(), lm) : null, center };
}

export type Model3d =
  | { available: false }
  | {
      available: true;
      file: string;
      url: string;
      splatUrl?: string;
      center?: number[];
      transform?: Similarity;
      optics?: Optics | null;
      version?: { w: number; h: number };
      model?: { w: number; h: number };
      error?: string;
    };

/**
 * Allineamento per versione, in cache su disco (data/model3d/<foto>/v<N>.json): MediaPipe costa
 * un secondo o due, e il risultato cambia solo se cambia il file della versione o il modello.
 */
export function model3dFor(
  photoId: string,
  version: number,
  opts: { align: boolean; model?: string; detect?: typeof detectFaces; pose?: typeof estimatePose },
): Model3d {
  const file = findModel(opts.model);
  if (!file) return { available: false };
  const comp = companions(file);
  const base = {
    available: true as const,
    file,
    url: `/refs/${encodeURIComponent(file)}`,
    ...(comp.splat ? { splatUrl: `/refs/${encodeURIComponent(comp.splat)}`, center: comp.center } : {}),
  };
  if (!opts.align) return base;
  const row = db()
    .query<{ image_path: string }, [string, number]>("SELECT image_path FROM versions WHERE photo_id = ? AND version_number = ?")
    .get(photoId, version);
  if (!row || !existsSync(row.image_path)) return { ...base, error: "versione senza file" };
  const modelPath = join(refsDir(), file);
  const mm = statSync(modelPath).mtimeMs, vm = statSync(row.image_path).mtimeMs;
  const cacheDir = join(dirs().DATA_DIR, "model3d", photoId);
  const cachePath = join(cacheDir, `v${version}.json`);
  if (existsSync(cachePath)) {
    const c = JSON.parse(readFileSync(cachePath, "utf8")) as Cached;
    if (c.model === file && c.model_mtime === mm && c.version_mtime === vm && c.optics !== undefined) {
      return { ...base, transform: c.transform, optics: c.optics, version: { w: c.version.w, h: c.version.h }, model: { w: c.render.w, h: c.render.h } };
    }
  }
  const found = (opts.detect ?? detectFaces)([modelPath, row.image_path]);
  const render = found[modelPath], ver = found[row.image_path];
  if (!render) return { ...base, error: "viso non trovato nel render del modello" };
  if (!ver) return { ...base, error: "viso non trovato nella versione" };
  const transform = similarity(facePts(render), facePts(ver));
  // Ottica: se manca o fallisce si resta sulla similarita', e la UI dice «ottica non stimata».
  let optics: Optics | null = null;
  if (comp.landmarks) {
    try {
      optics = (opts.pose ?? estimatePose)(row.image_path, comp.landmarks);
    } catch {
      optics = null;
    }
  }
  mkdirSync(cacheDir, { recursive: true });
  const c: Cached = { model: file, model_mtime: mm, version_mtime: vm, version: ver, render, transform, optics };
  writeFileSync(cachePath, JSON.stringify(c));
  return { ...base, transform, optics, version: { w: ver.w, h: ver.h }, model: { w: render.w, h: render.h } };
}
