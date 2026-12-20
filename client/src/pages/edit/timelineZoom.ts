import { START_LEFT, maxScrollLeft, timelineContentWidth } from "./logic";

/**
 * Zoom of the timeline, as Final Cut / Premiere / CapCut do it: continuous, proportional to
 * how far the fingers (or the wheel) actually moved, and anchored to the pointer, so the
 * frame under the mouse stays under the mouse. The scale is one number, pixels per second;
 * the ruler's discrete steps are derived from it (rulerStep), never the other way round.
 *
 * Two inputs, two gains, because they do not move alike:
 * - trackpad pinch (Chrome and Safari on the Mac send it as a wheel event with a synthetic
 *   ctrlKey): many small pixel deltas, a few px each at 60 Hz. ~100 px of pinch should double
 *   the zoom: K_PINCH = ln 2 / 100.
 * - mouse wheel with ⌘/ctrl: discrete notches, ~100 px each in Chrome (deltaMode 0) or 1-3
 *   lines in Firefox (deltaMode 1). One notch should be ~1.25×: K_WHEEL = ln 1.25 / 100.
 * An event is a wheel notch when deltaMode is lines/pages or |delta| >= 50 px; anything
 * smaller is a pinch. A single pinch event over 50 px does not happen in practice.
 */

export const LINE_PX = 33;
export const PAGE_PX = 800;
export const NOTCH_PX = 50;
export const K_PINCH = Math.LN2 / 100;
export const K_WHEEL = Math.log(1.25) / 100;
/** +/− and the buttons: fixed steps, anchored to the playhead. */
export const KEY_STEP = 1.25;
/** The closest zoom shows this many frames across the window. */
export const MIN_FRAMES_ON_SCREEN = 8;

export type WheelLike = { deltaY: number; deltaMode: number };
export type ZoomInput = "pinch" | "wheel";

/** deltaY in pixels whatever the deltaMode (0 px, 1 lines, 2 pages). */
export function wheelPx(e: WheelLike): number {
  return e.deltaMode === 1 ? e.deltaY * LINE_PX : e.deltaMode === 2 ? e.deltaY * PAGE_PX : e.deltaY;
}

/** Which gain an event with ctrl/⌘ (real or synthetic) gets. */
export function zoomInput(e: WheelLike): ZoomInput {
  return e.deltaMode !== 0 || Math.abs(e.deltaY) >= NOTCH_PX ? "wheel" : "pinch";
}

/** Zoom factor of `px` of delta: up (negative deltaY) zooms in, as everywhere. */
export const zoomFactor = (px: number, input: ZoomInput): number =>
  Math.exp(-px * (input === "pinch" ? K_PINCH : K_WHEEL));

export type ZoomLimits = { min: number; max: number };

/** From "the whole plan in the window" to MIN_FRAMES_ON_SCREEN frames across it. */
export function zoomLimits(fit: number, viewport: number, fps: number): ZoomLimits {
  const max = Math.max(fit, (viewport * fps) / MIN_FRAMES_ON_SCREEN);
  return { min: fit, max };
}

export type ZoomView = { pps: number; scrollLeft: number };
export type ZoomFrame = {
  /** Width of the rows on screen (px). */
  viewport: number;
  /** End of the plan (s): the scroll stops there (+ END_MARGIN). */
  planEnd: number;
  limits: ZoomLimits;
};

/**
 * The view after scaling the zoom by `factor` around `anchorX` (px from the rows' left
 * edge): the time under it stays under it. The zoom stops at its limits (no overshoot to
 * spring back from) and the scroll stays inside the plan, which near the start or the end
 * is the one thing that can move the anchor.
 */
export function zoomAt(view: ZoomView, factor: number, anchorX: number, frame: ZoomFrame): ZoomView {
  const t = (view.scrollLeft + anchorX - START_LEFT) / view.pps;
  const pps = Math.min(frame.limits.max, Math.max(frame.limits.min, view.pps * factor));
  const max = maxScrollLeft(timelineContentWidth(frame.planEnd, pps), frame.viewport);
  const scrollLeft = Math.min(max, Math.max(0, START_LEFT + t * pps - anchorX));
  return { pps, scrollLeft };
}

/** Where +/− zoom around: the playhead when it is on screen, else the middle of the view. */
export function keyAnchor(view: ZoomView, playhead: number, viewport: number): number {
  const x = START_LEFT + playhead * view.pps - view.scrollLeft;
  return x >= 0 && x <= viewport ? x : viewport / 2;
}
