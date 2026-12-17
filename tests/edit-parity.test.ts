/**
 * Acceptance 3 and 4 of the montage editor: the browser preview draws the same picture as
 * the ffmpeg render. Eight instants of the drago montage (on the cuts, mid pieces at 1x,
 * exact frames of the 0.5x pieces) are taken from the preview canvas (the real engine, in
 * headless Chrome) and from the newest archived render, decoded in the same browser.
 *
 * Slow motion: the render interpolates, the preview repeats frames, so a 0.5x piece is only
 * compared on output frames that land exactly on a source frame (even frames here).
 *
 * Needs the drago project on this Mac (sources, photos.db, a "Montaggio" clip). Without it
 * the test is skipped, loudly. PARITY_OUT=<dir> keeps the frames and heat maps.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { videoSegments, type EditPlan } from "../shared/editPlan";
import { latestMontage, openHarness, planSourceInfos, type Harness, type Montage } from "./fixtures/edit-preview/serve";

/** A pixel differs when one channel moves more than this (x264 at crf 16 + lanczos vs bilinear). */
const PIXEL_THRESHOLD = 32;
const MAX_RATIO = 0.03;

const montage: Montage | null = latestMontage();
if (!montage) console.warn("[edit-parity] SALTATO: niente progetto drago o nessun render «Montaggio» su questa macchina");

type Instant = { frame: number; why: string };

/** The eight instants, derived from the plan so a re-cut drago keeps the same kinds. */
function instants(plan: EditPlan): Instant[] {
  const items = videoSegments(plan).filter((s) => s.kind === "item") as Extract<ReturnType<typeof videoSegments>[number], { kind: "item" }>[];
  const slow = items.filter((s) => s.item.speed < 1);
  const real = items.filter((s) => s.item.speed === 1);
  const out: Instant[] = [];
  // Exact source frames of a 0.5x piece: k * speed whole.
  const exact = (s: (typeof items)[number], k: number) => {
    const step = Math.round(1 / s.item.speed);
    return s.start + Math.max(0, Math.round(k / step) * step);
  };
  for (const s of slow.slice(1)) out.push({ frame: s.start, why: `taglio su «${s.item.id}» (0,5×, primo fotogramma)` });
  for (const s of slow) out.push({ frame: exact(s, s.frames / 2), why: `metà di «${s.item.id}» (0,5×, fotogramma esatto)` });
  for (const s of real) {
    out.push({ frame: s.start + 2, why: `taglio su «${s.item.id}» (+2 fotogrammi: flash e colpo di zoom in corsa)` });
    out.push({ frame: s.start + Math.floor(s.frames / 2), why: `metà di «${s.item.id}» (1×)` });
    out.push({ frame: s.start + s.frames - 1, why: `ultimo fotogramma di «${s.item.id}» (1×)` });
  }
  return out.slice(0, 8);
}

describe.skipIf(!montage)("anteprima = render (drago)", () => {
  let h: Harness;
  const plan = montage?.plan as EditPlan;
  const keep = process.env.PARITY_OUT;

  beforeAll(async () => {
    h = await openHarness({ renderFile: montage!.file });
    const mode = await h.page.evaluate(([p, s]) => (window as any).harness.init(p, s), [plan, planSourceInfos(plan)] as const);
    expect(mode).toBe("webcodecs");
    if (keep) mkdirSync(keep, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await h?.close();
  }, 30_000); // closing Chrome on a loaded Mac takes longer than the 5 s default

  test("8 istanti fra tagli, pezzi a 1× e pezzi a 0,5×", async () => {
    const list = instants(plan);
    expect(list.length).toBe(8);
    const rows: string[] = [];
    let worst = 0;
    for (const { frame, why } of list) {
      const t = (frame + 0.5) / plan.fps;
      const r = await h.page.evaluate(async ([t, f, thr]) => {
        const H = (window as any).harness;
        const prev = await H.previewAt(t);
        const ren = await H.renderAt(f);
        const d = await H.diff(prev.png, ren, thr);
        return { ...d, prev: prev.png, ren };
      }, [t, frame, PIXEL_THRESHOLD] as const);
      worst = Math.max(worst, r.ratio);
      rows.push(`f${String(frame).padStart(3)} ${(r.ratio * 100).toFixed(2).padStart(6)}% diversi, scarto medio ${r.meanAbs.toFixed(2)}  ${why}`);
      if (keep) {
        for (const [name, url] of [["preview", r.prev], ["render", r.ren], ["heat", r.heat]] as const) {
          writeFileSync(join(keep, `f${frame}-${name}.png`), Buffer.from(url.split(",")[1]!, "base64"));
        }
      }
      if (r.ratio >= MAX_RATIO) rows.push(`   ^ FUORI SOGLIA (${MAX_RATIO * 100}%)`);
    }
    console.log(`[edit-parity] render clip ${montage!.clipId} (revisione ${montage!.revision}), soglia pixel ${PIXEL_THRESHOLD}\n${rows.join("\n")}`);
    expect(worst).toBeLessThan(MAX_RATIO);
  }, 120_000);
});

// Without WebCodecs the preview seeks hidden <video> elements: slower, same frames.
describe.skipIf(!montage)("anteprima senza WebCodecs (<video>) = render (drago)", () => {
  test("3 istanti: 0,5× esatto, taglio con flash, 1×", async () => {
    const plan = montage!.plan;
    const h = await openHarness({ renderFile: montage!.file });
    try {
      const mode = await h.page.evaluate(([p, s]) => (window as any).harness.init(p, s, { fallback: true }), [plan, planSourceInfos(plan)] as const);
      expect(mode).toBe("video");
      const picks = instants(plan).filter((_, i) => i === 3 || i === 5 || i === 6);
      for (const { frame, why } of picks) {
        const ratio = await h.page.evaluate(async ([t, f, thr]) => {
          const H = (window as any).harness;
          return (await H.diff((await H.previewAt(t)).png, await H.renderAt(f), thr)).ratio;
        }, [(frame + 0.5) / plan.fps, frame, PIXEL_THRESHOLD] as const);
        console.log(`[edit-parity <video>] f${frame} ${(ratio * 100).toFixed(2)}% diversi  ${why}`);
        expect(ratio).toBeLessThan(MAX_RATIO);
      }
    } finally {
      await h.close();
    }
  }, 120_000);
});
