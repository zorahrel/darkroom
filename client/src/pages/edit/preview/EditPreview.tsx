import { useEffect, useRef, type JSX } from "react";
import {
  itemAt, planDuration, timelineToSource, sourceKey,
  type EditPlan, type SourceInfo,
} from "../../../../../shared/editPlan";
import { mediaUrl } from "../api";
import { timecode } from "../../video/time";

/**
 * STUB of the program monitor. Track C replaces this file with the real preview
 * (mediabunny decode + canvas composition + audio); the signature below is the contract
 * between the editor and the preview and must not change.
 *
 * The editor owns the program time. While `playing`, the preview advances it and
 * reports it through `onTime` (at `rate`, negative = backwards), and calls `onEnded`
 * when it runs off either end. While paused it only shows the frame at `time`.
 *
 * This stub shows the source frame of the piece under the playhead (one paused
 * <video>, seeked) and drives the clock with requestAnimationFrame. No effects, no
 * audio, no speed-exact frames: those are track C's.
 */
export function EditPreview(props: {
  plan: EditPlan;
  sources: Record<string, SourceInfo>;
  time: number;
  playing: boolean;
  rate: number;
  onTime: (t: number) => void;
  onEnded: () => void;
  className?: string;
}): JSX.Element {
  const { plan, time, playing, rate, onTime, onEnded, className = "" } = props;
  const video = useRef<HTMLVideoElement>(null);
  const track = plan.tracks.find((t) => t.kind === "video");
  const item = track ? itemAt(track, time, plan.fps) : null;
  const src = item ? timelineToSource(item, time, plan.fps) : null;
  const url = item ? mediaUrl(item.source) : null;

  // Clock: the editor owns `time`, this only advances it while playing.
  const live = useRef({ time, rate, onTime, onEnded });
  live.current = { time, rate, onTime, onEnded };
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    let t = live.current.time;
    const end = planDuration(plan);
    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      t += dt * live.current.rate;
      if (t >= end || t <= 0) {
        live.current.onTime(Math.max(0, Math.min(end, t)));
        live.current.onEnded();
        return;
      }
      live.current.onTime(t);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, plan]);

  useEffect(() => {
    const v = video.current;
    if (v && src !== null && Math.abs(v.currentTime - src) > 0.02) v.currentTime = src;
  }, [src, url]);

  const known = item ? props.sources[sourceKey(item.source)] : undefined;
  return (
    <div className={`relative bg-black overflow-hidden ${className}`}
         style={{ aspectRatio: `${plan.width} / ${plan.height}` }}
         data-testid="edit-preview">
      {url && known !== null ? (
        <video key={url} ref={video} src={url} muted playsInline preload="auto"
               onLoadedMetadata={(e) => { if (src !== null) e.currentTarget.currentTime = src; }}
               className="absolute inset-0 w-full h-full object-cover" />
      ) : (
        <div className="absolute inset-0 grid place-items-center text-[11px] text-neutral-500">
          {item ? "sorgente mancante" : "nero: nessun pezzo qui"}
        </div>
      )}
      <div className="absolute left-1.5 bottom-1.5 px-1 rounded-sm bg-black/60 text-[10px] tabular-nums text-neutral-200">
        {timecode(time, plan.fps)}{item ? ` · ${item.label ?? item.id}` : ""}
      </div>
    </div>
  );
}
