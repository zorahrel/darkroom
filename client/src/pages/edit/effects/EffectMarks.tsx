import { useRef, useState } from "react";
import {
  findItem, itemFrames, itemStartFrame, type EditItem, type EditPlan,
} from "../../../../../shared/editPlan";
import {
  effectMarks, moveEffect, sameEffect, snapEffectFrame, type EffectMark, type EffectRef,
} from "../../../../../shared/editEffects";
import { SNAP_PX, START_LEFT } from "../logic";

/**
 * The effects of every video piece, drawn ON the piece in a lane along its bottom edge,
 * exactly where they act: a hit is a diamond on its frame with a tail as long as its flash
 * (white) and its zoom hit (amber); edge effects are bands (fade in/out, dissolve) or a
 * line under the whole piece (slow push). Click picks one (shared with the inspector),
 * a horizontal drag moves a hit: it snaps to the drop and the other markers, the beats and
 * the playhead, always on whole frames, and the hit is saved at the source second that
 * shows there (through the speed curve). While dragging the plan travels as a draft, so the
 * program monitor follows live; the gesture is one undo step, on release.
 *
 * Mounted as an overlay of the timeline (above the component's rows), positioned with the
 * same time -> px map as the markers.
 */

export const LANE_H = 16;
/** Colours of the two parts of a hit, the same in the inspector. */
export const FLASH_C = "#f5f5f5";
export const ZOOM_C = "#fbbf24";
export const PICK_C = "#e8974a";

export type Lane = { trackId: string; top: number; height: number };

type Props = {
  plan: EditPlan;
  pps: number;
  scrollLeft: number;
  width: number;
  /** Video rows: top of the piece area in overlay coordinates and its height. */
  lanes: Lane[];
  time: number;
  snap: boolean;
  selected: EffectRef | null;
  onSelect: (ref: EffectRef) => void;
  onDraft: (plan: EditPlan | null) => void;
  onChange: (plan: EditPlan, what: string) => void;
};

type Drag = { ref: EffectRef; frame: number; snapped: string | null };

const fmtSec = (t: number) => t.toFixed(3).replace(".", ",");

export default function EffectMarks(p: Props) {
  const { plan, pps, scrollLeft } = p;
  const fps = plan.fps;
  const [drag, setDrag] = useState<Drag | null>(null);
  const live = useRef(p);
  live.current = p;

  const x = (t: number) => START_LEFT + t * pps - scrollLeft;

  const startDrag = (e: React.PointerEvent, item: EditItem, mark: EffectMark) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    // preventDefault keeps the focus where it was: an inspector field would swallow Canc.
    (e.currentTarget as HTMLElement).focus({ preventScroll: true });
    const cur = live.current;
    const base = cur.plan;
    const s0 = itemStartFrame(item, fps);
    const from = mark.frame;
    const x0 = e.clientX;
    const playhead = cur.time;
    const movable = mark.shape === "point";
    let moved = false;
    let last: { plan: EditPlan; ref: EffectRef; frame: number; snapped: string | null } | null = null;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);

    const mv = (ev: PointerEvent) => {
      if (!movable) return;
      const dx = ev.clientX - x0;
      if (!moved && Math.abs(dx) < 3) return;
      moved = true;
      const t = (s0 + from) / fps + dx / pps;
      const s = snapEffectFrame(base, item, t, { on: live.current.snap && !ev.shiftKey, tolerance: SNAP_PX / pps, playhead });
      if (last && last.frame === s.frame) return;
      try {
        const r = moveEffect(base, mark.ref, s.frame);
        last = { plan: r.plan, ref: r.ref, frame: s.frame, snapped: s.snapped?.what ?? null };
        setDrag({ ref: r.ref, frame: s.frame, snapped: last.snapped });
        // The playhead stays put: park it on the action, drag the hit onto it (it snaps),
        // and the monitor shows the flash landing there, live.
        live.current.onDraft(r.plan);
      } catch { /* a frame the plan refuses: the last good one stays */ }
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setDrag(null);
      const l = live.current;
      if (!moved || !last) {
        l.onSelect(mark.ref);
        return;
      }
      l.onDraft(null);
      if (last.frame !== from) {
        const where = `fotogramma ${s0 + last.frame}${last.snapped ? ` (sul ${last.snapped})` : ""}`;
        l.onChange(last.plan, `spostato ${mark.short} su «${item.label ?? item.id}» al ${where}`);
      }
      l.onSelect(last.ref);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const out: React.ReactNode[] = [];
  for (const lane of p.lanes) {
    const track = plan.tracks.find((t) => t.id === lane.trackId);
    if (!track) continue;
    for (const it of track.items) {
      // Bands first: the diamonds sit on top of a band that starts on the same frame.
      const marks = effectMarks(it, fps).filter((m) => m.inside).sort((a, b) => Number(a.shape === "point") - Number(b.shape === "point"));
      if (!marks.length) continue;
      const left = x(itemStartFrame(it, fps) / fps);
      const w = (itemFrames(it, fps) / fps) * pps;
      if (left + w < -20 || left > p.width + 20) continue;
      const top = lane.top + lane.height - LANE_H - 3;
      out.push(
        <div key={it.id} className="absolute" style={{ left, top, width: w, height: LANE_H }} data-testid={`fx-lane-${it.id}`}>
          {marks.map((m) => {
            const on = sameEffect(m.ref, p.selected) || (!!drag && sameEffect(m.ref, drag.ref));
            const key = `${m.ref.kind}-${m.ref.index ?? ""}`;
            const common = {
              "data-testid": "fx-mark",
              "data-kind": m.ref.kind,
              "data-item": it.id,
              "data-index": m.ref.index ?? "",
              "data-frame": itemStartFrame(it, fps) + m.frame,
              "data-selected": on ? "1" : "0",
              role: "button" as const,
              tabIndex: 0,
              onPointerDown: (e: React.PointerEvent) => startDrag(e, it, m),
              onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); p.onSelect(m.ref); } },
              onClick: (e: React.MouseEvent) => e.stopPropagation(),
            };
            if (m.shape === "point") return <PointMark key={key} mark={m} pps={pps} fps={fps} on={on} pieceW={w} common={common} />;
            return <BandMark key={key} mark={m} pps={pps} fps={fps} on={on} pieceW={w} common={common} />;
          })}
        </div>,
      );
    }
  }

  // While dragging: a guide on the frame the hit lands on, and where that is.
  if (drag) {
    const it = findItem(plan, drag.ref.itemId);
    const lane = it && p.lanes.find((l) => plan.tracks.find((t) => t.id === l.trackId)?.items.some((i) => i.id === it.id));
    if (it && lane) {
      const f = itemStartFrame(it, fps) + drag.frame;
      const gx = x(f / fps);
      out.push(
        <div key="__guide" className="absolute pointer-events-none" style={{ left: gx, top: lane.top - 6, height: lane.height + 6 }}>
          <div className={`absolute top-0 bottom-0 -ml-px w-px ${drag.snapped ? "bg-sky-300" : "bg-white/60"}`} />
          <div className="absolute -top-[14px] ml-1 px-1 rounded-sm bg-black/90 text-[10px] leading-[13px] tabular-nums whitespace-nowrap text-neutral-100"
               data-testid="fx-drag-label">
            f {f} · {fmtSec(f / fps)} s{drag.snapped ? <span className="text-sky-300"> · {drag.snapped}</span> : null}
          </div>
        </div>,
      );
    }
  }
  return <div className="pointer-events-none absolute inset-0 overflow-hidden z-[6]" data-testid="fx-marks">{out}</div>;
}

type Common = Record<string, unknown>;

/** A hit (or the head flash/zoom): diamond on its frame, tails for flash and zoom, short label. */
function PointMark({ mark, pps, fps, on, pieceW, common }: {
  mark: EffectMark; pps: number; fps: number; on: boolean; pieceW: number; common: Common;
}) {
  const cx = (mark.frame / fps) * pps;
  const room = pieceW - cx;
  const flashW = mark.flash ? Math.min(room, mark.flash * pps) : 0;
  const zoomW = mark.punch ? Math.min(room, mark.punch.duration * pps) : 0;
  const label = mark.short;
  const labelW = label.length * 5 + 8;
  const showLabel = room > labelW + 10;
  const hitW = Math.max(14, flashW + 6, zoomW + 6, showLabel ? labelW + 12 : 0);
  // Label on top, tails underneath: the label never hides how long the hit lasts.
  const mid = LANE_H / 2;
  return (
    <div {...common}
         className="absolute pointer-events-auto cursor-ew-resize outline-none focus-visible:ring-1 focus-visible:ring-neutral-200 rounded-sm"
         style={{ left: cx - 7, top: 0, width: hitW + 7, height: LANE_H }}
         title={`${mark.name} · trascina per spostarlo (aggancia a drop, beat e testina; ⇧ libero) · canc lo toglie`}>
      {/* Tails: how long the flash (white) and the zoom hit (amber) last. */}
      {flashW > 0 && (
        <div className="absolute rounded-r-sm" data-testid="fx-tail-flash"
             style={{ left: 7, top: LANE_H - 5, width: flashW, height: 2, background: `linear-gradient(90deg, ${FLASH_C}, ${FLASH_C}22)` }} />
      )}
      {zoomW > 0 && (
        <div className="absolute rounded-r-sm" data-testid="fx-tail-zoom"
             style={{ left: 7, top: LANE_H - 2.5, width: zoomW, height: 2, background: `linear-gradient(90deg, ${ZOOM_C}, ${ZOOM_C}22)` }} />
      )}
      <div className="absolute" style={{ left: 7, top: 0, width: 1, height: LANE_H, background: on ? PICK_C : "rgba(255,255,255,0.55)" }} />
      <div className="absolute rotate-45 rounded-[1px]"
           style={{
             left: 7 - 4.5, top: mid - 4.5, width: 9, height: 9,
             background: on ? PICK_C : mark.flash ? FLASH_C : ZOOM_C,
             boxShadow: on ? `0 0 0 1.5px #1c1917, 0 0 0 3px ${PICK_C}` : "0 0 0 1px #1c1917",
           }} />
      {showLabel && (
        <span className={`absolute whitespace-nowrap px-1 rounded-sm text-[9px] leading-[10px] font-medium ${
                on ? "text-neutral-950" : "text-neutral-100"}`}
              style={{ left: 14, top: 0, background: on ? PICK_C : "rgba(0,0,0,0.72)" }}>
          {label}
        </span>
      )}
    </div>
  );
}

const BAND_STYLE: Record<string, { bg: string; edge: string }> = {
  fadeIn: { bg: "linear-gradient(90deg, rgba(0,0,0,0.85), rgba(0,0,0,0.15))", edge: "rgba(212,212,212,0.7)" },
  fadeOut: { bg: "linear-gradient(90deg, rgba(0,0,0,0.15), rgba(0,0,0,0.85))", edge: "rgba(212,212,212,0.7)" },
  dissolveIn: { bg: "linear-gradient(90deg, rgba(56,189,248,0.55), rgba(56,189,248,0.12))", edge: "rgba(125,211,252,0.9)" },
};

/** An edge effect: a band from the edge as long as it lasts, or the push under the whole piece. */
function BandMark({ mark, pps, fps, on, pieceW, common }: {
  mark: EffectMark; pps: number; fps: number; on: boolean; pieceW: number; common: Common;
}) {
  const title = `${mark.name} · clic per sceglierlo · canc lo toglie`;
  if (mark.shape === "whole") {
    const labelW = mark.short.length * 5 + 8;
    return (
      <div {...common} className="absolute pointer-events-auto cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-neutral-200"
           style={{ left: 0, width: pieceW, top: LANE_H - 4, height: 6 }} title={title}>
        <div className="absolute inset-x-0 bottom-[1px] h-[2px]"
             style={{ background: on ? PICK_C : "linear-gradient(90deg, rgba(253,230,138,0.25), rgba(253,230,138,0.8))" }} />
        {pieceW > labelW + 60 && (
          <span className={`absolute right-1 -top-[11px] px-1 rounded-sm text-[9px] leading-[12px] ${on ? "text-neutral-950" : "text-amber-100"}`}
                style={{ background: on ? PICK_C : "rgba(0,0,0,0.72)" }}>
            {mark.short}
          </span>
        )}
      </div>
    );
  }
  const w = Math.max(4, (mark.frames / fps) * pps);
  const left = mark.shape === "tail" ? pieceW - w : 0;
  const st = BAND_STYLE[mark.ref.kind] ?? BAND_STYLE.fadeIn!;
  return (
    <div {...common} className="absolute pointer-events-auto cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-neutral-200"
         style={{ left, width: w, top: 1, height: LANE_H - 5, background: st.bg, borderTop: `1px solid ${on ? PICK_C : st.edge}`,
                  boxShadow: on ? `inset 0 0 0 1px ${PICK_C}` : undefined }}
         title={title}>
      {w > mark.short.length * 5 + 6 && (
        <span className={`absolute top-0 px-0.5 text-[8.5px] leading-[9px] whitespace-nowrap ${on ? "text-orange-200" : "text-neutral-200"} ${
          mark.shape === "tail" ? "right-0.5" : "left-0.5"}`}>
          {mark.short}
        </span>
      )}
    </div>
  );
}

/**
 * The lanes of the video rows from the timeline's row list: the component pads every
 * action by 2 px top and bottom (timeline.css), so the piece starts 2 px into its row.
 */
export function videoLanes(rows: { id: string; kind: string; height: number }[], top: number): Lane[] {
  const out: Lane[] = [];
  let y = top;
  for (const r of rows) {
    if (r.kind === "video") out.push({ trackId: r.id, top: y + 2, height: r.height - 4 });
    y += r.height;
  }
  return out;
}
