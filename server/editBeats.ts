import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";

/**
 * Tempo, beat grid, drops and waveform of a song, measured with ffmpeg + plain TypeScript.
 *
 * No Python and no numpy on purpose: a guard on the Mac refuses Python number crunching
 * under load, and the maths here is small (an energy envelope at ~170 Hz). The song is
 * decoded once to mono float PCM; everything else is arithmetic on that array.
 *
 * Method, chosen for electronic music with a steady grid:
 *  - onset strength = rise of log energy (full band + bass below ~150 Hz) per 5.8 ms hop;
 *  - tempo = autocorrelation candidates scored by a comb of beats over the whole song
 *    (see `estimateTempo` for the half/double rule);
 *  - phase = the comb offset that lands on the strongest onsets near the window in use;
 *  - drop = the largest jump of bass energy (dB), snapped to the grid when it is close.
 */

export const BEATS_ALGO = 2;
const SR = 22050;
const HOP = 128; // 5.8 ms at 22050 Hz
const RATE = SR / HOP;

export type SongAnalysis = {
  algo: number;
  /** Song length in seconds. */
  duration: number;
  bpm: number;
  /** First beat of the song, in song seconds (the grid is firstBeat + k * 60 / bpm). */
  firstBeat: number;
  /** Bass drops in song seconds, strongest first. `rise` is in dB. */
  drops: { t: number; rise: number }[];
  /** Peak amplitude (0..1) per 1/waveformRate seconds over the whole song. */
  waveformRate: number;
  waveform: number[];
};

/** Decode any audio (or the audio of a video) to mono float32 at 22050 Hz. */
export async function decodeMono(path: string, sr = SR): Promise<Float32Array> {
  const p = Bun.spawn(["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-vn", "-ac", "1", "-ar", String(sr), "-f", "f32le", "pipe:1"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [buf, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`ffmpeg non decodifica l'audio: ${err.slice(0, 200)}`);
  return new Float32Array(buf, 0, Math.floor(buf.byteLength / 4));
}

/** One-pole low-pass applied twice (12 dB/octave), good enough to isolate the kick and bass. */
export function lowpass(x: Float32Array, fc: number): Float32Array {
  const a = 1 - Math.exp((-2 * Math.PI * fc) / SR);
  const y = new Float32Array(x.length);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < x.length; i++) {
    s1 += a * (x[i]! - s1);
    s2 += a * (s1 - s2);
    y[i] = s2;
  }
  return y;
}

/** Log energy (dB) per hop, averaged over a window of `win` hops. */
export function energyDb(x: Float32Array, win: number): Float64Array {
  const n = Math.floor(x.length / HOP);
  const e = new Float64Array(n);
  for (let h = 0; h < n; h++) {
    let s = 0;
    for (let i = h * HOP, end = i + HOP; i < end; i++) s += x[i]! * x[i]!;
    e[h] = s / HOP;
  }
  const out = new Float64Array(n);
  let acc = 0;
  for (let h = 0; h < n; h++) {
    acc += e[h]!;
    if (h >= win) acc -= e[h - win]!;
    out[h] = 10 * Math.log10(acc / Math.min(h + 1, win) + 1e-10);
  }
  return out;
}

export function onsetStrength(full: Float64Array, bass: Float64Array): Float64Array {
  const n = full.length;
  const o = new Float64Array(n);
  for (let h = 2; h < n; h++) {
    o[h] = Math.max(0, full[h]! - full[h - 2]!) + Math.max(0, bass[h]! - bass[h - 2]!);
  }
  return o;
}

/** Mean onset strength on a comb of beats of period `p` hops starting at `phase`. */
export function combScore(o: Float64Array, p: number, phase: number, from = 0, to = o.length): number {
  let s = 0;
  let n = 0;
  const k0 = Math.ceil((from - phase) / p);
  for (let k = Math.max(0, k0); ; k++) {
    const i = Math.round(phase + k * p);
    if (i >= to) break;
    if (i >= from) {
      // The max over +-1 hop forgives a beat that lands between two hops.
      s += Math.max(o[i - 1] ?? 0, o[i]!, o[i + 1] ?? 0);
      n++;
    }
  }
  return n ? s / n : 0;
}

export function bestPhase(o: Float64Array, p: number, step: number, from = 0, to = o.length): { phase: number; score: number } {
  let best = { phase: 0, score: -1 };
  for (let ph = 0; ph < p; ph += step) {
    const s = combScore(o, p, ph, from, to);
    if (s > best.score) best = { phase: ph, score: s };
  }
  return best;
}

/** Mean of the onset strength at a random phase: what a comb scores when it hits nothing. */
function baseline(o: Float64Array): number {
  let s = 0;
  for (let i = 1; i < o.length - 1; i++) s += Math.max(o[i - 1]!, o[i]!, o[i + 1]!);
  return s / Math.max(1, o.length - 2);
}

/** Best comb score of a tempo within +-span BPM, searched in `step` BPM. */
function refineTempo(o: Float64Array, bpm: number, span: number, step: number, phaseStep: number): { bpm: number; score: number; phase: number } {
  let best = { bpm, score: -1, phase: 0 };
  for (let b = Math.max(MIN_BPM, bpm - span); b <= Math.min(MAX_BPM, bpm + span) + 1e-9; b += step) {
    const r = bestPhase(o, (60 * RATE) / b, phaseStep);
    if (r.score > best.score) best = { bpm: b, score: r.score, phase: r.phase };
  }
  return best;
}

const MIN_BPM = 60;
const MAX_BPM = 200;

/**
 * Tempo in BPM. Autocorrelation proposes candidates (its own peak is not trusted: on
 * Virtual Riot's 150 BPM half-time it peaks at 100, a 3:2 ghost); each candidate and its
 * double and half are scored by a comb of beats over the WHOLE song, where a tempo off by
 * a fraction drifts off the beats and loses. The comb favours the slowest grid whose beats
 * are strong (75 for a half-time 150), so the winner is doubled while the beats halfway
 * between its own still carry real energy (more than a quarter of the on-beat excess over
 * a random phase) and the double stays within 200 BPM.
 */
export function estimateTempo(o: Float64Array): number {
  const n = o.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += o[i]!;
  mean /= n;
  const acf: { bpm: number; s: number }[] = [];
  for (let bpm = MIN_BPM; bpm <= MAX_BPM; bpm += 0.5) {
    const lag = (60 * RATE) / bpm;
    const l0 = Math.floor(lag);
    const fr = lag - l0;
    let s = 0;
    for (let i = 0; i + l0 + 1 < n; i++) s += (o[i]! - mean) * (o[i + l0]! * (1 - fr) + o[i + l0 + 1]! * fr - mean);
    acf.push({ bpm, s });
  }
  const peaks = acf
    .filter((x, i) => x.s > (acf[i - 1]?.s ?? -Infinity) && x.s >= (acf[i + 1]?.s ?? -Infinity))
    .sort((a, b) => b.s - a.s)
    .slice(0, 5);
  const candidates = new Set<number>();
  for (const p of peaks) for (const m of [0.5, 1, 2]) {
    const b = p.bpm * m;
    if (b >= MIN_BPM && b <= MAX_BPM) candidates.add(b);
  }
  let best = { bpm: 120, score: -1, phase: 0 };
  for (const c of candidates) {
    const r = refineTempo(o, c, 1, 0.05, 2);
    if (r.score > best.score) best = r;
  }
  const base = baseline(o);
  for (;;) {
    const p = (60 * RATE) / best.bpm;
    const off = combScore(o, p, best.phase + p / 2);
    if (best.bpm * 2 > MAX_BPM || off - base < 0.25 * (best.score - base)) break;
    best = refineTempo(o, best.bpm * 2, 0.2, 0.05, 1);
  }
  const refined = refineTempo(o, best.bpm, 0.15, 0.01, 1).bpm;
  // Producers set whole BPM: a measure within 0.15 of an integer is that integer.
  return Math.abs(refined - Math.round(refined)) < 0.15 ? Math.round(refined) : Math.round(refined * 100) / 100;
}

function findDrops(bass: Float64Array, period: number, firstBeat: number): { t: number; rise: number }[] {
  const n = bass.length;
  const before = Math.round(1.0 * RATE);
  const after = Math.round(0.15 * RATE);
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i]! + bass[i]!;
  const avg = (a: number, b: number) => (prefix[b]! - prefix[a]!) / (b - a);
  const rises: { h: number; rise: number }[] = [];
  for (let h = before; h + after < n; h++) rises.push({ h, rise: avg(h, h + after) - avg(h - before, h) });
  rises.sort((a, b) => b.rise - a.rise);
  const picked: { t: number; rise: number }[] = [];
  for (const r of rises) {
    if (r.rise < 12 || picked.length >= 8) break;
    let t = r.h / RATE;
    if (picked.some((p) => Math.abs(p.t - t) < 8)) continue;
    // On the grid when the measure is within 60 ms of a beat: the drop IS a beat.
    const k = Math.round((t - firstBeat) / period);
    const onGrid = firstBeat + k * period;
    if (Math.abs(onGrid - t) < 0.06) t = onGrid;
    picked.push({ t: Math.round(t * 1000) / 1000, rise: Math.round(r.rise * 10) / 10 });
  }
  return picked;
}

/**
 * Full analysis of a song. `focus` = the window of the song the edit uses: the phase is
 * measured there, because that is where a beat a few ms off would show.
 */
export async function analyzeSong(path: string, focus?: { from: number; to: number }): Promise<SongAnalysis> {
  const x = await decodeMono(path);
  const full = energyDb(x, 4);
  const bassSig = energyDb(lowpass(x, 150), 4);
  const o = onsetStrength(full, bassSig);
  const bpm = estimateTempo(o);
  const p = (60 * RATE) / bpm;
  const from = focus ? Math.max(0, Math.floor((focus.from - 8) * RATE)) : 0;
  const to = focus ? Math.min(o.length, Math.ceil((focus.to + 8) * RATE)) : o.length;
  const { phase } = bestPhase(o, p, 0.25, from, to);
  const period = 60 / bpm;
  const firstBeat = Math.round(((phase / RATE) % period) * 1000) / 1000;

  const wfRate = 50;
  const per = Math.floor(SR / wfRate);
  const waveform: number[] = [];
  for (let i = 0; i < x.length; i += per) {
    let m = 0;
    for (let j = i, end = Math.min(x.length, i + per); j < end; j++) m = Math.max(m, Math.abs(x[j]!));
    waveform.push(Math.round(Math.min(1, m) * 1000) / 1000);
  }
  return {
    algo: BEATS_ALGO,
    duration: Math.round((x.length / SR) * 1000) / 1000,
    bpm,
    firstBeat,
    drops: findDrops(bassSig, period, firstBeat),
    waveformRate: wfRate,
    waveform,
  };
}

/**
 * Cached analysis, stored as `<song>.beats.json` next to the song and keyed by size,
 * mtime and algorithm version: a re-exported song or a better algorithm recomputes.
 */
export async function songAnalysis(path: string, focus?: { from: number; to: number }): Promise<SongAnalysis> {
  const st = statSync(path);
  const key = { algo: BEATS_ALGO, size: st.size, mtimeMs: Math.round(st.mtimeMs), focus: focus ?? null };
  const cachePath = `${path}.beats.json`;
  if (existsSync(cachePath)) {
    try {
      const c = JSON.parse(readFileSync(cachePath, "utf8")) as { key: typeof key; analysis: SongAnalysis };
      if (JSON.stringify(c.key) === JSON.stringify(key)) return c.analysis;
    } catch {
      // A broken cache is just recomputed.
    }
  }
  const analysis = await analyzeSong(path, focus);
  const tmp = `${cachePath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ key, analysis }));
    renameSync(tmp, cachePath);
  } catch {
    // Read-only folder: the analysis still answers, it is just not cached.
  }
  return analysis;
}

/** The song's beat grid moved onto the timeline (song second `offset` = timeline 0). */
export function timelineGrid(a: Pick<SongAnalysis, "bpm" | "firstBeat">, offset: number): { bpm: number; firstBeat: number } {
  const period = 60 / a.bpm;
  const fb = (((a.firstBeat - offset) % period) + period) % period;
  return { bpm: a.bpm, firstBeat: Math.round(fb * 1000) / 1000 };
}
