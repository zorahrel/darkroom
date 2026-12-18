/**
 * Sound of the montage preview with Web Audio: the music from its offset, with its gain and
 * fades, plus the pieces of the audio tracks. Only the stretch the plan uses is decoded.
 * While playing, the AudioContext clock is the master clock of the preview (the picture
 * follows the sound, never the other way); scrubbing is silent.
 *
 * Known difference: an audio piece at speed != 1 plays with its pitch shifted here
 * (playbackRate), while the render keeps the pitch (atempo).
 */
import { ALL_FORMATS, AudioBufferSink, Input, UrlSource } from "mediabunny";
import { itemFrames, itemStartFrame, planDuration, type EditPlan, type SourceRef } from "../../../../../shared/editPlan";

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

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** Envelope of a voice at its local second `t` (afade is linear: `tri`). */
function envelope(v: Voice, t: number): number {
  const len = v.end - v.start;
  if (t < 0 || t >= len) return 0;
  let g = v.gain;
  if (v.fadeIn) g *= clamp01(t / v.fadeIn);
  if (v.fadeOut) g *= clamp01((len - t) / v.fadeOut);
  return g;
}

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
  private loadKey = "";
  /** Bumped by every start/stop: a start that resumes the context late must not sound. */
  private generation = 0;
  ready: Promise<void> = Promise.resolve();

  /** Every voice goes through here; at 0 when the page runs muted (see `previewMuted`). */
  private readonly master: GainNode;

  constructor() {
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    this.master = this.ctx.createGain();
    this.master.gain.value = previewMuted() ? 0 : 1;
    this.master.connect(this.ctx.destination);
  }

  /** (Re)load what the plan plays; cheap when the audio part of the plan did not change. */
  load(plan: EditPlan, mediaUrl: (ref: SourceRef) => string) {
    const D = planDuration(plan);
    const audioItems = plan.tracks.filter((t) => t.kind === "audio").flatMap((t) => t.items);
    const key = JSON.stringify([plan.music, audioItems, plan.fps, D]);
    if (key === this.loadKey) return this.ready;
    this.loadKey = key;
    this.ready = (async () => {
      const voices: Voice[] = [];
      if (plan.music) {
        const m = plan.music;
        // Half a second past the end, as the render reads it.
        const buffer = await decodeRange(this.ctx, mediaUrl(m.source), m.offset, m.offset + D + 0.5);
        voices.push({ buffer, start: 0, end: D, speed: 1, gain: m.gain, fadeIn: m.fadeIn ?? 0, fadeOut: m.fadeOut ?? 0 });
      }
      for (const it of audioItems) {
        const buffer = await decodeRange(this.ctx, mediaUrl(it.source), it.in, it.out + 0.1);
        const start = itemStartFrame(it, plan.fps) / plan.fps;
        voices.push({
          buffer, start, end: start + itemFrames(it, plan.fps) / plan.fps, speed: it.speed,
          gain: it.gain ?? 1, fadeIn: it.effects.fadeIn ?? 0, fadeOut: it.effects.fadeOut ?? 0,
        });
      }
      if (this.loadKey === key) this.voices = voices;
    })();
    return this.ready;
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
