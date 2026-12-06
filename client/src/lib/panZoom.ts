/**
 * La geometria dello zoom, condivisa dal lettore video e dalla foto: solo conti, niente React.
 *
 * Una vista e' `{ z, x, y }`: il contenuto, grande `fit` a z = 1, e' disegnato grande
 * `fit * z` con l'angolo in alto a sinistra in (x, y), in coordinate del riquadro (`stage`).
 */

export type Box = { w: number; h: number };
export type View = { z: number; x: number; y: number };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Quanto viene grande un contenuto di proporzioni `aspect` (w/h) adattato dentro `stage`. */
export function fitBox(stage: Box, aspect: number): Box {
  if (!(aspect > 0) || stage.w <= 0 || stage.h <= 0) return { w: stage.w, h: stage.h };
  return stage.w / stage.h > aspect
    ? { w: stage.h * aspect, h: stage.h }
    : { w: stage.w, h: stage.w / aspect };
}

/**
 * Tiene il contenuto dentro il riquadro: su un asse dove ci sta intero resta centrato, dove
 * e' piu' grande non si puo' trascinare oltre il bordo (niente nero oltre la foto).
 */
export function clampView(v: View, stage: Box, fit: Box): View {
  const w = fit.w * v.z;
  const h = fit.h * v.z;
  return {
    z: v.z,
    x: w <= stage.w ? (stage.w - w) / 2 : clamp(v.x, stage.w - w, 0),
    y: h <= stage.h ? (stage.h - h) / 2 : clamp(v.y, stage.h - h, 0),
  };
}

/** Porta lo zoom a `nz` tenendo fermo il punto del contenuto sotto (cx, cy). */
export function zoomAround(v: View, nz: number, cx: number, cy: number, stage: Box, fit: Box): View {
  const lx = (cx - v.x) / v.z;
  const ly = (cy - v.y) / v.z;
  return clampView({ z: nz, x: cx - nz * lx, y: cy - nz * ly }, stage, fit);
}

/** La vista "adatta": tutto il contenuto visibile, centrato. */
export function fitView(stage: Box, fit: Box): View {
  return clampView({ z: 1, x: 0, y: 0 }, stage, fit);
}
