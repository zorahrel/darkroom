/** The montage editor's calls to `server/routes/edit.ts`. */
import { jsonFetch, pq } from "../../api/http";
import type { EditPlan, SourceInfo, SourceRef } from "../../../../shared/editPlan";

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
  drops: { t: number; rise: number }[];
  /** Peaks over the WHOLE song, `rate` per second; timeline t is song t + offset. */
  waveform: { rate: number; peaks: number[]; offset: number };
};

export const editApi = {
  get: () => jsonFetch<EditState>("/api/edit", { cache: "no-store" }),
  save: (plan: EditPlan) =>
    jsonFetch<{ ok: true; plan: EditPlan; duration: number }>("/api/edit", { method: "PUT", body: JSON.stringify(plan) }),
  revision: () => jsonFetch<{ revision: number }>("/api/edit/revision", { cache: "no-store" }),
  beats: () => jsonFetch<Beats>("/api/edit/beats", { cache: "no-store" }),
  render: () => jsonFetch<{ ok: true; job: RenderJob }>("/api/edit/render", { method: "POST" }),
  renderStatus: () => jsonFetch<{ current: RenderJob | null; jobs: RenderJob[] }>("/api/edit/render", { cache: "no-store" }),
};

/** A source file for <video>/<audio>, with Range support and the project in the query. */
export const mediaUrl = (ref: SourceRef): string => pq(`/api/edit/media?source=${encodeURIComponent(String(ref))}`);
export const clipFileUrl = (id: number): string => pq(`/api/clips/${id}/file`);
