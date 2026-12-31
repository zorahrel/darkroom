import { beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { app } from "../server/app.ts";
import { importClip, listAllClips } from "../server/clips.ts";
import { probeMedia, renderPlan, buildRenderArgs, editPath } from "../server/edit.ts";
import { decodeMono, songAnalysis, timelineGrid } from "../server/editBeats.ts";
import { currentProjectId, dirs, updateProject } from "../server/project.ts";
import { parsePlan, type SourceRef } from "../shared/editPlan.ts";

/**
 * Acceptance 2 of the montage editor: the render is built FROM the plan, and the file says
 * so. Two parts:
 *  - a synthetic plan through the HTTP API (save, refuse, render in the queue, archive as a
 *    clip): runs anywhere ffmpeg runs;
 *  - the dragon's real plan rendered and measured (duration, the cut on the drop, the
 *    music offset): needs the dragon's sources, which only exist on Attilio's Mac.
 */

const tmp = mkdtempSync(join(tmpdir(), "edit-render-"));

function ff(args: string[]): Buffer {
  const r = Bun.spawnSync(["ffmpeg", "-v", "error", "-nostdin", "-y", ...args]);
  if (r.exitCode !== 0) throw new Error(`ffmpeg: ${r.stderr.toString()}`);
  return r.stdout as Buffer;
}

/** Decoded video frame count and video stream duration. */
function videoFrames(path: string): { frames: number; duration: number; formatDuration: number; hasAudio: boolean } {
  const r = Bun.spawnSync([
    "ffprobe", "-v", "error", "-count_frames", "-print_format", "json", "-show_streams", "-show_format", path,
  ]);
  const j = JSON.parse(r.stdout.toString());
  const v = j.streams.find((s: any) => s.codec_type === "video");
  return {
    frames: Number(v.nb_read_frames),
    duration: Number(v.duration),
    formatDuration: Number(j.format.duration),
    hasAudio: j.streams.some((s: any) => s.codec_type === "audio"),
  };
}

const req = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

describe("render through the API (synthetic plan)", () => {
  let c1 = 0;
  let c2 = 0;

  beforeAll(() => {
    updateProject(currentProjectId(), { views: ["photo", "video"] });
    // The gallery root is shared by the whole run: another file may have left a plan behind.
    rmSync(editPath(), { force: true });
    // Moving test pattern with a tone: minterpolate needs motion, the audio track needs sound.
    for (const [name, freq] of [["a.mp4", 440], ["b.mp4", 660]] as const) {
      ff([
        "-f", "lavfi", "-i", "testsrc2=size=128x224:rate=24", "-f", "lavfi", "-i", `sine=frequency=${freq}`,
        "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(tmp, name),
      ]);
    }
    c1 = importClip("edit_photo", { path: join(tmp, "a.mp4"), model: "Test" }).id;
    c2 = importClip("edit_photo", { path: join(tmp, "b.mp4"), model: "Test" }).id;
    mkdirSync(join(dirs().ROOT, "audio"), { recursive: true });
    ff(["-f", "lavfi", "-i", "sine=frequency=220", "-t", "6", join(dirs().ROOT, "audio", "tone.wav")]);
  });

  const plan = () => ({
    version: 1,
    fps: 24,
    width: 128,
    height: 224,
    tracks: [
      {
        id: "v1",
        kind: "video",
        items: [
          { id: "one", source: c1, in: 0, out: 1, start: 0, speed: 1, effects: { flashIn: 0.2, punchIn: { scale: 1.2, duration: 0.3 } } },
          { id: "two", source: c2, in: 0.5, out: 1.5, start: 1, speed: 0.5, effects: { dissolveIn: 0.25, pushIn: { from: 1, to: 1.1 } } },
          // half a second of black before this one: gaps are rendered, not squeezed out
          { id: "three", source: c1, in: 2, out: 2.5, start: 3.5, speed: 1, effects: { fadeOut: 0.2 } },
        ],
      },
      { id: "a1", kind: "audio", items: [{ id: "tone", source: c2, in: 0, out: 1, start: 0.5, speed: 1, effects: {}, gain: 0.5 }] },
    ],
    music: { source: "audio/tone.wav", offset: 1, gain: 0.8, fadeIn: 0.1, fadeOut: 0.3 },
    markers: [{ t: 1, label: "taglio", kind: "cut" }],
    beats: null,
  });

  test("the fence: a photo project without the video view gets 404", async () => {
    updateProject(currentProjectId(), { views: ["photo"] });
    try {
      expect((await req("GET", "/api/edit")).status).toBe(404);
      expect((await req("GET", "/api/edit/render")).status).toBe(404);
    } finally {
      updateProject(currentProjectId(), { views: ["photo", "video"] });
    }
  });

  test("GET before any plan: empty plan plus the library", async () => {
    const r = await req("GET", "/api/edit");
    expect(r.status).toBe(200);
    expect(r.json.exists).toBe(false);
    expect(r.json.library.clips.map((c: any) => c.id).sort()).toEqual([c1, c2].sort());
    expect(r.json.library.audio).toEqual([{ source: "audio/tone.wav", duration: 6 }]);
  });

  test("PUT refuses an invalid plan with a readable 400", async () => {
    const bad = plan();
    bad.tracks[0]!.items[1]!.start = 0.5;
    const r = await req("PUT", "/api/edit", bad);
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('"one" e "two" si sovrappongono');
    const missing = plan();
    missing.tracks[0]!.items[0]!.source = 999;
    expect((await req("PUT", "/api/edit", missing)).json.error).toContain("999 non esiste nel progetto");
    expect(existsSync(join(dirs().ROOT, "edit.json"))).toBe(false);
  });

  test("PUT saves and bumps the revision; render is queued, built from the plan, archived", async () => {
    const saved = await req("PUT", "/api/edit", plan());
    expect(saved.status).toBe(200);
    expect(saved.json.plan.revision).toBe(1);
    expect(saved.json.duration).toBe(4);
    expect((await req("PUT", "/api/edit", saved.json.plan)).json.plan.revision).toBe(2);

    const got = await req("GET", "/api/edit");
    expect(got.json.exists).toBe(true);
    expect(got.json.sources[`clip:${c1}`].duration).toBeGreaterThan(2.9);

    const post = await req("POST", "/api/edit/render");
    expect(post.status).toBe(202);
    const id = post.json.job.id;
    let job: any;
    for (let i = 0; i < 600; i++) {
      job = (await req("GET", "/api/edit/render")).json.jobs.find((j: any) => j.id === id);
      if (job.status === "done" || job.status === "error") break;
      await Bun.sleep(200);
    }
    expect(job.error).toBeNull();
    expect(job.status).toBe("done");
    const clip = listAllClips().find((c) => c.id === job.clipId)!;
    expect(clip.model).toBe("Montaggio");
    expect(clip.photo_id).toBe("edit_photo");
    expect(clip.note).toContain("revisione 2");
    const m = videoFrames(clip.file);
    // 24 + 48 + 12 of black + 12 = 96 frames = 4 s; the dissolve overlaps, it does not add.
    expect(m.frames).toBe(96);
    expect(m.hasAudio).toBe(true);
    expect(JSON.parse(clip.params!).tracks[0].items.length).toBe(3);
  }, 120_000);

  test("the graph follows the plan: interpolation only where a piece steps between source frames, xfade only where asked", () => {
    const p = parsePlan(plan());
    const { args, frames } = buildRenderArgs(p, () => ({ path: "/x.mp4", width: 128, height: 224, duration: 3 }), "/out.mp4");
    const g = args[args.indexOf("-filter_complex") + 1]!;
    expect(frames).toBe(96);
    // The 0.5x piece is re-timed frame by frame and interpolated on the plan's grid; the two
    // 1x pieces step one source frame per output frame and take it as it is.
    expect(g.match(/minterpolate/g)?.length).toBe(1);
    expect(g).toContain("minterpolate=fps=24:");
    expect(g.match(/settb=1\/24,setpts=N,/g)?.length).toBe(2);
    expect(g).not.toMatch(/,fps=\d/);
    expect(g.match(/xfade/g)?.length).toBe(1);
    expect(g).toContain("color=white");
    expect(g).toContain("adelay=500:all=1");
    expect(args).toContain("96");
  });
});

// ---- The dragon -------------------------------------------------------------

// DARKROOM_DRAGO_DIR points at a copy of the project (same layout) when the test runs
// off the Mac; EDIT_RENDER_OUT keeps the rendered file instead of a temp one.
const DRAGO = process.env.DARKROOM_DRAGO_DIR ?? "/Users/zorahrel/Darkroom/projects/drago";
// A copy of the project carries `clips.json` ({clip id: path under the copy}) instead of the DB.
const dragoReady = existsSync(join(DRAGO, "photos.db")) || existsSync(join(DRAGO, "clips.json"));
// The plan is the fixed revision 2 (the cut these numbers were measured on: 16.25 s, the drop
// at 10.417 s), with its music as a clip of the music track. Never the project's live
// edit.json: Attilio keeps editing that one, and a different montage is not a regression.
const DRAGO_PLAN = join(import.meta.dir, "fixtures", "drago-plan-r2.json");

describe.skipIf(!dragoReady)("render of the dragon's plan (real sources)", () => {
  const out = process.env.EDIT_RENDER_OUT ?? join(tmp, "drago.mp4");
  let paths: Record<string, string> = {};
  let planJson: any;
  let renderSec = 0;

  /** 54x96 grey thumbnail of one frame: small enough to compare, big enough to tell shots apart. */
  const grey = (input: string[], vf = ""): Uint8Array =>
    new Uint8Array(ff([...input, "-frames:v", "1", "-vf", `${vf}${vf ? "," : ""}scale=54:96:flags=area,format=gray`, "-f", "rawvideo", "pipe:1"]));
  const renderFrame = (n: number) => grey(["-i", out], `select=eq(n\\,${n})`);
  const diff = (a: Uint8Array, b: Uint8Array) => a.reduce((s, x, i) => s + Math.abs(x - b[i]!), 0) / a.length;
  const mean = (a: Uint8Array) => a.reduce((s, x) => s + x, 0) / a.length;

  /** The song and the second of it at timeline 0: the music track's clip. */
  const music = (): { source: string; offset: number } => {
    const it = planJson.tracks.find((t: { id: string }) => t.id === "music").items[0];
    return { source: it.source, offset: it.in - it.start };
  };

  beforeAll(async () => {
    planJson = JSON.parse(readFileSync(DRAGO_PLAN, "utf8"));
    if (existsSync(join(DRAGO, "clips.json"))) {
      const map = JSON.parse(readFileSync(join(DRAGO, "clips.json"), "utf8")) as Record<string, string>;
      for (const [id, rel] of Object.entries(map)) paths[`clip:${id}`] = join(DRAGO, rel);
    } else {
      const db = new Database(join(DRAGO, "photos.db"), { readonly: true });
      for (const r of db.query<{ id: number; file: string }, []>("SELECT id, file FROM clips").all()) paths[`clip:${r.id}`] = r.file;
      db.close();
    }
    paths[music().source] = join(DRAGO, music().source);
    const missing = Object.values(paths).filter((p) => !existsSync(p));
    if (missing.length) throw new Error(`sorgenti del drago mancanti: ${missing.join(", ")}`);
    const plan = parsePlan(planJson);
    const key = (ref: SourceRef) => (typeof ref === "number" ? `clip:${ref}` : ref);
    mkdirSync(dirname(out), { recursive: true });
    const t0 = performance.now();
    await renderPlan(plan, (ref) => {
      const info = probeMedia(paths[key(ref)]!);
      return { path: info.path, width: info.width, height: info.height, duration: info.duration };
    }, out);
    renderSec = (performance.now() - t0) / 1000;
    console.log(`render del drago: ${renderSec.toFixed(1)} s -> ${out}`);
  }, 1_200_000);

  test("lasts 16.250 s, 390 frames, with audio", () => {
    const m = videoFrames(out);
    expect(m.frames).toBe(390);
    expect(Math.abs(m.duration - 16.25)).toBeLessThanOrEqual(1 / 24);
    expect(Math.abs(m.formatDuration - 16.25)).toBeLessThanOrEqual(1 / 24);
    expect(m.hasAudio).toBe(true);
  });

  test("the cut is on the drop: frame 249 is arrivo, frame 250 is attacco's white flash", () => {
    expect(mean(renderFrame(250))).toBeGreaterThan(245);
    expect(mean(renderFrame(249))).toBeLessThan(200);
  });

  test("frame 256 is attacco: source A at 10.33 + 6/24 (punch-in at 1.025), frame-exact", () => {
    const A = paths["clip:1"]!;
    const B = paths["clip:2"]!;
    // Same geometry as the render: cover 1088x1920, centre crop, sub-pixel zoom about the centre.
    const geom = (z: number) => {
      const m = `(1-1/${z})/2`;
      return `scale=1088:1920:flags=lanczos,crop=1080:1920,perspective=x0='W*${m}':y0='H*${m}':x1='W-W*${m}':y1='H*${m}':x2='W*${m}':y2='H-H*${m}':x3='W-W*${m}':y3='H-H*${m}':interpolation=cubic`;
    };
    const zoomAt = (k: number) => 1 + 0.15 * Math.max(0, 1 - k / 24 / 0.3);
    const srcFrame = (k: number) => grey(["-ss", String(10.33 + k / 24), "-i", A], geom(zoomAt(k)));
    // Frame 256 is the 7th of attacco: of the source frames around it, the 7th must be the
    // closest. An off-by-one in the cut or in the seek picks a neighbour instead.
    const f256 = renderFrame(256);
    const near = [4, 5, 6, 7, 8].map((k) => ({ k, d: diff(f256, srcFrame(k)) }));
    const arrivo = diff(f256, grey(["-ss", "13.55", "-i", B], geom(1)));
    console.log(`fotogramma 256 contro A: ${near.map((x) => `${x.k}:${x.d.toFixed(2)}`).join(" ")}, contro B arrivo ${arrivo.toFixed(2)}`);
    expect(near.reduce((a, b) => (b.d < a.d ? b : a)).k).toBe(6);
    expect(near.find((x) => x.k === 6)!.d).toBeLessThan(arrivo / 2);
    // Past the flash and the punch the render is the source itself (only encoding differs).
    const f262 = renderFrame(262);
    const clean = diff(f262, srcFrame(12));
    console.log(`fotogramma 262 contro A+12/24: ${clean.toFixed(2)}`);
    expect(clean).toBeLessThan(5);
  });

  test("the music starts at the declared offset (156 s): cross-correlation lag under 5 ms", async () => {
    const SR = 11025;
    const rendered = await decodeMono(out, SR);
    const song = await decodeMono(paths[music().source]!, SR);
    const from = 2 * SR;
    const len = 2 * SR;
    const maxLag = Math.round(0.1 * SR);
    const base = (music().offset + 2) * SR;
    let best = { lag: 0, score: -Infinity };
    for (let lag = -maxLag; lag <= maxLag; lag++) {
      let s = 0;
      for (let i = 0; i < len; i++) s += rendered[from + i]! * song[base + lag + i]!;
      if (s > best.score) best = { lag, score: s };
    }
    console.log(`musica: ritardo misurato ${((best.lag / SR) * 1000).toFixed(2)} ms`);
    expect(Math.abs(best.lag / SR)).toBeLessThan(0.005);
  }, 60_000);

  // Attilio, 17/12: «alla fine non dovrebbe sfumare ma fermarsi» on the bass hit near 16 s.
  // A fade-out would bring the last 50 ms down to near silence; a hard stop keeps them loud.
  test("the end is a hard stop on the bass hit, not a fade", async () => {
    const SR = 11025;
    const rendered = await decodeMono(out, SR);
    const rms = (a: number, b: number) => {
      let s = 0;
      for (let i = a; i < b; i++) s += rendered[i]! ** 2;
      return Math.sqrt(s / Math.max(1, b - a));
    };
    const end = Math.min(rendered.length, Math.round(16.25 * SR));
    const tail = rms(end - Math.round(0.08 * SR), end - Math.round(0.03 * SR));
    const fight = rms(Math.round(11 * SR), Math.round(15 * SR));
    console.log(`fine: rms ultimi 80-30 ms ${tail.toFixed(3)} contro combattimento ${fight.toFixed(3)}`);
    expect(tail / fight).toBeGreaterThan(0.5);
  }, 60_000);

  test("beats from the song: 150 BPM, drop at 2:46.42, grid on the timeline", async () => {
    const song = paths[music().source]!;
    const a = await songAnalysis(song, { from: 156, to: 172 });
    expect(a.bpm).toBe(150);
    expect(a.drops.some((d) => Math.abs(d.t - 166.42) < 0.06)).toBe(true);
    const grid = timelineGrid(a, 156);
    // The drop (10.42 s into the edit) sits on the grid.
    const off = ((10.42 - grid.firstBeat) / 0.4) % 1;
    expect(Math.min(off, 1 - off) * 0.4).toBeLessThan(0.02);
  }, 120_000);
});
