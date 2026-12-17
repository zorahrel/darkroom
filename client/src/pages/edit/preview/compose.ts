/**
 * Draw one output frame of the plan on a canvas, from a `FrameState`: cover scale, zoom,
 * centre crop, white flash, black fade and dissolve, in the order the render applies them
 * (each piece gets its own effects, then the dissolve mixes the two finished pictures).
 */
import { coverSize, cropOrigin, zoomedSize, type EditPlan, type FrameLayer, type FrameState } from "../../../../../shared/editPlan";
import type { Drawable } from "./frames";

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Returns the decoded picture for a layer, synchronously (it was fetched beforehand). */
export type LayerImage = (layer: FrameLayer) => Drawable | null;

function drawLayer(ctx: Ctx, plan: EditPlan, layer: FrameLayer | null, image: LayerImage) {
  const { width: W, height: H } = plan;
  ctx.globalAlpha = 1;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);
  if (!layer) return;
  const img = image(layer);
  if (img) {
    const base = coverSize(img.width, img.height, W, H);
    const zw = zoomedSize(base.w, layer.zoom);
    const zh = zoomedSize(base.h, layer.zoom);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img.image, -cropOrigin(zw, W), -cropOrigin(zh, H), zw, zh);
  }
  if (layer.flash > 0) {
    ctx.globalAlpha = layer.flash;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, W, H);
  }
  if (layer.black > 0) {
    ctx.globalAlpha = layer.black;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
  }
  ctx.globalAlpha = 1;
}

let scratch: OffscreenCanvas | HTMLCanvasElement | null = null;

function scratchCanvas(W: number, H: number): OffscreenCanvas | HTMLCanvasElement {
  if (!scratch || scratch.width !== W || scratch.height !== H) {
    scratch = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(W, H) : Object.assign(document.createElement("canvas"), { width: W, height: H });
  }
  return scratch;
}

export function composeFrame(ctx: CanvasRenderingContext2D, plan: EditPlan, state: FrameState, image: LayerImage) {
  drawLayer(ctx, plan, state.base, image);
  if (!state.over || state.over.alpha <= 0) return;
  // The incoming piece is finished on its own (flash, fades) before the mix, as xfade sees it.
  const sc = scratchCanvas(plan.width, plan.height);
  const sctx = sc.getContext("2d") as Ctx;
  drawLayer(sctx, plan, state.over.layer, image);
  ctx.globalAlpha = state.over.alpha;
  ctx.drawImage(sc, 0, 0);
  ctx.globalAlpha = 1;
}
