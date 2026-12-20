import { itemFrames, sourceAtFrame, type EditItem } from "../../../../shared/editPlan";

/**
 * Which frame each thumbnail slot of a timeline piece shows. Pure, so it is tested alone.
 *
 * The frames come from one sprite per source (server/filmstrip.ts): tile i is source frame
 * i * step. A slot does not show the tile nearest to its own centre: it snaps to a lattice of
 * tiles spaced by a power of two no larger than the slot's own span. The lattice does not
 * depend on the zoom, only its spacing does, so a zoom in keeps every frame already on screen
 * (the coarse lattice is inside the finer one) and adds new ones between them, instead of
 * shifting every thumbnail by a few frames at each step.
 */

export type StripMeta = {
  step: number; count: number; cols: number; rows: number;
  fps: number; tileW: number; tileH: number; key: string;
};

/** One slot: the source second at its centre and the source seconds it covers. */
export type Slot = { t: number; span: number };

/** Slot width in px for a strip `h` px tall (a 9:16 frame). */
export const slotWidth = (h: number): number => Math.max(18, Math.round(h * 0.5625));

/** The slots of a piece `w` px wide at `pps` px per second, `tw` px each. */
export function stripSlots(item: EditItem, fps: number, pps: number, slipDt: number, w: number, tw: number): Slot[] {
  const n = Math.min(400, Math.max(1, Math.ceil(w / tw)));
  const end = itemFrames(item, fps) / fps;
  const at = (tl: number) => sourceAtFrame(item, Math.min(end, tl) * fps, fps) + slipDt;
  return Array.from({ length: n }, (_, i) => ({
    t: at(((i + 0.5) * tw) / pps),
    span: at(((i + 1) * tw) / pps) - at((i * tw) / pps),
  }));
}

/** The largest power of two not above `spanTiles` (1 at least). */
export function gridStride(spanTiles: number): number {
  if (!(spanTiles >= 2)) return 1;
  return 2 ** Math.floor(Math.log2(spanTiles));
}

/** The sprite tile each slot shows. */
export function stripTiles(slots: Slot[], m: Pick<StripMeta, "fps" | "step" | "count">): number[] {
  const perSecond = m.fps / m.step;
  return slots.map(({ t, span }) => {
    const stride = gridStride(Math.abs(span) * perSecond);
    const tile = Math.round((t * perSecond) / stride) * stride;
    return Math.max(0, Math.min(m.count - 1, tile));
  });
}

/** CSS background of `tile` cropped to a `w`x`h` slot (cover, centred). */
export function tileStyle(tile: number, m: StripMeta, w: number, h: number): {
  backgroundSize: string; backgroundPosition: string;
} {
  const s = Math.max(h / m.tileH, w / m.tileW);
  const col = tile % m.cols;
  const row = Math.floor(tile / m.cols);
  const x = -col * m.tileW * s + (w - m.tileW * s) / 2;
  const y = -row * m.tileH * s + (h - m.tileH * s) / 2;
  return {
    backgroundSize: `${m.cols * m.tileW * s}px ${m.rows * m.tileH * s}px`,
    backgroundPosition: `${x}px ${y}px`,
  };
}
