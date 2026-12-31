import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The timeline's filmstrip of a source: every frame (or every `step`-th on a long clip) as a
 * small tile of ONE JPEG sprite, made by a single ffmpeg pass and cached on disk.
 *
 * Why not a frame per request: the clips Darkroom edits come from video models with a
 * keyframe every ~14 s, so seeking to any second decodes from the keyframe before it
 * (0.4-2.7 s per seek measured in the browser on the dragon clip). One sequential decode of
 * the whole clip costs about as much as two seeks, and after it every thumbnail at every
 * zoom is a crop of the same already-loaded image.
 */

/** Tile height in px: twice the strip's ~56 css px, sharp on a retina screen. */
export const TILE_H = 112;
/** Sprite width cap, and a pixel budget that keeps the decoded image near 64 MB. */
const MAX_W = 4096;
const MAX_PIXELS = 16_000_000;
const MAX_TILES = 1500;
/** Bump when the sprite's layout changes, so old cache entries are not read. */
const VERSION = 1;

export type FilmstripLayout = { step: number; count: number; cols: number; rows: number };
export type Filmstrip = FilmstripLayout & {
  /** Source frames per second (tile i shows source frame i * step). */
  fps: number;
  tileW: number;
  tileH: number;
  key: string;
};

/** How `frames` frames of a `w`x`h` video are laid out on the sprite. Pure. */
export function filmstripLayout(frames: number, w: number, h: number): FilmstripLayout {
  const tileW = Math.max(2, Math.round((TILE_H * w) / Math.max(1, h)));
  const cap = Math.max(1, Math.min(MAX_TILES, Math.floor(MAX_PIXELS / (tileW * TILE_H))));
  const n = Math.max(1, Math.round(frames));
  const step = Math.ceil(n / cap);
  const count = Math.ceil(n / step);
  const cols = Math.max(1, Math.min(count, Math.floor(MAX_W / tileW)));
  return { step, count, cols, rows: Math.ceil(count / cols) };
}

type Probe = { frames: number; fps: number; width: number; height: number };

async function run(cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd[0]} uscito con ${code}: ${err.slice(0, 300)}`);
  return out;
}

async function probe(path: string): Promise<Probe> {
  const j = JSON.parse(await run([
    "ffprobe", "-v", "error", "-select_streams", "v:0", "-print_format", "json",
    "-show_entries", "stream=width,height,avg_frame_rate,nb_frames,duration:format=duration", path,
  ])) as { streams?: { width?: number; height?: number; avg_frame_rate?: string; nb_frames?: string; duration?: string }[]; format?: { duration?: string } };
  const s = j.streams?.[0];
  if (!s?.width || !s.height) throw new Error("nessuna traccia video");
  const [n = 0, d = 1] = (s.avg_frame_rate ?? "0/1").split("/").map(Number);
  const fps = d ? n / d : 0;
  // nb_frames is exact in mp4/mov; without it, the stream's own duration (never the
  // container's, which an audio track can make longer: a tile past the end would be black).
  let frames = Number(s.nb_frames ?? 0);
  if (!frames) frames = Math.floor(Number(s.duration ?? j.format?.duration ?? 0) * fps);
  if (!frames || !fps) throw new Error("durata o fps illeggibili");
  return { frames, fps, width: s.width, height: s.height };
}

/** At most two ffmpeg passes at once on the whole server: a project with ten sources
 *  opened cold must not start ten full decodes together. */
const MAX_JOBS = 2;
let running = 0;
const waiting: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_JOBS) await new Promise<void>((r) => waiting.push(r));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

const inflight = new Map<string, Promise<Filmstrip>>();

export function filmstripKey(path: string): string {
  const st = statSync(path);
  return createHash("sha1").update(`${VERSION}:${path}:${st.size}:${st.mtimeMs}`).digest("hex").slice(0, 16);
}

export const filmstripImage = (cacheDir: string, key: string): string => join(cacheDir, `${key}.jpg`);

/** The sprite of `path`, from the cache or made now (one pass, deduplicated across callers). */
export function filmstrip(path: string, cacheDir: string): Promise<Filmstrip> {
  const key = filmstripKey(path);
  const meta = join(cacheDir, `${key}.json`);
  if (existsSync(meta) && existsSync(filmstripImage(cacheDir, key))) {
    return Promise.resolve(JSON.parse(readFileSync(meta, "utf8")) as Filmstrip);
  }
  let job = inflight.get(key);
  if (!job) {
    job = slot(() => build(path, cacheDir, key)).finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  return job;
}

async function build(path: string, cacheDir: string, key: string): Promise<Filmstrip> {
  const p = await probe(path);
  const layout = filmstripLayout(p.frames, p.width, p.height);
  mkdirSync(cacheDir, { recursive: true });
  const out = filmstripImage(cacheDir, key);
  const tmp = `${out}.${process.pid}.tmp.jpg`;
  const pick = layout.step > 1 ? `select='not(mod(n\\,${layout.step}))',` : "";
  await run([
    "ffmpeg", "-v", "error", "-nostdin", "-i", path, "-an", "-sn", "-dn",
    "-vf", `${pick}scale=-2:${TILE_H},tile=${layout.cols}x${layout.rows}`,
    "-frames:v", "1", "-q:v", "5", "-y", tmp,
  ]);
  // The tile width is read off the sprite, not computed: a rotated phone video swaps its
  // width and height, and ffmpeg's -2 rounds to an even number.
  const dims = JSON.parse(await run([
    "ffprobe", "-v", "error", "-print_format", "json", "-show_entries", "stream=width,height", tmp,
  ])) as { streams: { width: number; height: number }[] };
  const sprite = dims.streams[0]!;
  const strip: Filmstrip = {
    ...layout, fps: p.fps, key,
    tileW: Math.floor(sprite.width / layout.cols),
    tileH: Math.floor(sprite.height / layout.rows),
  };
  renameSync(tmp, out);
  writeFileSync(join(cacheDir, `${key}.json`), JSON.stringify(strip));
  return strip;
}
