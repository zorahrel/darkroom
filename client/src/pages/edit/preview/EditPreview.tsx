/**
 * Live preview of the montage plan, no render needed: decodes the sources in the browser
 * (mediabunny over WebCodecs) and composes each frame on a canvas at the plan's size,
 * speed and effects included, with the music in sync. Controlled: the parent owns the
 * playhead (`time`, `playing`, `rate`) and hears back through `onTime` / `onEnded`.
 */
import { useEffect, useRef, useState, type JSX } from "react";
import type { EditPlan, SourceInfo, SourceRef } from "../../../../../shared/editPlan";
import { pq } from "../../../api/http";
import { PreviewEngine, type EngineMode, type FallbackReason } from "./engine";

export const mediaUrl = (ref: SourceRef): string => pq(`/api/edit/media?source=${encodeURIComponent(String(ref))}`);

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
  const { plan, sources, time, playing, rate } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<PreviewEngine | null>(null);
  const [mode, setMode] = useState<EngineMode>("webcodecs");
  const [reason, setReason] = useState<FallbackReason>(null);
  // Callbacks through refs: a new closure from the parent must not restart playback.
  const onTime = useRef(props.onTime);
  const onEnded = useRef(props.onEnded);
  onTime.current = props.onTime;
  onEnded.current = props.onEnded;
  const timeRef = useRef(time);
  timeRef.current = time;
  // Times we reported through onTime: when the parent hands one back it is an echo, not a jump.
  const emitted = useRef<number[]>([]);

  useEffect(() => {
    const engine = new PreviewEngine(canvasRef.current!, mediaUrl);
    engine.onMode = (m) => {
      setMode(m);
      setReason(engine.fallbackReason);
    };
    setMode(engine.mode);
    setReason(engine.fallbackReason);
    engineRef.current = engine;
    if (import.meta.env.DEV) (window as unknown as { __editPreview?: PreviewEngine }).__editPreview = engine;
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    const e = engineRef.current;
    if (!e) return;
    e.setPlan(plan, sources);
    if (!playing) void e.seek(timeRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan, sources]);

  const start = (e: PreviewEngine, t: number) => {
    emitted.current = [];
    void e.start(t, rate, (x) => {
      const list = emitted.current;
      list.push(x);
      if (list.length > 120) list.splice(0, list.length - 120);
      onTime.current(x);
    }, () => onEnded.current());
  };

  // Play / pause and rate: a rate change keeps the position, it does not jump.
  useEffect(() => {
    const e = engineRef.current;
    if (!e) return;
    if (playing) start(e, e.position ?? timeRef.current);
    else {
      e.stop();
      void e.seek(timeRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, rate]);

  // The playhead: while paused every change is a scrub; while playing, only a real jump
  // (the parent echoes our own onTime back, which must not restart anything).
  useEffect(() => {
    const e = engineRef.current;
    if (!e) return;
    if (!playing) {
      void e.seek(time);
      return;
    }
    if (emitted.current.includes(time)) return;
    // A real jump while playing (or a seek after the end, with `playing` still true).
    const pos = e.position;
    if (pos === null || Math.abs(pos - time) > 1 / plan.fps) start(e, time);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [time]);

  return (
    <div className={`relative flex items-center justify-center bg-black ${props.className ?? ""}`}>
      <canvas
        ref={canvasRef}
        width={plan.width}
        height={plan.height}
        className="block max-h-full max-w-full h-full w-full object-contain"
        data-testid="edit-preview-canvas"
      />
      {mode === "video" && (
        <div className="absolute left-2 top-2 rounded bg-black/70 px-2 py-1 text-[11px] text-amber-300">
          {reason === "source"
            ? "Anteprima lenta: una sorgente non si decodifica con WebCodecs"
            : "Anteprima lenta: questo browser non ha WebCodecs"}
        </div>
      )}
    </div>
  );
}
