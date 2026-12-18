import { ChevronDown, ChevronRight, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { MUSIC_TRACK, duration, planDuration, type EditPlan } from "../../../../shared/editPlan";
import { headIndex, type DroppedStep } from "../../../../shared/editHistory";
import { CLIENT_ID, type PlanLine, type PlanStep } from "./usePlanHistory";
import { piecesLabel, stepTitle } from "./historyLabel";

/**
 * The History panel, Photoshop/DaVinci style: every step since the plan was born, oldest
 * on top, the step on screen lit. A click on a step goes back to it (the mark moves, the
 * steps after it stay, greyed, until a new gesture); dropped branches fold under the
 * step they left from and come back as a new step.
 */

type Dropped = Omit<DroppedStep<EditPlan>, "plan"> & { duration: number; pieces: number };

const who = (s: { author: string; client?: string }) =>
  s.author === "agent" ? "agente" : s.client === CLIENT_ID ? "tu" : "tu, altra finestra";

function when(at: number): string {
  const d = new Date(at);
  const hm = d.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" });
  return new Date().toDateString() === d.toDateString() ? hm : `${d.toLocaleDateString("it-IT", { day: "2-digit", month: "2-digit" })} ${hm}`;
}

const secs = (s: number) => `${s.toFixed(2).replace(".", ",")} s`;
const pieces = (p: EditPlan) => p.tracks.reduce((n, t) => n + t.items.length, 0);

/** The plan in 64 px: its pieces as bars, video above, audio and music below. */
function Strip({ plan }: { plan: EditPlan }) {
  const W = 64, H = 16;
  const total = Math.max(planDuration(plan), 0.001);
  const bars: { x: number; w: number; y: number; c: string }[] = [];
  plan.tracks.forEach((t) => {
    for (const it of t.items) {
      const x = (it.start / total) * W;
      const music = t.id === MUSIC_TRACK;
      bars.push({ x, w: Math.max(1, (duration(it, plan.fps) / total) * W - 0.6), y: t.kind === "video" ? 2 : music ? 13 : 10, c: t.kind === "video" ? "#d6a15a" : music ? "#3f6f8f" : "#5aa7d6" });
    }
  });
  return (
    <svg width={W} height={H} className="shrink-0 rounded-[2px] bg-neutral-900" aria-hidden>
      {bars.map((b, i) => <rect key={i} x={b.x} y={b.y} width={b.w} height={b.y === 13 ? 1.5 : 6} rx={1} fill={b.c} />)}
    </svg>
  );
}

export default function HistoryPanel({ line, dropped, onJump, onRestore, onClose, top, height, width }: {
  line: PlanLine;
  /** The dropped steps as the server lists them (without plans). */
  dropped: Dropped[];
  onJump: (id: string) => void;
  onRestore: (id: string, label: string) => void;
  onClose: () => void;
  /** Where it sits: over the library, above the timeline, so the monitor and the pieces
   *  stay in sight while a click on a step shows what that step was. */
  top: number;
  height?: number;
  width: number;
}) {
  const hi = headIndex(line);
  const list = useRef<HTMLOListElement>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const byAfter = useMemo(() => {
    const m = new Map<string, Dropped[]>();
    for (const d of dropped) {
      const k = d.after ?? "";
      m.set(k, [...(m.get(k) ?? []), d]);
    }
    return m;
  }, [dropped]);

  // Opening: the step on screen in view.
  useEffect(() => {
    list.current?.querySelector('[data-head="1"]')?.scrollIntoView({ block: "center" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const future = line.steps.length - 1 - hi;
  const row = (s: PlanStep, i: number) => {
    const isHead = i === hi;
    const isFuture = i > hi;
    const branch = byAfter.get(s.id);
    const t = stepTitle(s.label);
    return (
      <li key={s.id}>
        <button type="button" onClick={() => onJump(s.id)} data-testid="history-row" data-step={s.id}
                data-head={isHead ? "1" : "0"} data-future={isFuture ? "1" : "0"} aria-current={isHead ? "step" : undefined}
                title={isHead ? `sei qui: ${s.label}` : isFuture ? `rifai fino a qui: ${s.label}` : `torna a: ${s.label}`}
                className={`w-full flex items-center gap-2 px-3 py-1.5 text-left transition-colors ${
                  isHead ? "bg-neutral-800 text-neutral-50" : isFuture ? "hover:bg-neutral-900 text-neutral-400 italic" : "hover:bg-neutral-900 text-neutral-200"}`}>
          {/* A step to redo is told apart by the faded strip and the italic, not by fading the text:
              an opacity on the row put its text at 2.4-3.8:1, under the 4.5 the editor holds. */}
          <span className={`shrink-0 flex ${isFuture ? "opacity-45" : ""}`}><Strip plan={s.plan} /></span>
          <span className="min-w-0 flex-1">
            {/* What changed first; the piece goes to the second line, so the rows differ where they are read. */}
            <span className="flex items-baseline gap-2">
              <span className="min-w-0 flex-1 truncate text-[11.5px] leading-tight" data-testid="history-label" data-label={s.label}>{t.what}</span>
              {isHead && <span className="text-[10px] text-orange-300 shrink-0 whitespace-nowrap">sei qui</span>}
            </span>
            <span className="block truncate whitespace-nowrap text-[10px] text-neutral-400 tabular-nums leading-tight mt-0.5">
              {t.piece ? <span className={isFuture ? undefined : "text-neutral-300"}>«{t.piece}» · </span> : null}
              {when(s.at)} · {who(s)} · {secs(planDuration(s.plan))} · {piecesLabel(pieces(s.plan))}
            </span>
          </span>
        </button>
        {branch && (
          <div className="pl-[84px] pr-3">
            <button type="button" className="flex items-center gap-1 py-0.5 text-[10px] text-neutral-400 hover:text-neutral-200"
                    onClick={() => setOpen((o) => ({ ...o, [s.id]: !o[s.id] }))} data-testid="history-dropped-toggle"
                    title="passi tolti dalla linea da un gesto fatto da qui: clic su uno per riaverlo come passo nuovo">
              {open[s.id] ? <ChevronDown size={11} aria-hidden /> : <ChevronRight size={11} aria-hidden />}
              {branch.length === 1 ? "1 passo scartato" : `${branch.length} passi scartati`}
            </button>
            {open[s.id] && branch.map((d) => (
              <button key={d.id} type="button" onClick={() => onRestore(d.id, d.label)} data-testid="history-dropped"
                      title={`ripristina: ${d.label}`}
                      className="w-full text-left py-0.5 text-[10.5px] text-neutral-400 hover:text-neutral-100 truncate">
                {d.label} <span className="tabular-nums text-neutral-400">· {when(d.at)} · {who(d)} · {secs(d.duration)}</span>
              </button>
            ))}
          </div>
        )}
      </li>
    );
  };

  return (
    <section className="absolute left-0 z-40 max-w-full flex flex-col bg-neutral-950 border-r border-b border-neutral-800 shadow-[12px_0_24px_rgba(0,0,0,0.35)]"
             style={height ? { top, height, width } : { top, bottom: 0, width }} data-testid="history-panel" aria-label="cronologia">
      <header className="shrink-0 flex items-center gap-2 px-3 py-2 border-b border-neutral-800">
        <span className="text-[12px] text-neutral-100">Cronologia</span>
        <span className="text-[10.5px] text-neutral-400 tabular-nums">
          {line.steps.length} passi{future > 0 ? ` · ${future} da rifare` : ""}
        </span>
        <button type="button" onClick={onClose} className="ml-auto p-1 text-neutral-400 hover:text-neutral-100" title="chiudi  H" aria-label="chiudi la cronologia">
          <X size={14} aria-hidden />
        </button>
      </header>
      <ol ref={list} className="flex-1 min-h-0 overflow-y-auto py-1" data-testid="history-list">
        {line.steps.map(row)}
      </ol>
      <footer className="shrink-0 px-3 py-2 border-t border-neutral-900 text-[10px] text-neutral-400 leading-snug">
        Clic su un passo per tornarci: quelli dopo restano, sbiaditi, finché non fai un gesto nuovo. ⌘Z · ⇧⌘Z scorrono la lista.
      </footer>
    </section>
  );
}
