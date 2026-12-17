/**
 * Browser side of the preview tests: drives the real PreviewEngine (the one EditPreview
 * mounts) on a page, and decodes the ffmpeg render through the same WebCodecs path, so the
 * two pictures go through one colour conversion and only the composition can differ.
 */
import { ALL_FORMATS, Input, UrlSource, VideoSampleSink } from "mediabunny";
import type { EditPlan, SourceInfo, SourceRef } from "../../../shared/editPlan";
import { PreviewEngine } from "../../../client/src/pages/edit/preview/engine";

const media = (ref: SourceRef) => `/media?source=${encodeURIComponent(String(ref))}`;

let engine: PreviewEngine;
let canvas: HTMLCanvasElement;
let plan: EditPlan;
let renderSink: VideoSampleSink | null = null;
let renderFirst = 0;

async function loadImage(url: string): Promise<ImageData> {
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext("2d")!;
  ctx.drawImage(img, 0, 0);
  return ctx.getImageData(0, 0, c.width, c.height);
}

const api = {
  init(p: EditPlan, sources: Record<string, SourceInfo>, opts: { fallback?: boolean } = {}) {
    plan = p;
    canvas = document.createElement("canvas");
    document.body.appendChild(canvas);
    engine = new PreviewEngine(canvas, media, { forceFallback: !!opts.fallback });
    engine.setPlan(p, sources);
    return engine.mode;
  },

  /** Preview frame at timeline second t, as a PNG data URL read off the canvas. */
  async previewAt(t: number): Promise<{ png: string; ms: number }> {
    const t0 = performance.now();
    await engine.seek(t);
    const ms = performance.now() - t0;
    return { png: canvas.toDataURL("image/png"), ms };
  },

  /** Seek without reading pixels back: what a scrub costs. */
  async seekMs(t: number): Promise<number> {
    const t0 = performance.now();
    await engine.seek(t);
    return performance.now() - t0;
  },

  /** Render frame `f` of the archived montage, decoded in this browser. */
  async renderAt(f: number): Promise<string> {
    if (!renderSink) {
      const input = new Input({ source: new UrlSource("/render"), formats: ALL_FORMATS });
      const track = await input.getPrimaryVideoTrack();
      if (!track) throw new Error("render senza video");
      renderSink = new VideoSampleSink(track);
      renderFirst = await track.getFirstTimestamp();
    }
    const sample = await renderSink.getSample(renderFirst + (f + 0.5) / plan.fps);
    if (!sample) throw new Error(`render: fotogramma ${f} mancante`);
    const c = document.createElement("canvas");
    c.width = plan.width;
    c.height = plan.height;
    const ctx = c.getContext("2d")!;
    sample.draw(ctx, 0, 0, plan.width, plan.height);
    sample.close();
    return c.toDataURL("image/png");
  },

  /** Share of pixels whose largest channel difference exceeds `threshold` (0..255). */
  async diff(a: string, b: string, threshold: number): Promise<{ ratio: number; meanAbs: number; heat: string }> {
    const [x, y] = await Promise.all([loadImage(a), loadImage(b)]);
    if (x.width !== y.width || x.height !== y.height) throw new Error(`misure diverse ${x.width}x${x.height} / ${y.width}x${y.height}`);
    const heat = new ImageData(x.width, x.height);
    let over = 0;
    let sum = 0;
    const n = x.width * x.height;
    for (let i = 0; i < n * 4; i += 4) {
      const d = Math.max(Math.abs(x.data[i]! - y.data[i]!), Math.abs(x.data[i + 1]! - y.data[i + 1]!), Math.abs(x.data[i + 2]! - y.data[i + 2]!));
      sum += d;
      const bad = d > threshold;
      if (bad) over++;
      heat.data[i] = bad ? 255 : d * 3;
      heat.data[i + 1] = bad ? 0 : d * 3;
      heat.data[i + 2] = bad ? 0 : d * 3;
      heat.data[i + 3] = 255;
    }
    const c = document.createElement("canvas");
    c.width = x.width;
    c.height = x.height;
    c.getContext("2d")!.putImageData(heat, 0, 0);
    return { ratio: over / n, meanAbs: sum / n, heat: c.toDataURL("image/png") };
  },

  /** Cost of drawing `n` consecutive frames from `from` with the raster forced (ms each). */
  async drawCost(from: number, n: number): Promise<number[]> {
    const ctx = canvas.getContext("2d")!;
    const out: number[] = [];
    for (let f = from; f < from + n; f++) {
      const t0 = performance.now();
      await engine.seek((f + 0.5) / plan.fps);
      ctx.getImageData(0, 0, 1, 1);
      out.push(performance.now() - t0);
    }
    return out;
  },

  /** Play `seconds` from `from` at `rate`; returns fps and the picture/sound offset. */
  async playFor(from: number, seconds: number, rate: number) {
    const times: number[] = [];
    // Headless Chrome only ticks requestAnimationFrame fast while something on the page
    // changes; a real window ticks at the display rate. A 1 px pulse stands in for it.
    const pulse = document.body.appendChild(Object.assign(document.createElement("div"), { style: "position:fixed;width:1px;height:1px" }));
    let pulsing = true;
    const beat = (n: number) => {
      pulse.style.background = n % 2 ? "#010101" : "#000";
      if (pulsing) requestAnimationFrame(() => beat(n + 1));
    };
    beat(0);
    await new Promise<void>((res) => {
      void engine.start(from, rate, (t) => times.push(t), () => res());
      setTimeout(res, seconds * 1000);
    });
    pulsing = false;
    pulse.remove();
    const s = { ...engine.stats };
    engine.stop();
    return { ...s, fps: s.drawn / Math.max(1e-6, s.playSeconds), ticks: times.length, last: times[times.length - 1] ?? from };
  },
};

(window as unknown as { harness: typeof api }).harness = api;
document.title = "ready";
