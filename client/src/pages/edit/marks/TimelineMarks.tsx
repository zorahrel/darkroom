import { useRef, useState } from "react";
import {
  beatTimes, findItem, itemStartFrame, planDuration, toFrame, type EditPlan, type SourceDurations,
} from "../../../../../shared/editPlan";
import { listMarks, moveClipMark, moveMusicMark, sameMark, type MarkRef, type MarkView } from "../../../../../shared/editMarks";
import { SNAP_PX, START_LEFT } from "../logic";
import type { Lane } from "../effects/EffectMarks";
import { MARK_HEX } from "./markStyle";

/**
 * The marks on the timeline. Music marks sit in the top half of the ruler with a line down
 * through every row (the drop thicker); clip marks on the clip itself, at the top of its
 * video row, with a line through the video rows only (dashed when free, solid when anchored),
 * at the frame where their source second plays now: the ruler's numbers stay readable. A chip
 * is a button: click puts the playhead on it and picks it (the bar shows its name, colour
 * and anchor), a horizontal drag moves it, snapping to the beats, the other marks and the
 * playhead (⇧ free). Dragging an anchored mark solves the curve again on every frame, so
 * the program monitor shows the action landing live; the gesture is one undo step.
 */

type Props = {
  plan: EditPlan;
  pps: number;
  scrollLeft: number;
  width: number;
  /** Height of ruler + rows: the music lines run all the way down. */
  height: number;
  /** Height of the ruler (the music chips sit in its top half). */
  rulerH: number;
  lanes: Lane[];
  time: number;
  snap: boolean;
  selected: MarkRef | null;
  sourceDuration: SourceDurations;
  onSelect: (ref: MarkRef) => void;
  onSeek: (t: number) => void;
  onDraft: (plan: EditPlan | null) => void;
  onChange: (plan: EditPlan, what: string) => void;
  onError: (msg: string) => void;
};

type Drag = { ref: MarkRef; frame: number; snapped: string | null };

export default function TimelineMarks(p: Props) {
  const { plan, pps, scrollLeft } = p;
  const fps = plan.fps;
  const [drag, setDrag] = useState<Drag | null>(null);
  const live = useRef(p);
  live.current = p;
  const x = (frame: number) => START_LEFT + (frame / fps) * pps - scrollLeft;
  const marks = listMarks(plan);

  const startDrag = (e: React.PointerEvent, m: MarkView) => {
    if (e.button !== 0 || m.frame === null) return;
    e.preventDefault();
    e.stopPropagation();
    const base = live.current.plan;
    const x0 = e.clientX;
    const from = m.frame;
    const playhead = live.current.time;
    let moved = false;
    let last: { plan: EditPlan; frame: number; snapped: string | null } | null = null;
    let refused: string | null = null;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    // What a dragged mark snaps to: beats, the other marks, the playhead.
    const targets: { t: number; what: string }[] = [{ t: playhead, what: "testina" }];
    for (const o of listMarks(base)) if (o.frame !== null && !sameMark(o.ref, m.ref)) targets.push({ t: o.frame / fps, what: o.label });
    if (base.beats) for (const b of beatTimes(base.beats, planDuration(base) + 1)) targets.push({ t: b, what: "beat" });

    const mv = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      if (!moved && Math.abs(dx) < 3) return;
      moved = true;
      let t = from / fps + dx / pps;
      let snapped: string | null = null;
      if (live.current.snap && !ev.shiftKey) {
        let best = SNAP_PX / pps;
        for (const c of targets) {
          const d = Math.abs(c.t - t);
          if (d < best) { best = d; snapped = c.what; t = c.t; }
        }
      }
      const frame = Math.max(0, toFrame(t, fps));
      if (last && last.frame === frame) return;
      try {
        const opts = { sourceDuration: live.current.sourceDuration };
        const next = m.ref.kind === "music"
          ? moveMusicMark(base, m.ref.id, frame / fps, opts)
          : moveClipMark(base, m.ref.itemId, m.ref.id, frame - itemStartFrame(findItem(base, m.ref.itemId)!, fps), opts);
        last = { plan: next, frame, snapped };
        refused = null;
        setDrag({ ref: m.ref, frame, snapped });
        live.current.onDraft(next);
      } catch (err) {
        // A frame the anchors cannot reach: the last good one stays, and the reason shows.
        refused = err instanceof Error ? err.message : String(err);
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setDrag(null);
      const l = live.current;
      if (!moved) {
        l.onSelect(m.ref);
        l.onSeek(from / fps);
        return;
      }
      l.onDraft(null);
      if (refused) l.onError(refused);
      if (last && last.frame !== from) {
        const what = m.ref.kind === "music" ? "il mark" : "il mark di clip";
        l.onChange(last.plan, `spostato ${what} «${m.label}» al fotogramma ${last.frame}${last.snapped ? ` (sul ${last.snapped})` : ""}`);
      }
      l.onSelect(m.ref);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const clipTop = p.lanes.length ? p.lanes[0]!.top : p.rulerH;
  const videoBottom = p.lanes.length ? p.lanes[p.lanes.length - 1]!.top + p.lanes[p.lanes.length - 1]!.height : p.height;
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden z-[7]" data-testid="timeline-marks">
      {marks.map((m) => {
        if (m.frame === null) return null;
        const on = sameMark(m.ref, p.selected) || (!!drag && sameMark(m.ref, drag.ref));
        const left = x(m.frame);
        if (left < -120 || left > p.width + 20) return null;
        const hex = MARK_HEX[m.color];
        const music = m.ref.kind === "music";
        const pinned = !!m.anchor && Math.abs(m.anchor.off) < 0.5;
        const chip = (
          <button type="button"
                  className="absolute pointer-events-auto ml-1 px-1 rounded-sm text-[9.5px] leading-[13px] whitespace-nowrap font-medium cursor-ew-resize outline-none focus-visible:ring-1 focus-visible:ring-white"
                  style={{
                    top: music ? 1 : clipTop + 2,
                    background: music ? hex : "rgba(0,0,0,0.8)",
                    color: music ? "#0a0a0a" : hex,
                    border: music ? undefined : `1px solid ${hex}`,
                    boxShadow: on ? "0 0 0 1.5px #121314, 0 0 0 3px #f5f5f5" : undefined,
                  }}
                  data-testid="mark-chip" data-kind={m.ref.kind} data-id={m.ref.id} data-frame={m.frame} data-label={m.label}
                  data-anchored={m.anchor ? (pinned ? "1" : "off") : "0"} data-selected={on ? "1" : "0"}
                  title={`${m.label} · clic: testina qui · trascina per spostarlo (⇧ libero)${m.anchor ? ` · agganciato a «${m.anchor.label}»` : ""}`}
                  onPointerDown={(e) => startDrag(e, m)}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); p.onSelect(m.ref); p.onSeek(m.frame! / fps); } }}>
            {m.anchor ? (pinned ? "⚓ " : "⚠ ") : ""}{m.label}
          </button>
        );
        return (
          <div key={`${m.ref.kind}-${m.ref.id}`} className="absolute top-0" style={{ left, height: p.height }}
               data-testid={music ? `marker-${m.isDrop ? "drop" : "note"}` : "clip-mark"}>
            {music ? (
              <div className={`absolute top-0 bottom-0 -ml-px ${m.isDrop ? "w-[2px]" : "w-px"}`} style={{ background: hex, opacity: m.isDrop ? 0.85 : 0.65 }} />
            ) : (
              <div className="absolute -ml-px w-0" style={{ top: clipTop, height: videoBottom - clipTop, borderLeft: `1px ${pinned ? "solid" : "dashed"} ${hex}`, opacity: 0.8 }} />
            )}
            {chip}
          </div>
        );
      })}
      {drag && (
        <div className="absolute pointer-events-none px-1 rounded-sm bg-black/90 text-[10px] leading-[13px] tabular-nums whitespace-nowrap text-neutral-100"
             style={{ left: x(drag.frame) + 4, top: clipTop + 18 }} data-testid="mark-drag-label">
          f {drag.frame} · {(drag.frame / fps).toFixed(3).replace(".", ",")} s{drag.snapped ? <span className="text-sky-300"> · {drag.snapped}</span> : null}
        </div>
      )}
    </div>
  );
}
