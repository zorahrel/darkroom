/**
 * The montage preview engine, without React: opens the plan's sources, maps every output
 * frame to source frames with `frameState` (shared with the ffmpeg render), draws it on a
 * canvas at the plan's resolution, and plays it on the audio clock.
 */
import {
  frameState, planDuration, sourceKey, videoSegments,
  type EditPlan, type FrameLayer, type SourceInfo, type SourceRef, type VideoSegment,
} from "../../../../../shared/editPlan";
import { PreviewAudio } from "./audio";
import { composeFrame } from "./compose";
import { hasWebCodecs, VideoElementFrames, WebCodecsFrames, type FrameSource, type Wanted } from "./frames";

export type EngineMode = "webcodecs" | "video";

export type EngineStats = {
  /** Last paused seek: request to pixels on the canvas, ms. */
  lastSeekMs: number;
  /** Frames drawn and frames the clock skipped since play started. */
  drawn: number;
  skipped: number;
  /** Seconds of play since start, for an fps figure. */
  playSeconds: number;
  /** Picture time minus heard time at the last drawn frame, seconds. */
  avOffset: number;
  /** Mean and worst of that offset over the frames drawn on the audio clock. */
  avMean: number;
  avWorst: number;
  avFrames: number;
};

type Opened = { key: string; src: Promise<FrameSource>; resolved: FrameSource | null; fallback: boolean; failed: boolean };

/** Why the preview is on <video>: no WebCodecs at all, or a source WebCodecs cannot read. */
export type FallbackReason = "no-webcodecs" | "source" | null;

export class PreviewEngine {
  private ctx: CanvasRenderingContext2D;
  private plan: EditPlan | null = null;
  private segments: VideoSegment[] = [];
  private infos: Record<string, SourceInfo | null> = {};
  private opened = new Map<string, Opened>();
  private seekToken = 0;
  private lastT = 0;
  private seeking = 0;
  private raf = 0;
  private audio: PreviewAudio | null = null;
  private play: { t0: number; perf0: number; rate: number; onTime: (t: number) => void; onEnded: () => void; lastFrame: number; lastPrefetch: number } | null = null;
  private inflight = false;
  private disposed = false;
  private webcodecs: boolean;
  mode: EngineMode;
  fallbackReason: FallbackReason = null;
  stats: EngineStats = { lastSeekMs: 0, drawn: 0, skipped: 0, playSeconds: 0, avOffset: 0, avMean: 0, avWorst: 0, avFrames: 0 };
  /** Called when the mode changes (a source fell back to <video>). */
  onMode?: (m: EngineMode) => void;

  constructor(
    private canvas: HTMLCanvasElement,
    private mediaUrl: (ref: SourceRef) => string,
    opts: { forceFallback?: boolean } = {},
  ) {
    const ctx = canvas.getContext("2d", { alpha: false, desynchronized: false });
    if (!ctx) throw new Error("canvas 2D non disponibile");
    this.ctx = ctx;
    this.webcodecs = !opts.forceFallback && hasWebCodecs();
    this.mode = this.webcodecs ? "webcodecs" : "video";
    if (!this.webcodecs) this.fallbackReason = "no-webcodecs";
  }

  get duration(): number {
    return this.plan ? planDuration(this.plan) : 0;
  }

  setPlan(plan: EditPlan, sources: Record<string, SourceInfo | null>) {
    this.plan = plan;
    this.infos = sources;
    this.segments = videoSegments(plan);
    if (this.canvas.width !== plan.width || this.canvas.height !== plan.height) {
      this.canvas.width = plan.width;
      this.canvas.height = plan.height;
    }
    const refs = new Map<string, SourceRef>();
    for (const tr of plan.tracks) if (tr.kind === "video") for (const it of tr.items) refs.set(sourceKey(it.source), it.source);
    for (const [k, o] of this.opened) {
      if (!refs.has(k)) {
        void o.src.then((s) => s.dispose(), () => undefined);
        this.opened.delete(k);
      }
    }
    for (const [k, ref] of refs) if (!this.opened.has(k)) this.open(k, ref);
    if (this.audio) void this.audio.load(plan, this.mediaUrl);
  }

  private open(key: string, ref: SourceRef) {
    const url = this.mediaUrl(ref);
    const fps = this.infos[key]?.fps ?? null;
    const o: Opened = { key, src: Promise.resolve(null as unknown as FrameSource), resolved: null, fallback: !this.webcodecs, failed: false };
    o.src = (async () => {
      if (this.webcodecs) {
        try {
          return await WebCodecsFrames.open(url, fps);
        } catch (e) {
          // Only this source goes to <video>; the others stay on WebCodecs.
          console.warn("[preview] WebCodecs non apre la sorgente, uso <video>", key, e);
          o.fallback = true;
          this.mode = "video";
          this.fallbackReason = "source";
          this.onMode?.("video");
        }
      }
      return VideoElementFrames.open(url, fps);
    })();
    void o.src.then((s) => {
      if (this.disposed || this.opened.get(key) !== o) return s.dispose();
      o.resolved = s;
      this.prefetchFrom(this.play ? this.clockTime() : this.lastT);
      this.redrawIfIdle();
    }, (e) => {
      // Drawn as black from now on, rather than holding every frame hostage.
      o.failed = true;
      console.error("[preview] sorgente non apribile", key, e);
      this.redrawIfIdle();
    });
    this.opened.set(key, o);
  }

  /** A source finished opening: show the frame under the playhead, unless a seek is on it. */
  private redrawIfIdle() {
    if (!this.play && this.seeking === 0 && !this.disposed) void this.seek(this.lastT);
  }

  /** Source frame index a layer needs from its source. */
  private indexFor(layer: FrameLayer, src: FrameSource): number {
    if (layer.sourceFrame !== null) return layer.sourceFrame;
    const fps = src.frameCount / Math.max(1e-6, this.infos[sourceKey(layer.sourceRef)]?.duration ?? 1);
    // Nearest source frame, as frameState picks it when the rate is known.
    return Math.max(0, Math.round(layer.sourceTime * fps - 1e-6));
  }

  private stateAt(t: number) {
    const plan = this.plan!;
    return frameState(plan, t, {
      segments: this.segments,
      sourceFps: (ref) => this.infos[sourceKey(ref)]?.fps ?? null,
    });
  }

  private layersOf(state: ReturnType<PreviewEngine["stateAt"]>): FrameLayer[] {
    return [state.base, state.over?.layer ?? null].filter((x): x is FrameLayer => !!x);
  }

  /** Draw synchronously if every layer's frame is decoded; false otherwise. */
  /**
   * Draw synchronously if every layer's frame is ready: "exact" when all are the frames
   * asked for, "loose" when a <video> source stood in with the nearest it had (playback
   * only), null (nothing drawn, canvas untouched) when something must be decoded first.
   */
  private tryDraw(state: ReturnType<PreviewEngine["stateAt"]>, loose = false): "exact" | "loose" | null {
    if (this.disposed) return "exact";
    let result: "exact" | "loose" = "exact";
    for (const l of this.layersOf(state)) {
      const o = this.opened.get(sourceKey(l.sourceRef));
      if (!o || o.failed) continue; // failed to open: drawn as black, it does not hold the picture
      if (!o.resolved) return null;
      const idx = this.indexFor(l, o.resolved);
      if (o.resolved.has(idx)) continue;
      if (loose && o.resolved.has(idx, true)) result = "loose";
      else return null;
    }
    // peek() hands out frames that live until the next peek on the same source, so each
    // layer is fetched right when compose draws it.
    composeFrame(this.ctx, this.plan!, state, (l) => {
      const src = this.opened.get(sourceKey(l.sourceRef))?.resolved;
      return src ? src.peek(this.indexFor(l, src), loose) : null;
    });
    return result;
  }

  /** Decode what a frame needs (no drawing). */
  private async fetch(state: ReturnType<PreviewEngine["stateAt"]>, stale?: () => boolean) {
    // One layer after the other: two layers of the same source share its decoder.
    for (const l of this.layersOf(state)) {
      const o = this.opened.get(sourceKey(l.sourceRef));
      if (!o) continue;
      const src = await o.src.catch(() => null);
      if (src) await src.frame(this.indexFor(l, src), stale).catch((e) => console.warn("[preview]", e));
    }
  }

  /**
   * Show the exact frame at timeline second `t` (paused). Rapid calls coalesce: only the
   * latest one is drawn, so a scrub never queues up stale frames.
   */
  async seek(t: number): Promise<void> {
    if (!this.plan) return;
    const token = ++this.seekToken;
    this.lastT = t;
    const t0 = performance.now();
    const state = this.stateAt(Math.min(t, Math.max(0, this.duration - 1e-6)));
    if (!this.tryDraw(state)) {
      this.seeking++;
      try {
        await this.fetch(state, () => token !== this.seekToken || this.disposed);
      } finally {
        this.seeking--;
      }
      if (token !== this.seekToken || this.disposed) return;
      this.tryDraw(state);
    }
    this.stats.lastSeekMs = performance.now() - t0;
    if (!this.play) this.prefetchFrom(t);
  }

  /**
   * Ask each source to decode every frame the plan needs, starting at the playhead and
   * wrapping round, so what comes next is ready first and a jump back is cached too. Each
   * call replaces the previous request; the cache budget decides how much really stays.
   */
  private prefetchFrom(t: number) {
    if (!this.plan) return;
    const fps = this.plan.fps;
    const total = Math.round(this.duration * fps);
    const from = Math.min(total, Math.max(0, Math.floor(t * fps)));
    const want = new Map<string, Wanted[]>();
    let order = 0;
    const push = (f: number) => {
      const st = this.stateAt(f / fps);
      for (const l of this.layersOf(st)) {
        const k = sourceKey(l.sourceRef);
        const src = this.opened.get(k)?.resolved;
        if (!src) continue;
        const arr = want.get(k) ?? [];
        arr.push({ index: this.indexFor(l, src), order });
        want.set(k, arr);
      }
      order++;
    };
    for (let f = from; f < total; f++) push(f);
    for (let f = 0; f < from; f++) push(f);
    for (const [k, idx] of want) this.opened.get(k)?.resolved?.prefetch(idx);
  }

  private clockTime(): number {
    const p = this.play!;
    const heard = this.audio?.hasSound ? this.audio.now() : null;
    if (heard !== null && heard !== undefined) return heard;
    return p.t0 + ((performance.now() - p.perf0) / 1000) * p.rate;
  }

  /** Start playing from `t` at `rate`; the audio clock leads when there is sound. */
  async start(t: number, rate: number, onTime: (t: number) => void, onEnded: () => void) {
    this.stop();
    if (!this.plan) return;
    if (!this.audio) {
      this.audio = new PreviewAudio();
      void this.audio.load(this.plan, this.mediaUrl);
    }
    this.audio.unlock();
    this.play = { t0: t, perf0: performance.now(), rate, onTime, onEnded, lastFrame: -1, lastPrefetch: -1 };
    this.stats = { ...this.stats, drawn: 0, skipped: 0, playSeconds: 0, avOffset: 0, avMean: 0, avWorst: 0, avFrames: 0 };
    const token = this.play;
    // Do not let a slow first decode of the music hold the picture: start silent, then join.
    const audio = this.audio;
    const plan = this.plan;
    // A load that failed earlier is retried here, so play is never silent for good.
    const audioReady = audio.ready.catch(() => audio.load(plan, this.mediaUrl)).then(async () => {
      if (this.play !== token) return;
      await this.audio!.start(() => this.clockTime(), rate);
    });
    audioReady.catch((err) => console.warn("[edit] music did not start:", err));
    this.prefetchFrom(t);
    const tick = () => {
      if (this.play !== token) return;
      const now = this.clockTime();
      const end = this.duration;
      if (now >= end) {
        void this.seek(end - 1e-6);
        this.stop();
        token.onTime(end);
        token.onEnded();
        return;
      }
      const fps = this.plan!.fps;
      const f = Math.floor(now * fps + 1e-6);
      if (f !== token.lastFrame) {
        const state = this.stateAt(now);
        const drawn = this.tryDraw(state, true);
        if (drawn) {
          if (token.lastFrame >= 0 && f > token.lastFrame + 1) this.stats.skipped += f - token.lastFrame - 1;
          token.lastFrame = f;
          this.stats.drawn++;
          const heard = this.audio?.now();
          if (heard !== null && heard !== undefined) {
            // Start of the frame now on canvas minus the instant being heard.
            const off = f / fps - heard;
            const st = this.stats;
            st.avOffset = off;
            st.avMean = (st.avMean * st.avFrames + off) / (st.avFrames + 1);
            st.avFrames++;
            if (Math.abs(off) > Math.abs(st.avWorst)) st.avWorst = off;
          }
        }
        if (drawn !== "exact" && !this.inflight) {
          this.inflight = true;
          void this.fetch(state).finally(() => {
            this.inflight = false;
          });
        }
        if (f - token.lastPrefetch >= fps / 2) {
          token.lastPrefetch = f;
          this.prefetchFrom(now);
        }
      }
      this.stats.playSeconds = (performance.now() - token.perf0) / 1000;
      token.onTime(now);
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  /** Current play position (for a rate change without a jump). */
  get position(): number | null {
    return this.play ? this.clockTime() : null;
  }

  stop() {
    cancelAnimationFrame(this.raf);
    this.play = null;
    this.audio?.stop();
  }

  dispose() {
    this.disposed = true;
    this.seekToken++;
    this.stop();
    this.audio?.dispose();
    this.audio = null;
    for (const o of this.opened.values()) void o.src.then((s) => s.dispose(), () => undefined);
    this.opened.clear();
  }
}
