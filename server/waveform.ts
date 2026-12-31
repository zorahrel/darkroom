import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeMono } from "./editBeats.ts";

/**
 * The waveform the timeline draws on an audio piece: the peak of every 1/RATE s of the
 * WHOLE source, measured once by one ffmpeg decode and cached on disk by path, size and
 * mtime (as the filmstrip is). A piece only picks its window out of it, so a cut, a trim or
 * a slip never asks the server again.
 */

/** Peaks per second: 5 ms each, one peak every 12 px at the timeline's deepest zoom. */
export const WAVE_RATE = 200;
const SR = 22050;
/** Bump when the shape changes, so old cache entries are not read. */
const VERSION = 1;

export type Waveform = {
  rate: number;
  /** Source length in seconds. */
  duration: number;
  /** One byte per peak (0..255 = 0..1 of full scale), base64. */
  peaks: string;
};

/** Peaks of `x` (mono, `sr` Hz), `rate` per second, as bytes 0..255. Pure. */
export function peaksOf(x: Float32Array, sr: number, rate: number): Uint8Array {
  const per = sr / rate;
  const n = Math.ceil(x.length / per);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = Math.floor(i * per), end = Math.min(x.length, Math.floor((i + 1) * per)); j < end; j++) {
      const v = Math.abs(x[j]!);
      if (v > m) m = v;
    }
    out[i] = Math.round(Math.min(1, m) * 255);
  }
  return out;
}

const inFlight = new Map<string, Promise<Waveform>>();

export async function waveform(path: string, cacheDir: string): Promise<Waveform> {
  const st = statSync(path);
  const key = createHash("sha1").update(`${VERSION}:${path}:${st.size}:${Math.round(st.mtimeMs)}`).digest("hex").slice(0, 16);
  const file = join(cacheDir, `${key}.json`);
  if (existsSync(file)) {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as Waveform;
    } catch {
      // A broken entry is measured again.
    }
  }
  const running = inFlight.get(key);
  if (running) return running;
  const job = (async () => {
    const x = await decodeMono(path, SR);
    const w: Waveform = { rate: WAVE_RATE, duration: Math.round((x.length / SR) * 1e6) / 1e6, peaks: Buffer.from(peaksOf(x, SR, WAVE_RATE)).toString("base64") };
    try {
      mkdirSync(cacheDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(w));
      renameSync(tmp, file);
    } catch {
      // A read-only cache still answers.
    }
    return w;
  })();
  inFlight.set(key, job);
  try {
    return await job;
  } finally {
    inFlight.delete(key);
  }
}
