/**
 * Acceptance 3 and 4 of the montage editor: the browser preview draws the same picture as
 * the ffmpeg render. Eight instants of the drago montage (on the cuts, mid pieces, last
 * frames) are taken from the preview canvas (the real engine, in headless Chrome) and from
 * the newest archived render, decoded in the same browser.
 *
 * Retimed pieces: the render interpolates between source frames, the preview shows the
 * nearest one, so the middle of a piece is compared on the frame that lands closest to a
 * source frame (there the render copies it).
 *
 * Needs the drago project on this Mac (sources, photos.db, a "Montaggio" clip; DRAGO_ROOT
 * for a copy elsewhere). Without it the test is skipped, loudly. PARITY_RENDER=<file> is a
 * render of the same plan to compare instead of the archived one (the archived file may
 * come from an older render graph). PARITY_OUT=<dir> keeps the frames and heat maps.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRenderArgs } from "../server/edit";
import { itemFrames, itemStartFrame, parsePlan, sourceAtFrame, sourceKey, videoSegments, type EditPlan, type SourceInfo } from "../shared/editPlan";
import { latestMontage, openHarness, planSourceInfos, probe, resolveRef, type Harness, type Montage } from "./fixtures/edit-preview/serve";

/** A pixel differs when one channel moves more than this (x264 at crf 16 + lanczos vs bilinear). */
const PIXEL_THRESHOLD = 32;
const MAX_RATIO = 0.03;

const montage: Montage | null = latestMontage();
if (!montage) console.warn("[edit-parity] SALTATO: niente progetto drago o nessun render «Montaggio» su questa macchina");
const renderFile = process.env.PARITY_RENDER ?? montage?.file;

type Instant = { frame: number; why: string };

/** How far source frame position x is from a whole frame (0 = the render copies it). */
const phase = (x: number) => Math.abs(x - Math.round(x));

/**
 * Eight instants derived from the plan, whatever its cut: for each piece its head (two
 * frames in when it opens on a flash or a zoom hit, both still running), the frame of its
 * middle half closest to a source frame, and its last frame.
 */
function instants(plan: EditPlan, sources: Record<string, SourceInfo>): Instant[] {
  const fps = plan.fps;
  const out: Instant[] = [];
  for (const s of videoSegments(plan)) {
    if (s.kind !== "item") continue;
    const it = s.item;
    const r = sources[sourceKey(it.source)]?.fps || fps;
    const label = it.speedCurve ? "curva" : `${String(Math.round(it.speed * 100) / 100).replace(".", ",")}×`;
    const at = (k: number) => phase(sourceAtFrame(it, k, fps) * r);
    if (s.start > 0) {
      const hit = it.effects.flashIn || it.effects.punchIn ? 2 : 0;
      out.push({ frame: s.start + hit, why: `taglio su «${it.id}» (${label}${hit ? ", +2: flash e colpo di zoom in corsa" : ""})` });
    }
    let best = Math.floor(s.frames / 2);
    for (let k = Math.floor(s.frames / 4); k < Math.ceil((3 * s.frames) / 4); k++) if (at(k) < at(best) - 1e-9) best = k;
    out.push({ frame: s.start + best, why: `metà di «${it.id}» (${label}, a ${at(best).toFixed(3)} da un fotogramma sorgente)` });
    out.push({ frame: s.start + s.frames - 1, why: `ultimo fotogramma di «${it.id}» (${label})` });
  }
  return out.slice(0, 8);
}

describe.skipIf(!montage)("anteprima = render (drago)", () => {
  let h: Harness;
  const plan = montage?.plan as EditPlan;
  const keep = process.env.PARITY_OUT;
  let sources: Record<string, SourceInfo> = {};

  beforeAll(async () => {
    h = await openHarness({ renderFile });
    sources = planSourceInfos(plan);
    const mode = await h.page.evaluate(([p, s]) => (window as any).harness.init(p, s), [plan, sources] as const);
    expect(mode).toBe("webcodecs");
    if (keep) mkdirSync(keep, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await h?.close();
  }, 30_000); // closing Chrome on a loaded Mac takes longer than the 5 s default

  test("8 istanti fra tagli, metà dei pezzi e ultimi fotogrammi", async () => {
    const list = instants(plan, sources);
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
    console.log(`[edit-parity] render ${process.env.PARITY_RENDER ? renderFile : `clip ${montage!.clipId}`} (piano revisione ${montage!.revision}), soglia pixel ${PIXEL_THRESHOLD}\n${rows.join("\n")}`);
    expect(worst).toBeLessThan(MAX_RATIO);
  }, 120_000);
});

// Without WebCodecs the preview seeks hidden <video> elements: slower, same frames.
describe.skipIf(!montage)("anteprima senza WebCodecs (<video>) = render (drago)", () => {
  test("3 istanti: metà di un pezzo rallentato, taglio con flash, ultimo fotogramma", async () => {
    const plan = montage!.plan;
    const sources = planSourceInfos(plan);
    const h = await openHarness({ renderFile });
    try {
      const mode = await h.page.evaluate(([p, s]) => (window as any).harness.init(p, s, { fallback: true }), [plan, sources] as const);
      expect(mode).toBe("video");
      const list = instants(plan, sources);
      const picks = [list.find((x) => x.why.startsWith("metà")), list.find((x) => x.why.includes("flash")), list[list.length - 1]].filter((x): x is Instant => !!x);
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

// ---- A piece with a speed curve ---------------------------------------------------------
// The archived drago render has no curve, so this block renders its own plan (a file of its
// own, never the project's edit.json) with the current `buildRenderArgs`, then compares.
// The render interpolates between source frames; the preview shows the nearest one. They
// can only agree where the piece's instant falls on a source frame: there minterpolate
// copies it (it copies within 1/1024 of the interval). So the instants compared are the
// frames whose sourceAtFrame * srcFps lands within 0.02 of a whole frame.
const CURVE_PLAN = parsePlan(JSON.parse(readFileSync(join(import.meta.dir, "fixtures/edit-preview/curve-plan.json"), "utf8")));
const curveSource = (() => {
  try {
    const p = resolveRef(7);
    return p && existsSync(p) ? p : null;
  } catch {
    return null; // no photos.db under DRAGO_ROOT
  }
})();
if (!curveSource) console.warn("[edit-parity curva] SALTATO: la clip 7 del drago (la ripresa) non c'e' su questa macchina (DRAGO_ROOT)");

function curveInstants(plan: EditPlan, srcFps: number): Instant[] {
  const out: Instant[] = [];
  for (const it of plan.tracks[0]!.items) {
    const n = itemFrames(it, plan.fps);
    const s = itemStartFrame(it, plan.fps);
    for (let k = 0; k < n; k++) {
      const x = sourceAtFrame(it, k, plan.fps) * srcFps;
      if (Math.abs(x - Math.round(x)) < 0.02 && (it.speedCurve || k > 0)) {
        out.push({ frame: s + k, why: `«${it.id}» ${it.speedCurve ? "curva" : `${it.speed}×`}, k=${k}, sorgente ${x.toFixed(3)}` });
      }
    }
  }
  return out;
}

describe.skipIf(!curveSource)("anteprima = render, pezzo con curva di velocita'", () => {
  const tmp = mkdtempSync(join(tmpdir(), "edit-parity-curve-"));
  const out = process.env.PARITY_CURVE_RENDER ?? join(tmp, "curve.mp4");
  let h: Harness;
  let srcFps = 24;

  beforeAll(async () => {
    const info = probe(curveSource!);
    srcFps = info.fps ?? 24;
    const { args } = buildRenderArgs(CURVE_PLAN, () => ({ path: info.path, width: info.width, height: info.height, duration: info.duration, fps: info.fps }), out);
    const t0 = performance.now();
    const r = Bun.spawnSync(args);
    if (r.exitCode !== 0) throw new Error(`ffmpeg: ${r.stderr.toString().slice(-2000)}`);
    console.log(`[edit-parity curva] render ${((performance.now() - t0) / 1000).toFixed(1)} s -> ${out}`);
    h = await openHarness({ renderFile: out });
    const mode = await h.page.evaluate(([p, s]) => (window as any).harness.init(p, s), [CURVE_PLAN, planSourceInfos(CURVE_PLAN)] as const);
    expect(mode).toBe("webcodecs");
  }, 600_000);

  afterAll(async () => {
    await h?.close();
    if (!process.env.PARITY_CURVE_RENDER) rmSync(tmp, { recursive: true, force: true });
  }, 30_000);

  test("istanti che cadono su un fotogramma sorgente, dentro la curva e nel pezzo costante prima", async () => {
    const list = curveInstants(CURVE_PLAN, srcFps);
    // The slow middle of the curve has some: the test is not only the fast ends.
    expect(list.filter((x) => x.why.includes("curva")).length).toBeGreaterThanOrEqual(4);
    const rows: string[] = [];
    let worst = 0;
    for (const { frame, why } of list) {
      const r = await h.page.evaluate(async ([t, f, thr]) => {
        const H = (window as any).harness;
        return H.diff((await H.previewAt(t)).png, await H.renderAt(f), thr);
      }, [(frame + 0.5) / CURVE_PLAN.fps, frame, PIXEL_THRESHOLD] as const);
      worst = Math.max(worst, r.ratio);
      rows.push(`f${String(frame).padStart(3)} ${(r.ratio * 100).toFixed(2).padStart(6)}% diversi, scarto medio ${r.meanAbs.toFixed(2)}  ${why}${r.ratio >= MAX_RATIO ? "  <- FUORI SOGLIA" : ""}`);
    }
    console.log(`[edit-parity curva] soglia pixel ${PIXEL_THRESHOLD}, massimo ${MAX_RATIO * 100}%\n${rows.join("\n")}`);
    expect(worst).toBeLessThan(MAX_RATIO);
  }, 180_000);
});
