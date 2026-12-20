import { ChevronDown } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { NumberField } from "../../ui";
import {
  applySpeedPreset, setSpeed, setSpeedCurve, smoothRun,
  type EditItem, type EditPlan,
} from "../../../../shared/editPlan";
import { SPEED_PRESETS, type SpeedPoint } from "../../../../shared/speedCurve";
import { curvePath, presetOf, speedLabel } from "./curveView";
import { clampSpeed } from "./logic";
import CurvePanel, { type CurvePanelCtx } from "./curve/CurvePanel";
import Row, { CONTROLS_X } from "./InspectorRow";

/**
 * The "Velocità" section of the inspector: constant (one number, drops the curve) or
 * curve (CapCut's presets, each with its shape, "Lisci" to turn the steps of a run of
 * pieces of the same take into one ramp, and the graph where the points are edited
 * with precision; the same points can be dragged on the timeline piece too).
 *
 * The presets are a choice made once, not a panel to keep open: they fold into a chip with
 * the chosen shape, and one click opens them again over the graph. Open, they took two
 * rows of the inspector and pushed the graph and its numbers below the fold at 1280×800.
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
  const [menu, setMenu] = useState(false);
  useEffect(() => { setMode(item.speedCurve ? "curve" : "constant"); setMenu(false); }, [item.id, curved]);
  const name = item.label ?? item.id;
  const active = presetOf(item);
  const activePreset = SPEED_PRESETS.find((p) => p.id === active);
  // "Lisci" is possible exactly when the pure operation accepts it: the same rule, no copy.
  const smoothable = useMemo(() => {
    if (!isVideo) return false;
    try { smoothRun(plan, item.id); return true; } catch { return false; }
  }, [plan, item.id, isVideo]);

  // The open menu closes on a click outside it or on Esc (Esc stays ours: the editor
  // would otherwise let go of the piece).
  const menuBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const down = (e: PointerEvent) => { if (!menuBox.current?.contains(e.target as Node)) setMenu(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setMenu(false); } };
    document.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("pointerdown", down, true); window.removeEventListener("keydown", key, true); };
  }, [menu]);

  const tab = (on: boolean) => `px-2 py-0.5 border text-[10.5px] ${
    on ? "border-[#e8974a] text-orange-200 bg-orange-950/30" : "border-neutral-800 text-neutral-400 hover:text-neutral-100 hover:border-neutral-600"}`;
  const toConstant = () => {
    setMode("constant");
    setMenu(false);
    if (curved) run(`velocità costante ${speedLabel(item.speed)}× su «${name}»`, () => setSpeedCurve(plan, item.id, null));
  };
  // Choosing "Curva" on a piece without one is choosing a shape: the menu opens with it. A
  // piece that already has a curve just shows it, with the graph free to grab.
  const toCurve = () => { setMode("curve"); setMenu(!curved); };
  const pick = (id: (typeof SPEED_PRESETS)[number]["id"], label: string) => {
    setMenu(false);
    if (curve) curve.edit.preset(item.id, id, label);
    else run(`curva «${label}» su «${name}»`, () => applySpeedPreset(plan, item.id, id));
  };
  const showCurve = isVideo && mode === "curve";

  return (
    <div className="text-[11px]" data-testid="speed-section">
      {/* The shape menu hangs from this row and spans the controls column: anchored to its
          button it started 224 px into a 456 px inspector and ran 68 px out of it. */}
      <div className="relative">
      <Row label="velocità">
        {isVideo && (
          <div className="flex" role="tablist" aria-label="velocità">
            <button role="tab" aria-selected={mode === "constant"} className={`${tab(mode === "constant")} rounded-l-sm`}
                    data-testid="speed-mode-constant" onClick={toConstant}
                    title={curved ? "toglie la curva: il pezzo va alla sua velocità media" : "una velocità sola per tutto il pezzo"}>
              Costante
            </button>
            <button role="tab" aria-selected={mode === "curve"} className={`${tab(mode === "curve")} rounded-r-sm -ml-px`}
                    data-testid="speed-mode-curve" onClick={toCurve}
                    title="la velocità cambia dentro il pezzo: scegli una forma, poi trascina i punti">
              Curva
            </button>
          </div>
        )}
        {showCurve && (
          <div ref={menuBox}>
            <button type="button" data-testid="speed-preset-menu" aria-haspopup="true" aria-expanded={menu}
                    onClick={() => setMenu((m) => !m)}
                    title={menu ? "chiudi le forme" : "cambia forma della curva"}
                    className={`inline-flex items-center gap-1.5 pl-1.5 pr-1 py-0.5 rounded-sm border text-[10.5px] ${
                      menu ? "border-neutral-400 text-neutral-100" : "border-neutral-800 text-neutral-200 hover:border-neutral-600"}`}>
              {activePreset
                ? <span className="text-amber-300"><Shape points={activePreset.points} w={26} h={14} /></span>
                : null}
              <span data-testid="speed-preset-current">{activePreset ? activePreset.label : curved ? "a mano" : "scegli forma"}</span>
              <ChevronDown className={`w-3 h-3 text-neutral-400 transition-transform ${menu ? "rotate-180" : ""}`} aria-hidden />
            </button>
            {menu && (
              <div className="absolute right-0 top-full z-30 grid grid-cols-4 gap-1 p-1 rounded-sm border border-neutral-700 bg-neutral-950 shadow-[0_8px_24px_rgba(0,0,0,0.5)]"
                   style={{ left: CONTROLS_X }}
                   data-testid="speed-preset-list" role="group" aria-label="forme della curva">
                {SPEED_PRESETS.map((p) => (
                  <button key={p.id} data-testid={`speed-preset-${p.id}`} title={p.hint} aria-pressed={active === p.id}
                          onClick={() => pick(p.id, p.label)}
                          className={`flex flex-col items-center gap-0.5 px-1 py-1 rounded-sm border text-[10px] leading-[12px] ${
                            active === p.id ? "border-[#e8974a] text-orange-200 bg-orange-950/20" : "border-neutral-800 text-neutral-300 hover:text-neutral-100 hover:border-neutral-600"}`}>
                    <span className={active === p.id ? "text-amber-300" : "text-amber-200/80"}><Shape points={p.points} /></span>
                    <span className="truncate max-w-full">{p.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {showCurve && (
          <button data-testid="speed-smooth" disabled={!smoothable}
                  onClick={() => run(`lisciati i gradini di «${name}» in una curva`, () => smoothRun(plan, item.id))}
                  title={smoothable
                    ? "fonde questo pezzo e i vicini della stessa ripresa (uno riprende dove finisce l'altro) in un pezzo solo con una curva: niente scalini di velocità ai tagli, stessa durata"
                    : "serve un vicino della stessa ripresa che riprenda esattamente dove finisce questo pezzo"}
                  className="px-2 py-0.5 rounded-sm border border-neutral-800 text-[10.5px] text-neutral-300 hover:text-neutral-100 hover:border-neutral-600 disabled:opacity-40 disabled:hover:border-neutral-800 disabled:cursor-not-allowed">
            Lisci
          </button>
        )}
      </Row>
      </div>

      {(mode === "constant" || !isVideo) && (
        <Row label="" hint="da 0,1× a 10×: il pezzo si allunga o si accorcia e quello che segue scorre">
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
        </Row>
      )}
      {showCurve && curve && <CurvePanel item={item} fps={plan.fps} srcDur={srcDur} ctx={curve} />}
    </div>
  );
}
