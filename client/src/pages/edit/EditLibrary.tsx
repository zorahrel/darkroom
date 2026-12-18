import { useState } from "react";
import { Field } from "../../ui";
import type { EditPlan } from "../../../../shared/editPlan";
import { mediaUrl, type Library, type LibraryClip } from "./api";
import { DRAG_TYPE, type DragPayload } from "./logic";
import { useFrame } from "./useFrames";
import { timecode } from "../video/time";

/**
 * What can go on the timeline: the project's clips and the songs in `audio/`.
 * Drag one onto a track to add it (with the I/O marked in the source monitor, if any);
 * double click opens a clip in the source monitor.
 */
export type Marks = Record<number, { in?: number; out?: number }>;

export function clipName(c: LibraryClip): string {
  return `clip ${c.id}${c.model ? ` · ${c.model}` : ""}`;
}

export function clipPayload(c: LibraryClip, marks: Marks): DragPayload {
  const m = marks[c.id] ?? {};
  const note = (c.note ?? "").split(/[:.,;]/)[0]?.trim();
  return { kind: "clip", id: c.id, in: m.in, out: m.out, duration: c.duration ?? 0, label: note && note.length <= 28 ? note : `clip ${c.id}` };
}

const GRID = "grid grid-cols-[repeat(auto-fill,minmax(210px,1fr))]";

function Poster({ id }: { id: number }) {
  const src = useFrame(mediaUrl(id), 0.5);
  return src
    ? <img src={src} alt="" draggable={false} className="w-full h-full object-cover" />
    : <div className="w-full h-full bg-neutral-900" />;
}

export default function EditLibrary({ library, plan, marks, openClip, sourceId }: {
  library: Library;
  plan: EditPlan;
  marks: Marks;
  openClip: (c: LibraryClip) => void;
  sourceId: number | null;
}) {
  const [q, setQ] = useState("");
  const used = new Map<string, number>();
  for (const t of plan.tracks) for (const it of t.items) used.set(String(it.source), (used.get(String(it.source)) ?? 0) + 1);
  if (plan.music) used.set(String(plan.music.source), (used.get(String(plan.music.source)) ?? 0) + 1);
  const needle = q.trim().toLowerCase();
  const clips = library.clips.filter((c) => !needle || `${clipName(c)} ${c.note ?? ""}`.toLowerCase().includes(needle));
  const audio = library.audio.filter((a) => !needle || a.source.toLowerCase().includes(needle));

  const drag = (payload: DragPayload) => (e: React.DragEvent) => {
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(payload));
    e.dataTransfer.effectAllowed = "copy";
  };

  return (
    <div className="flex flex-col h-full min-h-0" data-testid="edit-library">
      <div className="shrink-0 px-2 py-1.5 border-b border-neutral-900">
        <Field value={q} onChange={setQ} onEsc={() => setQ("")}
               placeholder={`cerca fra ${library.clips.length} clip…`} className="w-full text-[11px]" />
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="px-2 pt-1.5 pb-0.5 text-[10px] uppercase tracking-wide text-neutral-400">clip</div>
        {/* One column when narrow; side by side when the library has the room (vertical video). */}
        <div className={GRID}>
        {clips.map((c) => {
          const n = used.get(String(c.id)) ?? 0;
          const m = marks[c.id];
          const open = sourceId === c.id;
          return (
            <div key={c.id} draggable onDragStart={drag(clipPayload(c, marks))}
                 onDoubleClick={() => openClip(c)}
                 data-testid={`lib-clip-${c.id}`}
                 title="trascinala sulla timeline · doppio clic: apri nel monitor sorgente"
                 className={`flex gap-2 px-2 py-1.5 border-b border-neutral-900/70 cursor-grab active:cursor-grabbing
                             hover:bg-neutral-900/50 ${open ? "bg-sky-950/40" : ""}`}>
              <div className={`shrink-0 w-[42px] rounded-sm overflow-hidden border bg-black
                               ${n ? "border-orange-500/50" : "border-neutral-800"}`}
                   style={{ aspectRatio: c.width && c.height ? `${c.width} / ${c.height}` : "9 / 16" }}>
                <Poster id={c.id} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className="text-[11px] text-neutral-200 truncate">{clipName(c)}</span>
                  <span className="ml-auto text-[9.5px] text-neutral-400 tabular-nums shrink-0">
                    {c.duration ? `${c.duration.toFixed(2)}s` : "—"}
                  </span>
                </div>
                {c.note && <div className="text-[9.5px] text-neutral-400 leading-snug line-clamp-2">{c.note}</div>}
                <div className="mt-0.5 flex gap-1.5 text-[9px] tabular-nums">
                  {n > 0 && <span className="text-orange-300/90">nel montaggio ×{n}</span>}
                  {c.width && c.height && <span className="text-neutral-400">{c.width}×{c.height}</span>}
                  {m && (m.in !== undefined || m.out !== undefined) && (
                    <span className="text-sky-300">
                      I {m.in !== undefined ? timecode(m.in) : "—"} · O {m.out !== undefined ? timecode(m.out) : "—"}
                    </span>
                  )}
                </div>
              </div>
            </div>
          );
        })}
        </div>
        {!clips.length && <div className="p-3 text-center text-[11px] text-neutral-400">nessuna clip{needle ? " con questa ricerca" : " nel progetto"}</div>}

        <div className="px-2 pt-2.5 pb-0.5 text-[10px] uppercase tracking-wide text-neutral-400">audio</div>
        <div className={GRID}>
        {audio.map((a) => {
          const n = used.get(a.source) ?? 0;
          return (
            <div key={a.source} draggable onDragStart={drag({ kind: "audio", source: a.source, duration: a.duration })}
                 data-testid="lib-audio"
                 title="trascinalo sulla traccia audio, o sulla riga Musica per farne la musica"
                 className="flex items-center gap-2 px-2 py-1.5 border-b border-neutral-900/70 cursor-grab hover:bg-neutral-900/50">
              <span className="shrink-0 w-[42px] h-6 rounded-sm bg-[#2a2216] border border-amber-900/60 grid place-items-center text-amber-200/80 text-[11px]">♪</span>
              <div className="min-w-0 flex-1">
                <div className="text-[11px] text-neutral-200 truncate">{a.source.split("/").pop()}</div>
                <div className="text-[9.5px] text-neutral-400 tabular-nums">
                  {a.duration ? `${Math.floor(a.duration / 60)}:${String(Math.round(a.duration % 60)).padStart(2, "0")}` : "—"}
                  {n > 0 && <span className="ml-1.5 text-orange-300/90">in uso</span>}
                </div>
              </div>
            </div>
          );
        })}
        </div>
        {!audio.length && <div className="p-3 text-center text-[11px] text-neutral-400">nessun file in audio/</div>}
      </div>
      <div className="shrink-0 px-2 py-1 border-t border-neutral-900 text-[9.5px] text-neutral-400">
        {library.clips.length} clip · {library.audio.length} audio · doppio clic per aprire
      </div>
    </div>
  );
}
