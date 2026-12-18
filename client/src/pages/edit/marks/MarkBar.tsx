import { Anchor, Film, Music2, Plus, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Field } from "../../../ui";
import { MARK_COLORS, findItem, type EditPlan, type SourceDurations } from "../../../../../shared/editPlan";
import {
  listMarks, removeMark, resolveItem, sameMark, setAnchor, updateMark, type MarkRef, type MarkView,
} from "../../../../../shared/editMarks";
import { timecode } from "../../video/time";
import { BAR_KEYS, MARK_COLOR_NAME, MARK_HEX } from "./markStyle";

/**
 * The mark bar, on top of the timeline and always on view: the two "add a mark" buttons,
 * every mark of the plan as a button in time order (click = playhead there; ; and ' step
 * through them), and on the right the shortcuts used every minute. The picked mark opens
 * its card above the bar: name, colour, delete, and for a clip mark the music mark it
 * falls on (the anchor that re-times the piece).
 */

type Props = {
  plan: EditPlan;
  time: number;
  selected: MarkRef | null;
  sourceDuration: SourceDurations;
  onSelect: (ref: MarkRef | null) => void;
  onSeek: (t: number) => void;
  onAdd: (clip: boolean) => void;
  apply: (plan: EditPlan, what: string) => void;
  onError: (msg: string) => void;
};

export default function MarkBar(p: Props) {
  const { plan } = p;
  const fps = plan.fps;
  const marks = listMarks(plan);
  const sel = p.selected ? marks.find((m) => sameMark(m.ref, p.selected)) ?? null : null;
  const here = Math.round(p.time * fps);
  return (
    <div className="relative shrink-0 h-[30px] flex items-center gap-1.5 px-2 border-b border-neutral-900 bg-[#121314] text-[10.5px]"
         data-testid="mark-bar">
      <button type="button" onClick={() => p.onAdd(false)} data-testid="add-music-mark"
              title="lascia un mark della musica alla testina (drop, beat, «arrivano»)  M"
              className="shrink-0 flex items-center gap-1 px-1.5 py-0.5 rounded-sm border border-neutral-700 text-neutral-200 hover:border-neutral-500">
        <Plus className="w-3 h-3" aria-hidden /><Music2 className="w-3 h-3 text-amber-300" aria-hidden />mark <kbd className="text-neutral-400">M</kbd>
      </button>
      <button type="button" onClick={() => p.onAdd(true)} data-testid="add-clip-mark"
              title="segna l'istante della CLIP sotto la testina: segue l'azione se cambi velocità  ⇧M"
              className="shrink-0 flex items-center gap-1 px-1.5 py-0.5 rounded-sm border border-neutral-700 text-neutral-200 hover:border-neutral-500">
        <Plus className="w-3 h-3" aria-hidden /><Film className="w-3 h-3 text-sky-300" aria-hidden />clip <kbd className="text-neutral-400">⇧M</kbd>
      </button>
      <div className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto [scrollbar-width:none]" role="toolbar" aria-label="mark">
        {!marks.length && <span className="text-neutral-400 whitespace-nowrap">nessun mark: M sulla musica, ⇧M sulla clip</span>}
        {marks.map((m) => (
          <MarkButton key={`${m.ref.kind}-${m.ref.id}`} m={m} fps={fps} on={sameMark(m.ref, p.selected)} atPlayhead={m.frame === here}
                      onClick={() => { p.onSelect(m.ref); if (m.frame !== null) p.onSeek(m.frame / fps); }} />
        ))}
      </div>
      <div className="shrink-0 hidden lg:flex items-center gap-2 pl-2 border-l border-neutral-800 text-[10px] text-neutral-400 whitespace-nowrap"
           data-testid="bar-keys">
        {BAR_KEYS.map(([k, v]) => (
          <span key={k}><kbd className="px-1 rounded-sm bg-neutral-800 text-neutral-200 font-sans">{k}</kbd> {v}</span>
        ))}
      </div>
      {sel && <MarkCard {...p} m={sel} />}
    </div>
  );
}

function MarkButton({ m, fps, on, atPlayhead, onClick }: { m: MarkView; fps: number; on: boolean; atPlayhead: boolean; onClick: () => void }) {
  const hex = MARK_HEX[m.color];
  const clip = m.ref.kind === "clip";
  const pinned = !!m.anchor && Math.abs(m.anchor.off) < 0.5;
  return (
    <button type="button" onClick={onClick} disabled={m.frame === null}
            data-testid="mark-button" data-kind={m.ref.kind} data-id={m.ref.id} data-label={m.label} data-frame={m.frame ?? ""}
            data-selected={on ? "1" : "0"}
            title={`${m.label} · ${clip ? `clip ${m.src!.toFixed(2).replace(".", ",")} s` : "musica"}${m.anchor ? ` · ⚓ «${m.anchor.label}»` : ""} · clic: testina qui`}
            className={`shrink-0 flex items-center gap-1 px-1.5 py-0.5 rounded-sm border whitespace-nowrap tabular-nums disabled:opacity-40 ${
              on ? "border-neutral-200 bg-neutral-800 text-neutral-50" : atPlayhead ? "border-neutral-500 text-neutral-100" : "border-neutral-800 text-neutral-300 hover:border-neutral-600"}`}>
      {clip
        ? <Film className="w-3 h-3 shrink-0" style={{ color: hex }} aria-hidden />
        : <span className="w-2 h-2 rounded-full shrink-0" style={{ background: hex }} />}
      <span className="max-w-[120px] truncate">{m.label}</span>
      {m.anchor && (pinned
        ? <span className="text-neutral-400">→ {m.anchor.label}</span>
        : <span className="text-rose-300" title="non cade più sul suo mark: riaggancia">⚠ {m.anchor.label}</span>)}
      <span className="text-neutral-400">{m.frame === null ? "fuori" : timecode(m.frame / fps, fps)}</span>
    </button>
  );
}

/** The picked mark: name, colour, anchor, delete. Sits above the bar, over the panels. */
function MarkCard(p: Props & { m: MarkView }) {
  const { plan, m } = p;
  const fps = plan.fps;
  const [label, setLabel] = useState(m.label);
  useEffect(() => setLabel(m.label), [m.ref.id, m.label]);
  const run = (what: string, f: () => EditPlan) => {
    try {
      p.apply(f(), what);
    } catch (e) {
      p.onError(e instanceof Error ? e.message : String(e));
    }
  };
  const opts = { sourceDuration: p.sourceDuration };
  const clip = m.ref.kind === "clip" ? m.ref : null;
  const item = clip ? findItem(plan, clip.itemId) : null;
  const music = plan.markers;
  const pinned = !!m.anchor && Math.abs(m.anchor.off) < 0.5;
  const anchoredHere = m.ref.kind === "music"
    ? listMarks(plan).filter((x) => x.anchor?.to === m.ref.id).map((x) => x.label)
    : [];
  return (
    <div className="absolute left-2 bottom-full mb-1 z-30 w-[330px] p-2 rounded-sm border border-neutral-700 bg-neutral-950 shadow-none text-[11px] space-y-2"
         data-testid="mark-card" data-kind={m.ref.kind} onKeyDown={(e) => { if (e.key === "Escape") p.onSelect(null); }}>
      <div className="flex items-center gap-1.5">
        {clip ? <Film className="w-3.5 h-3.5" style={{ color: MARK_HEX[m.color] }} aria-hidden /> : <Music2 className="w-3.5 h-3.5" style={{ color: MARK_HEX[m.color] }} aria-hidden />}
        <span className="text-neutral-400">{clip ? `mark di clip · ${m.src!.toFixed(2).replace(".", ",")} s della clip` : "mark della musica"}</span>
        <span className="ml-auto tabular-nums text-neutral-400">{m.frame === null ? "" : `f ${m.frame}`}</span>
        <button type="button" onClick={() => p.onSelect(null)} className="text-neutral-400 hover:text-neutral-100" aria-label="chiudi" title="chiudi  esc">
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
      <div className="flex items-center gap-1.5">
        <Field value={label} onChange={setLabel} className="flex-1"
               onEnter={() => run(`rinominato il mark «${m.label}» in «${label.trim() || "mark"}»`, () => updateMark(plan, m.ref, { label }))} />
        <div className="flex items-center gap-1" role="radiogroup" aria-label="colore">
          {MARK_COLORS.map((c) => (
            <button key={c} type="button" role="radio" aria-checked={m.color === c} title={MARK_COLOR_NAME[c]}
                    onClick={() => run(`mark «${m.label}» ${MARK_COLOR_NAME[c]}`, () => updateMark(plan, m.ref, { color: c }))}
                    className="w-3.5 h-3.5 rounded-full" style={{ background: MARK_HEX[c], boxShadow: m.color === c ? "0 0 0 1.5px #0a0a0a, 0 0 0 3px #f5f5f5" : undefined }} />
          ))}
        </div>
      </div>
      {clip && item && (
        <div className="flex items-center gap-1.5 flex-wrap">
          <Anchor className="w-3.5 h-3.5 text-neutral-300" aria-hidden />
          <span className="text-neutral-300">cade su</span>
          <select className="bg-neutral-950 border border-neutral-700 rounded-sm px-1 py-0.5 text-[10.5px] text-neutral-100"
                  data-testid="anchor-select" value={m.anchor?.to ?? ""}
                  onChange={(e) => {
                    const to = e.target.value || null;
                    const name = music.find((x) => x.id === to)?.label;
                    run(to ? `agganciato «${m.label}» a «${name}»` : `sganciato «${m.label}»`, () => setAnchor(plan, item.id, clip.id, to, opts));
                  }}>
            <option value="">— nessun mark (libero)</option>
            {music.map((x) => <option key={x.id} value={x.id}>{x.label} · f {Math.round(x.t * fps)}</option>)}
          </select>
          {m.anchor && (pinned
            ? <span className="text-emerald-300" data-testid="anchor-state">esatto</span>
            : (
              <button type="button" className="text-rose-300 underline-offset-2 hover:underline" data-testid="anchor-state"
                      onClick={() => run(`riagganciato «${item.label ?? item.id}»`, () => resolveItem(plan, item.id, opts))}>
                staccato di {Math.abs(m.anchor.off).toFixed(1).replace(".", ",")} f: riaggancia
              </button>
            ))}
        </div>
      )}
      {clip && !music.length && <div className="text-neutral-400">per agganciarlo serve un mark della musica: M sulla testina</div>}
      {!!anchoredHere.length && <div className="text-neutral-400">qui cade: {anchoredHere.join(", ")}</div>}
      <div className="flex items-center">
        <span className="text-[10px] text-neutral-400">trascinalo sulla timeline per spostarlo · canc lo toglie</span>
        <button type="button" data-testid="mark-delete" className="ml-auto flex items-center gap-1 text-rose-300 hover:text-rose-200"
                onClick={() => { run(`eliminato il mark «${m.label}»`, () => removeMark(plan, m.ref)); p.onSelect(null); }}>
          <Trash2 className="w-3.5 h-3.5" aria-hidden />elimina
        </button>
      </div>
    </div>
  );
}
