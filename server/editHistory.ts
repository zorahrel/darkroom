import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { planDuration, validatePlan, type EditPlan } from "../shared/editPlan.ts";
import {
  headStep, moveHead, planBody, recordStep,
  type DroppedStep, type HistoryAuthor, type HistoryLine, type HistoryStep,
} from "../shared/editHistory.ts";
import { editPath, loadPlan, savePlan } from "./edit.ts";
import { dirs } from "./project.ts";

/**
 * The plan's history on disk, next to `edit.json`: `edit-history/index.json` holds the
 * line (labels, authors, times, the mark) and every step's plan sits in its own
 * `<id>.json`, so a save writes one small file plus the index instead of the whole line.
 *
 * Every write of the plan lands here: the editor's saves carry their step (id, label,
 * the step they came from); a bare PUT is an agent's step; a plan changed on disk by
 * hand or by a script shows up as an agent's step the next time anyone looks.
 */

type Summary = { duration: number; pieces: number };
type StepMeta = Omit<HistoryStep<EditPlan>, "plan"> & Summary;
type DroppedMeta = Omit<DroppedStep<EditPlan>, "plan"> & Summary;
type Index = { head: string | null; steps: StepMeta[]; dropped: DroppedMeta[] };
/** The line as the pure functions see it: plans present only where just recorded. */
type Line = HistoryLine<EditPlan | undefined>;

export type HistoryEntry = StepMeta & { plan: EditPlan };
export type HistoryView = { head: string | null; steps: HistoryEntry[]; dropped: DroppedMeta[] };

/** A step the editor sends with its save. */
export type ClientStep = { id: string; label: string; at?: number; base?: string | null; plan?: EditPlan };

const historyDir = (): string => join(dirs().ROOT, "edit-history");
const indexPath = (): string => join(historyDir(), "index.json");
const stepPath = (id: string): string => join(historyDir(), `${id}.json`);
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const summary = (p: EditPlan): Summary => ({
  duration: Math.round(planDuration(p) * 1000) / 1000,
  pieces: p.tracks.reduce((n, t) => n + t.items.length, 0),
});

function writeAtomic(path: string, text: string) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

function readIndex(): Index {
  const p = indexPath();
  if (!existsSync(p)) return { head: null, steps: [], dropped: [] };
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as Index;
    return { head: j.head ?? null, steps: j.steps ?? [], dropped: j.dropped ?? [] };
  } catch {
    // A broken index is not a reason to stop saving the plan: start a new line.
    return { head: null, steps: [], dropped: [] };
  }
}

function readStepPlan(id: string): EditPlan | null {
  if (!SAFE_ID.test(id)) return null;
  try {
    const plan = (JSON.parse(readFileSync(stepPath(id), "utf8")) as { plan: EditPlan }).plan;
    // A step saved before the music was a track: read it the way edit.json is read.
    if (plan && typeof plan === "object" && "music" in plan) {
      const r = validatePlan(plan);
      return r.ok ? r.plan : plan;
    }
    return plan;
  } catch {
    return null;
  }
}

const toLine = (ix: Index): Line => ({
  head: ix.head,
  steps: ix.steps.map((s) => ({ ...s, plan: undefined })),
  dropped: ix.dropped.map((s) => ({ ...s, plan: undefined })),
});

/** Write the plans just recorded, the index, and remove the files of steps that fell off. */
function persist(line: Line, prev: Index) {
  mkdirSync(historyDir(), { recursive: true });
  const known = new Map<string, Summary>();
  for (const s of [...prev.steps, ...prev.dropped]) known.set(s.id, { duration: s.duration, pieces: s.pieces });
  for (const s of [...line.steps, ...line.dropped]) {
    if (!s.plan) continue;
    if (!SAFE_ID.test(s.id)) throw new Error(`id di passo non valido: ${s.id}`);
    writeAtomic(stepPath(s.id), JSON.stringify({ id: s.id, plan: s.plan }));
    known.set(s.id, summary(s.plan));
  }
  const meta = <T extends { plan?: unknown; id: string }>(s: T) => {
    const { plan: _p, ...rest } = s;
    return { ...rest, ...(known.get(s.id) ?? { duration: 0, pieces: 0 }) };
  };
  const ix: Index = {
    head: line.head,
    steps: line.steps.map(meta) as StepMeta[],
    dropped: line.dropped.map(meta) as DroppedMeta[],
  };
  writeAtomic(indexPath(), JSON.stringify(ix));
  const keep = new Set([...ix.steps, ...ix.dropped].map((s) => `${s.id}.json`));
  for (const f of readdirSync(historyDir())) {
    if (f.endsWith(".json") && f !== "index.json" && !keep.has(f)) rmSync(join(historyDir(), f), { force: true });
  }
}

/** The plan file as last seen, per project: a poll every second must not re-read the line. */
const seen = new Map<string, string>();
const fileKey = (): string => {
  try {
    const a = statSync(editPath());
    const b = existsSync(indexPath()) ? statSync(indexPath()).mtimeMs : 0;
    return `${a.size}:${a.mtimeMs}:${b}`;
  } catch {
    return "none";
  }
};

/**
 * Bring the journal level with `edit.json`: the first time, the plan as it is becomes
 * the first step; afterwards, a plan written straight to disk (not through PUT) becomes
 * an agent's step, so undo can take it back like any other.
 */
export function syncFromDisk(): void {
  const key = fileKey();
  const root = dirs().ROOT;
  if (seen.get(root) === key) return;
  const plan = loadPlan();
  if (plan) {
    const ix = readIndex();
    const head = ix.head ? readStepPlan(ix.head) : null;
    if (!head || planBody(head) !== planBody(plan)) {
      const first = ix.steps.length === 0;
      const step: HistoryStep<EditPlan> = {
        id: randomUUID(), author: "agent", plan,
        label: first ? "piano di partenza" : "piano cambiato sul disco da un agente",
        at: first ? Math.round(statSync(editPath()).mtimeMs) : Date.now(),
      };
      persist(recordStep(toLine(ix), step), ix);
    }
  }
  seen.set(root, fileKey());
}

/** A plan written by anyone but the editor (an agent, a script, curl): one step. */
export function recordAgentSave(plan: EditPlan, label?: string): string {
  const ix = readIndex();
  const id = randomUUID();
  persist(recordStep(toLine(ix), { id, label: label?.trim() || "piano cambiato da un agente", author: "agent", at: Date.now(), plan }), ix);
  seen.set(dirs().ROOT, fileKey());
  return id;
}

/**
 * The editor's save: the steps it made since the last one (in order, each after its
 * `base`), and the step the plan on screen is (`head`). The head step's plan is the one
 * just saved, normalised by the server.
 */
export function recordEditorSave(saved: EditPlan, head: string, steps: ClientStep[], client?: string): void {
  const ix = readIndex();
  let line = toLine(ix);
  for (const s of steps) {
    if (!SAFE_ID.test(s.id)) throw new Error(`id di passo non valido: ${s.id}`);
    const plan = s.id === head ? saved : s.plan;
    if (!plan) continue;
    const step: HistoryStep<EditPlan> = {
      id: s.id, label: s.label?.slice(0, 200) || "modifica", author: "person", client, at: s.at ?? Date.now(), plan,
    };
    line = recordStep<EditPlan | undefined>(line, step, { base: s.base });
  }
  if (line.steps.some((s) => s.id === head)) {
    line = moveHead(line, head);
    // The head may be an older step whose plan the save normalised: keep the saved one.
    const h = headStep(line)!;
    const stored = h.plan ?? readStepPlan(h.id);
    if (!stored || planBody(stored) !== planBody(saved)) line = recordStep(line, { ...h, plan: saved });
  } else {
    // A head the journal never heard of (a client older than this server): its own step.
    line = recordStep(line, { id: SAFE_ID.test(head) ? head : randomUUID(), label: "modifica", author: "person", client, at: Date.now(), plan: saved });
  }
  persist(line, ix);
  seen.set(dirs().ROOT, fileKey());
}

/** The line with every plan (the editor undoes without asking) and the dropped steps without. */
export function readHistory(): HistoryView {
  syncFromDisk();
  const ix = readIndex();
  const steps: HistoryEntry[] = [];
  for (const s of ix.steps) {
    const plan = readStepPlan(s.id);
    if (plan) steps.push({ ...s, plan });
  }
  const head = steps.some((s) => s.id === ix.head) ? ix.head : steps.at(-1)?.id ?? null;
  return { head, steps, dropped: ix.dropped };
}

export const headId = (): string | null => {
  syncFromDisk();
  return readIndex().head;
};

/** One step with its plan, on the line or dropped. */
export function readStep(id: string): (StepMeta | DroppedMeta) & { plan: EditPlan; dropped: boolean } | null {
  const ix = readIndex();
  const meta = ix.steps.find((s) => s.id === id) ?? ix.dropped.find((s) => s.id === id);
  const plan = meta ? readStepPlan(id) : null;
  if (!meta || !plan) return null;
  return { ...meta, plan, dropped: ix.dropped.some((s) => s.id === id) };
}

/**
 * Go back to a step from outside the editor (an agent, the MCP, a test). A step on the
 * line moves the mark there, like a click in the panel: nothing is added or lost. A
 * dropped one comes back as a new step at the mark.
 */
export function restoreStep(id: string, author: HistoryAuthor = "agent", client?: string): { plan: EditPlan; head: string } {
  syncFromDisk();
  const step = readStep(id);
  if (!step) throw new RestoreError(`nessun passo «${id}» nella cronologia`);
  const saved = savePlan(step.plan);
  const ix = readIndex();
  let line = toLine(ix);
  let head = id;
  if (step.dropped) {
    head = randomUUID();
    line = recordStep(line, { id: head, label: `ripristinato: ${step.label}`, author, client, at: Date.now(), plan: saved });
  } else {
    line = moveHead(line, id);
  }
  persist(line, ix);
  seen.set(dirs().ROOT, fileKey());
  return { plan: saved, head };
}

export class RestoreError extends Error {}

