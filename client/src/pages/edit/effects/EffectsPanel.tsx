import { Checkbox, NumberField } from "../../../ui";
import {
  itemFrames, itemStartFrame, type EditItem, type EditPlan,
} from "../../../../../shared/editPlan";
import {
  DEFAULT_FADE, DEFAULT_FLASH, DEFAULT_PUNCH, DEFAULT_PUSH, addHit, effectMarks, moveEffect, removeEffect, sameEffect, setEdge, setPoint,
  type EdgeKind, type EffectMark, type EffectRef, type HitWhat,
} from "../../../../../shared/editEffects";
import { FLASH_C, PICK_C, ZOOM_C } from "./EffectMarks";
import { LABEL_GAP, LABEL_W } from "../InspectorRow";

/**
 * «Effetti» of the selected video piece, in the inspector: every effect with where it acts
 * on the timeline (seconds and frame), its duration and strength, «vai qui» and delete;
 * the picked one (shared with the timeline marks) opens its fields. «+ alla testina» adds a
 * hit on the playhead's frame. Every change is a pure operation of shared/editEffects.ts.
 */

type Props = {
  plan: EditPlan;
  item: EditItem;
  /** Playhead, timeline seconds. */
  time: number;
  selected: EffectRef | null;
  onSelect: (ref: EffectRef | null) => void;
  onSeek: (t: number) => void;
  /** A click: one named step in the history. */
  apply: (plan: EditPlan, what: string) => void;
  /** Typing in a field: one step for the whole number (the editor names the piece). */
  applyField: (plan: EditPlan, what: string) => void;
  onError: (msg: string) => void;
};

const sec = (t: number) => t.toFixed(3).replace(".", ",");
const secs = (v: number) => Math.max(0.01, Math.min(10, Math.round(v * 1000) / 1000));
const zoomV = (v: number) => Math.max(1, Math.min(3, Math.round(v * 1000) / 1000));

const EDGE_ADD: { kind: EdgeKind; label: string; hint: string }[] = [
  { kind: "fadeIn", label: "fade in", hint: "dal nero in testa al pezzo" },
  { kind: "fadeOut", label: "fade out", hint: "al nero in coda al pezzo" },
  { kind: "dissolveIn", label: "dissolvenza", hint: "incrocio col pezzo prima (usa la sua coda oltre l'uscita)" },
  { kind: "pushIn", label: "spinta lenta", hint: "zoom lineare lungo tutto il pezzo (1 = inquadratura piena)" },
];

const chip = "px-1.5 py-0.5 rounded-sm border border-neutral-800 text-[10.5px] text-neutral-300 hover:text-neutral-100 hover:border-neutral-600 disabled:opacity-40 disabled:hover:border-neutral-800 disabled:cursor-not-allowed";

export default function EffectsPanel({ plan, item, time, selected, onSelect, onSeek, apply, applyField, onError }: Props) {
  const fps = plan.fps;
  const isVideo = plan.tracks.find((t) => t.items.some((x) => x.id === item.id))?.kind === "video";
  if (!isVideo) return null;

  const s0 = itemStartFrame(item, fps);
  const n = itemFrames(item, fps);
  const marks = effectMarks(item, fps);
  const head = Math.floor(time * fps + 1e-6);
  const k = head - s0;
  const inside = k >= 0 && k < n;
  const name = item.label ?? item.id;

  const run = (what: string, f: () => EditPlan, field = false) => {
    try {
      (field ? applyField : apply)(f(), what);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };
  const add = (what: HitWhat) => {
    try {
      const r = addHit(plan, item.id, k, what);
      apply(r.plan, `aggiunto ${what === "both" ? "flash e colpo di zoom" : what === "flash" ? "flash" : "colpo di zoom"} su «${name}» al fotogramma ${head}`);
      onSelect(r.ref);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };
  const addEdge = (kind: EdgeKind, label: string) => {
    try {
      apply(setEdge(plan, item.id, kind, kind === "pushIn" ? { ...DEFAULT_PUSH } : DEFAULT_FADE), `aggiunto ${label} su «${name}»`);
      onSelect({ itemId: item.id, kind });
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };
  const missing = EDGE_ADD.filter((e) => item.effects[e.kind] === undefined);

  return (
    <div className="px-3 pb-3 text-[11px]" data-testid="fx-panel">
      <div className="flex items-baseline gap-2 pt-2 border-t border-neutral-900">
        <span className="text-[12px] text-neutral-200">Effetti</span>
        <span className="text-[10px] text-neutral-400 tabular-nums">{marks.length || "nessuno"}</span>
      </div>

      <div className="flex items-center gap-1 flex-wrap py-1.5"
           title={inside ? `aggiunge un colpo al fotogramma della testina (${head})` : "porta la testina dentro questo pezzo"}>
        <span className="shrink-0 text-neutral-400 tabular-nums" style={{ width: LABEL_W + LABEL_GAP - 4 }}>alla testina{inside ? ` · f ${head}` : ""}</span>
        <button className={chip} disabled={!inside} onClick={() => add("flash")} data-testid="fx-add-flash">+ flash</button>
        <button className={chip} disabled={!inside} onClick={() => add("zoom")} data-testid="fx-add-zoom">+ colpo di zoom</button>
        <button className={chip} disabled={!inside} onClick={() => add("both")} data-testid="fx-add-both">+ entrambi</button>
      </div>

      {!marks.length && (
        <p className="text-[10.5px] text-neutral-400 leading-snug pb-1">
          Porta la testina dove vuoi il colpo e aggiungi un flash o uno zoom: sulla timeline compare un rombo che puoi trascinare.
        </p>
      )}

      <div className="space-y-1">
        {marks.map((m) => (
          <Row key={`${m.ref.kind}-${m.ref.index ?? ""}`} mark={m} item={item} plan={plan} s0={s0}
               on={sameEffect(m.ref, selected)} onSelect={onSelect} onSeek={onSeek} run={run} />
        ))}
      </div>

      {missing.length > 0 && (
        <div className="flex items-center gap-1 flex-wrap pt-2">
          <span className="shrink-0 text-neutral-400" style={{ width: LABEL_W + LABEL_GAP - 4 }}>sul bordo</span>
          {missing.map((e) => (
            <button key={e.kind} className={chip} title={e.hint} onClick={() => addEdge(e.kind, e.label)} data-testid={`fx-add-${e.kind}`}>
              + {e.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Glyph({ mark }: { mark: EffectMark }) {
  if (mark.shape === "point") {
    return (
      <span className="relative inline-block w-3 h-3 shrink-0">
        <span className="absolute left-[2px] top-[2px] w-2 h-2 rotate-45 rounded-[1px]"
              style={{ background: mark.flash ? FLASH_C : ZOOM_C, boxShadow: mark.flash && mark.punch ? `2px 2px 0 0 ${ZOOM_C}` : undefined }} />
      </span>
    );
  }
  const bg = mark.ref.kind === "dissolveIn" ? "rgba(56,189,248,0.6)" : mark.ref.kind === "pushIn" ? "rgba(253,230,138,0.8)" : "rgba(212,212,212,0.55)";
  return <span className="inline-block w-3 shrink-0 rounded-[1px]" style={{ height: mark.shape === "whole" ? 2 : 6, background: bg }} />;
}

function Row({ mark, item, plan, s0, on, onSelect, onSeek, run }: {
  mark: EffectMark; item: EditItem; plan: EditPlan; s0: number; on: boolean;
  onSelect: (ref: EffectRef | null) => void; onSeek: (t: number) => void;
  run: (what: string, f: () => EditPlan, field?: boolean) => void;
}) {
  const fps = plan.fps;
  const f = s0 + mark.frame;
  const ref = mark.ref;
  const fx = item.effects;
  const where = mark.shape === "point" ? `${sec(f / fps)} s · f ${f}`
    : mark.shape === "whole" ? "tutto il pezzo"
    : `${mark.shape === "tail" ? "ultimi" : "primi"} ${sec(mark.frames / fps)} s`;
  const name = item.label ?? item.id;

  return (
    <div data-testid="fx-row" data-kind={ref.kind} data-index={ref.index ?? ""} data-selected={on ? "1" : "0"}
         onClick={() => onSelect(ref)}
         className={`rounded-sm border px-1.5 py-1 cursor-pointer ${on ? "bg-orange-950/25" : "border-neutral-900 hover:border-neutral-700"}`}
         style={on ? { borderColor: PICK_C } : undefined}>
      <div className="flex items-center gap-1.5">
        <Glyph mark={mark} />
        <span className={`truncate ${on ? "text-orange-100" : "text-neutral-200"}`}>{mark.name}</span>
        <span className="ml-auto tabular-nums text-[10.5px] text-neutral-400 whitespace-nowrap" data-testid="fx-where">{where}</span>
        <button className="px-1 text-[10.5px] text-neutral-400 hover:text-neutral-100" data-testid="fx-goto"
                title="porta la testina qui"
                onClick={(e) => { e.stopPropagation(); onSelect(ref); onSeek(f / fps); }}>vai qui</button>
        <button className="min-w-5 h-5 grid place-items-center rounded-sm text-[13px] leading-none text-neutral-400 hover:text-rose-300 hover:bg-neutral-900" data-testid="fx-remove"
                title="toglie l'effetto  canc" aria-label={`togli ${mark.name}`}
                onClick={(e) => { e.stopPropagation(); run(`eliminato ${mark.name} da «${name}»`, () => removeEffect(plan, ref)); onSelect(null); }}>×</button>
      </div>

      {on && mark.shape === "point" && (
        <div className="mt-1 pl-[18px] space-y-1 text-[10.5px] text-neutral-400" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center gap-1.5 flex-wrap">
            <Checkbox checked={!!mark.flash} disabled={!!mark.flash && !mark.punch}
                      title={mark.flash && !mark.punch ? "è l'unica parte: per toglierlo elimina l'effetto" : "lampo bianco che sfuma sull'immagine"}
                      onChange={(v) => run(v ? `aggiunto flash su «${name}»` : `tolto flash da «${name}»`, () => setPoint(plan, ref, { flash: v ? DEFAULT_FLASH : null }))}>
              flash
            </Checkbox>
            {mark.flash && (
              <span className="flex items-center gap-1" data-testid="fx-flash-duration">
                durata <NumberField value={mark.flash} min={0.01} max={10} step={0.05} width={62}
                                    onChange={(x) => run(`durata del flash ${sec(secs(x))} s`, () => setPoint(plan, ref, { flash: secs(x) }), true)} /> s
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <Checkbox checked={!!mark.punch} disabled={!!mark.punch && !mark.flash}
                      title={mark.punch && !mark.flash ? "è l'unica parte: per toglierlo elimina l'effetto" : "parte ingrandito e torna a 1"}
                      onChange={(v) => run(v ? `aggiunto colpo di zoom su «${name}»` : `tolto colpo di zoom da «${name}»`, () => setPoint(plan, ref, { punch: v ? { ...DEFAULT_PUNCH } : null }))}>
              zoom
            </Checkbox>
            {mark.punch && (
              <span className="flex items-center gap-1" data-testid="fx-zoom">
                da <NumberField value={mark.punch.scale} min={1} max={3} step={0.01} width={62}
                                onChange={(x) => run(`colpo di zoom da ${String(zoomV(x)).replace(".", ",")}×`, () => setPoint(plan, ref, { punch: { scale: zoomV(x), duration: mark.punch!.duration } }), true)} />×
                in <NumberField value={mark.punch.duration} min={0.01} max={10} step={0.05} width={62}
                                onChange={(x) => run(`durata del colpo di zoom ${sec(secs(x))} s`, () => setPoint(plan, ref, { punch: { scale: mark.punch!.scale, duration: secs(x) } }), true)} /> s
              </span>
            )}
          </div>
          {ref.kind === "hit" && <div className="flex items-center gap-1" title="fotogramma della timeline: il colpo resta ancorato all'azione della sorgente che si vede lì">
            fotogramma <NumberField value={f} min={s0} max={s0 + itemFrames(item, fps) - 1} step={1} width={66}
                                    onChange={(x) => run(`spostato ${mark.short} al fotogramma ${Math.round(x)}`, () => moveEffect(plan, ref, Math.round(x) - s0).plan, true)} />
          </div>}
        </div>
      )}

      {on && mark.shape !== "point" && (
        <div className="mt-1 pl-[18px] flex items-center gap-1 flex-wrap text-[10.5px] text-neutral-400" onClick={(e) => e.stopPropagation()}>
          {ref.kind === "pushIn" && fx.pushIn ? (
            <>
              da <NumberField value={fx.pushIn.from} min={1} max={3} step={0.01} width={62}
                              onChange={(x) => run(`spinta lenta da ${String(zoomV(x)).replace(".", ",")}×`, () => setEdge(plan, item.id, "pushIn", { from: zoomV(x), to: fx.pushIn!.to }), true)} />×
              a <NumberField value={fx.pushIn.to} min={1} max={3} step={0.01} width={62}
                             onChange={(x) => run(`spinta lenta fino a ${String(zoomV(x)).replace(".", ",")}×`, () => setEdge(plan, item.id, "pushIn", { from: fx.pushIn!.from, to: zoomV(x) }), true)} />×
            </>
          ) : ref.kind !== "pushIn" && ref.kind !== "hit" && ref.kind !== "head" ? (
            <span className="flex items-center gap-1" data-testid="fx-edge-duration">
              durata <NumberField value={fx[ref.kind] ?? DEFAULT_FADE} min={0.01} max={10} step={0.05} width={62}
                                  onChange={(x) => run(`durata ${mark.name} ${sec(secs(x))} s`, () => setEdge(plan, item.id, ref.kind as EdgeKind, secs(x)), true)} /> s
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
}
