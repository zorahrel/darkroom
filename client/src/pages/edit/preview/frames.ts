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
import { ALL_FORMATS, Input, UrlSource, VideoSampleSink, type VideoSample } from "mediabunny";

/** Something drawImage can take, with its pixel size. Valid until the next call to `frame`. */
export type Drawable = { image: CanvasImageSource; width: number; height: number };

/** A frame wanted by the prefetch, with its place in the walk from the playhead (0 = next). */
export type Wanted = { index: number; order: number };

export interface FrameSource {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  /**
   * The frame at `index` (clamped to the source), decoding it if needed. `stale()` is asked
   * before a queued decode starts: a scrub that moved on skips the frames it left behind.
   */
  frame(index: number, stale?: () => boolean): Promise<Drawable | null>;
  /**
   * The frame at `index` if it is ready, without waiting. `loose` (playback) accepts the
   * nearest frame the source can show right now, when it cannot be exact in time.
   */
  peek(index: number, loose?: boolean): Drawable | null;
  /** True when `peek(index, loose)` would return a frame. */
  has(index: number, loose?: boolean): boolean;
  /** Decode these frames in the background, nearest first (replaces the previous request). */
  prefetch(wanted: Wanted[]): void;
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
/** Order of a frame nobody asked for (a frame decoded on the way to another). */
const UNWANTED = Number.POSITIVE_INFINITY;

/**
 * Make room for `extra` bytes for a frame of priority `order` (lower = needed sooner).
 * Victims: first frames nobody wants (least recent first), then wanted frames needed
 * LATER than this one (farthest first). Never a frame needed sooner: when only those are
 * left the answer is false and the caller does not cache.
 */
function makeRoom(extra: number, order: number): boolean {
  while (cacheBytes + extra > CACHE_BUDGET) {
    let loose: { src: WebCodecsFrames; idx: number; used: number } | null = null;
    let far: { src: WebCodecsFrames; idx: number; order: number } | null = null;
    for (const src of allSources) {
      for (const [idx, c] of src.cache) {
        const o = src.orderOf(idx);
        if (o === UNWANTED) {
          if (!loose || c.used < loose.used) loose = { src, idx, used: c.used };
        } else if (o > order && (!far || o > far.order)) far = { src, idx, order: o };
      }
    }
    const victim = loose ?? far;
    if (!victim) return false;
    victim.src.drop(victim.idx);
  }
  return true;
}

export const hasWebCodecs = (): boolean =>
  typeof window !== "undefined" && "VideoDecoder" in window && "VideoFrame" in window;

export class WebCodecsFrames implements FrameSource {
  width = 0;
  height = 0;
  frameCount = 0;
  readonly cache = new Map<number, CachedFrame>();
  private input: Input | null = null;
  private sink: VideoSampleSink | null = null;
  private firstTs = 0;
  private fps = 24;
  /** A running sequential decode: the cheap way forward through a GOP. */
  private cursor: { iter: AsyncGenerator<VideoSample, void, unknown>; next: number } | null = null;
  /** One decode at a time per source (one cursor, one decoder). */
  private chain: Promise<unknown> = Promise.resolve();
  private order = new Map<number, number>();
  private queue: Wanted[] = [];
  private prefetching = false;
  private disposed = false;
  /** The VideoFrame handed out last; closed when the next one is handed out. */
  private live: VideoFrame | null = null;

  private constructor() {
    allSources.add(this);
  }

  static async open(url: string, fps: number | null): Promise<WebCodecsFrames> {
    const s = new WebCodecsFrames();
    try {
      s.input = new Input({ source: new UrlSource(url), formats: ALL_FORMATS });
      const track = await s.input.getPrimaryVideoTrack();
      if (!track) throw new Error(`nessuna traccia video in ${url}`);
      if (!(await track.canDecode())) throw new Error(`il browser non decodifica ${track.codec ?? "questo codec"}`);
      s.sink = new VideoSampleSink(track);
      s.width = track.displayWidth;
      s.height = track.displayHeight;
      s.firstTs = await track.getFirstTimestamp();
      if (fps && fps > 0) s.fps = fps;
      else s.fps = (await track.computePacketStats(100)).averagePacketRate || 24;
      const dur = await track.computeDuration();
      s.frameCount = Math.max(1, Math.round((dur - s.firstTs) * s.fps));
      return s;
    } catch (e) {
      s.dispose();
      throw e;
    }
  }

  orderOf(i: number): number {
    return this.order.get(i) ?? UNWANTED;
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

  /**
   * Copy a decoded sample into the cache, if the budget lets a frame of its priority in:
   * the target of the decode has the caller's priority, a frame met on the way its own
   * (none, when the prefetch does not want it).
   */
  private async store(sample: VideoSample, target: number, order: number): Promise<number> {
    const idx = Math.round((sample.timestamp - this.firstTs) * this.fps);
    if (this.cache.has(idx)) return idx;
    const vf = sample.toVideoFrame();
    try {
      const size = vf.allocationSize();
      const prio = idx === target ? Math.min(order, this.orderOf(idx)) : this.orderOf(idx);
      if (!makeRoom(size, prio)) return idx;
      const data = new Uint8Array(size);
      const layout = await vf.copyTo(data);
      if (this.disposed || this.cache.has(idx)) return idx;
      // copyTo() with no rect copies the VISIBLE rect only, so the buffer is a frame of the
      // visible size. Declaring the decoder's coded size instead breaks wherever it pads
      // (Windows' decoder codes 480x848 as 480x864): plane 0 then overlaps plane 1 and the
      // VideoFrame constructor throws, leaving the monitor black.
      const rect = vf.visibleRect ?? { width: vf.codedWidth, height: vf.codedHeight };
      const init: VideoFrameBufferInit = {
        format: vf.format!,
        codedWidth: rect.width,
        codedHeight: rect.height,
        timestamp: vf.timestamp,
        layout,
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

  /**
   * Decode forward until `target` has been decoded (cached if the budget allows). Reuses
   * the running cursor when the target is a little ahead of it, else seeks a new one.
   */
  private async decodeTo(target: number, order: number): Promise<void> {
    if (!this.sink || this.disposed) return;
    const reuse = !!this.cursor && this.cursor.next <= target && target - this.cursor.next <= this.fps * 3;
    if (!reuse) {
      void this.cursor?.iter.return(undefined).catch(() => undefined);
      this.cursor = { iter: this.sink.samples(this.firstTs + (target + 0.25) / this.fps), next: target };
    }
    const cur = this.cursor!;
    for (;;) {
      let r: IteratorResult<VideoSample, void>;
      try {
        r = await cur.iter.next();
      } catch (e) {
        // A dead iterator must not be reused: the next request opens a fresh one.
        if (this.cursor === cur) this.cursor = null;
        throw e;
      }
      if (r.done) {
        if (this.cursor === cur) this.cursor = null;
        // A FRESH cursor that ends before the target means the source really ends there:
        // the render clones its last frame (tpad), and so does the preview.
        if (!reuse && !this.cache.has(target)) this.frameCount = Math.max(1, Math.min(this.frameCount, cur.next));
        return;
      }
      const sample = r.value;
      let idx: number;
      try {
        idx = await this.store(sample, target, order);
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

  has(index: number): boolean {
    return this.cache.has(this.clampIndex(index));
  }

  peek(index: number): Drawable | null {
    return this.toDrawable(this.clampIndex(index));
  }

  async frame(index: number, stale?: () => boolean): Promise<Drawable | null> {
    const i = this.clampIndex(index);
    if (!this.cache.has(i)) {
      // Asked for now: priority above every prefetch (order -1).
      await this.serial(() => (this.cache.has(i) || stale?.() ? Promise.resolve() : this.decodeTo(i, -1)));
    }
    if (stale?.()) return null;
    // A source that ended early: show its last decoded frame (the render clones it).
    let j = this.clampIndex(i);
    while (j > 0 && !this.cache.has(j)) j--;
    return this.toDrawable(j);
  }

  prefetch(wanted: Wanted[]): void {
    const order = new Map<number, number>();
    for (const w of wanted) {
      const i = this.clampIndex(w.index);
      if (!order.has(i)) order.set(i, w.order);
    }
    this.order = order;
    this.queue = [...order].filter(([i]) => !this.cache.has(i)).map(([index, o]) => ({ index, order: o }));
    if (!this.prefetching) void this.pump();
  }

  /** Next queued frame: one the cursor reaches cheaply if it is near the head of the queue. */
  private nextWanted(): Wanted | undefined {
    const c = this.cursor;
    if (c) {
      const look = Math.min(this.queue.length, 64);
      for (let k = 0; k < look; k++) {
        const w = this.queue[k]!;
        if (w.index >= c.next && w.index - c.next <= this.fps) return this.queue.splice(k, 1)[0];
      }
    }
    return this.queue.shift();
  }

  private async pump() {
    this.prefetching = true;
    try {
      while (!this.disposed && this.queue.length) {
        const w = this.nextWanted()!;
        if (this.cache.has(w.index)) continue;
        try {
          await this.serial(() => (this.cache.has(w.index) ? Promise.resolve() : this.decodeTo(w.index, w.order)));
        } catch (e) {
          console.warn("[preview] decodifica fallita", e);
        }
        // Budget full of frames needed sooner than this one: the rest waits for the playhead.
        if (!this.cache.has(w.index) && cacheBytes > CACHE_BUDGET * 0.95) break;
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
    void this.cursor?.iter.return(undefined).catch(() => undefined);
    this.cursor = null;
    this.live?.close();
    this.live = null;
    for (const i of [...this.cache.keys()]) this.drop(i);
    allSources.delete(this);
    this.input?.dispose();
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

  has(index: number, loose = false): boolean {
    const i = Math.min(this.frameCount - 1, Math.max(0, index));
    return i === this.shown || (loose && this.shown >= 0);
  }

  peek(index: number, loose = false): Drawable | null {
    if (Math.min(this.frameCount - 1, Math.max(0, index)) === this.shown) return this.drawable();
    // Playing: a seek per frame cannot keep 24 fps on a long GOP, so show the last frame
    // reached and let the next seek catch up (the engine keeps asking for the current one).
    return loose && this.shown >= 0 ? this.drawable() : null;
  }

  async frame(index: number, stale?: () => boolean): Promise<Drawable | null> {
    const i = Math.min(this.frameCount - 1, Math.max(0, index));
    if (i === this.shown) return this.drawable();
    // Coalesce: while a seek is running only the latest request is honoured.
    this.pending = i;
    const run = async () => {
      if (this.pending !== i || stale?.()) return;
      this.pending = null;
      const v = this.video;
      await new Promise<void>((res) => {
        v.addEventListener("seeked", () => res(), { once: true });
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
