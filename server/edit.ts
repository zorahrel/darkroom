import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  EditError, audioVoices, coverSize, flashEvents, frameAtSource, itemFrames, itemHits, mainMusicClip, musicTrack, planFrames,
  songToTimeline, sourceAtFrame, sourceKey, timelineToSong, validatePlan, videoSegments, emptyPlan,
  type EditItem, type EditPlan, type SourceInfo, type SourceRef,
} from "../shared/editPlan.ts";
import { getClip, importClip, listAllClips, type ClipRow } from "./clips.ts";
import { songAnalysis, timelineGrid } from "./editBeats.ts";
import { currentProjectId, dirs, withProject } from "./project.ts";

/**
 * The montage editor on the server: the plan file, its sources, the beat analysis and the
 * ffmpeg render. The plan lives in `<project root>/edit.json`; its shape and every edit
 * operation are in `shared/editPlan.ts`, shared with the client.
 */

export const editPath = (): string => join(dirs().ROOT, "edit.json");

// ---- Sources ---------------------------------------------------------------

/** ffprobe of a source; the same shape the client reads as `SourceInfo`. */
export type MediaInfo = SourceInfo;

const probeCache = new Map<string, { key: string; info: MediaInfo }>();

/** ffprobe, cached by size + mtime (sources do not change under a project). */
export function probeMedia(path: string): MediaInfo {
  const st = statSync(path);
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = probeCache.get(path);
  if (hit?.key === key) return hit.info;
  const r = Bun.spawnSync(["ffprobe", "-v", "error", "-print_format", "json", "-show_streams", "-show_format", path]);
  if (r.exitCode !== 0) throw new Error(`ffprobe non legge ${path}: ${r.stderr.toString().slice(0, 200)}`);
  const j = JSON.parse(r.stdout.toString()) as {
    streams?: { codec_type: string; width?: number; height?: number; avg_frame_rate?: string; duration?: string }[];
    format?: { duration?: string };
  };
  const v = j.streams?.find((s) => s.codec_type === "video" && (s.width ?? 0) > 0);
  const [n, d] = (v?.avg_frame_rate ?? "0/1").split("/").map(Number);
  const info: MediaInfo = {
    path,
    duration: Number(j.format?.duration ?? v?.duration ?? 0) || 0,
    width: v?.width ?? null,
    height: v?.height ?? null,
    fps: d ? (n ?? 0) / d : null,
    hasVideo: !!v,
    hasAudio: !!j.streams?.some((s) => s.codec_type === "audio"),
  };
  probeCache.set(path, { key, info });
  return info;
}

/** Absolute path of a source: a clip of the project, or a file inside the project root. */
export function resolveSource(ref: SourceRef): string | null {
  if (typeof ref === "number") return getClip(ref)?.file ?? null;
  const root = dirs().ROOT;
  const abs = resolve(root, ref);
  const rel = relative(root, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return existsSync(abs) ? abs : null;
}

export { sourceKey };

/** Every source a plan names, resolved and probed. A missing one has `info: null`. */
export function planSources(plan: EditPlan): Record<string, MediaInfo | null> {
  const out: Record<string, MediaInfo | null> = {};
  const refs: SourceRef[] = plan.tracks.flatMap((t) => t.items.map((i) => i.source));
  for (const ref of refs) {
    const k = sourceKey(ref);
    if (k in out) continue;
    const p = resolveSource(ref);
    try {
      out[k] = p ? probeMedia(p) : null;
    } catch {
      out[k] = null;
    }
  }
  return out;
}

function durationLookup(): (ref: SourceRef) => number | undefined {
  return (ref) => {
    const p = resolveSource(ref);
    if (!p) return undefined;
    try {
      return probeMedia(p).duration;
    } catch {
      return undefined;
    }
  };
}

// ---- Plan file -------------------------------------------------------------

export function loadPlan(): EditPlan | null {
  const p = editPath();
  if (!existsSync(p)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new EditError(`edit.json non e' JSON valido: ${e instanceof Error ? e.message : String(e)}`);
  }
  // An old `music` becomes a clip of the music track that stops where the song does.
  const r = validatePlan(raw, { songDuration: durationLookup() });
  if (!r.ok) throw new EditError(`edit.json non valido: ${r.errors.join("; ")}`);
  return r.plan;
}

/**
 * Validate against the real sources, bump the revision, write atomically (temp file +
 * rename): a crash mid-write leaves the previous plan, never half a file.
 */
export function savePlan(input: unknown): EditPlan {
  const r = validatePlan(input, { sourceDuration: durationLookup() });
  if (!r.ok) throw new EditError(r.errors.join("; "));
  let prevRev = 0;
  try {
    prevRev = loadPlan()?.revision ?? 0;
  } catch {
    // An unreadable previous file does not block saving a valid one.
  }
  const plan: EditPlan = { ...r.plan, revision: Math.max(prevRev, r.plan.revision ?? 0) + 1 };
  const dest = editPath();
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(plan, null, 2) + "\n");
  renameSync(tmp, dest);
  return plan;
}

// ---- Library ---------------------------------------------------------------

const AUDIO_EXT = new Set([".wav", ".mp3", ".m4a", ".aac", ".flac", ".aiff", ".aif", ".ogg"]);

export type Library = {
  clips: (Pick<ClipRow, "id" | "photo_id" | "model" | "width" | "height" | "duration" | "fps" | "has_audio" | "note" | "created_at"> & { url: string })[];
  audio: { source: string; duration: number | null }[];
};

/** What can be dragged onto the timeline: the project's clips and the songs in `audio/`. */
export function library(): Library {
  const clips = listAllClips().map((c) => ({
    id: c.id, photo_id: c.photo_id, model: c.model, width: c.width, height: c.height,
    duration: c.duration, fps: c.fps, has_audio: c.has_audio, note: c.note, created_at: c.created_at,
    url: `/api/clips/${c.id}/file`,
  }));
  const audio: Library["audio"] = [];
  const dir = join(dirs().ROOT, "audio");
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).sort()) {
      if (!AUDIO_EXT.has(extname(f).toLowerCase())) continue;
      let d: number | null = null;
      try {
        d = probeMedia(join(dir, f)).duration;
      } catch {
        d = null;
      }
      audio.push({ source: `audio/${f}`, duration: d });
    }
  }
  return { clips, audio };
}

// ---- Beats -----------------------------------------------------------------

/**
 * Tempo, grid and drops of the music, measured on the main music clip (`mainMusicClip`):
 * the grid is put on the timeline where that clip plays the song, and every drop is put
 * where each music clip of the same song plays it (a drop the cuts left out is not there).
 */
export async function musicBeats(plan: EditPlan) {
  const main = mainMusicClip(plan);
  if (!main) throw new EditError("il piano non ha una musica");
  const path = resolveSource(main.source);
  if (!path) throw new EditError(`la musica ${JSON.stringify(main.source)} non si trova nel progetto`);
  const fps = plan.fps;
  const dur = planFrames(plan) / fps;
  const a = await songAnalysis(path, { from: main.in, to: Math.max(main.out, main.in + 1) });
  // Song second that would play at timeline 0, were the main clip continued backwards.
  const grid = timelineGrid(a, timelineToSong(main, 0, fps));
  const period = 60 / a.bpm;
  const beats: number[] = [];
  for (let t = grid.firstBeat; t <= dur + 1e-9; t += period) beats.push(Math.round(t * 1000) / 1000);
  const clips = (musicTrack(plan)?.items ?? []).filter((it) => sourceKey(it.source) === sourceKey(main.source));
  const drops = a.drops.flatMap((d) => clips
    .filter((it) => d.t >= it.in && d.t < it.out)
    .map((it) => ({ t: Math.round(songToTimeline(it, d.t, fps) * 1000) / 1000, rise: d.rise })));
  return {
    bpm: a.bpm,
    /** Grid on the timeline, the shape of `plan.beats`. */
    grid,
    beats,
    song: { duration: a.duration, firstBeat: a.firstBeat, drops: a.drops },
    /** Drops that play inside the edit, in timeline seconds. */
    drops: drops.filter((d) => d.t >= 0 && d.t <= dur).sort((x, y) => x.t - y.t),
  };
}

// ---- Render ----------------------------------------------------------------

export type ResolvedSource = { path: string; width: number | null; height: number | null; duration: number; fps?: number | null };
export type Resolved = (ref: SourceRef) => ResolvedSource;

const num = (x: number): string => String(Math.round(x * 1e6) / 1e6);

/** Timestamp ticks per output frame on the remapped source (1/24000 s at 24 fps). */
const TICKS = 1000;
/** Source frames cloned before the first one, so the interpolator has one at or before 0. */
const PRE = 2;

/** `if(lt(N,mid),left,right)` tree over a table: log2(n) comparisons per frame. */
function lookupExpr(vals: number[], lo: number, hi: number, tail: string): string {
  if (lo === hi) return hi === vals.length - 1 ? tail : String(vals[lo]);
  const mid = (lo + hi + 1) >> 1;
  return `if(lt(N,${mid}),${lookupExpr(vals, lo, mid - 1, tail)},${lookupExpr(vals, mid, hi, tail)})`;
}

/**
 * Time remapping for every speed (constant, slow, fast or a curve); a constant piece that
 * steps a whole number of source frames per output frame takes `pickInput` instead.
 *
 * Each source frame gets, as its timestamp, the timeline instant at which the piece shows
 * it (the inverse of `sourceAtFrame`, the same map the preview reads), written frame by
 * frame in a lookup on N. minterpolate then draws the output frames on the plan's own grid
 * (k / fps), each one motion-interpolated at exactly its place between the two source
 * frames around it, and an untouched copy when it falls on one. No rate is ever rounded,
 * so nothing repeats: the old chain (minterpolate at fps/speed, then setpts in that
 * stream's 1/30.88 s time base, then fps) rounded every scaled timestamp to the coarse
 * tick and the fps filter duplicated one frame in three or four.
 *
 * Read window: from two source frames before the first one needed (the interpolator only
 * draws between frames it holds: without them the first output repeats the second frame)
 * to three past the last; PRE clones of the first frame cover a piece that starts at the
 * source's 0, clones of the last cover a source that ends early (the render then holds it).
 */
export function remapInput(item: EditItem, len: number, fps: number, src: ResolvedSource): { ss: number; t: number; filters: string[] } {
  const r = src.fps && src.fps > 0 ? src.fps : fps;
  const whole = wholeStep(item, fps, r);
  if (whole) return pickInput(item, len, fps, r, whole, src.duration);
  const pFirst = sourceAtFrame(item, 0, fps) * r;
  const pLast = sourceAtFrame(item, len - 1, fps) * r;
  const count = Math.max(1, Math.floor(src.duration * r + 1e-6));
  const first = Math.min(count - 1, Math.max(0, Math.floor(pFirst + 1e-6) - 2));
  const last = Math.ceil(pLast - 1e-6) + 3;
  const realLast = Math.max(first, Math.min(last, count - 1));
  // Seek half a frame before `first`: the accurate seek keeps exactly that frame first.
  const ss = first > 0 ? (first - 0.5) / r : 0;
  const t = (realLast + 0.5) / r - ss;
  const stop = last - realLast + 2;
  const total = PRE + (realLast - first + 1) + stop;
  const ticks: number[] = [];
  for (let j = 0; j < total; j++) ticks.push(Math.round(frameAtSource(item, (first - PRE + j) / r, fps) * TICKS));
  // Past the table (should not happen) keep the last step, so timestamps keep rising.
  const step = Math.max(1, ticks[total - 1]! - ticks[total - 2]!);
  const tail = `(${ticks[total - 1]}+(N-${total - 1})*${step})`;
  return {
    ss,
    t,
    filters: [
      `tpad=start=${PRE}:start_mode=clone:stop=${stop}:stop_mode=clone`,
      `settb=1/${fps * TICKS}`,
      `setpts='${lookupExpr(ticks, 0, total - 1, tail)}'`,
      `minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1:scd=none`,
      // Frames before the piece's first instant were only there to interpolate from.
      "trim=start=0",
      "setpts=PTS-STARTPTS",
      `tpad=stop_mode=clone:stop=${len}`,
      `trim=end_frame=${len}`,
    ],
  };
}

/**
 * Source frames per output frame of a constant piece when that is a whole number (1x or 2x
 * of a source at the plan's rate), else 0. Such a piece needs no interpolation: output
 * frame k is source frame j0 + M * k, the nearest one, exactly what the preview shows.
 * Interpolating it anyway (measured on the drago, attack at 1x with in = 9.42 s, 0.08 of a
 * frame off the grid) redrew every frame at 8% between two source frames: 3.7% of the
 * pixels away from the preview on a fast frame, and a motion search on every frame for
 * nothing (a third of the drago's render time).
 */
function wholeStep(item: EditItem, fps: number, r: number): number {
  if (item.speedCurve) return 0;
  const m = ((item.out - item.in) / itemFrames(item, fps)) * r;
  const M = Math.round(m);
  return M >= 1 && Math.abs(m - M) < 1e-6 ? M : 0;
}

/** Read for a whole-step piece: every M-th source frame from the nearest to `in`, re-timed on the grid. */
function pickInput(item: EditItem, len: number, fps: number, r: number, M: number, duration: number): { ss: number; t: number; filters: string[] } {
  // Same rounding as `sourceFrameIndex`, the preview's pick.
  const j0 = Math.max(0, Math.round(sourceAtFrame(item, 0, fps) * r - 1e-6));
  const count = Math.max(1, Math.floor(duration * r + 1e-6));
  const realLast = Math.max(j0, Math.min(j0 + M * (len - 1), count - 1));
  const ss = j0 > 0 ? (j0 - 0.5) / r : 0;
  return {
    ss,
    t: (realLast + 0.5) / r - ss,
    filters: [
      ...(M > 1 ? [`select='not(mod(n,${M}))'`] : []),
      // The plan's time base, as every other segment has: xfade refuses to join two pieces
      // whose time bases differ (the source's is 1/12288).
      `settb=1/${fps}`,
      "setpts=N",
      // A source that ends early holds its last frame.
      `tpad=stop_mode=clone:stop=${len}`,
      `trim=end_frame=${len}`,
    ],
  };
}

/** atempo takes 0.5..2 per stage in old builds: chain stages to reach 0.1..4. */
function atempoChain(speed: number): string {
  const parts: string[] = [];
  let s = speed;
  while (s < 0.5) {
    parts.push("atempo=0.5");
    s /= 0.5;
  }
  while (s > 2) {
    parts.push("atempo=2");
    s /= 2;
  }
  if (Math.abs(s - 1) > 1e-9) parts.push(`atempo=${num(s)}`);
  return parts.join(",");
}

/**
 * The ffmpeg command for a plan. Pure: sources come in already resolved, so a test can read
 * the graph without any file. One input per piece (accurate input seek, as the prototype),
 * each piece cut to its exact frame count, then joined with concat (or xfade where a piece
 * asks for a dissolve), music trimmed at its offset with fades, mixed with audio pieces.
 */
export function buildRenderArgs(plan: EditPlan, resolved: Resolved, outPath: string): { args: string[]; frames: number } {
  const { fps, width: W, height: H } = plan;
  const videoTracks = plan.tracks.filter((t) => t.kind === "video" && t.items.length);
  if (videoTracks.length > 1) throw new EditError("il render compone una sola traccia video: sposta i pezzi su una traccia");
  const total = planFrames(plan);
  if (total < 1) throw new EditError("il piano e' vuoto: niente da renderizzare");

  const inputs: string[] = [];
  const graph: string[] = [];
  let nIn = 0;
  const addInput = (path: string, ss: number, t: number): number => {
    inputs.push("-ss", num(ss), "-t", num(t), "-i", path);
    return nIn++;
  };

  // Video: pieces and the black gaps between them, in timeline order. The same segment
  // list (and cover size, zoom, flash and fade curves) drives the browser preview through
  // `frameState` in shared/editPlan.ts: change one, change both.
  const segs = videoSegments(plan);

  const labels: string[] = [];
  segs.forEach((sg, i) => {
    const out = `v${i}`;
    const len = sg.frames + sg.tail;
    if (sg.kind === "gap") {
      graph.push(`color=c=black:s=${W}x${H}:r=${fps}:d=${num((len + 1) / fps)},trim=end_frame=${len},setpts=PTS-STARTPTS,setsar=1,format=yuv420p[${out}]`);
      labels.push(out);
      return;
    }
    const it = sg.item;
    const src = resolved(it.source);
    const remap = remapInput(it, len, fps, src);
    const k = addInput(src.path, remap.ss, remap.t);
    const sw = src.width ?? W;
    const sh = src.height ?? H;
    const { w: bw, h: bh } = coverSize(sw, sh, W, H);
    const pieceSec = sg.frames / fps;
    // Zoom factors as expressions of the output frame number `on` of the piece (the stream
    // is constant-rate after setpts, so t = on/fps).
    const tt = `(on/${fps})`;
    const z: string[] = [];
    const fx = it.effects;
    if (fx.pushIn) z.push(`(${num(fx.pushIn.from)}+${num(fx.pushIn.to - fx.pushIn.from)}*min(${tt},${num(pieceSec)})/${num(pieceSec)})`);
    if (fx.punchIn) z.push(`(1+${num(fx.punchIn.scale - 1)}*max(0,1-${tt}/${num(fx.punchIn.duration)}))`);
    // Hits inside the piece, on frame numbers so the hit frame is exact.
    for (const h of itemHits(it, fps)) {
      if (h.punch) z.push(`(1+${num(h.punch.scale - 1)}*if(gte(on,${h.frame}),max(0,1-(on-${h.frame})/${num(fps * h.punch.duration)}),0))`);
    }
    // The zoom is a sub-pixel resample of the fixed-size frame (perspective, cubic), not a
    // per-frame scale + crop: scale sizes and yuv420p crop offsets move in whole even pixels,
    // so a slow push-in advanced in 1.5-2 px steps every ~7 frames, invisible at 1x and a
    // visible judder in slow motion (drago, 18/12). With a fixed crop the off-centre crop of
    // ffmpeg 9.0.1 (it kept the first offset of a size-changing crop) cannot happen either.
    const zoom = (() => {
      if (!z.length) return null;
      const m = `(1-1/(${z.join("*")}))/2`;
      const x0 = `W*${m}`, y0 = `H*${m}`, x1 = `W-W*${m}`, y1 = `H-H*${m}`;
      return `perspective=x0='${x0}':y0='${y0}':x1='${x1}':y1='${y0}':x2='${x0}':y2='${y1}':x3='${x1}':y3='${y1}':interpolation=cubic:eval=frame`;
    })();
    const f: string[] = [
      `[${k}:v]${remap.filters[0]}`,
      ...remap.filters.slice(1),
      "setpts=PTS-STARTPTS",
      `scale=${bw}:${bh}:flags=lanczos`,
      `crop=${W}:${H}`,
      ...(zoom ? [zoom] : []),
      "setsar=1",
    ];
    // Flash: one fade from white per flash event. A hit's flash cuts the piece into
    // stretches (in the graph only: same stream, no re-read), each fading from its own event.
    const flashes = flashEvents(it, fps);
    if (flashes.some((e) => e.frame > 0)) {
      const cuts = [0, ...flashes.map((e) => e.frame).filter((x) => x > 0), len];
      const parts = cuts.length - 1;
      graph.push(`${f.join(",")},split=${parts}${Array.from({ length: parts }, (_, j) => `[f${i}_${j}]`).join("")}`);
      for (let j = 0; j < parts; j++) {
        const a = cuts[j]!;
        const ev = flashes.find((e) => e.frame === a);
        const end = j === parts - 1 ? "" : `:end_frame=${cuts[j + 1]}`;
        graph.push(`[f${i}_${j}]trim=start_frame=${a}${end},setpts=PTS-STARTPTS${ev ? `,fade=t=in:st=0:d=${num(ev.duration)}:color=white` : ""}[g${i}_${j}]`);
      }
      f.length = 0;
      f.push(`${Array.from({ length: parts }, (_, j) => `[g${i}_${j}]`).join("")}concat=n=${parts}:v=1:a=0`);
    } else if (fx.flashIn) f.push(`fade=t=in:st=0:d=${num(fx.flashIn)}:color=white`);
    if (fx.fadeIn) f.push(`fade=t=in:st=0:d=${num(fx.fadeIn)}`);
    if (fx.fadeOut) f.push(`fade=t=out:st=${num(Math.max(0, pieceSec - fx.fadeOut))}:d=${num(Math.min(fx.fadeOut, pieceSec))}`);
    f.push("format=yuv420p");
    graph.push(`${f.join(",")}[${out}]`);
    labels.push(out);
  });

  // Join: concat by default, xfade where a piece dissolves in from the previous one.
  let acc = labels[0]!;
  let accFrames = segs[0]!.frames;
  for (let i = 1; i < segs.length; i++) {
    const sg = segs[i]!;
    const next = `j${i}`;
    if (sg.kind === "item" && sg.dissolve > 0) {
      graph.push(`[${acc}][${labels[i]}]xfade=transition=fade:duration=${num(sg.dissolve / fps)}:offset=${num(accFrames / fps)}[${next}]`);
    } else {
      graph.push(`[${acc}][${labels[i]}]concat=n=2:v=1:a=0[${next}]`);
    }
    acc = next;
    accFrames += sg.frames;
  }
  graph.push(`[${acc}]trim=end_frame=${total},setpts=PTS-STARTPTS[vout]`);

  const audio = audioGraph(plan, resolved, addInput, graph);

  const args = [
    "ffmpeg", "-v", "error", "-nostdin", "-y", "-progress", "pipe:1", "-nostats",
    ...inputs,
    "-filter_complex", graph.join(";"),
    "-map", "[vout]",
    ...(audio ? ["-map", "[aout]", "-c:a", "aac", "-b:a", "256k"] : ["-an"]),
    "-c:v", "libx264", "-crf", "16", "-preset", "slow", "-pix_fmt", "yuv420p",
    "-frames:v", String(total),
    "-movflags", "+faststart",
    outPath,
  ];
  return { args, frames: total };
}

/**
 * The sound of a plan into `graph`, ending on `[aout]` (false: the plan is silent). One
 * input per voice of `audioVoices` (the list the preview plays too): read from `in`, re-timed
 * by atempo, cut to its exact frames, gain, linear fades, then delayed to its start on the
 * timeline; the voices are summed (amix without normalising) and padded or cut to the plan.
 */
export function audioGraph(
  plan: EditPlan, resolved: Resolved, addInput: (path: string, ss: number, t: number) => number, graph: string[],
): boolean {
  const fps = plan.fps;
  const D = planFrames(plan) / fps;
  const labels: string[] = [];
  for (const [j, v] of audioVoices(plan).entries()) {
    const src = resolved(v.source);
    const len = v.frames / fps;
    const k = addInput(src.path, v.in, Math.min(v.out - v.in + 0.1, Math.max(0.05, src.duration - v.in)));
    const label = `a_${v.trackId}_${j}`.replace(/[^a-zA-Z0-9_]/g, "_");
    const a = [`[${k}:a]asetpts=PTS-STARTPTS`];
    const tempo = atempoChain(v.speed);
    if (tempo) a.push(tempo);
    a.push("aresample=48000", "aformat=sample_fmts=fltp:channel_layouts=stereo", "apad", `atrim=end=${num(len)}`);
    if (v.gain !== 1) a.push(`volume=${num(v.gain)}`);
    if (v.fadeIn) a.push(`afade=t=in:st=0:d=${num(v.fadeIn)}`);
    if (v.fadeOut) a.push(`afade=t=out:st=${num(Math.max(0, len - v.fadeOut))}:d=${num(v.fadeOut)}`);
    const delayMs = Math.round(v.start * 1000);
    if (delayMs > 0) a.push(`adelay=${delayMs}:all=1`);
    graph.push(`${a.join(",")}[${label}]`);
    labels.push(label);
  }
  if (labels.length === 1) graph.push(`[${labels[0]}]apad,atrim=end=${num(D)}[aout]`);
  else if (labels.length > 1) {
    graph.push(`${labels.map((l) => `[${l}]`).join("")}amix=inputs=${labels.length}:normalize=0:duration=longest,apad,atrim=end=${num(D)}[aout]`);
  }
  return labels.length > 0;
}

/** The ffmpeg command for the SOUND of a plan only, as 48 kHz stereo float WAV (checks, tests). */
export function buildAudioArgs(plan: EditPlan, resolved: Resolved, outPath: string): string[] {
  const inputs: string[] = [];
  const graph: string[] = [];
  let n = 0;
  const has = audioGraph(plan, resolved, (path, ss, t) => {
    inputs.push("-ss", num(ss), "-t", num(t), "-i", path);
    return n++;
  }, graph);
  if (!has) throw new EditError("il piano non ha suono");
  return ["ffmpeg", "-v", "error", "-nostdin", "-y", ...inputs, "-filter_complex", graph.join(";"), "-map", "[aout]", "-c:a", "pcm_f32le", outPath];
}

/** Resolve every source of a plan for the render, or throw naming the missing ones. */
export function resolverFor(plan: EditPlan): Resolved {
  const sources = planSources(plan);
  const missing = Object.entries(sources).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new EditError(`sorgenti mancanti: ${missing.join(", ")}`);
  return (ref) => {
    const info = sources[sourceKey(ref)]!;
    return { path: info.path, width: info.width, height: info.height, duration: info.duration, fps: info.fps };
  };
}

/** Run ffmpeg on a plan; `onFrame` gets the frames written so far. */
export async function renderPlan(plan: EditPlan, resolved: Resolved, outPath: string, onFrame?: (f: number) => void): Promise<void> {
  const { args } = buildRenderArgs(plan, resolved, outPath);
  const p = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const errP = new Response(p.stderr).text();
  const reader = p.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const m = /^frame=(\d+)/.exec(line);
      if (m && onFrame) onFrame(Number(m[1]));
    }
  }
  const code = await p.exited;
  if (code !== 0) throw new Error(`ffmpeg e' uscito con ${code}: ${(await errP).trim().slice(-600)}`);
}

// ---- Render queue ------------------------------------------------------------

export type RenderJob = {
  id: number;
  project: string;
  revision: number;
  status: "queued" | "running" | "done" | "error";
  frames: number;
  framesDone: number;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  clipId: number | null;
  file: string | null;
  error: string | null;
};

const jobs: RenderJob[] = [];
const plans = new Map<number, EditPlan>();
let nextJobId = 1;
let running = false;

/** Clip photo the render is archived under: declared, or the first video source's. */
function targetPhoto(plan: EditPlan): string {
  if (plan.photoId) return plan.photoId;
  for (const tr of plan.tracks) for (const it of tr.items) {
    if (typeof it.source === "number") {
      const c = getClip(it.source);
      if (c) return c.photo_id;
    }
  }
  return "montaggio";
}

/** Queue a render of the plan as it is NOW (a later save does not change this job). */
export function enqueueRender(): RenderJob {
  const plan = loadPlan();
  if (!plan) throw new EditError("questo progetto non ha ancora un edit.json");
  resolverFor(plan); // fail now, not in the queue, when a source is missing
  const job: RenderJob = {
    id: nextJobId++, project: currentProjectId(), revision: plan.revision ?? 0, status: "queued",
    frames: planFrames(plan), framesDone: 0, createdAt: Date.now(), startedAt: null, endedAt: null,
    clipId: null, file: null, error: null,
  };
  jobs.push(job);
  plans.set(job.id, plan);
  void pump();
  return { ...job };
}

export function renderJobs(project = currentProjectId()): RenderJob[] {
  return jobs.filter((j) => j.project === project).map((j) => ({ ...j })).reverse();
}

/** One render at a time across projects: each one already uses every core. */
async function pump(): Promise<void> {
  if (running) return;
  const job = jobs.find((j) => j.status === "queued");
  if (!job) return;
  running = true;
  job.status = "running";
  job.startedAt = Date.now();
  try {
    await withProject(job.project, () => runJob(job));
    job.status = "done";
  } catch (e) {
    job.status = "error";
    job.error = e instanceof Error ? e.message : String(e);
  } finally {
    job.endedAt = Date.now();
    plans.delete(job.id);
    running = false;
    void pump();
  }
}

async function runJob(job: RenderJob): Promise<void> {
  const plan = plans.get(job.id)!;
  const row = await renderAndArchive(plan, (f) => {
    job.framesDone = f;
  });
  job.framesDone = job.frames;
  job.clipId = row.id;
  job.file = row.file;
}

/** Render a plan of the active project and archive the file as one of its clips. */
export async function renderAndArchive(plan: EditPlan, onFrame?: (f: number) => void): Promise<ClipRow> {
  const resolved = resolverFor(plan);
  const dir = join(dirs().ROOT, "renders");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const out = join(dir, `montaggio-r${plan.revision ?? 0}-${stamp}.mp4`);
  try {
    await renderPlan(plan, resolved, out, onFrame);
    return importClip(targetPhoto(plan), {
      path: out,
      model: "Montaggio",
      params: plan,
      note: `Montaggio dal piano edit.json, revisione ${plan.revision ?? 0}`,
    });
  } finally {
    // importClip copied it into the archive: the render folder is scratch.
    rmSync(out, { force: true });
  }
}

export { emptyPlan };
