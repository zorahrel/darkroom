/**
 * Numbers of the montage preview on the drago plan, in headless Chrome: scrub latency
 * (cold and on an opened clip), playback fps at 1x / 2x / 0.5x, picture-sound offset, and
 * the <video> fallback. A measurement, not a gate: timings depend on the machine's load.
 *
 *   bun run tests/fixtures/edit-preview/measure.ts
 */
import { latestMontage, openHarness, planSourceInfos } from "./serve";

const m = latestMontage();
if (!m) throw new Error("niente render «Montaggio» del drago");
const sources = planSourceInfos(m.plan);
const fps = m.plan.fps;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

for (const fallback of [false, true]) {
  const h = await openHarness({ renderFile: m.file, unthrottled: true });
  try {
    const mode = await h.page.evaluate(([p, s, fb]) => (window as any).harness.init(p, s, { fallback: fb }), [m.plan, sources, fallback] as const);
    const seek = (t: number) => h.page.evaluate((t) => (window as any).harness.seekMs(t), t);
    // Cold: the first frame of a clip deep inside a 7 s GOP, nothing decoded yet.
    const cold = await seek(320.5 / fps);
    // Let the background prefetch fill the cache, as it does while the person looks.
    await new Promise((r) => setTimeout(r, 4000));
    const warm: number[] = [];
    for (let i = 0; i < 40; i++) warm.push(await seek(((i * 37) % 389 + 0.5) / fps));
    // A drag: 30 consecutive frames forward.
    const drag: number[] = [];
    for (let f = 100; f < 130; f++) drag.push(await seek((f + 0.5) / fps));
    console.log(`[${mode}] scrub: freddo ${cold.toFixed(1)} ms, casuale mediana ${median(warm).toFixed(1)} ms (max ${Math.max(...warm).toFixed(1)}), trascinamento mediana ${median(drag).toFixed(1)} ms`);
    if (fallback) continue;
    const cost: number[] = await h.page.evaluate(() => (window as any).harness.drawCost(260, 40));
    console.log(`[${mode}] disegno di un fotogramma in cache con raster forzato: mediana ${median(cost).toFixed(1)} ms, max ${Math.max(...cost).toFixed(1)} ms`);
    for (const rate of [1, 2, 0.5]) {
      const r = await h.page.evaluate(([rate]) => (window as any).harness.playFor(0.5, 3, rate), [rate] as const);
      console.log(`[${mode}] play ${rate}×: ${r.fps.toFixed(1)} fps disegnati (attesi ${(fps * rate).toFixed(0)}), saltati ${r.skipped}, rAF ${(r.ticks / r.playSeconds).toFixed(0)} Hz, scarto immagine-suono medio ${(r.avMean * 1000).toFixed(1)} ms, peggiore ${(r.avWorst * 1000).toFixed(1)} ms su ${r.avFrames} fotogrammi a clock audio`);
    }
  } finally {
    await h.close();
  }
}
