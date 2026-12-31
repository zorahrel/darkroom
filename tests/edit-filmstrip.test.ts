import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gridStride, slotWidth, stripSlots, stripTiles, tileStyle, type StripMeta } from "../client/src/pages/edit/filmstripGrid.ts";
import { MAX_PPS } from "../client/src/pages/edit/logic.ts";
import { KEY_STEP } from "../client/src/pages/edit/timelineZoom.ts";
import type { EditItem } from "../shared/editPlan.ts";
import { filmstrip, filmstripImage, filmstripLayout } from "../server/filmstrip.ts";

const FPS = 24;
// The dragon's sprite: 409 frames, one per tile.
const meta: StripMeta = { step: 1, count: 409, cols: 64, rows: 7, fps: 24, tileW: 64, tileH: 112, key: "0123456789abcdef" };
const item: EditItem = { id: "volo", source: "media/drago.mp4", in: 2, out: 14, start: 0, speed: 1, effects: {} };
const tw = slotWidth(60);
const slotsAt = (pps: number, it: EditItem = item, slip = 0) =>
  stripSlots(it, FPS, pps, slip, ((it.out - it.in) / it.speed) * pps, tw);
const tilesAt = (pps: number) => stripTiles(slotsAt(pps), meta);

/** The zoom chain the "+" key walks, from the whole plan to the closest view. */
const chain = (() => {
  const out = [6];
  // The "+" key: fixed KEY_STEP steps (timelineZoom.ts), clamped at the closest view.
  while (out.length < 12) out.push(Math.min(MAX_PPS, out.at(-1)! * KEY_STEP));
  return out;
})();

describe("filmstrip: which frame each slot shows", () => {
  test("gridStride is the largest power of two not above the span", () => {
    expect([0, 0.5, 1, 1.9, 2, 3, 4, 7.9, 8, 100].map(gridStride)).toEqual([1, 1, 1, 1, 2, 2, 4, 4, 8, 64]);
  });

  test("every tile sits on a power-of-two lattice no coarser than its slot, inside its slot", () => {
    for (const pps of chain) {
      const slots = slotsAt(pps);
      stripTiles(slots, meta).forEach((tile, i) => {
        const stride = gridStride(slots[i]!.span * FPS);
        if (tile !== meta.count - 1) expect(tile % stride).toBe(0);
        expect(Math.abs(tile - slots[i]!.t * FPS)).toBeLessThanOrEqual(stride / 2 + 1e-9);
      });
    }
  });

  test("zooming never moves the lattice: a coarser zoom's frames lie on every finer zoom's grid", () => {
    // The lattice is fixed by the sprite, not by the zoom: only its spacing changes, so
    // coming back to a zoom shows the same frames and a zoom in only adds frames between them.
    for (let z = 1; z < chain.length; z++) {
      const fineStride = Math.min(...slotsAt(chain[z]!).slice(0, -1).map((s) => gridStride(s.span * FPS)));
      // The last slot is cut by the piece's end: narrower, so finer than the rest.
      for (const t of tilesAt(chain[z - 1]!).slice(0, -1)) expect(t % fineStride).toBe(0);
    }
    expect(tilesAt(chain[4]!)).toEqual(tilesAt(chain[4]!));
  });

  test("a slipped range or the clip's tail never asks for a tile outside the sprite", () => {
    const tiles = [
      ...stripTiles(slotsAt(40, item, -5), meta),
      ...stripTiles(slotsAt(40, { ...item, in: 16, out: 17.04 }, 3), meta),
    ];
    for (const t of tiles) {
      expect(t).toBeGreaterThanOrEqual(0);
      expect(t).toBeLessThan(meta.count);
    }
  });

  test("tileStyle crops the right tile, cover and centred", () => {
    const s = tileStyle(65, meta, 34, 58); // column 1, row 1
    const k = Math.max(58 / 112, 34 / 64); // cover: here the width decides
    expect(s.backgroundSize).toBe(`${64 * 64 * k}px ${7 * 112 * k}px`);
    const [x, y] = s.backgroundPosition.split(" ").map((v) => Number.parseFloat(v));
    expect(x).toBeCloseTo(-64 * k + (34 - 64 * k) / 2, 6);
    expect(y).toBeCloseTo(-112 * k + (58 - 112 * k) / 2, 6);
  });
});

describe("filmstrip: server sprite", () => {
  test("layout: every frame on a short clip, a step on a long one, width capped", () => {
    expect(filmstripLayout(409, 1072, 1888)).toEqual({ step: 1, count: 409, cols: 64, rows: 7 });
    const long = filmstripLayout(30 * 60 * 10, 1920, 1080); // 10 minutes, landscape
    expect(long.step).toBeGreaterThan(1);
    expect(long.count * 199 * 112).toBeLessThanOrEqual(16_000_000);
    expect(long.cols * 199).toBeLessThanOrEqual(4096);
  });

  const dir = mkdtempSync(join(tmpdir(), "filmstrip-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("one ffmpeg pass makes the sprite, the second call reads the cache", async () => {
    const clip = join(dir, "clip.mp4");
    // 2 s at 24 fps, a keyframe only at the start (like the model clips), and a longer audio
    // track: the frame count must come from the video stream, not from the container.
    const gen = Bun.spawnSync(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x568:rate=24:duration=2",
      "-f", "lavfi", "-i", "sine=duration=2.6", "-c:v", "libx264", "-g", "1000", "-pix_fmt", "yuv420p", "-c:a", "aac", "-y", clip]);
    expect(gen.exitCode).toBe(0);
    const cache = join(dir, "cache");
    const a = await filmstrip(clip, cache);
    expect(a).toMatchObject({ step: 1, count: 48, fps: 24, tileH: 112, tileW: 64 });
    const img = filmstripImage(cache, a.key);
    expect(statSync(img).size).toBeGreaterThan(1000);
    // The last tile is a real frame, not the black padding of the tile filter.
    const last = a.count - 1;
    const crop = Bun.spawnSync(["ffmpeg", "-v", "info", "-i", img, "-vf",
      `crop=${a.tileW}:${a.tileH}:${(last % a.cols) * a.tileW}:${Math.floor(last / a.cols) * a.tileH},signalstats,metadata=print:key=lavfi.signalstats.YAVG`,
      "-f", "null", "-"]);
    const yavg = Number(/YAVG=([\d.]+)/.exec(crop.stdout.toString() + crop.stderr.toString())?.[1] ?? 0);
    expect(yavg).toBeGreaterThan(30);
    const t0 = performance.now();
    const b = await filmstrip(clip, cache);
    expect(performance.now() - t0).toBeLessThan(50);
    expect(b).toEqual(a);
  });
});
