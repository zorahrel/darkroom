import { useEffect, useState } from "react";

/**
 * Still frames of a source video, grabbed in the browser.
 *
 * The clips have no poster route on the server, and the filmstrip on the timeline
 * needs a frame every few dozen pixels at any zoom: one hidden <video> per source
 * seeks to each requested second and draws it into a small canvas. Frames are cached
 * per source at 1/8 s, so zooming re-uses what was already drawn.
 */

const HEIGHT = 96;
const QUANT = 8;

type Listener = () => void;

class Grabber {
  private video: HTMLVideoElement;
  private ready: Promise<void>;
  private queue: number[] = [];
  private busy = false;
  readonly frames = new Map<number, string>();
  private pending = new Set<number>();
  private listeners = new Set<Listener>();
  failed = false;

  constructor(url: string) {
    const v = document.createElement("video");
    v.muted = true;
    v.preload = "auto";
    v.playsInline = true;
    v.src = url;
    this.video = v;
    this.ready = new Promise((res) => {
      if (v.readyState >= 1) return res();
      v.addEventListener("loadedmetadata", () => res(), { once: true });
      v.addEventListener("error", () => { this.failed = true; res(); }, { once: true });
    });
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  request(t: number): string | null {
    const k = Math.max(0, Math.round(t * QUANT));
    const hit = this.frames.get(k);
    if (hit) return hit;
    if (!this.pending.has(k) && !this.failed) {
      this.pending.add(k);
      this.queue.push(k);
      void this.pump();
    }
    return null;
  }

  private async pump() {
    if (this.busy) return;
    this.busy = true;
    await this.ready;
    const v = this.video;
    while (this.queue.length && !this.failed) {
      const k = this.queue.shift()!;
      const t = Math.min(k / QUANT, Math.max(0, (v.duration || 0) - 0.05));
      await new Promise<void>((res) => {
        const done = () => { clearTimeout(timer); v.removeEventListener("seeked", done); res(); };
        const timer = setTimeout(done, 4000);
        v.addEventListener("seeked", done);
        v.currentTime = t;
      });
      try {
        const w = Math.max(1, Math.round((HEIGHT * (v.videoWidth || 9)) / (v.videoHeight || 16)));
        const c = document.createElement("canvas");
        c.width = w;
        c.height = HEIGHT;
        c.getContext("2d")!.drawImage(v, 0, 0, w, HEIGHT);
        this.frames.set(k, c.toDataURL("image/jpeg", 0.72));
      } catch {
        // A frame that cannot be drawn stays a dark tile; the rest of the strip goes on.
      }
      this.pending.delete(k);
      for (const fn of this.listeners) fn();
    }
    this.busy = false;
  }
}

const grabbers = new Map<string, Grabber>();
function grabber(url: string): Grabber {
  let g = grabbers.get(url);
  if (!g) {
    g = new Grabber(url);
    grabbers.set(url, g);
  }
  return g;
}

/** The frame of `url` at source second `t` (null until it has been drawn). */
export function useFrame(url: string | null, t: number): string | null {
  const [, bump] = useState(0);
  const g = url ? grabber(url) : null;
  useEffect(() => (g ? g.subscribe(() => bump((n) => n + 1)) : undefined), [g]);
  return g ? g.request(t) : null;
}
