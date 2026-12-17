import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  EditError, itemFrames, itemStartFrame, planFrames, validatePlan, emptyPlan,
  type EditItem, type EditPlan, type SourceRef,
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

export type MediaInfo = {
  path: string;
  duration: number;
  width: number | null;
  height: number | null;
  fps: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
};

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

export const sourceKey = (ref: SourceRef): string => (typeof ref === "number" ? `clip:${ref}` : ref);

/** Every source a plan names, resolved and probed. A missing one has `info: null`. */
export function planSources(plan: EditPlan): Record<string, MediaInfo | null> {
  const out: Record<string, MediaInfo | null> = {};
  const refs: SourceRef[] = plan.tracks.flatMap((t) => t.items.map((i) => i.source));
  if (plan.music) refs.push(plan.music.source);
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
  const r = validatePlan(raw);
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

export async function musicBeats(plan: EditPlan) {
  if (!plan.music) throw new EditError("il piano non ha una musica");
  const path = resolveSource(plan.music.source);
  if (!path) throw new EditError(`la musica ${JSON.stringify(plan.music.source)} non si trova nel progetto`);
  const dur = planFrames(plan) / plan.fps;
  const a = await songAnalysis(path, { from: plan.music.offset, to: plan.music.offset + Math.max(dur, 1) });
  const grid = timelineGrid(a, plan.music.offset);
  const period = 60 / a.bpm;
  const beats: number[] = [];
  for (let t = grid.firstBeat; t <= dur + 1e-9; t += period) beats.push(Math.round(t * 1000) / 1000);
  return {
    bpm: a.bpm,
    /** Grid on the timeline, the shape of `plan.beats`. */
    grid,
    beats,
    song: { duration: a.duration, firstBeat: a.firstBeat, drops: a.drops },
    /** Drops that fall inside the edit, in timeline seconds. */
    drops: a.drops
      .map((d) => ({ t: Math.round((d.t - plan.music!.offset) * 1000) / 1000, rise: d.rise }))
      .filter((d) => d.t >= 0 && d.t <= dur),
    waveform: { rate: a.waveformRate, peaks: a.waveform, offset: plan.music.offset },
  };
}

// ---- Render ----------------------------------------------------------------

export type ResolvedSource = { path: string; width: number | null; height: number | null; duration: number };
export type Resolved = (ref: SourceRef) => ResolvedSource;

const num = (x: number): string => String(Math.round(x * 1e6) / 1e6);
const even = (x: number): number => Math.max(2, Math.ceil(x / 2) * 2);

/** Slow motion is interpolated (motion-compensated), fast motion drops frames. */
function speedChain(speed: number, fps: number): string {
  if (Math.abs(speed - 1) < 1e-9) return `fps=${fps}`;
  if (speed < 1) {
    return `minterpolate=fps=${num(fps / speed)}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1,setpts=${num(1 / speed)}*PTS,fps=${fps}`;
  }
  return `setpts=PTS/${num(speed)},fps=${fps}`;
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

type Segment =
  | { kind: "gap"; frames: number; tail: number }
  | { kind: "item"; item: EditItem; frames: number; tail: number; dissolve: number };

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
  const D = total / fps;

  const inputs: string[] = [];
  const graph: string[] = [];
  let nIn = 0;
  const addInput = (path: string, ss: number, t: number): number => {
    inputs.push("-ss", num(ss), "-t", num(t), "-i", path);
    return nIn++;
  };

  // Video: pieces and the black gaps between them, in timeline order.
  const items = videoTracks[0]?.items ?? [];
  const segs: Segment[] = [];
  let cursor = 0;
  for (const it of items) {
    const s = itemStartFrame(it, fps);
    if (s > cursor) segs.push({ kind: "gap", frames: s - cursor, tail: 0 });
    const n = itemFrames(it, fps);
    const prev = segs[segs.length - 1];
    const dis = it.effects.dissolveIn && prev ? Math.min(Math.round(it.effects.dissolveIn * fps), n - 1, prev.frames) : 0;
    if (dis > 0 && prev) prev.tail = dis;
    segs.push({ kind: "item", item: it, frames: n, tail: 0, dissolve: dis });
    cursor = s + n;
  }
  if (cursor < total) segs.push({ kind: "gap", frames: total - cursor, tail: 0 });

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
    // Read a handle past the last frame: interpolation needs the frame after, a dissolve
    // reads the tail. tpad clones the last frame when the source really ends.
    const readLen = Math.min((len / fps) * it.speed + 0.25, Math.max(0.05, src.duration - it.in));
    const k = addInput(src.path, it.in, readLen);
    const sw = src.width ?? W;
    const sh = src.height ?? H;
    const c = Math.max(W / sw, H / sh);
    const bw = even(sw * c);
    const bh = even(sh * c);
    const pieceSec = sg.frames / fps;
    const z: string[] = [];
    const fx = it.effects;
    if (fx.pushIn) z.push(`(${num(fx.pushIn.from)}+${num(fx.pushIn.to - fx.pushIn.from)}*min(t,${num(pieceSec)})/${num(pieceSec)})`);
    if (fx.punchIn) z.push(`(1+${num(fx.punchIn.scale - 1)}*max(0,1-t/${num(fx.punchIn.duration)}))`);
    const scale = z.length
      ? `scale=w='trunc(${bw}*${z.join("*")}/2)*2':h='trunc(${bh}*${z.join("*")}/2)*2':eval=frame:flags=lanczos`
      : `scale=${bw}:${bh}:flags=lanczos`;
    const f: string[] = [
      `[${k}:v]setpts=PTS-STARTPTS`,
      speedChain(it.speed, fps),
      `tpad=stop_mode=clone:stop=${len}`,
      `trim=end_frame=${len}`,
      "setpts=PTS-STARTPTS",
      scale,
      `crop=${W}:${H}`,
      "setsar=1",
    ];
    if (fx.flashIn) f.push(`fade=t=in:st=0:d=${num(fx.flashIn)}:color=white`);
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

  // Audio: the music from its offset, plus the pieces of the audio tracks.
  const audio: string[] = [];
  if (plan.music) {
    const src = resolved(plan.music.source);
    const k = addInput(src.path, plan.music.offset, D + 0.5);
    const a = [`[${k}:a]asetpts=PTS-STARTPTS`, "aresample=48000", "aformat=sample_fmts=fltp:channel_layouts=stereo"];
    if (plan.music.gain !== 1) a.push(`volume=${num(plan.music.gain)}`);
    a.push("apad", `atrim=end=${num(D)}`);
    if (plan.music.fadeIn) a.push(`afade=t=in:st=0:d=${num(plan.music.fadeIn)}`);
    if (plan.music.fadeOut) a.push(`afade=t=out:st=${num(Math.max(0, D - plan.music.fadeOut))}:d=${num(plan.music.fadeOut)}`);
    graph.push(`${a.join(",")}[mus]`);
    audio.push("mus");
  }
  plan.tracks.filter((t) => t.kind === "audio").forEach((tr) => tr.items.forEach((it, j) => {
    const src = resolved(it.source);
    const n = itemFrames(it, fps);
    const k = addInput(src.path, it.in, Math.min(it.out - it.in + 0.1, Math.max(0.05, src.duration - it.in)));
    const label = `a_${tr.id}_${j}`.replace(/[^a-zA-Z0-9_]/g, "_");
    const a = [`[${k}:a]asetpts=PTS-STARTPTS`];
    const tempo = atempoChain(it.speed);
    if (tempo) a.push(tempo);
    a.push("aresample=48000", "aformat=sample_fmts=fltp:channel_layouts=stereo", "apad", `atrim=end=${num(n / fps)}`);
    if (it.gain !== undefined && it.gain !== 1) a.push(`volume=${num(it.gain)}`);
    if (it.effects.fadeIn) a.push(`afade=t=in:st=0:d=${num(it.effects.fadeIn)}`);
    if (it.effects.fadeOut) a.push(`afade=t=out:st=${num(Math.max(0, n / fps - it.effects.fadeOut))}:d=${num(it.effects.fadeOut)}`);
    const delayMs = Math.round((itemStartFrame(it, fps) / fps) * 1000);
    if (delayMs > 0) a.push(`adelay=${delayMs}:all=1`);
    graph.push(`${a.join(",")}[${label}]`);
    audio.push(label);
  }));
  if (audio.length === 1) graph.push(`[${audio[0]}]apad,atrim=end=${num(D)}[aout]`);
  else if (audio.length > 1) {
    graph.push(`${audio.map((l) => `[${l}]`).join("")}amix=inputs=${audio.length}:normalize=0:duration=longest,apad,atrim=end=${num(D)}[aout]`);
  }

  const args = [
    "ffmpeg", "-v", "error", "-nostdin", "-y", "-progress", "pipe:1", "-nostats",
    ...inputs,
    "-filter_complex", graph.join(";"),
    "-map", "[vout]",
    ...(audio.length ? ["-map", "[aout]", "-c:a", "aac", "-b:a", "256k"] : ["-an"]),
    "-c:v", "libx264", "-crf", "16", "-preset", "slow", "-pix_fmt", "yuv420p",
    "-frames:v", String(total),
    "-movflags", "+faststart",
    outPath,
  ];
  return { args, frames: total };
}

/** Resolve every source of a plan for the render, or throw naming the missing ones. */
export function resolverFor(plan: EditPlan): Resolved {
  const sources = planSources(plan);
  const missing = Object.entries(sources).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new EditError(`sorgenti mancanti: ${missing.join(", ")}`);
  return (ref) => {
    const info = sources[sourceKey(ref)]!;
    return { path: info.path, width: info.width, height: info.height, duration: info.duration };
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
