import { useEffect, useRef, useState } from "react";
import {
  EditError, gainToDb, itemFrames, itemStartFrame, meanSpeed, updateItem, voiceLevel,
  type EditItem, type EditPlan, type SourceRef,
} from "../../../../shared/editPlan";
import { editApi } from "./api";
import { clock, pieceName } from "./logic";

/**
 * An audio piece on the timeline (the music is one): its real waveform, shaped by its
 * gain and fades so it shows what you hear, the envelope as a line, the beat grid on the
 * music, and two handles at the top corners that drag the fade in and the fade out (as in
 * Resolve and Premiere). Moving, trimming from the edges, cutting and slipping are the
 * timeline's, the same gestures as a video piece; only the fades are drawn here.
 */

/** Handle size and the gap it keeps from the trim zone at the edge (timeline.css: 8 px). */
const KNOB = 8;
const EDGE = 8;

type Peaks = { rate: number; peaks: Uint8Array };
const cache = new Map<string, Promise<Peaks>>();

function loadPeaks(ref: SourceRef): Promise<Peaks> {
  const k = String(ref);
  let p = cache.get(k);
  if (!p) {
    p = editApi.waveform(ref).then((w) => ({ rate: w.rate, peaks: Uint8Array.from(atob(w.peaks), (c) => c.charCodeAt(0)) }));
    p.catch(() => cache.delete(k));
    cache.set(k, p);
  }
  return p;
}

/** The waveform of a source, once per source for the whole page (a cut does not ask again). */
function usePeaks(ref: SourceRef, known: boolean): Peaks | null {
  const [w, setW] = useState<Peaks | null>(null);
  useEffect(() => {
    if (!known) return;
    let gone = false;
    loadPeaks(ref).then((x) => { if (!gone) setW(x); }).catch(() => {});
    return () => { gone = true; };
  }, [ref, known]);
  return w;
}

type Fade = "fadeIn" | "fadeOut";
const secs = (s: number) => s.toFixed(2).replace(".", ",");

export default function AudioClip({
  plan, item, pps, h, selected, overlap, slipDt, alt, known, music, muted, onPointerDown, onDraft, onCommit, onError,
}: {
  plan: EditPlan; item: EditItem; pps: number; h: number; selected: boolean; overlap: boolean; slipDt: number;
  alt: boolean; known: boolean; music: boolean; muted: boolean;
  onPointerDown: (e: React.PointerEvent) => void;
  onDraft: (plan: EditPlan | null) => void;
  onCommit: (plan: EditPlan, what: string) => void;
  onError: (msg: string) => void;
}) {
  const fps = plan.fps;
  const frames = itemFrames(item, fps);
  const len = frames / fps;
  const w = len * pps;
  const canvas = useRef<HTMLCanvasElement>(null);
  const peaks = usePeaks(item.source, known);
  const [hot, setHot] = useState<Fade | null>(null);
  const v = { gain: item.gain ?? 1, fadeIn: item.effects.fadeIn ?? 0, fadeOut: item.effects.fadeOut ?? 0 };
  const speed = meanSpeed(item);
  const inS = item.in + slipDt;

  // The waveform: per pixel the loudest peak of the source stretch it covers, times the
  // envelope at that instant, mirrored around the middle.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const cw = Math.max(1, Math.min(Math.round(w), 16000));
    c.width = cw;
    c.height = h * 2;
    const g = c.getContext("2d")!;
    g.clearRect(0, 0, cw, h * 2);
    if (peaks) {
      g.fillStyle = muted ? "rgba(163,163,163,0.35)" : music ? "rgba(251,191,36,0.62)" : "rgba(110,231,183,0.6)";
      const mid = h;
      for (let px = 0; px < cw; px++) {
        const t0 = (px / cw) * len;
        const t1 = ((px + 1) / cw) * len;
        const a = Math.floor((inS + t0 * speed) * peaks.rate);
        const b = Math.max(a, Math.floor((inS + t1 * speed) * peaks.rate));
        let m = 0;
        for (let i = a; i <= b; i++) m = Math.max(m, peaks.peaks[i] ?? 0);
        // At unity gain the waveform fills the row; quieter is smaller, louder stays full.
        const level = Math.min(1, voiceLevel(v, (t0 + t1) / 2, len));
        const amp = Math.max(0.5, (m / 255) * level * (h - 3));
        g.fillRect(px, mid - amp, 1, amp * 2);
      }
    }
    // The beat grid on the music, every 4th beat stronger: what the cuts snap to.
    const grid = music ? plan.beats : null;
    if (grid) {
      const per = 60 / grid.bpm;
      const s0 = itemStartFrame(item, fps) / fps;
      for (let k = Math.ceil((s0 - grid.firstBeat) / per - 1e-9); ; k++) {
        const t = grid.firstBeat + k * per - s0;
        if (t > len) break;
        if (t < 0) continue;
        g.fillStyle = k % 4 === 0 ? "rgba(255,255,255,0.5)" : "rgba(255,255,255,0.16)";
        g.fillRect(Math.round((t / len) * cw), 0, 1, h * 2);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [w, h, peaks, inS, speed, len, v.gain, v.fadeIn, v.fadeOut, muted, music, plan.beats, item.start, fps]);

  // ---- the fade handles --------------------------------------------------------------
  const startFade = (e: React.PointerEvent, which: Fade) => {
    if (e.button !== 0) return;
    // Ours: no move of the piece, no slip, no seek.
    e.preventDefault();
    e.stopPropagation();
    const base = plan;
    const x0 = e.clientX;
    const from = v[which];
    const other = which === "fadeIn" ? v.fadeOut : v.fadeIn;
    const max = Math.max(0, Math.min(30, len - other));
    let last: { plan: EditPlan; sec: number } | null = null;
    setHot(which);
    const at = (clientX: number) => {
      const dx = (clientX - x0) / pps;
      const raw = which === "fadeIn" ? from + dx : from - dx;
      return Math.round(Math.min(max, Math.max(0, raw)) * 100) / 100;
    };
    const build = (sec: number) => {
      const { [which]: _drop, ...rest } = item.effects;
      return updateItem(base, item.id, { effects: sec > 0 ? { ...rest, [which]: sec } : rest });
    };
    const mv = (ev: PointerEvent) => {
      const sec = at(ev.clientX);
      if (last?.sec === sec) return;
      try {
        last = { plan: build(sec), sec };
        onDraft(last.plan);
      } catch { /* a value the plan refuses: the last good one stays */ }
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setHot(null);
      onDraft(null);
      if (!last || last.sec === from) return;
      const name = pieceName(base, item.id);
      const kind = which === "fadeIn" ? "in entrata" : "in uscita";
      try {
        onCommit(last.plan, last.sec > 0 ? `dissolvenza ${kind} del${name === "la musica" ? "la musica" : ` pezzo ${name}`}: ${secs(last.sec)} s`
          : `tolta la dissolvenza ${kind} ${name === "la musica" ? "della musica" : `di ${name}`}`);
      } catch (err) {
        onError(err instanceof EditError ? err.message : String(err));
      }
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  // Envelope line on a dB scale, -30 dB at the bottom and +12 dB at the top (0 dB at 71%):
  // 0 at the edges that fade, the gain in between.
  const yOf = (lvl: number) => {
    const frac = lvl <= 0 ? 0 : Math.min(1, Math.max(0, (gainToDb(lvl) + 30) / 42));
    return h - 2 - frac * (h - 6);
  };
  const fi = Math.min(w, v.fadeIn * pps);
  const fo = Math.min(w, v.fadeOut * pps);
  const yTop = yOf(v.gain);
  const env = `M0,${v.fadeIn ? yOf(0) : yTop} L${fi},${yTop} L${w - fo},${yTop} L${w},${v.fadeOut ? yOf(0) : yTop}`;
  const db = gainToDb(v.gain);
  const dbText = db === -Infinity ? "−∞ dB" : `${db > 0 ? "+" : db < 0 ? "−" : ""}${Math.abs(db).toFixed(1).replace(".", ",")} dB`;
  const border = overlap ? "border-rose-400" : selected ? "border-[#e8974a]" : music ? "border-amber-900/70" : "border-neutral-700/80";
  const knobX = (which: Fade) => (which === "fadeIn" ? Math.max(EDGE + 1, fi - KNOB / 2) : Math.min(w - EDGE - KNOB - 1, w - fo - KNOB / 2));
  const showKnobs = w >= 2 * (EDGE + KNOB) + 6;

  return (
    <div onPointerDown={onPointerDown}
         data-testid={`piece-${item.id}`} data-selected={selected ? "1" : "0"} data-music={music ? "1" : "0"}
         className={`group relative h-full w-full overflow-hidden rounded-[3px] border ${border}
                     ${alt ? "cursor-ew-resize" : "cursor-grab"} ${music ? "bg-[#2a2216]" : "bg-emerald-950/70"}
                     ${overlap ? "bg-rose-900/80" : ""} ${muted ? "opacity-60" : ""}`}
         style={selected ? { boxShadow: "inset 0 0 0 1px #e8974a" } : undefined}>
      <canvas ref={canvas} className="pointer-events-none absolute inset-0 w-full h-full" data-testid="audio-wave"
              data-ready={peaks ? "1" : "0"} />
      <svg className="pointer-events-none absolute inset-0 overflow-visible" width={w} height={h}>
        <path d={env} fill="none" stroke={selected ? "#fdba74" : "#fde68a"} strokeOpacity={selected ? 0.95 : 0.55} strokeWidth={1.25}
              data-testid="audio-envelope" />
      </svg>
      {/* The name sits under the strip of the fade handles: a handle never covers it. While a fade
          is dragged its value takes that place, so the name steps aside instead of sitting under it. */}
      <div className={`pointer-events-none absolute left-[3px] top-[9px] max-w-[calc(100%-6px)] w-fit flex items-center gap-1 px-1 py-[1px]
                      rounded-sm bg-black/65 text-[10px] leading-[13px] text-neutral-100 whitespace-nowrap overflow-hidden
                      ${hot ? "invisible" : ""}`}
           data-testid="audio-label">
        <span className="truncate font-medium">{item.label ?? item.id}</span>
        <span className="text-[9px] text-amber-100/80 tabular-nums">da {clock(inS)}</span>
        {v.gain !== 1 && <span className="text-[9px] text-sky-200 tabular-nums" data-testid="audio-gain">{dbText}</span>}
        {muted && <span className="text-[9px] text-neutral-300">muta</span>}
        {known && !peaks && <span className="text-[9px] text-neutral-400" data-testid="audio-wave-loading">forma d'onda…</span>}
      </div>
      {slipDt !== 0 && (
        <div className="absolute bottom-0.5 left-1 px-1 rounded-sm bg-black/80 text-[9.5px] tabular-nums text-sky-200">
          slip {slipDt > 0 ? "+" : ""}{slipDt.toFixed(3)} s · da {clock(inS)}
        </div>
      )}
      {!known && <div className="absolute bottom-0.5 left-1 text-[9.5px] text-rose-300">sorgente mancante</div>}
      {showKnobs && (["fadeIn", "fadeOut"] as const).map((which) => {
        const on = hot === which;
        const set = v[which] > 0;
        return (
          <div key={which} role="slider" aria-label={which === "fadeIn" ? "dissolvenza in entrata" : "dissolvenza in uscita"}
               aria-valuenow={v[which]} aria-valuemin={0} aria-valuemax={30}
               data-testid={`fade-${which === "fadeIn" ? "in" : "out"}-${item.id}`} data-seconds={v[which]}
               className={`absolute z-[3] top-[1px] rounded-[2px] cursor-ew-resize border
                           ${on || set || selected ? "opacity-100" : "opacity-0 group-hover:opacity-100"}
                           ${on ? "bg-[#e8974a] border-neutral-950" : "bg-neutral-100 border-neutral-900"}`}
               style={{ left: knobX(which), width: KNOB, height: KNOB }}
               title={`${which === "fadeIn" ? "dissolvenza in entrata" : "dissolvenza in uscita"}: ${secs(v[which])} s · trascina per cambiarla`}
               onPointerDown={(e) => startFade(e, which)} onClick={(e) => e.stopPropagation()}>
            {on && (
              <span className="absolute top-[10px] px-1 rounded-sm bg-black/90 text-[9.5px] leading-[12px] tabular-nums whitespace-nowrap text-amber-200"
                    style={which === "fadeIn" ? { left: 0 } : { right: 0 }}>
                {secs(v[which])} s
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
