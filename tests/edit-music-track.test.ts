import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audioGraph, buildAudioArgs, type Resolved } from "../server/edit.ts";
import {
  MUSIC_TRACK, audioVoices, followMusic, liftItem, move, parsePlan, planFrames, setTrackMuted, splitAt, trimStart,
  validatePlan, type EditPlan,
} from "../shared/editPlan.ts";

/**
 * The music as a track: the old `plan.music` migrated into a clip of the "music" track, the
 * song's marks following its clips, and the sound the render mixes from them, down to the
 * sample (ffmpeg for real on a synthetic tone).
 */

const SONG = "audio/song.wav";

/** The old shape: the song from second 156 at timeline 0, one video piece from 1.583333 s. */
const legacyPlan = (extra: Record<string, unknown> = {}) => ({
  version: 1,
  fps: 24,
  width: 1080,
  height: 1920,
  tracks: [
    { id: "v1", kind: "video", items: [{ id: "drago", source: 7, in: 0, out: 17.04, start: 1.583333, speed: 1, effects: {} }] },
    { id: "a1", kind: "audio", items: [] },
  ],
  music: { source: SONG, offset: 156, gain: 1, fadeIn: 0.15, fadeOut: 0.01 },
  markers: [{ t: 10.417, label: "drop", kind: "drop" }],
  beats: { bpm: 150, firstBeat: 0.02 },
  ...extra,
});

const migrated = (): EditPlan => parsePlan(legacyPlan());
const musicItems = (p: EditPlan) => p.tracks.find((t) => t.id === MUSIC_TRACK)!.items;

describe("migration of the old music into the music track", () => {
  test("one clip from the offset to the plan's end, at 0, gain and fades kept, no `music` key", () => {
    const r = validatePlan(legacyPlan());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const p = r.plan;
    expect("music" in p).toBe(false);
    const tr = p.tracks.find((t) => t.id === MUSIC_TRACK)!;
    expect(tr.kind).toBe("audio");
    expect(tr.items).toHaveLength(1);
    const it = tr.items[0]!;
    // 17.04 s at 24 fps = 409 frames from frame 38: the plan ends on frame 447 = 18.625 s.
    expect(it.source).toBe(SONG);
    expect(it.in).toBe(156);
    expect(it.out).toBeCloseTo(156 + 447 / 24, 6);
    expect(it.start).toBe(0);
    expect(it.gain).toBe(1);
    expect(it.speed).toBe(1);
    expect(it.effects).toEqual({ fadeIn: 0.15, fadeOut: 0.01 });
  });

  test("planFrames is the same with or without the migrated music", () => {
    const without = parsePlan({ ...legacyPlan(), music: undefined });
    expect(planFrames(without)).toBe(447);
    expect(planFrames(migrated())).toBe(447);
  });

  test("a song shorter than the plan: the clip stops where the song does", () => {
    const p = parsePlan(legacyPlan(), { songDuration: (ref) => (ref === SONG ? 160 : undefined) });
    const it = musicItems(p)[0]!;
    expect(it.in).toBe(156);
    expect(it.out).toBe(160);
    expect(planFrames(p)).toBe(447);
  });

  test("both `music` and a music track with pieces: refused", () => {
    const tracks = [
      ...legacyPlan().tracks,
      { id: MUSIC_TRACK, kind: "audio", items: [{ id: "m", source: SONG, in: 0, out: 5, start: 0, speed: 1, effects: {} }] },
    ];
    const r = validatePlan(legacyPlan({ tracks }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.some((e) => e.includes("music") && e.includes(MUSIC_TRACK))).toBe(true);
  });

  test("an empty music track takes the migrated clip", () => {
    const tracks = [...legacyPlan().tracks, { id: MUSIC_TRACK, kind: "audio", items: [] }];
    const p = parsePlan(legacyPlan({ tracks }));
    expect(p.tracks.filter((t) => t.id === MUSIC_TRACK)).toHaveLength(1);
    expect(musicItems(p)).toHaveLength(1);
  });
});

describe("followMusic: what belongs to the song follows its clips", () => {
  const musicId = () => musicItems(migrated())[0]!.id;

  test("moving the music clip by +0.25 s moves the mark on it and the beat grid", () => {
    const before = migrated();
    const after = followMusic(before, move(before, musicId(), 0.25));
    expect(after.markers[0]!.t).toBeCloseTo(10.667, 6);
    // 150 bpm: one beat = 0.4 s; 0.02 + 0.25 stays inside the first period.
    expect(after.beats!.firstBeat).toBeCloseTo(0.27, 6);
  });

  test("the beat grid wraps on its period", () => {
    const before = { ...migrated(), beats: { bpm: 150, firstBeat: 0.3 } };
    const after = followMusic(before, move(before, musicId(), 0.25));
    expect(after.beats!.firstBeat).toBeCloseTo(0.15, 6);
  });

  test("a cut moves nothing", () => {
    const before = migrated();
    const cut = splitAt(before, musicId(), 5);
    const after = followMusic(before, cut);
    expect(after.markers).toEqual(before.markers);
    expect(after.beats).toEqual(before.beats!);
  });

  test("a trim of the head without ripple moves nothing", () => {
    const before = migrated();
    const trimmed = trimStart(before, musicId(), 1);
    expect(musicItems(trimmed)[0]!.start).toBe(1);
    expect(musicItems(trimmed)[0]!.in).toBe(157);
    const after = followMusic(before, trimmed);
    expect(after.markers).toEqual(before.markers);
    expect(after.beats).toEqual(before.beats!);
  });

  test("a mark over a deleted clip stays where it is", () => {
    const before = splitAt(migrated(), musicId(), 5);
    const right = musicItems(before)[1]!;
    // The drop (10.417 s) sits on the right half.
    expect(right.start).toBe(5);
    const after = followMusic(before, liftItem(before, right.id));
    expect(after.markers).toEqual(before.markers);
  });
});

describe("ffmpeg graph of the music clips", () => {
  const resolved: Resolved = () => ({ path: "/song.wav", width: null, height: null, duration: 244.436479 });
  const cutAndShift = (): EditPlan => {
    const p = splitAt(migrated(), musicItems(migrated())[0]!.id, 5);
    const right = musicItems(p)[1]!;
    return move(p, right.id, 5.25);
  };

  test("cut at 5 s and the right half moved +0.25 s: two voices, the second read from in+5 and delayed 5250 ms", () => {
    const plan = cutAndShift();
    const voices = audioVoices(plan);
    expect(voices).toHaveLength(2);
    const args = buildAudioArgs(plan, resolved, "/out.wav");
    const ss = args.flatMap((a, i) => (a === "-ss" ? [args[i + 1]] : []));
    expect(ss).toEqual(["156", "161"]);
    const ts = args.flatMap((a, i) => (a === "-t" ? [args[i + 1]] : []));
    expect(ts).toEqual(["5.1", "13.725"]);
    const graph = args[args.indexOf("-filter_complex") + 1]!.split(";");
    expect(graph).toHaveLength(3);
    const [left, right, mix] = graph as [string, string, string];
    expect(left.startsWith("[0:a]")).toBe(true);
    expect(left).toContain("atrim=end=5,");
    expect(left).toContain("afade=t=in:st=0:d=0.15");
    expect(left).not.toContain("afade=t=out");
    expect(left).not.toContain("adelay");
    expect(left).not.toContain("volume=");
    expect(right.startsWith("[1:a]")).toBe(true);
    // 327 frames = 13.625 s; the old fade out stays on the tail of the song.
    expect(right).toContain("atrim=end=13.625,");
    expect(right).toContain("afade=t=out:st=13.615:d=0.01");
    expect(right).not.toContain("afade=t=in");
    expect(right).toContain("adelay=5250:all=1");
    // Plan end: right half from frame 126 for 327 frames = 453 frames = 18.875 s.
    expect(planFrames(plan)).toBe(453);
    expect(mix).toMatch(/^\[a_music_0\]\[a_music_1\]amix=inputs=2:normalize=0:duration=longest,apad,atrim=end=18\.875\[aout\]$/);
  });

  test("a muted music track has no voice", () => {
    const plan = setTrackMuted(cutAndShift(), MUSIC_TRACK, true);
    expect(audioVoices(plan)).toHaveLength(0);
    const graph: string[] = [];
    expect(audioGraph(plan, resolved, () => 0, graph)).toBe(false);
    expect(graph).toEqual([]);
    expect(() => buildAudioArgs(plan, resolved, "/out.wav")).toThrow();
  });
});

// ---- On the sample: ffmpeg for real ------------------------------------------------

const tmp = mkdtempSync(join(tmpdir(), "edit-music-track-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const RATE = 48000;

function run(args: string[]): void {
  const r = Bun.spawnSync(args[0] === "ffmpeg" ? args : ["ffmpeg", "-v", "error", "-nostdin", "-y", ...args]);
  if (r.exitCode !== 0) throw new Error(`ffmpeg: ${r.stderr.toString()}`);
}

/** Interleaved stereo float samples of a WAV written as pcm_f32le (plain or extensible fmt). */
function readF32Wav(path: string): { left: Float32Array; right: Float32Array } {
  const buf = readFileSync(path);
  expect(buf.toString("ascii", 0, 4)).toBe("RIFF");
  expect(buf.toString("ascii", 8, 12)).toBe("WAVE");
  let pos = 12;
  let fmt: { tag: number; channels: number; rate: number; bits: number } | null = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString("ascii", pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === "fmt ") {
      fmt = { tag: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === "data") {
      expect(fmt).not.toBeNull();
      expect([3, 0xfffe]).toContain(fmt!.tag);
      expect(fmt!.channels).toBe(2);
      expect(fmt!.rate).toBe(RATE);
      expect(fmt!.bits).toBe(32);
      const n = Math.floor(Math.min(size, buf.length - body) / 8);
      const all = new Float32Array(buf.buffer.slice(buf.byteOffset + body, buf.byteOffset + body + n * 8));
      const left = new Float32Array(n);
      const right = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        left[i] = all[2 * i]!;
        right[i] = all[2 * i + 1]!;
      }
      return { left, right };
    }
    pos = body + size + (size % 2);
  }
  throw new Error(`${path}: nessun chunk data`);
}

/** Largest |out[i] - src[i - shift]| over out's samples [from, to). */
function maxDiff(out: Float32Array, src: Float32Array, from: number, to: number, shift: number): number {
  let m = 0;
  for (let i = from; i < to; i++) m = Math.max(m, Math.abs(out[i]! - src[i - shift]!));
  return m;
}
function maxAbs(x: Float32Array, from: number, to: number): number {
  let m = 0;
  for (let i = from; i < to; i++) m = Math.max(m, Math.abs(x[i]!));
  return m;
}

describe("the mixed sound, sample by sample (ffmpeg)", () => {
  const src = join(tmp, "tone.wav");
  // Left: 440 Hz at 0.5. Right: a chirp, so no shift of the song can look like the song.
  run([
    "-f", "lavfi", "-i", "aevalsrc=0.5*sin(2*PI*440*t)|0.4*sin(2*PI*(220+30*t)*t):s=48000:d=12",
    "-c:a", "pcm_f32le", src,
  ]);
  const source = readF32Wav(src);
  const resolved: Resolved = () => ({ path: src, width: null, height: null, duration: 12 });
  const plan0 = (): EditPlan => parsePlan({
    version: 1, fps: 24, width: 1080, height: 1920,
    tracks: [{ id: MUSIC_TRACK, kind: "audio", items: [{ id: "m", source: "audio/tone.wav", in: 0, out: 10, start: 0, speed: 1, effects: {} }] }],
    markers: [],
  });

  test("the source is 12 s of 48 kHz stereo float", () => {
    expect(source.left.length).toBe(12 * RATE);
    expect(maxAbs(source.left, 0, source.left.length)).toBeGreaterThan(0.49);
  });

  test("cut at 5.000 s, right half at 5.250 s: silence in the hole, the song on both sides", () => {
    const cut = splitAt(plan0(), "m", 5);
    const rightId = musicItems(cut)[1]!.id;
    const plan = move(cut, rightId, 5.25);
    const outPath = join(tmp, "shifted.wav");
    run(buildAudioArgs(plan, resolved, outPath));
    const out = readF32Wav(outPath);
    const a = 5 * RATE; // 240000
    const b = 5.25 * RATE; // 252000
    const end = 10.25 * RATE; // 492000
    expect(out.left.length).toBe(end);
    for (const ch of ["left", "right"] as const) {
      expect(maxDiff(out[ch], source[ch], 0, a, 0)).toBeLessThan(1e-6);
      expect(maxAbs(out[ch], a, b)).toBeLessThan(1e-6);
      expect(maxDiff(out[ch], source[ch], b, end, b - a)).toBeLessThan(1e-6);
    }
    // The edges are where the song is, not a sample of silence too many or too few.
    expect(Math.abs(out.left[a - 1]!)).toBeGreaterThan(0);
    expect(Math.abs(out.right[b]!)).toBe(Math.abs(source.right[a]!));
  });

  test("cut at 5.000 s without a move: the song continues sample by sample", () => {
    const plan = splitAt(plan0(), "m", 5);
    expect(audioVoices(plan)).toHaveLength(2);
    const outPath = join(tmp, "cut.wav");
    run(buildAudioArgs(plan, resolved, outPath));
    const out = readF32Wav(outPath);
    const a = 5 * RATE;
    expect(out.left.length).toBe(10 * RATE);
    for (const ch of ["left", "right"] as const) {
      expect(maxDiff(out[ch], source[ch], a - 100, a + 100, 0)).toBeLessThan(1e-6);
      expect(maxDiff(out[ch], source[ch], 0, 10 * RATE, 0)).toBeLessThan(1e-6);
    }
  });
});
