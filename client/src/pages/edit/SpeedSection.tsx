import { useEffect, useMemo, useState } from "react";
import { NumberField } from "../../ui";
import {
  applySpeedPreset, setSpeed, setSpeedCurve, smoothRun,
  type EditItem, type EditPlan,
} from "../../../../shared/editPlan";
import { SPEED_PRESETS, type SpeedPoint } from "../../../../shared/speedCurve";
import { curvePath, presetOf, speedLabel } from "./curveView";
import { clampSpeed } from "./logic";
import CurvePanel, { type CurvePanelCtx } from "./curve/CurvePanel";

/**
 * The "Velocità" section of the inspector: constant (one number, drops the curve) or
 * curve (CapCut's presets, each with its shape, "Lisci" to turn the steps of a run of
 * pieces of the same take into one ramp, and the big graph where the points are edited
 * with precision; the same points can be dragged on the timeline piece too).
 */

const SPEED_STEPS = [0.25, 0.5, 1, 2];

type Run = (what: string, f: () => EditPlan) => void;

function Shape({ points, w = 46, h = 20 }: { points: readonly SpeedPoint[]; w?: number; h?: number }) {
  const band = { top: 2, height: h - 4 };
  const y1 = band.top + band.height / 2;
  return (
    <svg width={w} height={h} className="block" aria-hidden>
      <line x1={0} x2={w} y1={y1} y2={y1} stroke="#e8974a" strokeOpacity={0.35} />
      <path d={curvePath(points, w, band)} fill="none" stroke="currentColor" strokeWidth={1.5} />
    </svg>
  );
}

export default function SpeedSection({ plan, item, isVideo, run, srcDur, curve }: {
  plan: EditPlan; item: EditItem; isVideo: boolean; run: Run;
  srcDur: number | undefined;
  /** Shared curve editing (also drives the timeline overlay); absent: presets only. */
  curve?: CurvePanelCtx;
}) {
  const curved = !!item.speedCurve;
  const [mode, setMode] = useState<"constant" | "curve">(curved ? "curve" : "constant");
  useEffect(() => setMode(item.speedCurve ? "curve" : "constant"), [item.id, curved]);
  const name = item.label ?? item.id;
  const active = presetOf(item);
  // "Lisci" is possible exactly when the pure operation accepts it: the same rule, no copy.
  const smoothable = useMemo(() => {
    if (!isVideo) return false;
    try { smoothRun(plan, item.id); return true; } catch { return false; }
  }, [plan, item.id, isVideo]);

  const tab = (on: boolean) => `px-2 py-0.5 border text-[10.5px] ${
    on ? "border-[#e8974a] text-orange-200 bg-orange-950/30" : "border-neutral-800 text-neutral-400 hover:text-neutral-100 hover:border-neutral-600"}`;
  const toConstant = () => {
    setMode("constant");
    if (curved) run(`velocità costante ${speedLabel(item.speed)}× su «${name}»`, () => setSpeedCurve(plan, item.id, null));
  };

  return (
    <div className="py-1 text-[11px]" data-testid="speed-section">
      <div className="flex items-center gap-2">
        <span className="w-24 shrink-0 text-neutral-400">velocità</span>
        {isVideo ? (
          <div className="flex" role="tablist" aria-label="velocità">
            <button role="tab" aria-selected={mode === "constant"} className={`${tab(mode === "constant")} rounded-l-sm`}
                    data-testid="speed-mode-constant" onClick={toConstant}
                    title={curved ? "toglie la curva: il pezzo va alla sua velocità media" : "una velocità sola per tutto il pezzo"}>
              Costante
            </button>
            <button role="tab" aria-selected={mode === "curve"} className={`${tab(mode === "curve")} rounded-r-sm -ml-px`}
                    data-testid="speed-mode-curve" onClick={() => setMode("curve")}
                    title="la velocità cambia dentro il pezzo: scegli una forma, poi trascina i punti sulla timeline">
              Curva
            </button>
          </div>
        ) : null}
        {curved && <span className="text-neutral-400 tabular-nums">media {speedLabel(item.speed)}×</span>}
      </div>

      {mode === "constant" || !isVideo ? (
        <div className="flex items-center gap-1.5 flex-wrap pl-[104px] pt-1"
             title="da 0,1× a 10×: il pezzo si allunga o si accorcia e quello che segue scorre">
          <NumberField value={item.speed} min={0.1} max={10} step={0.05} width={66}
                       onChange={(v) => run(`velocità ${clampSpeed(v)}×`, () => setSpeed(plan, item.id, clampSpeed(v)))} />
          {SPEED_STEPS.map((s) => (
            <button key={s} data-testid={`speed-${s}`}
                    onClick={() => run(`velocità ${s}×`, () => setSpeed(plan, item.id, s))}
                    className={`px-1.5 py-0.5 rounded-sm border text-[10.5px] tabular-nums ${
                      !curved && item.speed === s ? "border-[#e8974a] text-orange-200" : "border-neutral-800 text-neutral-400 hover:text-neutral-100 hover:border-neutral-600"}`}>
              {String(s).replace(".", ",")}×
            </button>
          ))}
        </div>
      ) : (
        <div className="pl-[104px] pt-1 space-y-1.5">
          <div className="grid grid-cols-4 gap-1">
            {SPEED_PRESETS.map((p) => (
              <button key={p.id} data-testid={`speed-preset-${p.id}`} title={p.hint}
                      onClick={() => curve ? curve.edit.preset(item.id, p.id, p.label) : run(`curva «${p.label}» su «${name}»`, () => applySpeedPreset(plan, item.id, p.id))}
                      className={`flex flex-col items-center gap-0.5 px-1 py-1 rounded-sm border text-[9.5px] leading-[11px] ${
                        active === p.id ? "border-[#e8974a] text-orange-200 bg-orange-950/20" : "border-neutral-800 text-neutral-400 hover:text-neutral-100 hover:border-neutral-600"}`}>
                <span className={active === p.id ? "text-amber-300" : "text-amber-200/70"}><Shape points={p.points} /></span>
                <span className="truncate max-w-full">{p.label}</span>
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <button data-testid="speed-smooth" disabled={!smoothable}
                    onClick={() => run(`lisciati i gradini di «${name}» in una curva`, () => smoothRun(plan, item.id))}
                    title={smoothable
                      ? "fonde questo pezzo e i vicini della stessa ripresa (uno riprende dove finisce l'altro) in un pezzo solo con una curva: niente scalini di velocità ai tagli, stessa durata"
                      : "serve un vicino della stessa ripresa che riprenda esattamente dove finisce questo pezzo"}
                    className="px-2 py-0.5 rounded-sm border border-neutral-800 text-neutral-300 hover:text-neutral-100 hover:border-neutral-600 disabled:opacity-40 disabled:hover:border-neutral-800 disabled:cursor-not-allowed">
              Lisci
            </button>
            <span className="text-[10px] text-neutral-500 leading-snug">
              {curved ? `${item.speedCurve!.length} punti` : "curva piatta: trascina un punto per cominciare"}
            </span>
          </div>
        </div>
      )}
      {isVideo && mode === "curve" && curve && <CurvePanel item={item} fps={plan.fps} srcDur={srcDur} ctx={curve} />}
    </div>
  );
}
