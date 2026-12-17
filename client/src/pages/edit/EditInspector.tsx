import { useEffect, useState } from "react";
import { Bott, Checkbox, Field, NumberField } from "../../ui";
import {
  itemEndFrame, itemFrames, itemStartFrame, setSpeed, sourceKey, updateItem,
  type EditItem, type EditPlan, type Effects, type SourceInfo,
} from "../../../../shared/editPlan";
import { clampSpeed, setSourceWindow, srcFrame } from "./logic";
import { timecode } from "../video/time";

/**
 * The selected piece: speed, source in/out at the frame, effects. Every field goes
 * through a pure operation of `shared/editPlan.ts`; a value the plan refuses (an
 * overlap, a window outside the source) comes back as an error line, the plan stays.
 */

const SPEED_PRESETS = [0.25, 0.5, 1, 2];

type Apply = (plan: EditPlan, what: string) => void;

function Row({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <div className="flex items-center gap-2 py-1 text-[11px]" title={hint}>
      <span className="w-24 shrink-0 text-neutral-400">{label}</span>
      <div className="flex items-center gap-1.5 flex-wrap min-w-0">{children}</div>
    </div>
  );
}

/** One effect: a checkbox that switches it on with sensible values, and its fields. */
function Fx({ on, label, hint, toggle, children }: {
  on: boolean; label: string; hint: string; toggle: (v: boolean) => void; children?: React.ReactNode;
}) {
  return (
    <div className="py-1 border-t border-neutral-900/70">
      <div className="flex items-center gap-2">
        <Checkbox checked={on} onChange={toggle} title={hint}>{label}</Checkbox>
      </div>
      {on && children && <div className="mt-1 pl-5 flex items-center gap-1.5 flex-wrap text-[10.5px] text-neutral-400">{children}</div>}
    </div>
  );
}

export default function EditInspector({ plan, item, sources, apply, onError, onDelete }: {
  plan: EditPlan;
  item: EditItem | null;
  sources: Record<string, SourceInfo | null>;
  apply: Apply;
  onError: (msg: string) => void;
  onDelete: () => void;
}) {
  const fps = plan.fps;
  const [label, setLabel] = useState(item?.label ?? "");
  useEffect(() => setLabel(item?.label ?? ""), [item?.id, item?.label]);

  if (!item) {
    const m = plan.music;
    return (
      <div className="p-3 text-[11px] text-neutral-400 space-y-2" data-testid="edit-inspector">
        <div className="text-[12px] text-neutral-200">nessun pezzo scelto</div>
        <p className="leading-relaxed">
          Clic su un pezzo della timeline per vederne velocità, ingresso, uscita ed effetti.
        </p>
        {m && (
          <div className="pt-2 border-t border-neutral-900">
            <div className="text-neutral-300 mb-1">musica</div>
            <Row label="parte da" hint="secondo della canzone che suona a 0 della timeline (⌥ trascina la musica per spostarla a occhio)">
              <NumberField value={m.offset} min={0} max={36000} step={1 / fps} width={86}
                           onChange={(v) => {
                             const off = Math.max(0, Math.round(v * 1000) / 1000);
                             const moved = off - m.offset;
                             const b = plan.beats;
                             const per = b ? 60 / b.bpm : 1;
                             const beats = b ? { ...b, firstBeat: Math.round((((b.firstBeat - moved) % per) + per) % per * 1e6) / 1e6 } : b;
                             apply({ ...plan, music: { ...m, offset: off }, beats }, `musica da ${off.toFixed(3)} s`);
                           }} />
              <span>s</span>
            </Row>
            <Row label="volume">
              <NumberField value={m.gain} min={0} max={4} step={0.05} width={62}
                           onChange={(v) => apply({ ...plan, music: { ...m, gain: Math.max(0, Math.min(4, v)) } }, "volume della musica")} />
            </Row>
          </div>
        )}
        <div className="pt-2 border-t border-neutral-900 tabular-nums">
          {plan.width}×{plan.height} · {plan.fps} fps
          {plan.beats ? ` · ${plan.beats.bpm} BPM` : ""}
          {plan.markers.length ? ` · ${plan.markers.map((x) => `${x.label} ${x.t.toFixed(3)} s`).join(", ")}` : ""}
        </div>
      </div>
    );
  }

  const srcDur = sources[sourceKey(item.source)]?.duration;
  const name = item.label ?? item.id;
  const run = (what: string, f: () => EditPlan) => {
    try {
      apply(f(), what);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };
  const fx = item.effects;
  const setFx = (patch: Partial<Effects>, what: string) => {
    const next: Effects = { ...fx, ...patch };
    for (const k of Object.keys(next) as (keyof Effects)[]) if (next[k] === undefined) delete next[k];
    run(what, () => updateItem(plan, item.id, { effects: next }));
  };
  const secs = (v: number) => Math.max(0.01, Math.min(10, Math.round(v * 1000) / 1000));
  const zoomV = (v: number) => Math.max(1, Math.min(3, Math.round(v * 1000) / 1000));
  const isVideo = plan.tracks.find((t) => t.items.some((x) => x.id === item.id))?.kind === "video";

  return (
    <div className="p-3 text-[11px]" data-testid="edit-inspector">
      <div className="flex items-baseline gap-2 mb-1">
        <span className="text-[12px] text-neutral-100 truncate">{name}</span>
        <span className="text-[10px] text-neutral-400 tabular-nums">
          {typeof item.source === "number" ? `clip ${item.source}` : String(item.source).split("/").pop()}
        </span>
        <Bott size="s" weight="quiet" className="ml-auto" onClick={onDelete} title="elimina e chiudi il buco  ⌫">elimina</Bott>
      </div>
      <div className="text-[10px] text-neutral-400 tabular-nums mb-2">
        {timecode(itemStartFrame(item, fps) / fps, fps)} → {timecode(itemEndFrame(item, fps) / fps, fps)} · {itemFrames(item, fps)} fotogrammi
      </div>

      <Row label="nome">
        <Field value={label} onChange={setLabel} className="w-40"
               onEnter={() => run("rinominato", () => updateItem(plan, item.id, { label: label.trim() || undefined }))} />
      </Row>

      <Row label="velocità" hint="da 0,1× a 4×: il pezzo si allunga o si accorcia e quello che segue scorre">
        <NumberField value={item.speed} min={0.1} max={4} step={0.05} width={66}
                     onChange={(v) => run(`velocità ${clampSpeed(v)}×`, () => setSpeed(plan, item.id, clampSpeed(v)))} />
        {SPEED_PRESETS.map((s) => (
          <button key={s} data-testid={`speed-${s}`}
                  onClick={() => run(`velocità ${s}×`, () => setSpeed(plan, item.id, s))}
                  className={`px-1.5 py-0.5 rounded-sm border text-[10.5px] tabular-nums ${
                    item.speed === s ? "border-[#e8974a] text-orange-200" : "border-neutral-800 text-neutral-400 hover:text-neutral-100 hover:border-neutral-600"}`}>
            {String(s).replace(".", ",")}×
          </button>
        ))}
      </Row>

      <Row label="ingresso" hint="fotogramma della sorgente da cui parte il pezzo">
        <NumberField value={srcFrame(item.in, fps)} min={0} max={100000} step={1} width={66}
                     onChange={(f) => run("ingresso", () => setSourceWindow(plan, item.id, f / fps, item.out, srcDur))} />
        <span className="tabular-nums text-neutral-400">{timecode(item.in, fps)}</span>
      </Row>
      <Row label="uscita" hint="fotogramma della sorgente dove finisce il pezzo">
        <NumberField value={srcFrame(item.out, fps)} min={1} max={100000} step={1} width={66}
                     onChange={(f) => run("uscita", () => setSourceWindow(plan, item.id, item.in, f / fps, srcDur))} />
        <span className="tabular-nums text-neutral-400">{timecode(item.out, fps)}</span>
        {srcDur !== undefined && <span className="text-neutral-500 tabular-nums">/ {timecode(srcDur, fps)}</span>}
      </Row>

      {!isVideo && (
        <Row label="volume">
          <NumberField value={item.gain ?? 1} min={0} max={4} step={0.05} width={62}
                       onChange={(v) => run("volume", () => updateItem(plan, item.id, { gain: Math.max(0, Math.min(4, v)) }))} />
        </Row>
      )}

      {isVideo && (
        <div className="mt-2">
          <div className="text-[10px] uppercase tracking-wide text-neutral-500 mb-0.5">effetti</div>
          <Fx on={fx.flashIn !== undefined} label="flash in" hint="lampo bianco in testa al pezzo che sfuma sull'immagine"
              toggle={(v) => setFx({ flashIn: v ? 0.25 : undefined }, v ? "flash in" : "tolto il flash")}>
            durata <NumberField value={fx.flashIn ?? 0.25} min={0.01} max={10} step={0.05} width={62}
                                onChange={(x) => setFx({ flashIn: secs(x) }, "flash in")} /> s
          </Fx>
          <Fx on={!!fx.punchIn} label="colpo di zoom" hint="sul taglio parte ingrandito e torna a 1 in poco tempo"
              toggle={(v) => setFx({ punchIn: v ? { scale: 1.15, duration: 0.3 } : undefined }, v ? "colpo di zoom" : "tolto il colpo di zoom")}>
            da <NumberField value={fx.punchIn?.scale ?? 1.15} min={1} max={3} step={0.01} width={62}
                            onChange={(x) => setFx({ punchIn: { scale: zoomV(x), duration: fx.punchIn?.duration ?? 0.3 } }, "colpo di zoom")} />×
            in <NumberField value={fx.punchIn?.duration ?? 0.3} min={0.01} max={10} step={0.05} width={62}
                            onChange={(x) => setFx({ punchIn: { scale: fx.punchIn?.scale ?? 1.15, duration: secs(x) } }, "colpo di zoom")} /> s
          </Fx>
          <Fx on={!!fx.pushIn} label="spinta lenta" hint="zoom lineare lungo tutto il pezzo (1 = inquadratura piena)"
              toggle={(v) => setFx({ pushIn: v ? { from: 1, to: 1.06 } : undefined }, v ? "spinta lenta" : "tolta la spinta")}>
            da <NumberField value={fx.pushIn?.from ?? 1} min={1} max={3} step={0.01} width={62}
                            onChange={(x) => setFx({ pushIn: { from: zoomV(x), to: fx.pushIn?.to ?? 1.06 } }, "spinta lenta")} />×
            a <NumberField value={fx.pushIn?.to ?? 1.06} min={1} max={3} step={0.01} width={62}
                           onChange={(x) => setFx({ pushIn: { from: fx.pushIn?.from ?? 1, to: zoomV(x) } }, "spinta lenta")} />×
          </Fx>
          <Fx on={fx.dissolveIn !== undefined} label="dissolvenza in" hint="incrocio col pezzo prima (usa la sua coda oltre l'uscita)"
              toggle={(v) => setFx({ dissolveIn: v ? 0.5 : undefined }, v ? "dissolvenza" : "tolta la dissolvenza")}>
            durata <NumberField value={fx.dissolveIn ?? 0.5} min={0.01} max={10} step={0.05} width={62}
                                onChange={(x) => setFx({ dissolveIn: secs(x) }, "dissolvenza")} /> s
          </Fx>
          <Fx on={fx.fadeIn !== undefined} label="fade in" hint="dal nero in testa"
              toggle={(v) => setFx({ fadeIn: v ? 0.5 : undefined }, v ? "fade in" : "tolto il fade in")}>
            durata <NumberField value={fx.fadeIn ?? 0.5} min={0.01} max={10} step={0.05} width={62}
                                onChange={(x) => setFx({ fadeIn: secs(x) }, "fade in")} /> s
          </Fx>
          <Fx on={fx.fadeOut !== undefined} label="fade out" hint="al nero in coda"
              toggle={(v) => setFx({ fadeOut: v ? 0.5 : undefined }, v ? "fade out" : "tolto il fade out")}>
            durata <NumberField value={fx.fadeOut ?? 0.5} min={0.01} max={10} step={0.05} width={62}
                                onChange={(x) => setFx({ fadeOut: secs(x) }, "fade out")} /> s
          </Fx>
        </div>
      )}
    </div>
  );
}
