import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { mediaUrl, type LibraryClip } from "./api";
import { timecode } from "../video/time";
import { shuttle } from "./logic";
import { previewMuted } from "./preview/audio";
import type { Marks } from "./EditLibrary";

/**
 * The source monitor: one clip of the library, its own playhead, and the I/O marks
 * that a drag or "Aggiungi alla testina" will use. The editor sends it the transport
 * keys while it is the monitor in front.
 */
export type SourceApi = {
  togglePlay: () => void;
  step: (frames: number) => void;
  shuttle: (k: "j" | "k" | "l") => void;
  markIn: () => void;
  markOut: () => void;
  home: () => void;
  end: () => void;
};

export default function SourceMonitor({ clip, fps, marks, setMarks, onInsert, api, aspect }: {
  clip: LibraryClip;
  fps: number;
  marks: Marks;
  setMarks: (m: Marks) => void;
  onInsert: () => void;
  api: Ref<SourceApi>;
  aspect: string;
}) {
  const v = useRef<HTMLVideoElement>(null);
  const [t, setT] = useState(0);
  const [dur, setDur] = useState(clip.duration ?? 0);
  const [rate, setRate] = useState(0);
  const m = marks[clip.id] ?? {};
  const live = useRef({ marks, m, t });
  live.current = { marks, m, t };

  useEffect(() => { setT(0); setRate(0); }, [clip.id]);

  // Shuttle: forward uses the element's own playback; backwards is driven by hand.
  useEffect(() => {
    const el = v.current;
    if (!el) return;
    if (rate > 0) { el.playbackRate = rate; void el.play().catch(() => {}); return; }
    el.pause();
    if (rate === 0) return;
    let raf = 0, last = performance.now();
    const tick = (now: number) => {
      el.currentTime = Math.max(0, el.currentTime + ((now - last) / 1000) * rate);
      last = now;
      if (el.currentTime <= 0) { setRate(0); return; }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [rate]);

  const seek = (x: number) => {
    const el = v.current;
    if (!el) return;
    const f = Math.round(Math.max(0, Math.min(dur || el.duration || 0, x)) * fps) / fps;
    el.currentTime = f;
    setT(f);
  };
  const frameNow = () => Math.round((v.current?.currentTime ?? live.current.t) * fps) / fps;

  useImperativeHandle(api, () => ({
    togglePlay: () => setRate((r) => (r === 0 ? 1 : 0)),
    step: (n) => { setRate(0); seek(frameNow() + n / fps); },
    shuttle: (k) => setRate((r) => shuttle(r, k)),
    markIn: () => {
      const { marks: ms, m: cur } = live.current;
      const tin = frameNow();
      setMarks({ ...ms, [clip.id]: { ...cur, in: tin, out: cur.out !== undefined && cur.out > tin ? cur.out : undefined } });
    },
    markOut: () => {
      const { marks: ms, m: cur } = live.current;
      const tout = frameNow();
      setMarks({ ...ms, [clip.id]: { ...cur, out: tout, in: cur.in !== undefined && cur.in < tout ? cur.in : undefined } });
    },
    home: () => seek(0),
    end: () => seek(dur),
  }));

  const pct = (x: number) => `${dur ? (x / dur) * 100 : 0}%`;
  const B = "px-1.5 py-0.5 rounded-sm border border-neutral-800 text-neutral-400 hover:text-neutral-100 hover:border-neutral-600";
  const span = (m.out ?? dur) - (m.in ?? 0);
  return (
    <div className="flex flex-col items-center w-full min-h-0" data-testid="source-monitor">
      <video ref={v} key={clip.id} src={mediaUrl(clip.id)} playsInline preload="auto" muted={previewMuted()}
             onLoadedMetadata={(e) => { setDur(e.currentTarget.duration); e.currentTarget.currentTime = m.in ?? 0; }}
             onTimeUpdate={(e) => setT(e.currentTarget.currentTime)}
             onPause={() => setRate((r) => (r > 0 ? 0 : r))}
             onClick={() => setRate((r) => (r === 0 ? 1 : 0))}
             className="w-full object-contain bg-black border border-sky-900/80 rounded-sm cursor-pointer min-h-0"
             style={{ aspectRatio: aspect, maxHeight: "calc(100% - 84px)" }} />
      {/* scrub bar with the I/O range */}
      <div className="relative w-full h-4 mt-1.5 bg-neutral-900 rounded-sm cursor-pointer"
           onPointerDown={(e) => {
             const r = e.currentTarget.getBoundingClientRect();
             const go = (x: number) => seek(((x - r.left) / r.width) * dur);
             go(e.clientX);
             const mv = (ev: PointerEvent) => go(ev.clientX);
             const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); };
             window.addEventListener("pointermove", mv);
             window.addEventListener("pointerup", up);
           }}>
        <div className="absolute inset-y-0 bg-sky-700/40 border-x border-sky-300/80"
             style={{ left: pct(m.in ?? 0), width: pct(span) }} />
        <div className="absolute inset-y-0 w-px bg-orange-400" style={{ left: pct(t) }} />
      </div>
      <div className="mt-1 flex items-center gap-1 text-[10.5px] justify-center flex-wrap">
        <button className={B} title="un fotogramma indietro  ←" onClick={() => seek(t - 1 / fps)}>◀|</button>
        <button className={`${B} w-8`} title="spazio" onClick={() => setRate((r) => (r === 0 ? 1 : 0))}>{rate !== 0 ? "❚❚" : "▶"}</button>
        <button className={B} title="un fotogramma avanti  →" onClick={() => seek(t + 1 / fps)}>|▶</button>
        <button className={B} title="ingresso  i" onClick={() => setMarks({ ...marks, [clip.id]: { ...m, in: frameNow() } })}>I</button>
        <button className={B} title="uscita  o" onClick={() => setMarks({ ...marks, [clip.id]: { ...m, out: frameNow() } })}>O</button>
        <span className="ml-1 tabular-nums text-neutral-100 text-[11.5px]">{timecode(t, fps)}</span>
        <span className="tabular-nums text-neutral-400">/ {timecode(dur, fps)}</span>
      </div>
      <div className="mt-1 flex items-center gap-2 text-[10.5px] text-neutral-400 tabular-nums">
        <span>I {m.in !== undefined ? timecode(m.in, fps) : "inizio"}</span>
        <span>O {m.out !== undefined ? timecode(m.out, fps) : "fine"}</span>
        <span className="text-neutral-300">{span.toFixed(2)} s</span>
        <button onClick={onInsert} data-testid="source-insert"
                className="px-1.5 py-0.5 rounded-sm border border-sky-800 text-sky-200 hover:bg-sky-950">
          aggiungi alla testina
        </button>
      </div>
    </div>
  );
}
