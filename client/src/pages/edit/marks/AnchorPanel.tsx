import { Anchor } from "lucide-react";
import { frameAtSource, itemStartFrame, type EditItem, type EditPlan, type SourceDurations } from "../../../../../shared/editPlan";
import { markColor, resolveItem, retimeReport, setAnchor, setRetimeEnd, type MarkRef, type Stretch } from "../../../../../shared/editMarks";
import { MARK_HEX } from "./markStyle";

/**
 * "Agganci" in the inspector, for the selected video piece: its clip marks with the music
 * mark each one falls on, and the stretches the anchors cut the piece into, with their
 * speed. The first and the last stretch can play at natural speed (1x); the ones between
 * two anchors are decided by them, and say so. A plan that cannot be solved says why.
 */

const fmt = (x: number, d = 2) => x.toFixed(d).replace(".", ",");

export default function AnchorPanel({ plan, item, sourceDuration, apply, onError, onPick }: {
  plan: EditPlan;
  item: EditItem;
  sourceDuration: SourceDurations;
  apply: (plan: EditPlan, what: string) => void;
  onError: (msg: string) => void;
  onPick: (ref: MarkRef) => void;
}) {
  const fps = plan.fps;
  const marks = item.marks ?? [];
  const opts = { sourceDuration };
  const run = (what: string, f: () => EditPlan) => {
    try {
      apply(f(), what);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };
  const report = retimeReport(plan, item, sourceDuration(item.source));
  const r = item.retime;
  const s0 = itemStartFrame(item, fps);
  const name = `«${item.label ?? item.id}»`;
  return (
    <section className="px-3 pb-3 pt-2 border-t border-neutral-900 text-[11px]" data-testid="anchor-panel">
      <div className="flex items-center gap-1.5 mb-1.5">
        <Anchor className="w-3.5 h-3.5 text-neutral-300" aria-hidden />
        <span className="text-[12px] text-neutral-100">agganci</span>
        <span className="text-neutral-400">un istante della clip su un istante della musica</span>
      </div>
      {!marks.length && (
        <p className="text-neutral-400 leading-relaxed">
          Porta la testina sull'azione e premi <kbd className="text-neutral-200">⇧M</kbd> (mark di clip), poi sul momento della musica
          <kbd className="text-neutral-200"> M</kbd>: qui scegli dove cade e la curva si ricalcola da sola.
        </p>
      )}
      <div className="space-y-1">
        {marks.map((m) => {
          const a = r?.anchors.find((x) => x.mark === m.id);
          const now = s0 + frameAtSource(item, m.src, fps);
          const to = a ? plan.markers.find((x) => x.id === a.to) : undefined;
          const off = to ? now - to.t * fps : 0;
          return (
            <div key={m.id} className="flex items-center gap-1.5" data-testid="anchor-row" data-mark={m.id}>
              <button type="button" className="flex items-center gap-1 min-w-0 text-left hover:text-neutral-50 text-neutral-200"
                      onClick={() => onPick({ kind: "clip", itemId: item.id, id: m.id })} title="sceglilo: testina sul mark">
                <span className="w-2 h-2 rounded-full shrink-0" style={{ background: MARK_HEX[markColor(m, true)] }} />
                <span className="truncate max-w-[96px]">{m.label}</span>
                <span className="text-neutral-400 tabular-nums">{fmt(m.src)} s</span>
              </button>
              <span className="text-neutral-400">→</span>
              <select className="min-w-0 max-w-[120px] bg-neutral-950 border border-neutral-700 rounded-sm px-1 py-0.5 text-[10.5px] text-neutral-100"
                      data-testid="anchor-row-select" value={a?.to ?? ""}
                      onChange={(e) => {
                        const id = e.target.value || null;
                        const lab = plan.markers.find((x) => x.id === id)?.label;
                        run(id ? `agganciato «${m.label}» a «${lab}»` : `sganciato «${m.label}»`, () => setAnchor(plan, item.id, m.id, id, opts));
                      }}>
                <option value="">libero</option>
                {plan.markers.map((x) => <option key={x.id} value={x.id}>{x.label} · f {Math.round(x.t * fps)}</option>)}
              </select>
              {a && (Math.abs(off) < 0.5
                ? <span className="ml-auto text-emerald-300 tabular-nums" title="il secondo della clip cade sul fotogramma del mark">f {Math.round(now)} ✓</span>
                : <span className="ml-auto text-rose-300 tabular-nums" title="la curva è cambiata dopo l'aggancio">{off > 0 ? "+" : ""}{fmt(off, 1)} f</span>)}
            </div>
          );
        })}
      </div>
      {r && !!r.anchors.length && (
        <div className="mt-2 pt-2 border-t border-neutral-900 space-y-1" data-testid="stretches">
          {report.error ? (
            <div className="text-rose-300 leading-relaxed" data-testid="retime-error">{report.error}</div>
          ) : report.stretches.map((s, i) => (
            <StretchRow key={i} s={s} i={i} last={report.stretches.length - 1} fps={fps} s0={s0}
                        onNatural={(which, on) => run(`${which === "head" ? "primo" : "ultimo"} tratto di ${name} ${on ? "a velocità naturale (1x)" : "calcolato"}`,
                          () => setRetimeEnd(plan, item.id, which, on, opts))} />
          ))}
          {report.ramps.filter((q) => q.jolt).map((q) => (
            <div key={q.frame} className="text-amber-300 leading-relaxed" data-testid="short-ramp" data-frame={q.frame} data-frames={q.frames}>
              al fotogramma {q.frame} la velocità passa da {q.from.toFixed(2).replace(".", ",")}× a {q.to.toFixed(2).replace(".", ",")}× in {q.frames} fotogrammi: lo scatto si vede. Per ammorbidirlo lascia calcolare il tratto a 1x o allontana i mark
            </div>
          ))}
          {report.bumps.map((b) => (
            <div key={`${b.kind}-${b.to}`} className="text-amber-300 leading-relaxed" data-testid="steep-ramp" data-kind={b.kind} data-frame={b.to}>
              {b.kind === "steep"
                ? `verso il fotogramma ${b.to} la velocità sale di ${x2(b.value)}× da un fotogramma all'altro: lo scatto si vede. Per una rampa dritta e dolce allontana i due mark nella musica o lascia calcolare il tratto prima`
                : b.kind === "brake"
                  ? `prima del fotogramma ${b.to} la velocità cala di ${x2(b.value)}×: è una frenata prima del colpo. Sposta i mark nella musica o sgancia quello in mezzo`
                  : `fra i fotogrammi ${b.from} e ${b.to} il tratto scende a ${x2(b.value)}× per pagare la rampa: allontana i due mark nella musica o metti a 1× naturale il primo tratto`}
            </div>
          ))}
          {report.stretches.length > 0 && Object.values(listOff(item, plan)).some((x) => Math.abs(x) >= 0.5) && (
            <button type="button" className="text-rose-300 hover:underline" data-testid="reanchor"
                    onClick={() => run(`riagganciato ${name}`, () => resolveItem(plan, item.id, opts))}>
              la curva è cambiata a mano: riaggancia
            </button>
          )}
        </div>
      )}
    </section>
  );
}

const x2 = (v: number) => v.toFixed(2).replace(".", ",");

function listOff(item: EditItem, plan: EditPlan): Record<string, number> {
  const fps = plan.fps;
  const out: Record<string, number> = {};
  for (const a of item.retime?.anchors ?? []) {
    const m = item.marks?.find((x) => x.id === a.mark);
    const to = plan.markers.find((x) => x.id === a.to);
    if (m && to) out[a.mark] = itemStartFrame(item, fps) + frameAtSource(item, m.src, fps) - to.t * fps;
  }
  return out;
}

function StretchRow({ s, i, last, fps, s0, onNatural }: {
  s: Stretch; i: number; last: number; fps: number; s0: number; onNatural: (which: "head" | "tail", on: boolean) => void;
}) {
  const end = i === 0 ? "head" : i === last ? "tail" : null;
  const what = i === 0 ? "dall'inizio" : i === last ? "fino alla fine" : "fra i due agganci";
  return (
    <div className="flex items-center gap-1.5 tabular-nums" data-testid="stretch" data-mode={s.mode} data-speed={s.speed.toFixed(4)}>
      <span className="w-[86px] shrink-0 text-neutral-400">f {s0 + Math.round(s.a)}–{s0 + Math.round(s.b)}</span>
      <span className="text-neutral-200 w-12">{fmt(s.speed)}×</span>
      {end ? (
        <div className="ml-auto flex rounded-sm border border-neutral-700 overflow-hidden" role="radiogroup" aria-label={`velocità ${what}`}>
          <button type="button" role="radio" aria-checked={s.mode !== "natural"} onClick={() => onNatural(end, false)}
                  title={end === "head" ? "l'inizio del pezzo nella clip resta fermo: la velocità la decide il primo aggancio" : "la fine del pezzo nella clip resta ferma"}
                  className={`px-1.5 py-0.5 ${s.mode !== "natural" ? "bg-neutral-700 text-neutral-50" : "text-neutral-400 hover:text-neutral-100"}`}>
            calcolata
          </button>
          <button type="button" role="radio" aria-checked={s.mode === "natural"} onClick={() => onNatural(end, true)}
                  data-testid={`natural-${end}`}
                  title="velocità naturale: la clip scorre a 1x, si sposta il suo inizio o la sua fine"
                  className={`px-1.5 py-0.5 ${s.mode === "natural" ? "bg-neutral-700 text-neutral-50" : "text-neutral-400 hover:text-neutral-100"}`}>
            1× naturale
          </button>
        </div>
      ) : (
        <span className="ml-auto text-neutral-400">decisa dai due agganci</span>
      )}
      <span className="sr-only">{what} {fmt((s.b - s.a) / fps)} s</span>
    </div>
  );
}
