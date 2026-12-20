import { Magnet, Minus, Plus } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Checkbox } from "../../../ui";
import { curveOf, frameAtSource, itemFrames, itemStartFrame, type EditItem } from "../../../../../shared/editPlan";
import { markColor } from "../../../../../shared/editMarks";
import { MARK_HEX } from "../marks/markStyle";
import { CURVE_MAX_SPEED, CURVE_MIN_SPEED } from "../../../../../shared/speedCurve";
import { curvePath, speedLabel, speedToY, type Band } from "../curveView";
import CurveNumber from "./CurveNumber";
import Row from "../InspectorRow";
import type { CurveEditing, CurvePoint } from "./useCurveEditing";

/**
 * The speed-curve graph of the inspector (CapCut's Velocità → Curva, with Resolve's
 * numbers): on the inspector's control column, with its tools in one bar attached under it, speed on a log scale 0.1x..10x with guides at
 * 0.25/0.5/1/2/4x, the piece's time across, the editor's playhead on it (click or drag
 * the background to move it). Points move both ways, Shift locks an axis, Alt is fine,
 * double click adds, Alt-click / Canc removes, the picked one has its numbers.
 *
 * Precision first: the horizontal scale (the seconds under the graph) does NOT change
 * while a point is dragged, only on release, even when the piece changes length.
 */

const H = 180;
const PAD_L = 36;
const PAD_R = 10;
const PAD_T = 10;
const PAD_B = 21;
const GUIDES = [0.1, 0.25, 0.5, 1, 2, 4, 10] as const;
const TICK_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60];

const secs = (s: number) => s.toFixed(2).replace(".", ",");
const speedStep = (v: number) => (v < 1 ? 0.01 : 0.05);

export type CurvePanelCtx = {
  edit: CurveEditing;
  time: number;
  onSeek: (t: number) => void;
  point: CurvePoint | null;
  setPoint: (p: CurvePoint | null) => void;
};

export default function CurvePanel({ item, fps, srcDur, ctx }: {
  /** The piece as drawn now (the draft during a drag). */
  item: EditItem;
  fps: number;
  srcDur: number | undefined;
  ctx: CurvePanelCtx;
}) {
  const { edit, time, onSeek } = ctx;
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const [w, setW] = useState(280);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(160, el.clientWidth)));
    ro.observe(el);
    setW(Math.max(160, el.clientWidth));
    return () => ro.disconnect();
  }, []);

  const pts = curveOf(item);
  const last = pts.length - 1;
  const frames = itemFrames(item, fps);
  const dur = frames / fps;
  const start = itemStartFrame(item, fps) / fps;
  const dragging = edit.drag?.itemId === item.id ? edit.drag : null;
  // The seconds under the graph: frozen while dragging, so nothing moves under the hand.
  const frozen = useRef(dur);
  if (!dragging) frozen.current = dur;
  const D = frozen.current;

  const plotW = w - PAD_L - PAD_R;
  const band: Band = { top: PAD_T, height: H - PAD_T - PAD_B };
  const xOf = (u: number) => PAD_L + u * plotW;
  const uAt = (clientX: number) => {
    const r = svg.current!.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left - PAD_L) / plotW));
  };
  const seekAt = (clientX: number) => onSeek(Math.round((start + uAt(clientX) * D) * fps) / fps);

  const picked = ctx.point?.id === item.id && ctx.point.index <= last ? ctx.point.index : null;
  const shownIndex = dragging ? dragging.index : hover ?? picked;
  const inner = picked !== null && picked > 0 && picked < last;
  const u = D > 0 ? (time - start) / D : -1;
  const playheadIn = u > 1e-6 && u < 1 - 1e-6;
  const tickStep = TICK_STEPS.find((s) => (plotW * s) / Math.max(D, 1e-6) >= 44) ?? 60;

  const onKey = (e: React.KeyboardEvent) => {
    if (picked === null) return;
    const q = pts[picked]!;
    const mult = e.shiftKey ? 10 : 1;
    let handled = true;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      const d = speedStep(q.speed) * mult * (e.key === "ArrowUp" ? 1 : -1);
      edit.set(item.id, picked, { speed: Math.min(CURVE_MAX_SPEED, Math.max(CURVE_MIN_SPEED, Math.round((q.speed + d) * 100) / 100)) });
    } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && inner) {
      edit.set(item.id, picked, { seconds: q.t * dur + ((e.key === "ArrowRight" ? 1 : -1) * mult) / fps });
    } else if ((e.key === "Delete" || e.key === "Backspace") && inner) {
      edit.remove(item.id, picked);
    } else handled = false;
    // Ours: the editor would otherwise step frames or delete the piece.
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  };

  const label = (() => {
    if (shownIndex === null || shownIndex > last) return null;
    const q = pts[shownIndex]!;
    const x = Math.min(w - PAD_R - 44, Math.max(PAD_L + 2, xOf(q.t) - 20));
    const y = speedToY(q.speed, band);
    return { x, y: y < PAD_T + 22 ? y + 10 : y - 24, speed: q.speed };
  })();

  const seg = "inline-flex flex-1 items-center justify-center gap-1 px-1.5 h-6 text-[10.5px] disabled:opacity-40 disabled:cursor-not-allowed";
  const pickedPoint = picked === null ? null : pts[picked]!;

  return (
    <div data-testid="curve-panel" data-item={item.id}>
      <Row label="curva" top>
        <div className="w-full">
          <div ref={box} className="relative select-none">
            <svg ref={svg} width={w} height={H} tabIndex={0} onKeyDown={onKey}
                 className="block rounded-t-sm bg-neutral-950 border border-neutral-800 outline-none focus-visible:border-neutral-500"
                 data-testid="curve-panel-plot" data-pad-l={PAD_L} data-plot-w={plotW} data-duration={D}
                 aria-label="curva di velocità: trascina i punti, doppio clic aggiunge, canc toglie">
          {/* time ticks */}
              {Array.from({ length: Math.floor(D / tickStep + 1e-6) + 1 }, (_, i) => i * tickStep).map((s) => {
                const x = xOf(s / D);
                return (
                  <g key={s}>
                    <line x1={x} x2={x} y1={band.top} y2={band.top + band.height} stroke="#fff" strokeOpacity={0.06} />
                    <text x={x} y={H - 6} fontSize={10} fill="#a3a3a3" textAnchor={s === 0 ? "start" : "middle"}>
                      {String(Number(s.toFixed(1))).replace(".", ",")} s
                    </text>
                  </g>
                );
              })}
              {/* speed guides */}
              {GUIDES.map((s) => {
                const y = speedToY(s, band);
                const stuck = dragging?.snapped === s;
                const one = s === 1;
                return (
                  <g key={s}>
                    <line x1={PAD_L} x2={w - PAD_R} y1={y} y2={y}
                          stroke={stuck ? "#fbbf24" : one ? "#e8974a" : "#fff"}
                          strokeOpacity={stuck ? 0.95 : one ? 0.55 : 0.13}
                          strokeWidth={stuck ? 1.5 : 1}
                          strokeDasharray={one || stuck ? undefined : "2 3"} data-testid={stuck ? "curve-snap-guide" : undefined} />
                    <text x={PAD_L - 5} y={y + 3.5} fontSize={10} textAnchor="end"
                          fill={one ? "#f5c08a" : "#a3a3a3"}>{speedLabel(s)}×</text>
                  </g>
                );
              })}
              {/* the background: click / drag moves the playhead, double click adds a point */}
              <rect x={PAD_L} y={0} width={plotW} height={H} fill="transparent" className="cursor-text"
                    data-testid="curve-panel-bg"
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      svg.current?.focus();
                      seekAt(e.clientX);
                      const mv = (ev: PointerEvent) => seekAt(ev.clientX);
                      const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); };
                      window.addEventListener("pointermove", mv);
                      window.addEventListener("pointerup", up);
                    }}
                    onDoubleClick={(e) => edit.add(item.id, uAt(e.clientX))} />
              <g transform={`translate(${PAD_L} 0)`} pointerEvents="none">
                <path d={curvePath(pts, plotW, band)} fill="none" stroke="#fbbf24" strokeWidth={2} data-testid="curve-panel-line" />
              </g>
              {/* clip marks: where each marked second plays now; an anchored one is solid */}
              {(item.marks ?? []).map((m) => {
                const mu = frameAtSource(item, m.src, fps) / Math.max(1, itemFrames(item, fps));
                if (mu < 0 || mu > 1) return null;
                const pinned = item.retime?.anchors.some((a) => a.mark === m.id);
                const x = xOf(mu);
                return (
                  <g key={m.id} pointerEvents="none" data-testid="curve-panel-mark" data-pinned={pinned ? "1" : "0"}>
                    <line x1={x} x2={x} y1={band.top} y2={band.top + band.height} stroke={MARK_HEX[markColor(m, true)]}
                          strokeOpacity={pinned ? 0.9 : 0.6} strokeDasharray={pinned ? undefined : "3 3"} />
                    <text x={Math.min(x + 3, w - PAD_R - 40)} y={band.top + 10} fontSize={10} fill={MARK_HEX[markColor(m, true)]}>
                      {pinned ? "⚓ " : ""}{m.label}
                    </text>
                  </g>
                );
              })}
              {/* the editor's playhead */}
              {u >= 0 && u <= 1 && (
                <g pointerEvents="none" data-testid="curve-panel-playhead" data-u={u}>
                  <line x1={xOf(u)} x2={xOf(u)} y1={band.top - 4} y2={band.top + band.height} stroke="#fb923c" strokeWidth={1.25} />
                  <path d={`M${xOf(u) - 4} ${band.top - 8} h8 l-4 5 z`} fill="#fb923c" />
                </g>
              )}
              {pts.map((q, i) => {
                const cx = xOf(q.t);
                const cy = speedToY(q.speed, band);
                const on = i === picked;
                const end = i === 0 || i === last;
                return (
                  <g key={i} className={end ? "cursor-ns-resize" : "cursor-move"}
                     data-testid={`curve-panel-point-${i}`} data-t={q.t} data-speed={q.speed} data-picked={on ? "1" : "0"}
                     onPointerDown={(e) => {
                       svg.current?.focus();
                       edit.pointerDown(e, item.id, i, { band, width: plotW, snapPx: 5 });
                     }}
                     onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)}
                     onDoubleClick={(e) => e.stopPropagation()}>
                    <circle cx={cx} cy={cy} r={11} fill="transparent" />
                    {on && <circle cx={cx} cy={cy} r={8.5} fill="none" stroke="#e8974a" strokeOpacity={0.6} strokeWidth={1.5} />}
                    <circle cx={cx} cy={cy} r={on ? 5.5 : 4.5} fill={on ? "#e8974a" : "#fde68a"} stroke="#1c1917" strokeWidth={1.25} />
                  </g>
                );
              })}
            </svg>
            {label && (
              <div className="pointer-events-none absolute flex items-center gap-1 px-1.5 rounded-sm bg-black/85 text-[11px] leading-[16px] tabular-nums text-amber-200"
                   style={{ left: label.x, top: label.y }} data-testid="curve-panel-label">
                {speedLabel(label.speed)}×
                {dragging?.snapped != null && <Magnet className="w-3 h-3 text-amber-300" aria-label="agganciato" />}
              </div>
            )}
          </div>
          {/* The graph's tools, attached under it: one bar, nothing pushed to the far edge. */}
          <div className="flex items-stretch rounded-b-sm border border-t-0 border-neutral-800 bg-neutral-950 divide-x divide-neutral-800"
               role="toolbar" aria-label="strumenti della curva" data-testid="curve-toolbar">
            <button type="button" data-testid="curve-add" disabled={!playheadIn} className={`${seg} text-neutral-200 hover:bg-neutral-900`}
                    onClick={() => edit.add(item.id, u)}
                    title={playheadIn ? "aggiunge un punto alla testina, sulla curva com'è" : "porta la testina dentro il pezzo"}>
              <Plus className="w-3 h-3" aria-hidden /> punto
            </button>
            <button type="button" data-testid="curve-remove" disabled={!inner} aria-label="elimina punto"
                    className={`${seg} text-neutral-200 hover:bg-neutral-900`}
                    onClick={() => picked !== null && edit.remove(item.id, picked)}
                    title={inner ? "elimina il punto scelto  ⌫" : picked !== null ? "il primo e l'ultimo punto restano: spostali" : "scegli un punto"}>
              <Minus className="w-3 h-3" aria-hidden /> punto
            </button>
            <button type="button" role="switch" aria-checked={edit.magnet} data-testid="curve-magnet"
                    onClick={() => edit.setMagnet(!edit.magnet)}
                    title={edit.magnet ? "calamita accesa: la velocità si aggancia a 1× e ai valori tondi (⌥ la ignora)" : "calamita spenta: la velocità va dove la porti"}
                    className={`${seg} ${edit.magnet ? "text-orange-200 bg-orange-950/30" : "text-neutral-400 hover:bg-neutral-900"}`}>
              <Magnet className="w-3 h-3" aria-hidden /> calamita
            </button>
            <span className="inline-flex flex-[1.3] items-center justify-center px-1.5 h-6" data-testid="curve-length" data-frames={frames} data-out={item.out}>
              <Checkbox checked={edit.fixed} onChange={edit.setFixed}
                        title="acceso: il pezzo tiene la sua lunghezza e la curva sposta la fine nella sorgente; spento: la curva allunga o accorcia il pezzo e quello che segue scorre">
                <span data-testid="curve-fixed">durata fissa</span>
              </Checkbox>
            </span>
          </div>
          {dragging?.limited && (
            <div className="pt-1 text-[10.5px] text-amber-300 leading-snug" data-testid="curve-limit">
              Fine della sorgente: con la durata fissa il punto non va oltre.
            </div>
          )}
        </div>
      </Row>

      <Row label="punto" testId="curve-point-fields">
        <label className="flex items-center gap-1 text-neutral-400 tabular-nums">
          tempo
          <CurveNumber label="tempo del punto nel pezzo, in secondi" testId="curve-point-time"
                       value={pickedPoint ? pickedPoint.t * dur : null} disabled={!inner}
                       step={() => 1 / fps} width={58}
                       title={inner ? "secondi dall'inizio del pezzo (frecce: un fotogramma, ⇧ dieci)" : picked === null ? "scegli un punto" : "il primo e l'ultimo punto stanno agli estremi"}
                       onCommit={(v) => picked !== null && edit.set(item.id, picked, { seconds: v })} />
          s
        </label>
        {pickedPoint && (
          <span className="text-neutral-400 tabular-nums" data-testid="curve-point-frame">fot. {Math.round(pickedPoint.t * frames)}</span>
        )}
        <label className="flex items-center gap-1 text-neutral-400 tabular-nums">
          velocità
          <CurveNumber label="velocità del punto" testId="curve-point-speed"
                       value={pickedPoint ? pickedPoint.speed : null} step={speedStep} width={52}
                       title={picked === null ? "scegli un punto" : "da 0,1× a 10× (frecce per ritoccare, ⇧ dieci volte tanto)"}
                       onCommit={(v) => picked !== null && edit.set(item.id, picked, { speed: Math.min(CURVE_MAX_SPEED, Math.max(CURVE_MIN_SPEED, v)) })} />
          ×
        </label>
        {!pickedPoint && <span className="text-neutral-400" data-testid="curve-point-empty">scegli un punto</span>}
      </Row>

      <Row label="durata" top>
        <div className="text-[10.5px] text-neutral-400 leading-snug tabular-nums" data-testid="curve-length-note">
          {edit.fixed
            ? <>Resta <b className="font-medium text-neutral-200">{secs(dur)} s</b> ({frames} fot.): la curva sposta la fine nella sorgente, ora a <b className="font-medium text-neutral-200">{secs(item.out)} s</b>{srcDur !== undefined ? ` di ${secs(srcDur)}` : ""}.</>
            : <>La curva allunga o accorcia il pezzo: ora <b className="font-medium text-neutral-200">{secs(dur)} s</b> ({frames} fot.), fine nella sorgente a {secs(item.out)} s.</>}
          {" "}Media {speedLabel(item.speed)}×, {pts.length} punti.
        </div>
      </Row>

      <Row label="">
        <span className="min-w-0 truncate whitespace-nowrap text-[10px] text-neutral-400" data-testid="curve-help"
              title="trascina i punti · ⇧ blocca un asse · ⌥ movimento fine · doppio clic aggiunge un punto · ⌥-clic o canc toglie il punto scelto">
          ⇧ asse · ⌥ fine · doppio clic aggiunge · canc toglie
        </span>
      </Row>
    </div>
  );
}
