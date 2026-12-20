/**
 * Where the monitor sits and how big the handles may make it.
 *
 * A vertical preview squeezed into the horizontal strip above the timeline is a
 * thumbnail: the strip is short, so a 9:16 picture ends up a few hundred
 * pixels tall with empty space on both sides. A vertical video gets a tall
 * column on the right edge instead (where editors keep the program monitor),
 * as high as the editor, and the library, inspector and timeline share what
 * is left. A horizontal one keeps the strip, which is the right shape for it.
 */

export type MonitorPlacement = "top" | "side";

/** "side" only when the video is known to be taller than wide: before the
 *  metadata arrives (0×0) the editor keeps its usual shape. */
export function monitorPlacement(videoWidth: number, videoHeight: number): MonitorPlacement {
  return videoWidth > 0 && videoHeight > videoWidth ? "side" : "top";
}

/** Clamp to [min, max]; a max below min (window too small) yields min. */
export function clampSize(v: number, min: number, max: number): number {
  return Math.round(Math.max(min, Math.min(Math.max(min, max), v)));
}

/** Room under the picture for the transport bar and the caption of the cut. */
export const SIDE_RESERVE = 64;
/** The monitor column's own padding (px-2 py-1.5), both sides added up. */
export const SIDE_PAD_X = 16;
export const SIDE_PAD_Y = 12;
/** The side column never gets narrower than this... */
export const MIN_MONITOR = 240;
/** ...and never leaves less than this to library, inspector and timeline. */
export const MIN_REST = 520;

/**
 * The widest the side column can usefully be: past the width at which the
 * picture already fills the column's height, extra width is only black bars,
 * so the handle stops there. It also stops where the rest of the editor would
 * become unusable.
 */
export function sideMonitorMax(columnHeight: number, shellWidth: number, aspect: number,
                               reserve: number = SIDE_RESERVE): number {
  const fit = Math.max(0, columnHeight - SIDE_PAD_Y - reserve) * aspect + SIDE_PAD_X;
  return Math.max(MIN_MONITOR, Math.floor(Math.min(fit, shellWidth - MIN_REST)));
}

/**
 * The picture's box inside a side column `width` wide and `height` tall: as wide
 * as the column allows, never taller than what is left under the controls.
 */
export function sidePicture(width: number, height: number, aspect: number, reserve: number = SIDE_RESERVE) {
  const h = Math.max(0, Math.min(height - SIDE_PAD_Y - reserve, (width - SIDE_PAD_X) / aspect));
  return { width: Math.round(h * aspect), height: Math.round(h) };
}

/**
 * The side layout's top row: library and inspector share what the monitor column leaves.
 * The inspector has a ceiling: wider than this its rows and the speed graph stretch into
 * a 5:1 strip with empty cells (849 px at 1440×900, the audit of 19/12), and no editor
 * (Resolve, CapCut, Kdenlive) gives it the screen. The library takes the rest and lays
 * its clips out in columns.
 */
export const INSPECTOR_MIN = 340;
export const INSPECTOR_MAX = 480;
export const INSPECTOR_DEFAULT = 456;
export const LIBRARY_MIN = 160;

export function sideRow(rest: number, inspector: number, handle = 5) {
  const room = Math.max(0, rest - handle);
  const insp = Math.min(clampSize(inspector, INSPECTOR_MIN, INSPECTOR_MAX), Math.max(INSPECTOR_MIN, room - LIBRARY_MIN));
  return { inspector: insp, library: Math.max(LIBRARY_MIN, room - insp) };
}
