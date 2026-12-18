import { useEffect, useState } from "react";
import { Bott, Field, NumberField } from "../../ui";
import {
  dbToGain, gainToDb, isMusicItem, itemEndFrame, itemFrames, itemStartFrame, musicTrack, sourceKey, updateItem,
  type EditItem, type EditPlan, type SourceInfo,
} from "../../../../shared/editPlan";
import { clock, pieceName, setSourceWindow, srcFrame } from "./logic";
import SpeedSection from "./SpeedSection";
import type { CurvePanelCtx } from "./curve/CurvePanel";
import { timecode } from "../video/time";

/**
 * The selected piece: speed, source in/out at the frame (its effects: effects/EffectsPanel,
 * mounted under this by EditEditor). Every field goes
 * through a pure operation of `shared/editPlan.ts`; a value the plan refuses (an
 * overlap, a window outside the source) comes back as an error line, the plan stays.
 */

type Apply = (plan: EditPlan, what: string) => void;

function Row({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <div className="flex items-center gap-2 py-1 text-[11px]" title={hint}>
      <span className="w-24 shrink-0 text-neutral-400">{label}</span>
      <div className="flex items-center gap-1.5 flex-wrap min-w-0">{children}</div>
    </div>
  );
}

export default function EditInspector({ plan, item, sources, apply, onError, onDelete, curve }: {
  plan: EditPlan;
  item: EditItem | null;
  sources: Record<string, SourceInfo | null>;
  apply: Apply;
  onError: (msg: string) => void;
  onDelete: () => void;
  curve?: CurvePanelCtx;
}) {
  const fps = plan.fps;
  const [label, setLabel] = useState(item?.label ?? "");
  useEffect(() => setLabel(item?.label ?? ""), [item?.id, item?.label]);

  if (!item) {
    const music = musicTrack(plan)?.items ?? [];
    return (
      <div className="p-3 text-[11px] text-neutral-400 space-y-2" data-testid="edit-inspector">
        <div className="text-[12px] text-neutral-200">nessun pezzo scelto</div>
        <p className="leading-relaxed">
          Clic su un pezzo della timeline per vederne velocità, ingresso, uscita ed effetti;
          {music.length ? " clic sulla musica per volume e dissolvenze." : ""}
        </p>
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

      <SpeedSection plan={plan} item={item} isVideo={isVideo} run={run} srcDur={srcDur} curve={curve} />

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

      {!isVideo && <AudioRows plan={plan} item={item} run={run} />}

    </div>
  );
}

const fmtDb = (g: number) => {
  const db = gainToDb(g);
  return db === -Infinity ? -60 : Math.round(db * 10) / 10;
};
const secs = (x: number) => x.toFixed(2).replace(".", ",");

/** An audio piece (the music too): volume in dB, the two fades, where it plays the song. */
function AudioRows({ plan, item, run }: { plan: EditPlan; item: EditItem; run: (what: string, f: () => EditPlan) => void }) {
  const name = pieceName(plan, item.id);
  const of = name === "la musica" ? "della musica" : `di ${name}`;
  const fade = (k: "fadeIn" | "fadeOut", v: number) => {
    const sec = Math.round(Math.max(0, Math.min(30, v)) * 100) / 100;
    const { [k]: _drop, ...rest } = item.effects;
    const kind = k === "fadeIn" ? "in entrata" : "in uscita";
    run(sec ? `dissolvenza ${kind} ${of}: ${secs(sec)} s` : `tolta la dissolvenza ${kind} ${of}`,
      () => updateItem(plan, item.id, { effects: sec ? { ...rest, [k]: sec } : rest }));
  };
  return (
    <div className="mt-1 pt-1 border-t border-neutral-900" data-testid="audio-inspector">
      <Row label="volume" hint="dB: 0 = come la sorgente, −6 = metà, −60 = muto, fino a +12">
        <span data-testid="audio-gain-db" className="contents"><NumberField value={fmtDb(item.gain ?? 1)} min={-60} max={12} step={0.5} width={62}
                     onChange={(v) => {
                       const g = dbToGain(v);
                       run(`volume ${of}: ${g === 0 ? "muto" : `${v > 0 ? "+" : ""}${String(Math.round(v * 10) / 10).replace(".", ",")} dB`}`,
                         () => updateItem(plan, item.id, { gain: g }));
                     }} /></span>
        <span>dB</span>
      </Row>
      <Row label="dissolvenza in" hint="secondi di salita dal silenzio all'inizio (anche: quadratino in alto a sinistra sul pezzo)">
        <span data-testid="audio-fade-in" className="contents"><NumberField value={item.effects.fadeIn ?? 0} min={0} max={30} step={0.05} width={62}
                     onChange={(v) => fade("fadeIn", v)} /></span>
        <span>s</span>
      </Row>
      <Row label="dissolvenza out" hint="secondi di discesa verso il silenzio alla fine (anche: quadratino in alto a destra)">
        <span data-testid="audio-fade-out" className="contents"><NumberField value={item.effects.fadeOut ?? 0} min={0} max={30} step={0.05} width={62}
                     onChange={(v) => fade("fadeOut", v)} /></span>
        <span>s</span>
      </Row>
      {isMusicItem(plan, item.id) && (
        <Row label="canzone" hint="il tratto della canzone che questo pezzo suona">
          <span className="tabular-nums text-neutral-300" data-testid="audio-song-window">{clock(item.in)} → {clock(item.out)}</span>
        </Row>
      )}
    </div>
  );
}
