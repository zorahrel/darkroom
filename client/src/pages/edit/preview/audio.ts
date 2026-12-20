/**
 * Sound of the montage preview with Web Audio: the pieces of the audio tracks (the music is
 * one of them), from the same list the render mixes (`audioVoices` in shared/editPlan.ts),
 * with the same gain and linear fades (`voiceLevel`). Only the stretch the plan uses is decoded.
 * While playing, the AudioContext clock is the master clock of the preview (the picture
 * follows the sound, never the other way); scrubbing is silent.
 *
 * Known difference: an audio piece at speed != 1 plays with its pitch shifted here
 * (playbackRate), while the render keeps the pitch (atempo).
 */
import { ALL_FORMATS, AudioBufferSink, Input, UrlSource } from "mediabunny";
import { audioVoices, voiceLevel, type EditPlan, type SourceRef } from "../../../../../shared/editPlan";

/** One scheduled sound: `buffer` starts at timeline second `start` and plays at `speed`. */
type Voice = {
  buffer: AudioBuffer;
  start: number;
  end: number;
  speed: number;
  gain: number;
  fadeIn: number;
  fadeOut: number;
};

/** Decode source seconds [from, to) into one AudioBuffer. */
async function decodeRange(ctx: BaseAudioContext, url: string, from: number, to: number): Promise<AudioBuffer> {
  try {
    const input = new Input({ source: new UrlSource(url), formats: ALL_FORMATS });
    try {
      const track = await input.getPrimaryAudioTrack();
      if (!track || !(await track.canDecode())) throw new Error("no decodable audio track");
      const sink = new AudioBufferSink(track);
      const rate = track.sampleRate;
      const channels = track.numberOfChannels;
      const out = ctx.createBuffer(channels, Math.max(1, Math.ceil((to - from) * rate)), rate);
      for await (const { buffer, timestamp } of sink.buffers(from, to)) {
        // Sample-exact placement: a chunk that starts before `from` is cut at `from`.
        const at = Math.round((timestamp - from) * rate);
        const skip = Math.max(0, -at);
        for (let c = 0; c < Math.min(channels, buffer.numberOfChannels); c++) {
          const src = buffer.getChannelData(c).subarray(skip);
          const dst = out.getChannelData(c);
          const n = Math.min(src.length, dst.length - Math.max(0, at));
          if (n > 0) dst.set(src.subarray(0, n), Math.max(0, at));
        }
      }
      return out;
    } finally {
      input.dispose();
    }
  } catch {
    // No WebCodecs (or a codec it lacks): the browser's own decoder, whole file, then cut.
    const whole = await ctx.decodeAudioData(await (await fetch(url)).arrayBuffer());
    const a = Math.floor(from * whole.sampleRate);
    const b = Math.min(whole.length, Math.ceil(to * whole.sampleRate));
    const out = ctx.createBuffer(whole.numberOfChannels, Math.max(1, b - a), whole.sampleRate);
    for (let c = 0; c < whole.numberOfChannels; c++) out.getChannelData(c).set(whole.getChannelData(c).subarray(a, b));
    return out;
  }
}

/** Envelope of a voice at its local second `t`: the render's volume and afade, shared. */
const envelope = (v: Voice, t: number): number => voiceLevel(v, t, v.end - v.start);

/**
 * Tests must never reach the speakers of the Mac someone is working at: automated browsers
 * (navigator.webdriver), `?muted=1` in the URL or localStorage `darkroom.mute = "1"` keep the
 * whole chain running, clock included, with the master gain at 0.
 */
export function previewMuted(): boolean {
  if (typeof window === "undefined") return true;
  if (navigator.webdriver) return true;
  if (new URLSearchParams(window.location.search).get("muted") === "1") return true;
  try {
    return window.localStorage.getItem("darkroom.mute") === "1";
  } catch {
    return false;
  }
}

export class PreviewAudio {
  readonly ctx: AudioContext;
  private voices: Voice[] = [];
  private playing: { nodes: AudioScheduledSourceNode[]; ctxStart: number; t0: number; rate: number } | null = null;
  private loadKey: string | null = "";
  /** Bumped by every start/stop: a start that resumes the context late must not sound. */
  private generation = 0;
  ready: Promise<void> = Promise.resolve();

  /** Decoded windows by source and range: a cut or a gain change does not decode again. */
  private decoded = new Map<string, Promise<AudioBuffer>>();
  /** Every voice goes through here; at 0 when the page runs muted (see `previewMuted`). */
  private readonly master: GainNode;

  constructor() {
    // iPhone: without this the ring/silent switch silences Web Audio (a <video> would still sound).
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (session) session.type = "playback";
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    this.master = this.ctx.createGain();
    this.master.gain.value = previewMuted() ? 0 : 1;
    this.master.connect(this.ctx.destination);
  }

  private decode(url: string, from: number, to: number): Promise<AudioBuffer> {
    const k = `${url}|${from}|${to}`;
    let p = this.decoded.get(k);
    if (!p) {
      p = decodeRange(this.ctx, url, from, to);
      p.catch(() => this.decoded.delete(k));
      if (this.decoded.size > 32) this.decoded.delete(this.decoded.keys().next().value!);
      this.decoded.set(k, p);
    }
    return p;
  }

  /** (Re)load what the plan plays; cheap when the audio part of the plan did not change. */
  load(plan: EditPlan, mediaUrl: (ref: SourceRef) => string) {
    const list = audioVoices(plan);
    const key = JSON.stringify([list, plan.fps]);
    if (key === this.loadKey) return this.ready;
    this.loadKey = key;
    this.ready = (async () => {
      const voices: Voice[] = [];
      for (const v of list) {
        // A tenth of a second past `out`, as the render reads it.
        const buffer = await this.decode(mediaUrl(v.source), v.in, v.out + 0.1);
        voices.push({
          buffer, start: v.start, end: v.start + v.frames / plan.fps, speed: v.speed,
          gain: v.gain, fadeIn: v.fadeIn, fadeOut: v.fadeOut,
        });
      }
      if (this.loadKey === key) this.voices = voices;
    })();
    // A failed decode (server restarting, a fetch cut short) must not stick: with the key kept,
    // every later load of the same plan handed back the same rejected promise and play stayed
    // silent until a reload.
    this.ready.catch((err) => {
      console.warn("[edit] music not loaded, will retry on play:", err);
      if (this.loadKey === key) this.loadKey = null;
    });
    return this.ready;
  }

  /**
   * Wake the context inside the click that asked to play. Safari (and every iOS browser) only
   * lets a context start within the user gesture, and `start()` runs later, after the music is
   * decoded: resumed there, the context stays suspended and the preview plays silent.
   */
  unlock() {
    if (this.ctx.state === "running") return;
    void this.ctx.resume();
    const tick = this.ctx.createBufferSource();
    tick.buffer = this.ctx.createBuffer(1, 1, this.ctx.sampleRate);
    tick.connect(this.ctx.destination);
    tick.start();
  }

  get hasSound(): boolean {
    return this.voices.length > 0;
  }

  /** Seconds between the context clock and what reaches the ear. */
  get latency(): number {
    return (this.ctx.baseLatency || 0) + (this.ctx.outputLatency || 0);
  }

  /**
   * Start sounding at `rate` (pitch follows rate, as a shuttle does). `at()` is the timeline
   * second the picture shows right now: the sound is scheduled so that what is heard joins
   * that clock without a jump, and from then on `now()` is the clock.
   */
  async start(at: () => number, rate: number) {
    this.stop();
    const gen = this.generation;
    if (this.ctx.state !== "running") await this.ctx.resume();
    if (gen !== this.generation) return; // paused or restarted while the context woke up
    const lead = 0.03;
    const ctxStart = this.ctx.currentTime + lead;
    const t0 = at() + (lead + this.latency) * rate;
    const nodes: AudioScheduledSourceNode[] = [];
    for (const v of this.voices) {
      if (t0 >= v.end) continue;
      const local = Math.max(0, t0 - v.start);
      const when = ctxStart + Math.max(0, v.start - t0) / rate;
      const src = this.ctx.createBufferSource();
      src.buffer = v.buffer;
      src.playbackRate.value = v.speed * rate;
      const g = this.ctx.createGain();
      // Envelope as ramps between its corners, in context time.
      const len = v.end - v.start;
      const corners = [local, v.fadeIn, len - v.fadeOut, len].filter((x) => x >= local && x <= len);
      corners.sort((a, b) => a - b);
      g.gain.setValueAtTime(envelope(v, local), when);
      for (const c of corners) {
        if (c <= local) continue;
        g.gain.linearRampToValueAtTime(envelope(v, Math.min(c, len - 1e-6)), when + (c - local) / rate);
      }
      src.connect(g).connect(this.master);
      src.start(when, local * v.speed, (len - local) * v.speed);
      nodes.push(src);
    }
    this.playing = { nodes, ctxStart, t0, rate };
  }

  /** Timeline second being HEARD now, or null when not playing. */
  now(): number | null {
    const p = this.playing;
    if (!p) return null;
    return p.t0 + (this.ctx.currentTime - this.latency - p.ctxStart) * p.rate;
  }

  stop() {
    this.generation++;
    if (!this.playing) return;
    for (const n of this.playing.nodes) {
      try {
        n.stop();
      } catch {
        // already ended
      }
      n.disconnect();
    }
    this.playing = null;
  }

  dispose() {
    this.stop();
    void this.ctx.close();
  }
}
