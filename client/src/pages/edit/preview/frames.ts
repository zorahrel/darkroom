/**
 * Frame sources for the montage preview: hand out the exact decoded frame of a source by
 * index, fast enough to scrub. Two implementations:
 *
 * - `WebCodecsFrames` decodes with mediabunny (WebCodecs) and keeps a byte-budgeted cache
 *   of decoded frames. The cache is the point: the drago clips have a keyframe every 7 s,
 *   so a cold seek decodes up to ~170 frames; a cached frame draws in a millisecond.
 * - `VideoElementFrames` is the fallback without WebCodecs: a hidden <video> and a seek
 *   per frame. Slower, but it shows the right frame.
 */
import { ALL_FORMATS, Input, UrlSource, VideoSampleSink, type InputVideoTrack, type VideoSample } from "mediabunny";

/** Something drawImage can take, with its pixel size. Valid until the next call to `frame`. */
export type Drawable = { image: CanvasImageSource; width: number; height: number; release?: () => void };

export interface FrameSource {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  /** The frame at `index` (clamped to the source), decoding it if needed. */
  frame(index: number): Promise<Drawable | null>;
  /** The frame at `index` only if it is already decoded (no wait), for the playback loop. */
  peek(index: number): Drawable | null;
  /** Decode these frames in the background, in this order (replaces the previous request). */
  prefetch(indices: number[]): void;
  dispose(): void;
}

// ---- WebCodecs ---------------------------------------------------------------

type CachedFrame = {
  data: Uint8Array;
  init: VideoFrameBufferInit;
  bytes: number;
  used: number;
};

/** Decoded frames kept for every source together. 480x848 I420 is 0.6 MB a frame. */
const CACHE_BUDGET = 400 * 1024 * 1024;
let cacheBytes = 0;
const allSources = new Set<WebCodecsFrames>();
let clock = 0;

function evictUntilFits(extra: number, keep: WebCodecsFrames, keepIndex: number) {
  while (cacheBytes + extra > CACHE_BUDGET) {
    let victim: { src: WebCodecsFrames; idx: number; used: number } | null = null;
    for (const src of allSources) {
      for (const [idx, c] of src.cache) {
        if (src === keep && idx === keepIndex) continue;
        if (src.isWanted(idx)) continue;
        if (!victim || c.used < victim.used) victim = { src, idx, used: c.used };
      }
    }
    if (!victim) {
      // Everything cached is wanted: drop the least recent anyway.
      for (const src of allSources) for (const [idx, c] of src.cache) {
        if (src === keep && idx === keepIndex) continue;
        if (!victim || c.used < victim.used) victim = { src, idx, used: c.used };
      }
    }
    if (!victim) return;
    victim.src.drop(victim.idx);
  }
}

export const hasWebCodecs = (): boolean =>
  typeof window !== "undefined" && "VideoDecoder" in window && "VideoFrame" in window;

export class WebCodecsFrames implements FrameSource {
  width = 0;
  height = 0;
  frameCount = 0;
  readonly cache = new Map<number, CachedFrame>();
  private input: Input | null = null;
  private track: InputVideoTrack | null = null;
  private sink: VideoSampleSink | null = null;
  private firstTs = 0;
  private fps = 24;
  /** A running sequential decode: the cheap way forward through a GOP. */
  private cursor: { iter: AsyncGenerator<VideoSample, void, unknown>; next: number } | null = null;
  /** One decode at a time per source (mediabunny sinks are not reentrant-friendly). */
  private chain: Promise<unknown> = Promise.resolve();
  private wanted = new Set<number>();
  private queue: number[] = [];
  private prefetching = false;
  private disposed = false;
  /** Frames handed out as VideoFrames, closed on the next frame() / peek() of the same source. */
  private live: VideoFrame | null = null;

  private constructor(private url: string) {
    allSources.add(this);
  }

  static async open(url: string, fps: number | null): Promise<WebCodecsFrames> {
    const s = new WebCodecsFrames(url);
    s.input = new Input({ source: new UrlSource(url), formats: ALL_FORMATS });
    const track = await s.input.getPrimaryVideoTrack();
    if (!track) throw new Error(`nessuna traccia video in ${url}`);
    if (!(await track.canDecode())) throw new Error(`il browser non decodifica ${track.codec ?? "questo codec"}`);
    s.track = track;
    s.sink = new VideoSampleSink(track);
    s.width = track.displayWidth;
    s.height = track.displayHeight;
    s.firstTs = await track.getFirstTimestamp();
    if (fps && fps > 0) s.fps = fps;
    else {
      const stats = await track.computePacketStats(100);
      s.fps = stats.averagePacketRate || 24;
    }
    const dur = await track.computeDuration();
    s.frameCount = Math.max(1, Math.round((dur - s.firstTs) * s.fps));
    return s;
  }

  isWanted(i: number): boolean {
    return this.wanted.has(i);
  }

  drop(i: number) {
    const c = this.cache.get(i);
    if (!c) return;
    this.cache.delete(i);
    cacheBytes -= c.bytes;
  }

  private clampIndex(i: number): number {
    return Math.min(this.frameCount - 1, Math.max(0, i));
  }

  private indexOf(sample: VideoSample): number {
    return Math.round((sample.timestamp - this.firstTs) * this.fps);
  }

  private async store(sample: VideoSample): Promise<number> {
    const idx = this.indexOf(sample);
    if (this.cache.has(idx)) return idx;
    const vf = sample.toVideoFrame();
    try {
      const size = vf.allocationSize();
      evictUntilFits(size, this, idx);
      const data = new Uint8Array(size);
      const layout = await vf.copyTo(data);
      const init: VideoFrameBufferInit = {
        format: vf.format!,
        codedWidth: vf.codedWidth,
        codedHeight: vf.codedHeight,
        timestamp: vf.timestamp,
        layout,
        visibleRect: vf.visibleRect
          ? { x: vf.visibleRect.x, y: vf.visibleRect.y, width: vf.visibleRect.width, height: vf.visibleRect.height }
          : undefined,
        displayWidth: vf.displayWidth,
        displayHeight: vf.displayHeight,
        colorSpace: vf.colorSpace.toJSON(),
      };
      this.cache.set(idx, { data, init, bytes: size, used: ++clock });
      cacheBytes += size;
    } finally {
      vf.close();
    }
    return idx;
  }

  /** Decode forward until `target` is cached; reuse the running cursor when it is close behind. */
  private async decodeTo(target: number): Promise<void> {
    if (!this.sink || this.disposed) return;
    const reuse = this.cursor && this.cursor.next <= target && target - this.cursor.next <= this.fps * 3;
    if (!reuse) {
      await this.cursor?.iter.return(undefined);
      // Start a little before the target only when it is cheap to fill the gap behind.
      const ts = this.firstTs + (target + 0.25) / this.fps;
      this.cursor = { iter: this.sink.samples(ts), next: target };
    }
    const cur = this.cursor!;
    for (;;) {
      const r = await cur.iter.next();
      if (r.done) {
        this.cursor = null;
        // Past the last frame: the render clones the last one (tpad), so do we.
        if (!this.cache.has(target)) this.frameCount = Math.min(this.frameCount, Math.max(1, target));
        return;
      }
      const sample = r.value;
      let idx: number;
      try {
        idx = await this.store(sample);
      } finally {
        sample.close();
      }
      cur.next = idx + 1;
      if (idx >= target) return;
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => undefined);
    return p;
  }

  private toDrawable(i: number): Drawable | null {
    const c = this.cache.get(i);
    if (!c) return null;
    c.used = ++clock;
    this.live?.close();
    const vf = new VideoFrame(c.data, c.init);
    this.live = vf;
    return { image: vf, width: vf.displayWidth, height: vf.displayHeight };
  }

  peek(index: number): Drawable | null {
    return this.toDrawable(this.clampIndex(index));
  }

  async frame(index: number): Promise<Drawable | null> {
    const i = this.clampIndex(index);
    if (!this.cache.has(i)) {
      await this.serial(() => (this.cache.has(i) ? Promise.resolve() : this.decodeTo(i)));
    }
    // A source that ended early: show its last decoded frame (the render clones it).
    let j = this.clampIndex(i);
    while (j > 0 && !this.cache.has(j)) j--;
    return this.toDrawable(j);
  }

  prefetch(indices: number[]): void {
    const clean = [...new Set(indices.map((i) => this.clampIndex(i)))];
    this.wanted = new Set(clean);
    this.queue = clean.filter((i) => !this.cache.has(i));
    if (!this.prefetching) void this.pump();
  }

  private async pump() {
    this.prefetching = true;
    try {
      while (!this.disposed && this.queue.length) {
        const i = this.queue.shift()!;
        if (this.cache.has(i)) continue;
        await this.serial(() => (this.cache.has(i) ? Promise.resolve() : this.decodeTo(i)));
        // Let a scrub request in between two prefetch steps.
        await new Promise((r) => setTimeout(r, 0));
      }
    } finally {
      this.prefetching = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.queue = [];
    void this.cursor?.iter.return(undefined);
    this.cursor = null;
    this.live?.close();
    this.live = null;
    for (const i of [...this.cache.keys()]) this.drop(i);
    allSources.delete(this);
    this.input?.dispose();
  }

  toString() {
    return `WebCodecsFrames(${this.url})`;
  }
}

// ---- <video> fallback ----------------------------------------------------------

export class VideoElementFrames implements FrameSource {
  width = 0;
  height = 0;
  frameCount = 0;
  private video: HTMLVideoElement;
  private shown = -1;
  private chain: Promise<unknown> = Promise.resolve();
  private pending: number | null = null;

  private constructor(url: string, private fps: number) {
    const v = document.createElement("video");
    v.muted = true;
    v.preload = "auto";
    v.playsInline = true;
    v.crossOrigin = "anonymous";
    v.src = url;
    this.video = v;
  }

  static async open(url: string, fps: number | null): Promise<VideoElementFrames> {
    const s = new VideoElementFrames(url, fps && fps > 0 ? fps : 24);
    await new Promise<void>((res, rej) => {
      s.video.addEventListener("loadeddata", () => res(), { once: true });
      s.video.addEventListener("error", () => rej(new Error(`il video ${url} non si apre`)), { once: true });
    });
    s.width = s.video.videoWidth;
    s.height = s.video.videoHeight;
    s.frameCount = Math.max(1, Math.round(s.video.duration * s.fps));
    return s;
  }

  private drawable(): Drawable {
    return { image: this.video, width: this.width, height: this.height };
  }

  peek(index: number): Drawable | null {
    return index === this.shown ? this.drawable() : null;
  }

  async frame(index: number): Promise<Drawable | null> {
    const i = Math.min(this.frameCount - 1, Math.max(0, index));
    if (i === this.shown) return this.drawable();
    // Coalesce: while a seek is running only the latest request is honoured.
    this.pending = i;
    const run = async () => {
      if (this.pending !== i) return;
      this.pending = null;
      const v = this.video;
      await new Promise<void>((res) => {
        const done = () => res();
        v.addEventListener("seeked", done, { once: true });
        // Middle of the frame: lands on it whatever the browser's rounding.
        v.currentTime = (i + 0.5) / this.fps;
      });
      this.shown = i;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    await p;
    return this.shown === i ? this.drawable() : null;
  }

  prefetch(): void {
    // A <video> holds one frame: nothing to prefetch.
  }

  dispose(): void {
    this.video.removeAttribute("src");
    this.video.load();
  }
}
