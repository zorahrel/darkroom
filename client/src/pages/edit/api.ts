/** The montage editor's calls to `server/routes/edit.ts`. */
import { jsonFetch, pq } from "../../api/http";
import type { EditPlan, SourceInfo, SourceRef } from "../../../../shared/editPlan";
import type { DroppedStep, HistoryStep } from "../../../../shared/editHistory";

export type LibraryClip = {
  id: number; photo_id: string; model: string | null; width: number | null; height: number | null;
  duration: number | null; fps: number | null; has_audio: number | null; note: string | null;
  created_at: number; url: string;
};
export type LibraryAudio = { source: string; duration: number | null };
export type Library = { clips: LibraryClip[]; audio: LibraryAudio[] };

export type RenderJob = {
  id: number; project: string; revision: number; status: "queued" | "running" | "done" | "error";
  frames: number; framesDone: number; createdAt: number; startedAt: number | null; endedAt: number | null;
  clipId: number | null; file: string | null; error: string | null;
};

export type EditState = {
  exists: boolean;
  plan: EditPlan;
  duration: number;
  sources: Record<string, SourceInfo | null>;
  library: Library;
  render: RenderJob[];
};

export type Beats = {
  bpm: number;
  grid: { bpm: number; firstBeat: number };
  beats: number[];
  /** Drops where the music clips play them, timeline seconds. */
  drops: { t: number; rise: number }[];
};

/** Peaks of a whole source (`server/waveform.ts`): `rate` per second, bytes 0..255 in base64. */
export type WaveformJson = { rate: number; duration: number; peaks: string };

/** The server's history (`server/editHistory.ts`): the line with plans, dropped steps without. */
export type HistoryMeta = { duration: number; pieces: number };
export type HistoryView = {
  head: string | null;
  steps: (HistoryStep<EditPlan> & HistoryMeta)[];
  dropped: (Omit<DroppedStep<EditPlan>, "plan"> & HistoryMeta)[];
};
/** What a save carries besides the plan: the step on screen and the steps made since. */
export type SaveHistory = {
  head: string;
  steps: { id: string; label: string; at: number; base: string | null; plan: EditPlan }[];
};

export const editApi = {
  get: () => jsonFetch<EditState>("/api/edit", { cache: "no-store" }),
  save: (plan: EditPlan, history: SaveHistory, client: string) =>
    jsonFetch<{ ok: true; plan: EditPlan; duration: number; head: string }>("/api/edit", {
      method: "PUT", body: JSON.stringify({ plan, history, client }),
    }),
  revision: () => jsonFetch<{ revision: number; head: string | null }>("/api/edit/revision", { cache: "no-store" }),
  history: () => jsonFetch<HistoryView>("/api/edit/history", { cache: "no-store" }),
  step: (id: string) =>
    jsonFetch<HistoryStep<EditPlan> & { dropped: boolean }>(`/api/edit/history/${encodeURIComponent(id)}`, { cache: "no-store" }),
  beats: () => jsonFetch<Beats>("/api/edit/beats", { cache: "no-store" }),
  waveform: (ref: SourceRef) => jsonFetch<WaveformJson>(`/api/edit/waveform?source=${encodeURIComponent(String(ref))}`),
  render: () => jsonFetch<{ ok: true; job: RenderJob }>("/api/edit/render", { method: "POST" }),
  renderStatus: () => jsonFetch<{ current: RenderJob | null; jobs: RenderJob[] }>("/api/edit/render", { cache: "no-store" }),
};

/** A source file for <video>/<audio>, with Range support and the project in the query. */
export const mediaUrl = (ref: SourceRef): string => pq(`/api/edit/media?source=${encodeURIComponent(String(ref))}`);
export const clipFileUrl = (id: number): string => pq(`/api/clips/${id}/file`);
