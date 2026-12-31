/**
 * Shared pieces of the "drago" editor e2e: API access, plan backup/restore, cleanup of the
 * renders a spec started, canvas luminance, the frame counter, playhead scrub, ffprobe/RMS.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "playwright/test";

export const API = process.env.E2E_API ?? "http://localhost:3535";
export const BASE = process.env.E2E_BASE_URL ?? "http://127.0.0.1:4517";
export const EDIT_JSON = join(homedir(), "Darkroom/projects/drago/edit.json");
export const MEDIA = join(homedir(), ".topics/media/drago-editor");
export const DROP = 10.416667; // the drop marker and the head of "attacco"
export const END = 16.25; // the plan's length, a hard stop on the beat

export type RenderJob = { id: number; status: string; frames: number; framesDone: number; clipId: number | null; file: string | null; error: string | null };

export const api = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`${API}${path}${sep}project=drago`, init);
  expect(res.ok, `${path}: ${res.status}`).toBe(true);
  return (await res.json()) as T;
};
export const renderJobs = async () => (await api<{ jobs: RenderJob[] }>("/api/edit/render")).jobs;
type Item = { id: string; in: number; out: number; start: number; speed: number };
/** The video piece on screen at second `t` (the test reads the live plan, it does not assume its pieces). */
export async function pieceAt(t: number): Promise<string> {
  const plan = (await api<{ plan: { tracks: { kind: string; items: Item[] }[] } }>("/api/edit")).plan;
  const it = plan.tracks.find((tr) => tr.kind === "video")!.items
    .find((i) => i.start <= t && t < i.start + (i.out - i.in) / i.speed);
  expect(it, `nessun pezzo a ${t} s`).toBeTruthy();
  return it!.id;
}
export const clipIds = async () => (await api<{ clips: { id: number }[] }>("/api/photos/drago-partenza/clips")).clips.map((c) => c.id);

/** Render jobs started by this spec: removed from the clip list, their archived file deleted. */
export const ours = new Set<number>();
export async function cleanupRenders() {
  const deadline = Date.now() + 10 * 60_000;
  for (;;) {
    const jobs = (await renderJobs()).filter((j) => ours.has(j.id));
    if (jobs.every((j) => j.status === "done" || j.status === "error") || Date.now() > deadline) {
      for (const j of jobs) {
        if (j.clipId === null) continue;
        await fetch(`${API}/api/clips/${j.clipId}?project=drago`, { method: "DELETE" });
        // Archived by importClip as clip_montaggio_*: the job is ours, so is the file.
        if (j.file && /\/clip_montaggio_[^/]*\.mp4$/.test(j.file)) rmSync(j.file, { force: true });
      }
      ours.clear();
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export function backupPlan(): string {
  const dir = mkdtempSync(join(tmpdir(), "drago-edit-"));
  copyFileSync(EDIT_JSON, join(dir, "edit.json"));
  return dir;
}
/**
 * Put edit.json back byte for byte. Every save bumps `revision`, so a test that edits and
 * undoes leaves the same plan under a higher number: that is what gets reset. A plan that
 * differs in anything else was written by someone else while the test ran (the project is
 * live): it is never clobbered. A test that edited fails on it (its saves may have raced
 * theirs); one that only read reports it and moves on.
 */
export function restorePlan(dir: string, edited: boolean) {
  const backup = join(dir, "edit.json");
  if (spawnSync("cmp", ["-s", backup, EDIT_JSON]).status === 0) return;
  const strip = (f: string) => JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), revision: 0 });
  if (strip(backup) !== strip(EDIT_JSON)) {
    const msg = `edit.json cambiato da qualcun altro durante il test: non lo ripristino (backup in ${backup})`;
    if (edited) throw new Error(msg);
    console.log(msg);
    return;
  }
  copyFileSync(backup, EDIT_JSON);
  expect(spawnSync("cmp", [backup, EDIT_JSON]).status).toBe(0);
}

/** Revision of edit.json on disk right now. */
export const diskRevision = (): number => JSON.parse(readFileSync(EDIT_JSON, "utf8")).revision ?? 0;

/** hh:mm:ss:ff → frame index. */
export const tcFrames = (tc: string, fps: number) => {
  const [h, m, s, f] = tc.trim().split(":").map(Number);
  return ((h! * 60 + m!) * 60 + s!) * fps + f!;
};
export const playheadFrame = async (page: Page, fps: number) => tcFrames((await page.getByTestId("program-time").textContent()) ?? "", fps);

/** Mean luminance (0-255) and share of non-black pixels of the program canvas. */
export const canvasLuma = (page: Page) => page.evaluate(() => {
  const c = document.querySelector<HTMLCanvasElement>('[data-testid="edit-preview-canvas"]')!;
  const w = 54, h = 96;
  const s = Object.assign(document.createElement("canvas"), { width: w, height: h });
  const x = s.getContext("2d")!;
  x.drawImage(c, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h).data;
  let sum = 0, lit = 0;
  for (let i = 0; i < d.length; i += 4) {
    const y = 0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!;
    sum += y;
    if (y > 16) lit++;
  }
  return { mean: sum / (w * h), lit: lit / (w * h) };
});

/** Count the frames the preview composes: every frame starts with an opaque black fill of the whole canvas. */
export const COUNT_FRAMES = () => {
  const w = window as unknown as { __frames: number[] };
  w.__frames = [];
  const fill = CanvasRenderingContext2D.prototype.fillRect;
  CanvasRenderingContext2D.prototype.fillRect = function (x, y, cw, ch) {
    const c = this.canvas;
    if (c.dataset?.testid === "edit-preview-canvas" && x === 0 && y === 0 && cw === c.width && ch === c.height
        && this.globalAlpha === 1 && this.fillStyle === "#000000") w.__frames.push(performance.now());
    return fill.call(this, x, y, cw, ch);
  };
};

export async function openEditor(page: Page) {
  await page.goto("/p/drago/video");
  await expect(page.getByTestId("edit-editor")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-testid^="piece-"]').first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });
  // The first composed frame: the canvas is no longer the black it starts as.
  await expect.poll(async () => (await canvasLuma(page)).lit, { timeout: 30_000 }).toBeGreaterThan(0.2);
}

/** Filmstrips on every piece: every tile is a grabbed frame, none is still the dark placeholder. */
export async function filmstripsLoaded(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const pieces = [...document.querySelectorAll('[data-testid^="piece-"]')];
    // Filmstrip.tsx: a slot is "ready" once the source's sprite is decoded, "wait" before.
    const ready = pieces.reduce((n, p) => n + p.querySelectorAll('[data-thumb="ready"]').length, 0);
    const waiting = pieces.reduce((n, p) => n + p.querySelectorAll('[data-thumb="wait"]').length, 0);
    return ready > 0 && waiting === 0;
  }), { timeout: 90_000 }).toBe(true);
}

/** Drag the playhead handle to time `t` (a visible scrub), then land on its exact frame with the arrows. */
export async function scrubTo(page: Page, t: number, fps: number) {
  const handle = page.locator(".timeline-editor-cursor-area");
  const hb = (await handle.boundingBox())!;
  const marker = (await page.getByTestId("marker-drop").first().boundingBox())!;
  const x0 = hb.x + hb.width / 2, y = hb.y + 12;
  const x1 = marker.x + marker.width / 2;
  await page.mouse.move(x0, y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) {
    await page.mouse.move(x0 + ((x1 - x0) * i) / 12, y);
    await page.waitForTimeout(40);
  }
  await page.mouse.up();
  const want = Math.round(t * fps);
  const now = await playheadFrame(page, fps);
  for (let i = 0; i < Math.abs(want - now); i++) await page.keyboard.press(now > want ? "ArrowLeft" : "ArrowRight");
  expect(await playheadFrame(page, fps)).toBe(want);
}

export function ffprobeDuration(file: string): number {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return Number(r.stdout.trim());
}
/** RMS (dBFS) of the mono mix between `a` and `b` seconds. */
export function rmsDb(file: string, a: number, b: number): number {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"], { maxBuffer: 64 << 20 });
  expect(r.status, String(r.stderr)).toBe(0);
  const buf = r.stdout as Buffer;
  const pcm = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const i0 = Math.round(a * 48000), i1 = Math.min(pcm.length, Math.round(b * 48000));
  let s = 0;
  for (let i = i0; i < i1; i++) s += pcm[i]! * pcm[i]!;
  return 10 * Math.log10(s / Math.max(1, i1 - i0) + 1e-20);
}

