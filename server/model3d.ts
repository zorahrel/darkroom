import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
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
export type FacePoints = { w: number; h: number; eye_l: Pt; eye_r: Pt; chin: Pt; jaw?: Pt[] };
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

/** Similitudine esatta sui due occhi: la distanza fra gli occhi da' la scala, il loro centro la posizione, la loro
 *  linea la rotazione. Per il giro di immagini: la testa del modello ha la stessa grandezza e lo stesso posto della foto. */
export function eyeSimilarity(src: FacePoints, dst: FacePoints): Similarity {
  return similarity([src.eye_l, src.eye_r], [dst.eye_l, dst.eye_r]);
}

const mapPt = (t: Similarity, [x, y]: Pt): Pt => [t.a * x - t.b * y + t.tx, t.b * x + t.a * y + t.ty];
/** Errore relativo della distanza fra gli occhi dopo la similitudine. */
const eyeDistErr = (t: Similarity, src: FacePoints, dst: FacePoints) => {
  const l = mapPt(t, src.eye_l), r = mapPt(t, src.eye_r);
  return Math.abs(Math.hypot(r[0] - l[0], r[1] - l[1]) / Math.hypot(dst.eye_r[0] - dst.eye_l[0], dst.eye_r[1] - dst.eye_l[1]) - 1);
};
/** Occhi + i 21 punti del contorno basso (orecchio, mascella, mento). Sui soli occhi la scala viene dal punto piu' centrale
 *  del viso, e con una camera piu' lontana di quella di PanoHead (v1044: zigomi/IPD 2,11 contro 2,04) il contorno del
 *  modello usciva 3% piu' stretto: mascella sinistra 15 px dentro, mento 6 px su. Gli occhi pesano di piu' (x5) e non si
 *  spostano oltre `maxEyeErr`: se il contorno chiede di piu' il loro peso sale, il resto e' forma, non allineamento. */
export function faceSimilarity(src: FacePoints, dst: FacePoints, maxEyeErr = 0.03): Similarity {
  const eyes = eyeSimilarity(src, dst);
  if (!src.jaw?.length || src.jaw.length !== dst.jaw?.length) return eyes;
  for (const w of [5, 10, 20, 40, 80, 160]) {
    const e = (f: FacePoints) => Array.from({ length: w }, () => [f.eye_l, f.eye_r]).flat();
    const t = similarity([...e(src), ...src.jaw], [...e(dst), ...dst.jaw!]);
    if (eyeDistErr(t, src, dst) <= maxEyeErr) return t;
  }
  return eyes;
}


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

export function detectFaces(paths: string[], bg?: string): Record<string, FacePoints | null> {
  const r = spawnSync(PY(), [SCRIPT, ...paths], { encoding: "utf8", timeout: 120_000, env: bg ? { ...process.env, FACE_BG: bg } : process.env });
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
      kind?: "image-grid";
      grid?: GridPlacement;
    };

type View = { yaw: number; pitch: number };
/** Dove sta la foto e quale vista della griglia le si mette sopra (convenzione della griglia: yaw + = testa girata
 *  verso la propria sinistra, pitch + = sguardo in su). */
/** atPhoto: la vista mostrata e' quella scelta per la posa della foto (li' l'overlay si confronta con la foto vera). */
export type GridPlacement = { model: string; photoPose: View; target: View; viewPose: View; gridView: View; limits: Coverage | null; jaw: Pt[] | null; atPhoto: boolean };

/**
 * Allineamento per versione, in cache su disco (data/model3d/<foto>/v<N>.json): MediaPipe costa
 * un secondo o due, e il risultato cambia solo se cambia il file della versione o il modello.
 */
export function model3dFor(
  photoId: string,
  version: number,
  opts: { align: boolean; model?: string; detect?: typeof detectFaces; pose?: typeof estimatePose; offset?: View },
): Model3d {
  const gridName = opts.model ? (isGrid(opts.model) ? opts.model : null) : (gridNames()[0] ?? null);
  if (gridName) return gridModel3dFor(photoId, version, gridName, opts);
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

// ---- Visore a schermo intero: tutti i modelli, le foto della scansione e la loro posa ----

/** Dove arrivano le foto vere (gradi, camera rispetto al centro dei punti del viso): oltre, il modello inventa. */
export type Coverage = { yaw: [number, number]; pitch: [number, number] };
export type ModelEntry = {
  /** Centro della testa (mediana delle posizioni degli splat): il visore ruota il modello qui. */
  headCenter?: number[] | null;
  name: string;
  kind: "splat" | "image-grid";
  splatUrl: string;
  /** Mesh texturizzata (glTF binario) accanto allo splat: il visore la preferisce, una superficie non si sfalda. */
  meshUrl: string | null;
  coverage: Coverage | null;
  center: number[] | null;
  frontalUrl: string | null;
  poseable: boolean;
  mtime: number;
  gridUrl?: string;
  viewsUrl?: string;
  lowUrl?: string;
  poses?: Record<string, Pt | null>;
  measured?: Record<string, [number, number, string] | null>;
  yaw?: { min: number; max: number; step: number; wrap: boolean };
  pitch?: { min: number; max: number; step: number };
  size?: number;
  lowSize?: number;
};

const headCenters = new Map<string, { mtime: number; c: number[] | null }>();
/** Centro della testa: mediana per asse delle posizioni dello .splat (32 byte per gaussiana, posizione = 3 float32 in testa).
 *  Il centro dei punti del viso sta sulla faccia, 0,10 m davanti: ruotando li' con la camera a 0,28 m (distanza da selfie)
 *  a 180 gradi la nuca arriva a 4 cm dalla camera e la camera finisce dentro la testa. */
export function splatHeadCenter(file: string): number[] | null {
  try {
    const mtime = statSync(file).mtimeMs;
    const hit = headCenters.get(file);
    if (hit && hit.mtime === mtime) return hit.c;
    const buf = readFileSync(file);
    const n = Math.floor(buf.byteLength / 32);
    if (n === 0) return null;
    const step = Math.max(1, Math.floor(n / 50_000));
    const axes: number[][] = [[], [], []];
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (let i = 0; i < n; i += step) for (let k = 0; k < 3; k++) axes[k]!.push(view.getFloat32(i * 32 + k * 4, true));
    const c = axes.map((a) => a.sort((x, y) => x - y)[a.length >> 1]!);
    headCenters.set(file, { mtime, c });
    return c;
  } catch {
    return null;
  }
}

/** `3d-<nome>-coverage.json` accanto al modello, se c'e' e ha la forma giusta. */
export function readCoverage(file: string): Coverage | null {
  if (!existsSync(file)) return null;
  try {
    const c = JSON.parse(readFileSync(file, "utf8")) as { yaw?: unknown; pitch?: unknown };
    const pair = (x: unknown) => Array.isArray(x) && x.length === 2 && x.every((v) => typeof v === "number" && Number.isFinite(v)) && x[0] < x[1];
    return pair(c.yaw) && pair(c.pitch) ? { yaw: c.yaw as [number, number], pitch: c.pitch as [number, number] } : null;
  } catch {
    return null;
  }
}
export type ScanFrame = { file: string; url: string; yaw: number; pitch: number };
export type ScanEntry = { name: string; frames: ScanFrame[] };

/** Ogni `3d-<nome>.splat` nei refs, il piu' recente per primo (lo stesso predefinito di `findModel`). */
export function listModels(): ModelEntry[] {
  const dir = refsDir();
  if (!existsSync(dir)) return [];
  const splats = readdirSync(dir)
    .filter((n) => /^3d-.+\.splat$/.test(n))
    .map((n) => {
      const stem = n.slice(0, -".splat".length);
      const lm = join(dir, `${stem}-landmarks.json`);
      const frontal = `${stem}-frontale.png`;
      const mesh = `${stem}.glb`;
      const center = existsSync(lm) ? ((JSON.parse(readFileSync(lm, "utf8")).center as number[]) ?? null) : null;
      return {
        name: stem.slice(3),
        kind: "splat" as const,
        splatUrl: `/refs/${encodeURIComponent(n)}`,
        meshUrl: existsSync(join(dir, mesh)) ? `/refs/${encodeURIComponent(mesh)}` : null,
        coverage: readCoverage(join(dir, `${stem}-coverage.json`)),
        center,
        headCenter: splatHeadCenter(join(dir, n)),
        frontalUrl: existsSync(join(dir, frontal)) ? `/refs/${encodeURIComponent(frontal)}` : null,
        poseable: existsSync(lm),
        mtime: statSync(join(dir, n)).mtimeMs,
      };
    })
    .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
  const grids = readdirSync(dir)
    .filter((n) => /^3d-[\w-]+$/.test(n) && existsSync(join(dir, n, "grid.json")))
    .flatMap((n) => {
      try {
        const folder = join(dir, n);
        const grid = JSON.parse(readFileSync(join(folder, "grid.json"), "utf8")) as ImageGridManifest;
        if (grid.type !== "image-grid" || grid.version !== 1 || typeof grid.views !== "string" || typeof grid.low !== "string") return [];
        const posesFile = join(folder, "poses.json");
        const poses = existsSync(posesFile) ? JSON.parse(readFileSync(posesFile, "utf8")).frames as Record<string, Pt | null> : {};
        const mtime = statSync(join(folder, "grid.json")).mtimeMs;
        return [{
          name: n.slice(3), kind: "image-grid" as const, splatUrl: "", meshUrl: null,
          coverage: readGridLimits(grid),
          center: null, frontalUrl: imageGridUrl(n.slice(3), grid.frontal), poseable: true, mtime,
          gridUrl: imageGridUrl(n.slice(3), "grid.json"), viewsUrl: imageGridUrl(n.slice(3), grid.views),
          lowUrl: imageGridUrl(n.slice(3), grid.low), poses, measured: grid.measured ?? {},
          yaw: grid.yaw, pitch: grid.pitch, size: grid.size, lowSize: grid.low_size,
        }];
      } catch { return []; }
    })
    .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
  // Il giro di immagini di PanoHead e' il predefinito (decisione di Attilio, 19/12): somiglia piu' degli splat,
  // che restano nel menu.
  return [...grids, ...splats];
}

/** Limiti di vista della griglia (grid.json "limits"): fuori il render di PanoHead non e' pulito, il visore si ferma. */
function readGridLimits(grid: { limits?: unknown }): Coverage | null {
  const l = grid.limits as { yaw?: unknown; pitch?: unknown } | undefined;
  const pair = (x: unknown) => Array.isArray(x) && x.length === 2 && x.every((v) => typeof v === "number" && Number.isFinite(v)) && x[0] < x[1];
  return l && pair(l.yaw) && pair(l.pitch) ? { yaw: l.yaw as [number, number], pitch: l.pitch as [number, number] } : null;
}

type ImageGridManifest = {
  type: "image-grid"; version: 1; size: number; low_size: number;
  yaw: { min: number; max: number; step: number; wrap: boolean };
  pitch: { min: number; max: number; step: number };
  views: string; low: string; frontal: string; limits?: { yaw: [number, number]; pitch: [number, number] };
  measured?: Record<string, [number, number, string] | null>;
  /** Modello coi punti 3D del viso con cui si stima la posa di una foto qualunque (scripts/face_pose.py). */
  pose_landmarks?: string;
};

function imageGridUrl(name: string, asset: string): string {
  return `/api/model3d/image/${encodeURIComponent(name)}/${asset.split("/").map(encodeURIComponent).join("/")}`;
}

/** Image-grid asset path. Only known relative assets inside refs/3d-<name>/ are served. */
export function imageGridAssetPath(name: string, asset: string): string | null {
  if (!/^[\w-]+$/.test(name) || name.includes("..") || !asset || asset.startsWith("/") || asset.includes("\\")) return null;
  const parts = asset.split("/");
  if (parts.some((part) => !/^[\w.-]+$/.test(part) || part === "..")) return null;
  const root = resolve(refsDir(), `3d-${name}`);
  const path = resolve(root, ...parts);
  if (!path.startsWith(root + sep) || !existsSync(join(root, "grid.json")) || !existsSync(path)) return null;
  try {
    const realRoot = realpathSync(root), realPath = realpathSync(path);
    return realPath.startsWith(realRoot + sep) ? realPath : null;
  } catch { return null; }
}

/** Chooses the measured grid view nearest a real scan frame and aligns it by eye points. */
/** Cambia quando cambia il modo di allineare: invalida la cache su disco. 2 = sui due occhi, 3 = vista composta sul fondo del visore,
 *  4 = anche la linea della mascella della vista, 5 = posata su occhi + contorno basso (faceSimilarity). */
const GRID_ALIGN_VERSION = 5;
/** Colore di fondo del visore (Tailwind neutral-900). */
const VIEWER_BG = "23,23,23";

type GridRow = { key: string; path: string; yaw: number; pitch: number; gridYaw: number; gridPitch: number; score: number; measured: boolean };

/** La vista della griglia con la posa misurata piu' vicina a `target`. */
function nearestGridView(model: string, grid: ImageGridManifest, photoPose: View): GridRow | null {
  const keys = grid.views.match(/\{yaw\}|\{pitch\}/g);
  if (!keys || !grid.yaw || !grid.pitch) return null;
  const rows: { key: string; path: string; yaw: number; pitch: number; gridYaw: number; gridPitch: number; score: number; measured: boolean }[] = [];
  const wrapDistance = (a: number, b: number) => Math.abs((((a - b) % 360) + 540) % 360 - 180);
  for (let yaw = grid.yaw.min; yaw <= grid.yaw.max; yaw += grid.yaw.step) for (let pitch = grid.pitch.min; pitch <= grid.pitch.max; pitch += grid.pitch.step) {
    const key = `y${yaw}_p${pitch}.webp`;
    const raw = grid.measured?.[key];
    const pose = raw ? { yaw: raw[0], pitch: raw[1] } : { yaw, pitch };
    const path = imageGridAssetPath(model, grid.views.replace("{yaw}", String(yaw)).replace("{pitch}", String(pitch)));
    if (!path) continue;
    rows.push({ key, path, yaw: pose.yaw, pitch: pose.pitch, gridYaw: yaw, gridPitch: pitch, score: Math.hypot(wrapDistance(pose.yaw, photoPose.yaw), pose.pitch - photoPose.pitch), measured: !!raw });
  }
  return rows.sort((a, b) => a.score - b.score)[0] ?? null;
}

type GridAligned = { url: string; key: string; viewPose: View; gridView: View; viewWasMeasured: boolean; transform: Similarity; image: { w: number; h: number }; photo: { w: number; h: number }; jaw: Pt[] | null };

/** La vista scelta posata sulla foto su occhi e contorno basso del viso (faceSimilarity), in cache su disco. */
function alignGridView(model: string, grid: ImageGridManifest, selected: GridRow, photoPath: string, cachePath: string, detect: typeof detectFaces): GridAligned | { error: string } {
  const modelPath = selected.path, framePath = photoPath;
  const mtimes = [statSync(modelPath).mtimeMs, statSync(framePath).mtimeMs];
  if (existsSync(cachePath)) {
    const cached = JSON.parse(readFileSync(cachePath, "utf8"));
    if (cached.v === GRID_ALIGN_VERSION && cached.mtimes?.[0] === mtimes[0] && cached.mtimes?.[1] === mtimes[1]) return cached.result;
  }
  // la vista si compone sul fondo del visore (neutral-900), come la vede chi guarda: sul bianco i punti dell'occhio
  // lontano si spostavano e a 45 gradi la testa usciva piu' grande del 9%. La foto non ha alpha: il fondo non conta.
  const found = detect([modelPath, framePath], VIEWER_BG);
  const modelFace = found[modelPath], photoFace = found[framePath];
  if (!modelFace || !photoFace) return { error: "viso non trovato" };
  const transform = faceSimilarity(modelFace, photoFace);
  const result = {
    url: imageGridUrl(model, grid.views.replace("{yaw}", String(selected.gridYaw)).replace("{pitch}", String(selected.gridPitch))),
    key: selected.key, viewPose: { yaw: selected.yaw, pitch: selected.pitch }, gridView: { yaw: selected.gridYaw, pitch: selected.gridPitch }, viewWasMeasured: selected.measured,
    transform, image: { w: modelFace.w, h: modelFace.h }, photo: { w: photoFace.w, h: photoFace.h },
    // in pixel della vista: sotto la mascella l'overlay sulla foto si spegne (collo e spalle di PanoHead sono inventati)
    jaw: modelFace.jaw ?? null,
  };
  mkdirSync(join(cachePath, ".."), { recursive: true });
  writeFileSync(cachePath, JSON.stringify({ v: GRID_ALIGN_VERSION, mtimes, result }));
  return result;
}

export function imageGridForFrame(model: string, scan: string, frame: string, detect: typeof detectFaces = detectFaces) {
  if (!/^[\w-]+$/.test(model) || model.includes("..")) return { error: "modello non valido" };
  const framePath = scanFramePath(scan, frame);
  const folder = resolve(refsDir(), `3d-${model}`);
  const manifestPath = join(folder, "grid.json");
  const posesPath = join(folder, "poses.json");
  if (!framePath || !existsSync(manifestPath)) return { error: "griglia o fotogramma non trovato" };
  const grid = JSON.parse(readFileSync(manifestPath, "utf8")) as ImageGridManifest;
  const measuredPhoto = existsSync(posesPath) ? JSON.parse(readFileSync(posesPath, "utf8")).frames?.[frame] as Pt | null : null;
  const photoPose = measuredPhoto ? { yaw: measuredPhoto[0], pitch: measuredPhoto[1] } : nominalPose(frame);
  const selected = nearestGridView(model, grid, photoPose);
  if (!selected) return { error: "nessuna vista disponibile" };
  const r = alignGridView(model, grid, selected, framePath, join(dirs().DATA_DIR, "model3d", "_grid", model, `${scan}-${frame}-${selected.key}.json`), detect);
  return "error" in r ? r : { ...r, photoPose, measuredPhoto: measuredPhoto ?? null };
}

/** Le griglie nei refs, la piu' recente per prima. */
function gridNames(): string[] {
  const dir = refsDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => /^3d-[\w-]+$/.test(n) && existsSync(join(dir, n, "grid.json")))
    .map((n) => [n.slice(3), statSync(join(dir, n, "grid.json")).mtimeMs] as const)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([n]) => n);
}
function isGrid(name: string): boolean {
  return /^[\w-]+$/.test(name) && existsSync(join(refsDir(), `3d-${name}`, "grid.json"));
}

/** Da dove la camera della foto guarda i punti del viso del modello: la formula del visore (viewAngles.ts),
 *  camera = -Rᵀt rispetto al loro centro, yaw = atan2(dx, -dz), pitch = atan2(-dy, |dxz|). */
export function opticsAngles(o: Pick<Optics, "R" | "t">, center: number[]): View {
  const { R, t } = o;
  const d = [0, 1, 2].map((j) => -(R[j]! * t[0]! + R[3 + j]! * t[1]! + R[6 + j]! * t[2]!) - (center[j] ?? 0));
  const DEG = 180 / Math.PI;
  return { yaw: Math.atan2(d[0]!, -d[2]!) * DEG, pitch: Math.atan2(-d[1]!, Math.hypot(d[0]!, d[2]!)) * DEG };
}

/** Retta ai minimi quadrati y = k·x + c, con lo scarto massimo. */
export function fitLine(pairs: [number, number][]): { k: number; c: number; maxRes: number } | null {
  if (pairs.length < 3) return null;
  const n = pairs.length, mx = pairs.reduce((s, p) => s + p[0], 0) / n, my = pairs.reduce((s, p) => s + p[1], 0) / n;
  const sxx = pairs.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
  if (sxx < 1e-6) return null;
  const k = pairs.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / sxx, c = my - k * mx;
  return { k, c, maxRes: Math.max(...pairs.map((p) => Math.abs(p[1] - (k * p[0] + c)))) };
}

type PoseFit = { landmarks: string; center: number[]; yaw: NonNullable<ReturnType<typeof fitLine>>; pitch: NonNullable<ReturnType<typeof fitLine>>; n: number };
const poseFits = new Map<string, { key: string; fit: PoseFit | null }>();
/**
 * Dalla posa di face_pose.py (camera rispetto ai punti di uno splat) alla posa della griglia (misurata da PanoHead):
 * hanno segno opposto e scostamenti diversi (sulla scansione del 08/12: yaw_griglia = -1,02·yaw - 4,8,
 * pitch_griglia = -0,82·pitch + 9,1). La retta si ricava dalle foto della scansione, che hanno tutte e due le pose.
 */
export function gridPoseFit(model: string, pose: typeof estimatePose = estimatePose): PoseFit | null {
  const folder = join(refsDir(), `3d-${model}`);
  const posesFile = join(folder, "poses.json");
  if (!existsSync(posesFile)) return null;
  const grid = JSON.parse(readFileSync(join(folder, "grid.json"), "utf8")) as ImageGridManifest;
  const lmModel = grid.pose_landmarks ?? listModels().find((m) => m.kind === "splat" && m.poseable)?.name;
  if (!lmModel || !/^[\w-]+$/.test(lmModel)) return null;
  const lmFile = join(refsDir(), `3d-${lmModel}-landmarks.json`);
  if (!existsSync(lmFile)) return null;
  const frames = (JSON.parse(readFileSync(posesFile, "utf8")).frames ?? {}) as Record<string, Pt | null>;
  const scan = listScans()
    .map((s) => ({ s, n: s.frames.filter((f) => frames[f.file]).length }))
    .sort((a, b) => b.n - a.n)[0];
  if (!scan || scan.n < 3) return null;
  const key = `${refsDir()}|${statSync(posesFile).mtimeMs}|${statSync(lmFile).mtimeMs}|${scan.s.name}`;
  const hit = poseFits.get(model);
  if (hit && hit.key === key) return hit.fit;
  const center = JSON.parse(readFileSync(lmFile, "utf8")).center as number[];
  const yp: [number, number][] = [], pp: [number, number][] = [];
  for (const f of scan.s.frames) {
    const m = frames[f.file];
    const o = m ? frameOptics(lmModel, scan.s.name, f.file, pose).optics : null;
    if (!m || !o?.ok || !o.R) continue;
    const a = opticsAngles(o, center);
    yp.push([a.yaw, m[0]]);
    pp.push([a.pitch, m[1]]);
  }
  const y = fitLine(yp), p = fitLine(pp);
  const fit = y && p ? { landmarks: lmModel, center, yaw: y, pitch: p, n: yp.length } : null;
  poseFits.set(model, { key, fit });
  return fit;
}

/** Il giro di immagini sopra una versione: posa della foto, vista piu' vicina dentro i limiti, allineata sugli occhi. */
function gridModel3dFor(
  photoId: string,
  version: number,
  model: string,
  opts: { align: boolean; detect?: typeof detectFaces; pose?: typeof estimatePose; offset?: View },
): Model3d {
  const grid = JSON.parse(readFileSync(join(refsDir(), `3d-${model}`, "grid.json"), "utf8")) as ImageGridManifest;
  const base = { available: true as const, kind: "image-grid" as const, file: `3d-${model}`, url: imageGridUrl(model, grid.frontal) };
  if (!opts.align) return base;
  const row = db()
    .query<{ image_path: string }, [string, number]>("SELECT image_path FROM versions WHERE photo_id = ? AND version_number = ?")
    .get(photoId, version);
  if (!row || !existsSync(row.image_path)) return { ...base, error: "versione senza file" };
  const fit = gridPoseFit(model, opts.pose ?? estimatePose);
  if (!fit) return { ...base, error: "posa della foto non stimabile: mancano le pose della scansione" };
  const lmFile = join(refsDir(), `3d-${fit.landmarks}-landmarks.json`);
  const cacheDir = join(dirs().DATA_DIR, "model3d", photoId);
  const posePath = join(cacheDir, `v${version}-pose-${fit.landmarks}.json`);
  const vm = statSync(row.image_path).mtimeMs, lm = statSync(lmFile).mtimeMs;
  let optics: Optics | null | undefined;
  if (existsSync(posePath)) {
    const c = JSON.parse(readFileSync(posePath, "utf8"));
    if (c.vm === vm && c.lm === lm) optics = c.optics;
  }
  if (optics === undefined) {
    try {
      optics = (opts.pose ?? estimatePose)(row.image_path, lmFile);
    } catch {
      optics = null;
    }
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(posePath, JSON.stringify({ vm, lm, optics }));
  }
  if (!optics?.ok || !optics.R) return { ...base, error: "posa della foto non stimata" };
  const raw = opticsAngles(optics, fit.center);
  const photoPose = { yaw: fit.yaw.k * raw.yaw + fit.yaw.c, pitch: fit.pitch.k * raw.pitch + fit.pitch.c };
  const limits = readGridLimits(grid);
  const clampTo = (v: number, r?: [number, number]) => (r ? Math.min(r[1], Math.max(r[0], v)) : v);
  const target = {
    yaw: clampTo(photoPose.yaw + (opts.offset?.yaw ?? 0), limits?.yaw),
    pitch: clampTo(photoPose.pitch + (opts.offset?.pitch ?? 0), limits?.pitch),
  };
  const selected = nearestGridView(model, grid, target);
  if (!selected) return { ...base, error: "nessuna vista disponibile" };
  const align = (s: GridRow) => alignGridView(model, grid, s, row.image_path, join(cacheDir, `v${version}-grid-${model}-${s.key}.json`), opts.detect ?? detectFaces);
  const r = align(selected);
  if ("error" in r) return { ...base, error: r.error };
  // Ruotando, la vista nuova si posa con la similitudine della vista della foto: tutte le viste hanno la stessa camera e la
  // testa nello stesso punto. Con gli occhi della vista girata la testa usciva 1/cos piu' grande (+20% a 34 gradi).
  let transform = r.transform;
  const home = nearestGridView(model, grid, { yaw: clampTo(photoPose.yaw, limits?.yaw), pitch: clampTo(photoPose.pitch, limits?.pitch) });
  if (home && home.key !== selected.key) {
    const h = align(home);
    if (!("error" in h)) transform = h.transform;
  }
  return {
    ...base, url: r.url, transform, version: r.photo, model: r.image, optics: null,
    grid: { model, photoPose, target, viewPose: r.viewPose, gridView: r.gridView, limits, jaw: r.jaw ?? null, atPhoto: !home || home.key === selected.key },
  };
}

/** Posa dichiarata dal nome del fotogramma ("09-girato-sx-45-su-12"): yaw positivo = testa
 *  girata verso la propria sinistra, pitch positivo = sguardo in su (convenzione di scan.json). */
export function nominalPose(file: string): { yaw: number; pitch: number } {
  const yaw = /girato-(sx|dx)-(\d+)/.exec(file);
  const pitch = /(su|giu)-(\d+)/.exec(file);
  return {
    yaw: yaw ? (yaw[1] === "sx" ? 1 : -1) * Number(yaw[2]) : 0,
    pitch: pitch ? (pitch[1] === "su" ? 1 : -1) * Number(pitch[2]) : 0,
  };
}

/** Le scansioni `refs/scan-*` con i loro fotogrammi, la piu' recente per prima. */
export function listScans(): ScanEntry[] {
  const dir = refsDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.startsWith("scan-") && existsSync(join(dir, n, "frames")))
    .sort((a, b) => b.localeCompare(a))
    .map((name) => ({
      name,
      frames: readdirSync(join(dir, name, "frames"))
        .filter((f) => /\.(jpe?g|png)$/i.test(f))
        .sort()
        .map((file) => ({ file, url: `/api/model3d/frame/${encodeURIComponent(name)}/${encodeURIComponent(file)}`, ...nominalPose(file) })),
    }))
    .filter((s) => s.frames.length > 0);
}

const SAFE = /^[\w.-]+$/;

/** Il file di un fotogramma di scansione, o null se il nome non e' sicuro o non esiste. */
export function scanFramePath(scan: string, frame: string): string | null {
  if (!SAFE.test(scan) || !SAFE.test(frame) || scan.includes("..") || frame.includes("..")) return null;
  const p = join(refsDir(), scan, "frames", frame);
  return existsSync(p) ? p : null;
}

/**
 * Posa e focale di un fotogramma vero contro un modello: la camera in cui il visore deve
 * mettersi per vedere il modello come lo vede la foto. MediaPipe + PnP costano qualche
 * secondo, quindi in cache (data/model3d/_frames/<modello>/<scan>/<foto>.json) finche'
 * non cambiano ne' il fotogramma ne' i punti del modello.
 */
export function frameOptics(model: string, scan: string, frame: string, pose: typeof estimatePose = estimatePose): { optics: Optics | null; error?: string } {
  if (!SAFE.test(model)) return { optics: null, error: "modello non valido" };
  const img = scanFramePath(scan, frame);
  if (!img) return { optics: null, error: "fotogramma non trovato" };
  const lm = join(refsDir(), `3d-${model}-landmarks.json`);
  if (!existsSync(lm)) return { optics: null, error: "il modello non ha i punti del viso" };
  const key = { img_mtime: statSync(img).mtimeMs, lm_mtime: statSync(lm).mtimeMs };
  const cacheDir = join(dirs().DATA_DIR, "model3d", "_frames", model, scan);
  const cachePath = join(cacheDir, `${frame}.json`);
  if (existsSync(cachePath)) {
    const c = JSON.parse(readFileSync(cachePath, "utf8"));
    if (c.img_mtime === key.img_mtime && c.lm_mtime === key.lm_mtime) return { optics: c.optics };
  }
  const optics = pose(img, lm);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(cachePath, JSON.stringify({ ...key, optics }));
  return optics ? { optics } : { optics: null, error: "viso non trovato nella foto" };
}
