import { Timeline, type TimelineState } from "@xzdarcy/react-timeline-editor";
import type { TimelineAction, TimelineRow } from "@xzdarcy/timeline-engine";
import "@xzdarcy/react-timeline-editor/dist/react-timeline-editor.css";
import "./timeline.css";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  addCurvePoint, canPlace, curveOf, findItem, frameAtSource, itemEndFrame, itemFrames, itemStartFrame, meanSpeed, move,
  planDuration, removeCurvePoint, slipItem, sourceAtFrame, sourceKey, toFrame, trimEnd, trimStart,
  type EditItem, type EditPlan, type SourceInfo,
} from "../../../../shared/editPlan";
import type { SpeedPoint } from "../../../../shared/speedCurve";
import {
  KEY_STEP, keyAnchor, wheelPx, zoomAt, zoomFactor, zoomInput, zoomLimits, type ZoomView,
} from "./timelineZoom";
import { CURVE_GRID, curvePath, gridLabels, dragCurvePoint, speedLabel, speedTag, speedToY, type Band, type CurveDrag } from "./curveView";
import type { Beats } from "./api";
import { mediaUrl } from "./api";
import {
  DRAG_TYPE, START_LEFT, clientXToTime, maxScrollLeft, rulerLabel, rulerStep, snapEdge, snapMove,
  timeToPx, timelineContentWidth, videoGaps,
  type DragPayload,
} from "./logic";
import { useFrame } from "./useFrames";

/**
 * The timeline: `@xzdarcy/react-timeline-editor` draws the rows, the ruler, the playhead
 * and runs the drags; every drag END goes through the pure operations of
 * `shared/editPlan.ts` (move, trimStart/trimEnd, slipItem) after our own snapping and
 * frame rounding. The component's internal data is never trusted: it mutates the
 * actions it is given, so every render hands it fresh ones built from the plan, and a
 * refused drag (overlap) simply snaps back.
 *
 * Drawn on top, in our own overlay: markers (the drop in orange), the snap guide while
 * dragging, the drop indicator for pieces coming from the library, and the holes of the
 * video in black (what the preview and the render show there).
 *
 * The scrollable width is ours, not the component's (`timelineContentWidth`: the end of
 * the plan + 24 px, or, while a piece is dragged or trimmed past the end, the piece + a
 * lead). The component sizes its rows in whole ruler steps (it parseInt()s the scale
 * counts) plus five spare ones, so you could scroll into seconds that do not exist. Two
 * holds: `minScaleCount = maxScaleCount` = the steps that cover our width (rounded up),
 * which also bounds a drag on the right (the lead is what lets a piece keep going); and
 * a CSS max-width on the rows' inner scroll container (`--tl-width`, timeline.css) cuts
 * the rest of that last step, so the scroll stops at our width to the pixel.
 *
 * The speed curve of the selected video piece is edited ON the piece (CurveEditor): no
 * extra row, so the layout never jumps when the selection changes, and the curve sits
 * exactly over the frames it re-times. While a point is dragged the plan travels as a
 * draft (`onDraft`): preview and piece length follow live, and the gesture lands in the
 * undo history once, on release.
 */

const MUSIC_ID = "__music";
const H_TIME = 32;
const H_GAP = 10; // the component's edit area has margin-top: 10px
const ROW_H: Record<string, number> = { video: 64, audio: 34, music: 52 };
const HEAD_W = 58;

type Props = {
  plan: EditPlan;
  sources: Record<string, SourceInfo | null>;
  beats: Beats | null;
  time: number;
  playing: boolean;
  pps: number;
  snap: boolean;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onSeek: (t: number) => void;
  /** A new plan from a gesture; `what` is the line the status bar shows. */
  onChange: (plan: EditPlan, what: string) => void;
  onError: (msg: string) => void;
  onDropPayload: (p: DragPayload, t: number, trackId: string | null) => void;
  /** Zoom that fits the whole plan: the zoom-out limit. */
  fitPps: number;
  /** A new zoom (px/s); null = back to "fit", which then follows the plan. */
  onPps: (pps: number | null) => void;
  /** Filled by the timeline: +/− from the keyboard zoom around the playhead. */
  api?: React.RefObject<TimelineApi | null>;
  /** The curve point picked on the selected piece (⌫ removes it instead of the piece). */
  curvePoint: CurvePoint | null;
  onCurvePoint: (p: CurvePoint | null) => void;
  /** The plan while a curve point is dragged (null: the gesture ended). */
  onDraft: (plan: EditPlan | null) => void;
};

export type CurvePoint = { id: string; index: number };
export type TimelineApi = { zoomStep: (dir: 1 | -1) => void };

type Gesture =
  | { kind: "move"; id: string; start: number; end: number; overlap: boolean; guide: number | null }
  | { kind: "resize"; id: string; end: number; guide: number | null }
  | { kind: "slip"; id: string; dt: number };

export default function EditTimeline(p: Props) {
  const { plan, pps, time } = p;
  const fps = plan.fps;
  const ref = useRef<TimelineState>(null);
  const box = useRef<HTMLDivElement>(null);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [width, setWidth] = useState(800);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  const [drop, setDrop] = useState<{ t: number } | null>(null);
  const [alt, setAlt] = useState(false);
  /** Bumped after every gesture: forces fresh action objects (see the header). */
  const [gen, setGen] = useState(0);
  const live = useRef(p);
  live.current = p;

  // ---- zoom and pan (timelineZoom.ts) ------------------------------------------------
  // Wheel events come faster than renders: they accumulate on `view` (the view we want),
  // one zoom per animation frame is handed to the editor (`inFlight`), and the scroll that
  // keeps the anchor in place is applied in the layout effect of the render that brings
  // THAT zoom, before paint; never a later event's scroll on an earlier zoom, which the
  // narrower rows would clamp.
  const view = useRef<ZoomView>({ pps, scrollLeft: 0 });
  const inFlight = useRef<ZoomView | null>(null);
  const frameReq = useRef(0);
  /** The curve point under the hand (dragging) or the mouse (hover): its label shows. */
  const [curveHot, setCurveHot] = useState<{ index: number; dragging: boolean } | null>(null);

  useEffect(() => {
    const k = (e: KeyboardEvent) => setAlt(e.altKey);
    const blur = () => setAlt(false);
    window.addEventListener("keydown", k);
    window.addEventListener("keyup", k);
    window.addEventListener("blur", blur);
    return () => { window.removeEventListener("keydown", k); window.removeEventListener("keyup", k); window.removeEventListener("blur", blur); };
  }, []);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.getBoundingClientRect().width));
    ro.observe(el);
    setWidth(el.getBoundingClientRect().width);
    return () => ro.disconnect();
  }, []);

  const duration = planDuration(plan);
  // The DOM rounds scrollLeft to whole pixels: re-reading it after each of our own zoom
  // steps would add up to half a pixel of drift per step. Only a scroll that is not ours
  // (more than a pixel off) or a zoom from elsewhere replaces the exact view.
  if (!inFlight.current && !frameReq.current && (view.current.pps !== pps || Math.abs(view.current.scrollLeft - scrollLeft) > 1)) {
    view.current = { pps, scrollLeft };
  }
  const { scale, split } = rulerStep(pps, fps);
  const scaleWidth = scale * pps;
  const dragEnd = gesture && (gesture.kind === "move" || gesture.kind === "resize") ? gesture.end : null;
  const contentWidth = timelineContentWidth(duration, pps, dragEnd);
  const scaleCount = Math.max(1, Math.ceil(contentWidth / scaleWidth - 1e-9));
  // Never narrower than the window: the rows still fill it when the plan is short.
  const rowsWidth = Math.max(START_LEFT + contentWidth, width);

  // ---- rows: tracks, then the music -------------------------------------------------
  const rows: { id: string; kind: "video" | "audio" | "music"; name: string }[] = useMemo(() => {
    const out: { id: string; kind: "video" | "audio" | "music"; name: string }[] = [];
    let v = 0, a = 0;
    for (const t of plan.tracks) out.push({ id: t.id, kind: t.kind, name: t.kind === "video" ? `V${++v}` : `A${++a}` });
    if (plan.music) out.push({ id: MUSIC_ID, kind: "music", name: "Musica" });
    return out;
  }, [plan.tracks, plan.music]);

  const editorData: TimelineRow[] = useMemo(() => {
    void gen;
    const data: TimelineRow[] = plan.tracks.map((t) => ({
      id: t.id,
      rowHeight: ROW_H[t.kind],
      actions: t.items.map((it) => ({
        id: it.id,
        start: itemStartFrame(it, fps) / fps,
        end: itemEndFrame(it, fps) / fps,
        effectId: t.kind,
        selected: it.id === p.selectedId,
        movable: !alt,
        flexible: !alt,
      })),
    }));
    if (plan.music) {
      data.push({
        id: MUSIC_ID,
        rowHeight: ROW_H.music,
        actions: [{ id: MUSIC_ID, start: 0, end: Math.max(duration, 1 / fps), effectId: "music", movable: false, flexible: false }],
      });
    }
    return data;
  }, [plan, fps, p.selectedId, alt, gen, duration]);

  const zoomFrame = () => ({
    viewport: width, planEnd: duration, limits: zoomLimits(live.current.fitPps, width, fps),
  });
  /**
   * Scroll the rows to x, in whole pixels. The DOM keeps whole pixels: a fractional target
   * reads back different, react-virtualized takes that for a user scroll, flags
   * "isScrolling" and keeps re-using the rows it drew at the old zoom for 150 ms (the
   * pieces stop following the zoom). Checked again on the next frame, in case the rows
   * were not wide enough yet and the browser clamped it.
   */
  const scrollTo = (exact: number) => {
    const x = Math.max(0, Math.round(exact));
    ref.current?.setScrollLeft(x);
    setScrollLeft(x);
    requestAnimationFrame(() => {
      // The component keeps its own copy of the scroll: if the rows ended up elsewhere,
      // only the DOM can be told again (its scroll event then syncs the ruler).
      const g = box.current?.querySelector<HTMLElement>(".timeline-editor-edit-area .ReactVirtualized__Grid");
      if (g && Math.abs(g.scrollLeft - x) > 1) g.scrollLeft = x;
    });
  };
  const zoomBy = (factor: number, anchorX: number) => {
    view.current = zoomAt(view.current, factor, anchorX, zoomFrame());
    if (frameReq.current) return;
    frameReq.current = requestAnimationFrame(() => {
      frameReq.current = 0;
      const n = view.current;
      if (Math.abs(n.pps - live.current.pps) < 1e-9) {
        // Same zoom (at a limit, or already rendered): only the scroll can have moved.
        scrollTo(n.scrollLeft);
        return;
      }
      inFlight.current = n;
      live.current.onPps(n.pps <= zoomLimits(live.current.fitPps, width, fps).min * (1 + 1e-6) ? null : n.pps);
    });
  };
  useLayoutEffect(() => {
    const n = inFlight.current;
    if (!n) return;
    inFlight.current = null;
    // A zoom from elsewhere (fit, a clamp) won: the view resyncs on the next render.
    if (Math.abs(n.pps - pps) > 1e-6) return;
    scrollTo(n.scrollLeft);
  }, [pps]);
  useEffect(() => () => cancelAnimationFrame(frameReq.current), []);
  if (p.api) p.api.current = {
    zoomStep: (dir) => zoomBy(dir > 0 ? KEY_STEP : 1 / KEY_STEP, keyAnchor(view.current, live.current.time, width)),
  };

  // Native listener: React's wheel listeners are passive, and ctrl+wheel (the pinch) not
  // prevented zooms the whole page instead of the timeline.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const px = wheelPx(e);
        if (px) zoomBy(zoomFactor(px, zoomInput(e)), e.clientX - el.getBoundingClientRect().left);
        return;
      }
      // A plain vertical wheel pans the time, as in Premiere and CapCut: the rows are few
      // and fit, there is nothing to scroll vertically. Sideways (trackpad, ⇧) is native.
      if (!e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        const max = maxScrollLeft(timelineContentWidth(planDuration(live.current.plan), view.current.pps), el.getBoundingClientRect().width);
        const target = Math.min(max, Math.max(0, view.current.scrollLeft + wheelPx(e)));
        const dx = target - view.current.scrollLeft;
        view.current = { ...view.current, scrollLeft: target };
        // A zoom on its way: the pan rides with it (same px at any scale), else scroll now.
        if (inFlight.current) inFlight.current = { ...inFlight.current, scrollLeft: Math.max(0, inFlight.current.scrollLeft + dx) };
        else if (!frameReq.current) ref.current?.setScrollLeft(target);
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  // ---- the playhead follows the program time ------------------------------------------
  useEffect(() => {
    ref.current?.setTime(time);
    if (!p.playing) return;
    const x = timeToPx(time, pps) - scrollLeft;
    if (x < 0 || x > width - HEAD_W - 40) ref.current?.setScrollLeft(Math.max(0, timeToPx(time, pps) - 80));
  }, [time, pps, p.playing, scrollLeft, width]);

  const done = useCallback(() => { setGesture(null); setGen((g) => g + 1); }, []);

  // The area shrank under the view (the plan got shorter, a drag past the end let go):
  // the ruler and the rows must land together on the new end, not keep the old offset.
  useEffect(() => {
    const m = maxScrollLeft(contentWidth, width);
    if (scrollLeft > m + 0.5) ref.current?.setScrollLeft(m);
  }, [contentWidth, width, scrollLeft]);
  const srcDur = (it: EditItem) => p.sources[sourceKey(it.source)]?.duration;
  const snapOpts = (excludeItemId?: string) => ({ on: p.snap, pps, playhead: time, excludeItemId });

  // ---- moves ----------------------------------------------------------------------------
  const onActionMoving = ({ action, row, start, end }: { action: TimelineAction; row: TimelineRow; start: number; end: number }) => {
    if (action.id === MUSIC_ID) return false;
    const it = findItem(plan, action.id);
    if (!it) return false;
    const s = snapMove(plan, start, end - start, snapOpts(it.id));
    const overlap = !canPlace(plan, row.id, toFrame(s.start, fps), itemFrames(it, fps), it.id);
    setGesture({ kind: "move", id: it.id, start, end, overlap, guide: s.snapped });
  };
  const onActionMoveEnd = ({ action, row, start, end }: { action: TimelineAction; row: TimelineRow; start: number; end: number }) => {
    const it = findItem(plan, action.id);
    if (it) {
      const s = snapMove(plan, start, end - start, snapOpts(it.id));
      if (toFrame(s.start, fps) !== itemStartFrame(it, fps)) {
        try {
          p.onChange(move(plan, it.id, s.start, row.id), `spostato «${it.label ?? it.id}»`);
        } catch (e) {
          p.onError(e instanceof Error ? e.message : String(e));
        }
      }
    }
    done();
  };

  // ---- trims from the edges ----------------------------------------------------------
  const onActionResizing = ({ action, start, end, dir }: { action: TimelineAction; start: number; end: number; dir: "left" | "right" }) => {
    const it = findItem(plan, action.id);
    if (!it) return false;
    const track = plan.tracks.find((t) => t.items.some((x) => x.id === it.id))!;
    const i = track.items.findIndex((x) => x.id === it.id);
    const s0 = itemStartFrame(it, fps) / fps;
    if (dir === "left") {
      const prevEnd = i > 0 ? itemEndFrame(track.items[i - 1]!, fps) / fps : 0;
      // Where source second 0 would land extending the head (the curve continues at its end speed).
      const sourceHead = s0 + frameAtSource(it, 0, fps) / fps;
      if (start < Math.max(prevEnd, sourceHead) - 1e-6) return false;
      if (end - start < 1 / fps) return false;
    } else {
      const next = track.items[i + 1];
      const nextStart = next ? itemStartFrame(next, fps) / fps : Infinity;
      const d = srcDur(it);
      const sourceTail = d === undefined ? Infinity : s0 + frameAtSource(it, d, fps) / fps;
      if (end > Math.min(nextStart, sourceTail) + 1e-6) return false;
      if (end - start < 1 / fps) return false;
    }
    const g = snapEdge(plan, dir === "left" ? start : end, snapOpts(it.id));
    setGesture({ kind: "resize", id: it.id, end, guide: g.snapped });
  };
  const onActionResizeEnd = ({ action, start, end, dir }: { action: TimelineAction; start: number; end: number; dir: "left" | "right" }) => {
    const it = findItem(plan, action.id);
    if (it) {
      try {
        const name = it.label ?? it.id;
        if (dir === "left") {
          const t = snapEdge(plan, start, snapOpts(it.id)).t;
          if (toFrame(t, fps) !== itemStartFrame(it, fps)) p.onChange(trimStart(plan, it.id, t), `accorciato l'inizio di «${name}»`);
        } else {
          const t = snapEdge(plan, end, snapOpts(it.id)).t;
          if (toFrame(t, fps) !== itemEndFrame(it, fps)) {
            p.onChange(trimEnd(plan, it.id, t, { sourceDuration: srcDur(it) }), `cambiata la fine di «${name}»`);
          }
        }
      } catch (e) {
        p.onError(e instanceof Error ? e.message : String(e));
      }
    }
    done();
  };

  // ---- slip (⌥ + drag inside a piece) and the song's offset (⌥ + drag on the music) ----
  const startSlip = (e: React.PointerEvent, id: string) => {
    if (!e.altKey || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    const isMusic = id === MUSIC_ID;
    const it = isMusic ? null : findItem(plan, id);
    if (!isMusic && !it) return;
    const speed = it ? meanSpeed(it) : 1;
    // Content follows the hand: dragging right shows what came EARLIER in the source.
    const dtOf = (x: number) => Math.round((-(x - x0) / pps) * speed * fps) / fps;
    const mv = (ev: PointerEvent) => setGesture({ kind: "slip", id, dt: dtOf(ev.clientX) });
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      const cur = live.current;
      const dt = dtOf(ev.clientX);
      if (dt) {
        if (isMusic && cur.plan.music) {
          const offset = Math.max(0, Math.round((cur.plan.music.offset + dt) * 1000) / 1000);
          const moved = offset - cur.plan.music.offset;
          // The beat grid is the song's: it travels with it on the timeline.
          const b = cur.plan.beats;
          const beats = b ? { ...b, firstBeat: Math.round((((b.firstBeat - moved) % (60 / b.bpm)) + 60 / b.bpm) % (60 / b.bpm) * 1e6) / 1e6 } : b;
          cur.onChange({ ...cur.plan, music: { ...cur.plan.music, offset }, beats }, `musica spostata: parte da ${offset.toFixed(3)} s della canzone`);
        } else if (it) {
          const d = cur.sources[sourceKey(it.source)]?.duration;
          if (d === undefined) cur.onError("durata della sorgente sconosciuta: slip non possibile");
          else cur.onChange(slipItem(cur.plan, it.id, dt, d), `slip di «${it.label ?? it.id}»`);
        }
      }
      done();
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  };

  // ---- the speed curve of the selected piece --------------------------------------------
  const startCurveDrag = (e: React.PointerEvent, id: string, index: number, band: Band) => {
    if (e.button !== 0) return;
    // Ours, not the timeline's: no move of the piece, no slip.
    e.preventDefault();
    e.stopPropagation();
    const cur = live.current;
    const it = findItem(cur.plan, id);
    if (!it) return;
    const name = it.label ?? it.id;
    if (e.altKey) {
      try {
        cur.onChange(removeCurvePoint(cur.plan, id, index), `tolto un punto della curva di «${name}»`);
        cur.onCurvePoint(null);
      } catch (err) {
        cur.onError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    cur.onCurvePoint({ id, index });
    const pt = curveOf(it)[index]!;
    const g: CurveDrag = {
      base: cur.plan, itemId: id, index, t0: pt.t, speed0: pt.speed,
      width: (itemFrames(it, fps) / fps) * pps, band,
    };
    const x0 = e.clientX, y0 = e.clientY;
    let last: EditPlan | null = null;
    setCurveHot({ index, dragging: true });
    const mv = (ev: PointerEvent) => {
      try {
        last = dragCurvePoint(g, ev.clientX - x0, ev.clientY - y0, ev.shiftKey);
        live.current.onDraft(last);
      } catch { /* a position the plan refuses: the last good one stays */ }
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setCurveHot(null);
      const l = live.current;
      l.onDraft(null);
      const moved = last && findItem(last, id);
      if (last && moved && JSON.stringify(moved.speedCurve) !== JSON.stringify(it.speedCurve)) {
        const p2 = curveOf(moved)[index];
        l.onChange(last, `curva di «${name}»: punto a ${speedLabel(p2?.speed ?? 1)}×, il pezzo dura ${(itemFrames(moved, fps) / fps).toFixed(2).replace(".", ",")} s`);
      }
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  const addPointAt = (id: string, u: number) => {
    const cur = live.current;
    const it = findItem(cur.plan, id);
    if (!it) return;
    try {
      const next = addCurvePoint(cur.plan, id, u);
      if (next === cur.plan) return;
      const pts = curveOf(findItem(next, id)!);
      const index = pts.reduce((best, q, i) => (Math.abs(q.t - u) < Math.abs(pts[best]!.t - u) ? i : best), 0);
      cur.onChange(next, `aggiunto un punto alla curva di «${it.label ?? it.id}»`);
      cur.onCurvePoint({ id, index });
    } catch (err) {
      cur.onError(err instanceof Error ? err.message : String(err));
    }
  };

  // ---- drops from the library --------------------------------------------------------
  const timeAt = (clientX: number) => {
    const r = box.current!.getBoundingClientRect();
    // The box starts after the track heads: its left edge is the rows' left edge.
    return clientXToTime(clientX, r.left, scrollLeft, pps);
  };
  const rowAt = (clientY: number): string | null => {
    const r = box.current!.getBoundingClientRect();
    let y = clientY - r.top - H_TIME - H_GAP;
    for (const row of rows) {
      const h = ROW_H[row.kind]!;
      if (y >= 0 && y < h) return row.id;
      y -= h;
    }
    return null;
  };
  const onDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setDrop({ t: snapEdge(plan, timeAt(e.clientX), snapOpts()).t });
  };
  const onDrop = (e: React.DragEvent) => {
    const raw = e.dataTransfer.getData(DRAG_TYPE);
    setDrop(null);
    if (!raw) return;
    e.preventDefault();
    try {
      const payload = JSON.parse(raw) as DragPayload;
      p.onDropPayload(payload, snapEdge(plan, timeAt(e.clientX), snapOpts()).t, rowAt(e.clientY));
    } catch {
      p.onError("non riesco a leggere cosa hai trascinato");
    }
  };

  // ---- rendering of the pieces ------------------------------------------------------
  const getActionRender = (action: TimelineAction) => {
    if (action.id === MUSIC_ID) {
      return (
        <MusicBlock plan={plan} beats={p.beats} pps={pps} dt={gesture?.kind === "slip" && gesture.id === MUSIC_ID ? gesture.dt : 0}
                    onPointerDown={(e) => startSlip(e, MUSIC_ID)} />
      );
    }
    const it = findItem(plan, action.id);
    if (!it) return null;
    const g = gesture && gesture.id === it.id ? gesture : null;
    const selected = it.id === p.selectedId;
    const kind = action.effectId as "video" | "audio";
    return (
      <PieceBlock
        item={it} fps={fps} pps={pps} kind={kind}
        selected={selected}
        curve={kind === "video" && selected && !alt && g?.kind !== "move" ? {
          point: p.curvePoint?.id === it.id ? p.curvePoint.index : null,
          hot: curveHot,
          onHover: (index) => setCurveHot((h) => (h?.dragging ? h : index === null ? null : { index, dragging: false })),
          onPointDown: (e, index, band) => startCurveDrag(e, it.id, index, band),
          onAdd: (u) => addPointAt(it.id, u),
        } : null}
        overlap={g?.kind === "move" && g.overlap}
        slipDt={g?.kind === "slip" ? g.dt : 0}
        alt={alt}
        known={p.sources[sourceKey(it.source)] !== null}
        onPointerDown={(e) => startSlip(e, it.id)}
      />
    );
  };

  const x = (t: number) => START_LEFT + t * pps - scrollLeft;
  const guide = gesture && gesture.kind !== "slip" ? gesture.guide : null;
  const rowsHeight = rows.reduce((s, r) => s + ROW_H[r.kind]!, 0);
  // Holes of the video, black on every video row. Hidden while a piece moves or is
  // trimmed: the overlay sits above the pieces and would cover the one under the hand.
  const gaps = gesture && gesture.kind !== "slip" ? [] : videoGaps(plan);
  const videoRows: number[] = [];
  rows.reduce((top, r) => { if (r.kind === "video") videoRows.push(top); return top + ROW_H[r.kind]!; }, H_TIME + H_GAP);

  return (
    <div className="flex h-full min-h-0 bg-[#121314]" data-testid="edit-timeline">
      {/* track heads */}
      <div className="shrink-0 border-r border-neutral-900 text-[10px] text-neutral-400" style={{ width: HEAD_W }}>
        <div style={{ height: H_TIME + H_GAP }} className="flex items-end px-1.5 pb-1 tabular-nums text-neutral-500">
          {p.snap ? "aggancio" : "libero"}
        </div>
        {rows.map((r) => (
          <div key={r.id} style={{ height: ROW_H[r.kind] }}
               className="px-1.5 flex items-center border-b border-neutral-900/70">
            <span className={r.kind === "video" ? "text-sky-200" : r.kind === "music" ? "text-amber-200/90" : "text-emerald-200/90"}>
              {r.name}
            </span>
          </div>
        ))}
      </div>

      <div ref={box} className="relative flex-1 min-w-0 edit-tl" style={{ "--tl-width": `${rowsWidth}px` } as React.CSSProperties}
           data-content-width={Math.round(START_LEFT + contentWidth)} data-pps={pps} onDragOver={onDragOver} onDragLeave={() => setDrop(null)} onDrop={onDrop}>
        <Timeline
          ref={ref}
          editorData={editorData}
          effects={{ video: { id: "video" }, audio: { id: "audio" }, music: { id: "music" } }}
          scale={scale}
          scaleSplitCount={split}
          scaleWidth={scaleWidth}
          startLeft={START_LEFT}
          minScaleCount={scaleCount}
          maxScaleCount={scaleCount}
          rowHeight={ROW_H.video}
          dragLine={p.snap}
          autoScroll
          autoReRender
          getScaleRender={(t) => <span className="text-[9.5px] tabular-nums">{rulerLabel(t, fps)}</span>}
          getActionRender={getActionRender}
          onActionMoving={onActionMoving}
          onActionMoveEnd={onActionMoveEnd}
          onActionResizing={onActionResizing}
          onActionResizeEnd={onActionResizeEnd}
          onClickActionOnly={(_e, { action }) => { if (action.id !== MUSIC_ID) p.onSelect(action.id); }}
          onClickRow={(e, { time: t }) => {
            if ((e.target as HTMLElement).closest(".timeline-editor-action")) return;
            p.onSelect(null);
            p.onSeek(toFrame(t, fps) / fps);
          }}
          onClickTimeArea={(t) => { p.onSeek(Math.max(0, toFrame(t, fps) / fps)); return undefined; }}
          onCursorDrag={(t) => p.onSeek(Math.max(0, toFrame(t, fps) / fps))}
          onScroll={({ scrollLeft: sl }) => setScrollLeft(sl)}
          onChange={() => false}
          style={{ width: "100%", height: "100%" }}
        />

        {/* overlay: holes of the video, markers, snap guide, drop indicator */}
        <div className="pointer-events-none absolute inset-0 overflow-hidden">
          {gaps.flatMap((g) => videoRows.map((top) => (
            <div key={`${g.start}-${top}`} data-testid="video-gap" title="vuoto: qui il video è nero"
                 className="absolute bg-black rounded-[3px] border border-neutral-800/80"
                 style={{ left: x(g.start), width: (g.end - g.start) * pps, top: top + 2, height: ROW_H.video! - 4 }} />
          )))}
          {plan.markers.map((m) => {
            const isDrop = m.kind === "drop";
            const left = x(m.t);
            if (left < -20 || left > width) return null;
            return (
              <div key={`${m.t}-${m.label}`} className="absolute top-0" style={{ left, height: H_TIME + H_GAP + rowsHeight }}
                   data-testid={`marker-${m.kind}`}>
                <div className={`absolute top-0 bottom-0 -ml-px ${isDrop ? "w-[2px] bg-orange-400/80" : "w-px bg-amber-400/60"}`} />
                <div className={`absolute top-[1px] ml-1 px-1 rounded-sm text-[9.5px] leading-[13px] whitespace-nowrap ${
                  isDrop ? "bg-orange-500 text-neutral-950 font-medium" : "bg-amber-400/80 text-neutral-950"}`}>
                  {m.label}
                </div>
              </div>
            );
          })}
          {guide !== null && (
            <div className="absolute w-px bg-sky-300" style={{ left: x(guide), top: H_TIME, height: H_GAP + rowsHeight }} />
          )}
          {drop && (
            <div className="absolute w-[2px] -ml-px bg-emerald-400" style={{ left: x(drop.t), top: H_TIME, height: H_GAP + rowsHeight }} />
          )}
        </div>
        {!plan.tracks.some((t) => t.items.length) && (
          <div className="pointer-events-none absolute left-0 right-0 text-center text-[11px] text-neutral-400"
               style={{ top: H_TIME + H_GAP + 22 }}>
            nessun pezzo: trascina qui una clip dalla libreria
          </div>
        )}
      </div>
    </div>
  );
}

// ---- blocks -------------------------------------------------------------------------

function Thumb({ url, t, w }: { url: string; t: number; w: number }) {
  const src = useFrame(url, t);
  return src
    ? <img src={src} alt="" draggable={false} className="h-full object-cover shrink-0" style={{ width: w }} />
    : <div className="h-full shrink-0 bg-neutral-900 border-r border-neutral-800/60" style={{ width: w }} />;
}

function PieceBlock({ item, fps, pps, kind, selected, curve, overlap, slipDt, alt, known, onPointerDown }: {
  item: EditItem; fps: number; pps: number; kind: "video" | "audio"; selected: boolean; curve: CurveProps | null;
  overlap: boolean; slipDt: number; alt: boolean; known: boolean; onPointerDown: (e: React.PointerEvent) => void;
}) {
  const frames = itemFrames(item, fps);
  const w = (frames / fps) * pps;
  const h = ROW_H[kind]! - 4;
  const fx = item.effects;
  const tags = [
    speedTag(item),
    fx.flashIn ? "flash" : "",
    fx.punchIn ? "colpo" : "",
    fx.pushIn ? "spinta" : "",
    fx.dissolveIn ? "dissolv." : "",
    fx.fadeIn ? "fade in" : "",
    fx.fadeOut ? "fade out" : "",
  ].filter(Boolean);
  const url = kind === "video" && known ? mediaUrl(item.source) : null;
  const tw = Math.max(18, Math.round(h * 0.5625));
  const n = url ? Math.min(400, Math.max(1, Math.ceil(w / tw))) : 0;
  const inS = item.in + slipDt;
  const border = overlap ? "border-rose-400" : selected ? "border-[#e8974a]" : "border-neutral-700/80";
  return (
    <div onPointerDown={onPointerDown}
         data-testid={`piece-${item.id}`} data-selected={selected ? "1" : "0"}
         className={`relative h-full w-full overflow-hidden rounded-[3px] border ${border}
                     ${alt ? "cursor-ew-resize" : "cursor-grab"}
                     ${kind === "video" ? "bg-[#3f6076]" : "bg-emerald-900/70"} ${overlap ? "bg-rose-900/80" : ""}`}
         style={selected ? { boxShadow: "inset 0 0 0 1px #e8974a" } : undefined}>
      {url && (
        <div className={`absolute inset-0 flex ${overlap ? "opacity-40" : "opacity-90"}`}>
          {Array.from({ length: n }, (_, i) => {
            const tl = Math.min(frames / fps, ((i + 0.5) * tw) / pps);
            return <Thumb key={i} url={url} t={sourceAtFrame(item, tl * fps, fps) + slipDt} w={tw} />;
          })}
        </div>
      )}
      <div className="absolute inset-x-0 top-0 flex items-center gap-1 px-1 py-[1px] bg-gradient-to-b from-black/80 to-transparent
                      text-[10px] leading-[13px] text-neutral-100 whitespace-nowrap">
        <span className="truncate font-medium">{item.label ?? item.id}</span>
        {tags.map((t) => <span key={t} className="text-[9px] text-amber-200/90">{t}</span>)}
      </div>
      {slipDt !== 0 && (
        <div className="absolute bottom-0.5 left-1 px-1 rounded-sm bg-black/80 text-[9.5px] tabular-nums text-sky-200">
          slip {slipDt > 0 ? "+" : ""}{slipDt.toFixed(3)} s · da {inS.toFixed(2)} s
        </div>
      )}
      {!known && <div className="absolute bottom-0.5 left-1 text-[9.5px] text-rose-300">sorgente mancante</div>}
      {curve ? <CurveEditor item={item} w={w} h={h - 2} {...curve} />
        : item.speedCurve && <MiniCurve points={item.speedCurve} w={w} h={h - 2} />}
    </div>
  );
}

// ---- the speed curve on the piece ---------------------------------------------------

type CurveProps = {
  /** The picked point of this piece, if any. */
  point: number | null;
  hot: { index: number; dragging: boolean } | null;
  onHover: (index: number | null) => void;
  onPointDown: (e: React.PointerEvent, index: number, band: Band) => void;
  /** Double click on the line: a new point at u (0..1 of the piece). */
  onAdd: (u: number) => void;
};

const GRID_FONT = 7.5;

/** Width of the timeline's trim handle at each edge of a piece (timeline.css). */
const EDGE = 8;

/** The band the curve uses inside a piece of height h: 10x at the top, 0.1x at the bottom. */
const curveBand = (h: number): Band => ({ top: 4, height: Math.max(8, h - 8) });

/** A piece with a curve, not selected: the shape, faint, so it reads as "this one ramps". */
function MiniCurve({ points, w, h }: { points: readonly SpeedPoint[]; w: number; h: number }) {
  const band = curveBand(h);
  return (
    <svg className="pointer-events-none absolute inset-0" width={w} height={h} data-testid="mini-curve">
      <path d={curvePath(points, w, band)} fill="none" stroke="#fbbf24" strokeOpacity={0.55} strokeWidth={1} />
    </svg>
  );
}

/**
 * The editable curve on the selected piece: log grid (1x stronger), the curve as it plays,
 * draggable points (inner ones also sideways, the ends only up and down), the label of
 * the point being touched. Only the points and the line take the mouse: the rest of the
 * piece still moves and trims as usual.
 */
function CurveEditor({ item, w, h, point, hot, onHover, onPointDown, onAdd }: { item: EditItem; w: number; h: number } & CurveProps) {
  const band = curveBand(h);
  const pts = curveOf(item);
  const last = pts.length - 1;
  const clipId = `curve-hit-${item.id.replace(/[^\w-]/g, "_")}`;
  const labelOf = (i: number) => {
    const q = pts[i]!;
    const x = Math.min(w - 30, Math.max(2, q.t * w - 14));
    const y = speedToY(q.speed, band);
    return { x, y: y < 18 ? y + 7 : y - 15, text: `${speedLabel(q.speed)}×` };
  };
  const shown = hot ? hot.index : point;
  const lab = shown !== null && shown <= last ? labelOf(shown) : null;
  return (
    // Above the timeline's trim handles (z-index 2), but only the points and the line take
    // the mouse: the edges still trim, the body still moves.
    <div className="pointer-events-none absolute inset-0 z-[3]" data-testid="curve-editor" data-points={pts.length}>
      <div className="pointer-events-none absolute inset-0 bg-black/45" />
      <svg className="pointer-events-none absolute inset-0 overflow-visible" width={w} height={h}>
        {CURVE_GRID.map((s) => {
          const y = speedToY(s, band);
          return (
            <line key={s} x1={0} x2={w} y1={y} y2={y} stroke={s === 1 ? "#e8974a" : "#ffffff"}
                  strokeOpacity={s === 1 ? 0.55 : 0.14} strokeDasharray={s === 1 ? undefined : "2 3"} />
          );
        })}
        {/* On the right: the left holds the piece's name and the first point. */}
        {w >= 70 && gridLabels(band, GRID_FONT).map(({ speed: s, y }) => (
          <text key={s} x={w - 12} y={y} fontSize={GRID_FONT} textAnchor="end"
                fill={s === 1 ? "#f5c08a" : "#d4d4d4"} fillOpacity={s === 1 ? 0.95 : 0.6}>{speedLabel(s)}×</text>
        ))}
        <path d={curvePath(pts, w, band)} fill="none" stroke="#fbbf24" strokeWidth={1.75} data-testid="curve-line" />
        {/* Fat invisible copy of the line: the target of the double click that adds a point.
            Clipped off the trim handles at the two edges. */}
        <clipPath id={clipId}><rect x={EDGE} y={0} width={Math.max(0, w - 2 * EDGE)} height={h} /></clipPath>
        <path d={curvePath(pts, w, band)} fill="none" stroke="transparent" strokeWidth={10} className="cursor-copy"
              clipPath={`url(#${clipId})`} style={{ pointerEvents: "stroke" }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                const r = (e.currentTarget.ownerSVGElement ?? e.currentTarget).getBoundingClientRect();
                onAdd(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
              }}>
          <title>doppio clic: aggiunge un punto</title>
        </path>
        {pts.map((q, i) => {
          const cx = Math.min(w - 4, Math.max(4, q.t * w));
          const cy = speedToY(q.speed, band);
          const on = i === point || hot?.index === i;
          return (
            <g key={i} style={{ pointerEvents: "all" }} className={i === 0 || i === last ? "cursor-ns-resize" : "cursor-move"}
               data-testid={`curve-point-${i}`} data-speed={q.speed} data-t={q.t}
               onPointerDown={(e) => onPointDown(e, i, band)}
               onPointerEnter={() => onHover(i)} onPointerLeave={() => onHover(null)}
               onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
              <circle cx={cx} cy={cy} r={7} fill="transparent" />
              <circle cx={cx} cy={cy} r={on ? 4.5 : 3.5} fill={i === point ? "#e8974a" : "#fde68a"} stroke="#1c1917" strokeWidth={1} />
              <title>{`${speedLabel(q.speed)}× · trascina${i === 0 || i === last ? " su e giù" : ""} · ⌥-clic o canc: toglie`}</title>
            </g>
          );
        })}
      </svg>
      {lab && (
        <div className="pointer-events-none absolute px-1 rounded-sm bg-black/85 text-[10px] leading-[13px] tabular-nums text-amber-200"
             style={{ left: lab.x, top: lab.y }} data-testid="curve-label">
          {lab.text}
        </div>
      )}
    </div>
  );
}

function MusicBlock({ plan, beats, pps, dt, onPointerDown }: {
  plan: EditPlan; beats: Beats | null; pps: number; dt: number; onPointerDown: (e: React.PointerEvent) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const duration = Math.max(planDuration(plan), 1 / plan.fps);
  const w = Math.max(1, Math.round(duration * pps));
  const h = ROW_H.music! - 4;
  const offset = (plan.music?.offset ?? 0) + dt;
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const cw = Math.min(w, 16000);
    c.width = cw;
    c.height = h * 2;
    const g = c.getContext("2d")!;
    g.clearRect(0, 0, cw, h * 2);
    const wf = beats?.waveform;
    const mid = h;
    if (wf) {
      g.fillStyle = "rgba(251, 191, 36, 0.55)";
      for (let px = 0; px < cw; px++) {
        const t0 = (px / cw) * duration + offset;
        const t1 = ((px + 1) / cw) * duration + offset;
        let m = 0;
        for (let i = Math.floor(t0 * wf.rate); i <= Math.floor(t1 * wf.rate); i++) m = Math.max(m, wf.peaks[i] ?? 0);
        const a = Math.max(1, m * (h - 4));
        g.fillRect(px, mid - a, 1, a * 2);
      }
    }
    // Beat grid: the plan's (what snapping uses), every 4th beat stronger.
    const grid = plan.beats;
    if (grid) {
      const period = 60 / grid.bpm;
      const shift = dt; // while slipping the song, the beats travel with it
      for (let k = Math.ceil((0 - grid.firstBeat + shift) / period); ; k++) {
        const t = grid.firstBeat + k * period - shift;
        if (t > duration) break;
        if (t < 0) continue;
        const px = (t / duration) * cw;
        g.fillStyle = k % 4 === 0 ? "rgba(255,255,255,0.55)" : "rgba(255,255,255,0.18)";
        g.fillRect(Math.round(px), 0, 1, h * 2);
      }
    }
  }, [w, h, beats, plan.beats, offset, duration, dt]);

  const name = plan.music ? String(plan.music.source).split("/").pop() : "";
  return (
    <div onPointerDown={onPointerDown} data-testid="music-row"
         className="relative h-full w-full overflow-hidden rounded-[3px] border border-amber-900/60 bg-[#2a2216] cursor-default">
      <canvas ref={canvas} className="absolute inset-0 w-full h-full" />
      <div className="absolute left-1 top-0.5 text-[10px] text-amber-100/90 whitespace-nowrap">
        {name} · da {offset.toFixed(2)} s{beats ? ` · ${beats.bpm} BPM` : ""}
        {!beats && <span className="text-neutral-400"> · forma d'onda in arrivo…</span>}
      </div>
    </div>
  );
}
