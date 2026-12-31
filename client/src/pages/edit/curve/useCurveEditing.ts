import { useCallback, useMemo, useRef, useState } from "react";
import {
  addCurvePoint, applySpeedPreset, curveOf, findItem, itemFrames, moveCurvePoint, removeCurvePoint, sourceKey,
  type CurveOpts, type EditPlan, type SourceInfo,
} from "../../../../../shared/editPlan";
import type { SpeedPresetId } from "../../../../../shared/speedCurve";
import { speedLabel, type Band } from "../curveView";
import { dragTarget, keepPoint, planTowards, solveT, type DragTarget, type PointDrag } from "./drag";

/**
 * The one place that edits the speed curve: the big graph in the inspector and the curve
 * drawn on the timeline piece both call these, so a gesture means the same thing on
 * both, shares the picked point, and lands in the undo history the same way:
 *  - a drag travels as a draft (preview and lengths follow live) and is ONE step on release;
 *  - adding, removing, a preset, a typed number: one step each.
 * "Durata fissa" (on by default) keeps the piece's length and moves its end in the source.
 */

export type CurvePoint = { id: string; index: number };

export type DragGeometry = {
  band: Band;
  /** Px of the whole piece (t 0..1). */
  width: number;
  /** Timeline: px per second (the piece stretches while dragging). Omit on a fixed graph. */
  pps?: number;
  snapPx?: number;
};

export type CurveDragState = {
  itemId: string;
  index: number;
  /** The guide the magnet holds the point on. */
  snapped: number | null;
  /** Why the point stopped (end of the source with a fixed length). */
  limited: string | null;
};

export type CurveEditing = {
  fixed: boolean;
  setFixed: (v: boolean) => void;
  magnet: boolean;
  setMagnet: (v: boolean) => void;
  /** The gesture in progress, if any. */
  drag: CurveDragState | null;
  opts: (plan: EditPlan, itemId: string) => CurveOpts;
  pointerDown: (e: React.PointerEvent, itemId: string, index: number, geo: DragGeometry, onEnd?: () => void) => void;
  add: (itemId: string, u: number) => void;
  remove: (itemId: string, index: number) => void;
  /** A typed or nudged value: speed (x) and/or time (seconds from the piece's start). */
  set: (itemId: string, index: number, to: { seconds?: number; speed?: number }) => void;
  preset: (itemId: string, id: SpeedPresetId, label: string) => void;
};

const KEY_FIXED = "darkroom.edit.curveFixedLength";
const KEY_MAGNET = "darkroom.edit.curveMagnet";
const readFlag = (key: string): boolean => {
  try { return localStorage.getItem(key) !== "0"; } catch { return true; }
};
const writeFlag = (key: string, v: boolean) => {
  try { localStorage.setItem(key, v ? "1" : "0"); } catch { /* private mode: the session keeps it */ }
};

const secs = (s: number) => s.toFixed(2).replace(".", ",");

export function useCurveEditing(p: {
  plan: EditPlan;
  sources: Record<string, SourceInfo | null>;
  commit: (plan: EditPlan, what: string) => void;
  onDraft: (plan: EditPlan | null) => void;
  setPoint: (p: CurvePoint | null) => void;
  onError: (msg: string) => void;
}): CurveEditing {
  const [fixed, setFixedState] = useState(() => readFlag(KEY_FIXED));
  const [magnet, setMagnetState] = useState(() => readFlag(KEY_MAGNET));
  const [drag, setDrag] = useState<CurveDragState | null>(null);
  const live = useRef({ ...p, fixed, magnet });
  live.current = { ...p, fixed, magnet };

  const setFixed = useCallback((v: boolean) => { setFixedState(v); writeFlag(KEY_FIXED, v); }, []);
  const setMagnet = useCallback((v: boolean) => { setMagnetState(v); writeFlag(KEY_MAGNET, v); }, []);

  const opts = useCallback((plan: EditPlan, itemId: string): CurveOpts => {
    const l = live.current;
    const it = findItem(plan, itemId);
    if (!l.fixed || !it) return {};
    return { keepFrames: itemFrames(it, plan.fps), sourceDuration: l.sources[sourceKey(it.source)]?.duration };
  }, []);

  /** Runs an edit, reporting a refusal instead of throwing. */
  const attempt = useCallback((f: () => EditPlan, what: (next: EditPlan) => string, after?: (next: EditPlan) => void) => {
    const l = live.current;
    try {
      const next = f();
      if (next === l.plan) return;
      l.commit(next, what(next));
      after?.(next);
    } catch (err) {
      l.onError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const lengthNote = useCallback((next: EditPlan, itemId: string) => {
    const it = findItem(next, itemId);
    if (!it) return "";
    return live.current.fixed
      ? `fine nella sorgente ${secs(it.out)} s`
      : `il pezzo dura ${secs(itemFrames(it, next.fps) / next.fps)} s`;
  }, []);

  /** «curva abbassata del N%» when the fixed length made the edit lower the whole curve. */
  const fitNote = (before: { speed: number }[], next: EditPlan, itemId: string) => {
    const after = curveOf(findItem(next, itemId)!);
    const k = after[0]!.speed / before[0]!.speed;
    const pct = Math.round((1 - k) * 100);
    return pct >= 1 ? ` · curva abbassata del ${pct}% per stare nella clip` : "";
  };

  /**
   * «altri punti abbassati del N%»: the point `keep` got what was asked and the others went
   * down to make room. Measured on the fastest other point (the slow ones may sit on the
   * minimum speed and not follow the factor).
   */
  const othersNote = (before: { speed: number }[], next: EditPlan, itemId: string, keep: number) => {
    const after = curveOf(findItem(next, itemId)!);
    const at = before.reduce((best, p, i) => (i !== keep && (best < 0 || p.speed > before[best]!.speed) ? i : best), -1);
    if (at < 0) return "";
    const pct = Math.round((1 - after[at]!.speed / before[at]!.speed) * 100);
    return pct >= 1 ? ` · altri punti abbassati del ${pct}% per stare nella clip` : "";
  };

  const nameOf = (plan: EditPlan, itemId: string) => {
    const it = findItem(plan, itemId);
    return it?.label ?? itemId;
  };
  /** The status line is one short row: with a long note the piece's name is cut. */
  const shortName = (name: string) => (name.length > 16 ? `${name.slice(0, 15)}…` : name);

  const remove = useCallback((itemId: string, index: number) => {
    const l = live.current;
    const kept = curveOf(findItem(l.plan, itemId)!).filter((_, i) => i !== index);
    attempt(() => removeCurvePoint(l.plan, itemId, index, { ...opts(l.plan, itemId), fit: true }),
      (next) => {
        const note = fitNote(kept, next, itemId);
        return `tolto un punto della curva di «${note ? shortName(nameOf(l.plan, itemId)) : nameOf(l.plan, itemId)}»${note} · ${lengthNote(next, itemId)}`;
      },
      () => l.setPoint(null));
  }, [attempt, opts, lengthNote]);

  const add = useCallback((itemId: string, u: number) => {
    const l = live.current;
    attempt(() => addCurvePoint(l.plan, itemId, u, opts(l.plan, itemId)),
      () => `aggiunto un punto alla curva di «${nameOf(l.plan, itemId)}»`,
      (next) => {
        const pts = curveOf(findItem(next, itemId)!);
        const index = pts.reduce((best, q, i) => (Math.abs(q.t - u) < Math.abs(pts[best]!.t - u) ? i : best), 0);
        l.setPoint({ id: itemId, index });
      });
  }, [attempt, opts]);

  const set = useCallback((itemId: string, index: number, to: { seconds?: number; speed?: number }) => {
    const l = live.current;
    const it = findItem(l.plan, itemId);
    if (!it) return;
    const pts = curveOf(it);
    const o = opts(l.plan, itemId);
    const speed = to.speed ?? pts[index]!.speed;
    const inner = index > 0 && index < pts.length - 1;
    const t = to.seconds !== undefined && inner ? solveT(l.plan, itemId, index, speed, to.seconds, o) : undefined;
    attempt(() => moveCurvePoint(l.plan, itemId, index, t === undefined ? { speed } : { t, speed }, keepPoint(o, index)),
      (next) => {
        const note = othersNote(pts, next, itemId, index);
        const name = it.label ?? itemId;
        return `curva di «${note ? shortName(name) : name}»: punto a ${speedLabel(curveOf(findItem(next, itemId)!)[index]!.speed)}×${note} · ${lengthNote(next, itemId)}`;
      });
  }, [attempt, opts, lengthNote]);

  const preset = useCallback((itemId: string, id: SpeedPresetId, label: string) => {
    const l = live.current;
    attempt(() => applySpeedPreset(l.plan, itemId, id, { ...opts(l.plan, itemId), fit: true }),
      (next) => `curva «${label}» su «${nameOf(l.plan, itemId)}» · ${lengthNote(next, itemId)}`,
      () => l.setPoint(null));
  }, [attempt, opts, lengthNote]);

  const pointerDown = useCallback((e: React.PointerEvent, itemId: string, index: number, geo: DragGeometry, onEnd?: () => void) => {
    if (e.button !== 0) return;
    // Ours: no move of the piece, no slip, no seek.
    e.preventDefault();
    e.stopPropagation();
    const l = live.current;
    const it = findItem(l.plan, itemId);
    if (!it) return;
    if (e.altKey) { remove(itemId, index); onEnd?.(); return; }
    l.setPoint({ id: itemId, index });
    const pt = curveOf(it)[index]!;
    let g: PointDrag = {
      base: l.plan, itemId, index, t0: pt.t, speed0: pt.speed, band: geo.band,
      width: geo.width, pps: geo.pps, opts: opts(l.plan, itemId), snapPx: geo.snapPx,
    };
    let x0 = e.clientX, y0 = e.clientY;
    let alt: boolean = e.altKey;
    const start: DragTarget = { t: pt.t, speed: pt.speed, snapped: null, axis: null };
    let good: DragTarget = start;
    let last: EditPlan | null = null;
    setDrag({ itemId, index, snapped: null, limited: null });
    const mv = (ev: PointerEvent) => {
      // Alt pressed or let go mid-gesture: re-anchor where the point is, so the change of
      // gear does not make it jump.
      if (ev.altKey !== alt) {
        alt = ev.altKey;
        const at = last ? findItem(last, itemId) : null;
        const q = at ? curveOf(at)[index]! : { t: g.t0, speed: g.speed0 };
        const width = g.pps && at ? (itemFrames(at, l.plan.fps) / l.plan.fps) * g.pps : g.width;
        g = { ...g, t0: q.t, speed0: q.speed, width };
        x0 = ev.clientX; y0 = ev.clientY;
      }
      const want = dragTarget(g, ev.clientX - x0, ev.clientY - y0, { shift: ev.shiftKey, alt: ev.altKey, magnet: live.current.magnet });
      try {
        const r = planTowards(g, good, want);
        good = r.target;
        last = r.plan;
        live.current.onDraft(r.plan);
        setDrag({ itemId, index, snapped: r.target.snapped, limited: r.limited });
      } catch { /* nothing allowed between here and there: the point stays */ }
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setDrag(null);
      onEnd?.();
      const c = live.current;
      c.onDraft(null);
      const moved = last && findItem(last, itemId);
      if (last && moved && JSON.stringify(moved.speedCurve) !== JSON.stringify(it.speedCurve)) {
        const q = curveOf(moved)[index];
        const note = othersNote(curveOf(it), last, itemId, index);
        const name = it.label ?? itemId;
        c.commit(last, `curva di «${note ? shortName(name) : name}»: punto a ${speedLabel(q?.speed ?? 1)}×${note} · ${lengthNote(last, itemId)}`);
      }
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }, [opts, remove, lengthNote]);

  return useMemo(() => ({ fixed, setFixed, magnet, setMagnet, drag, opts, pointerDown, add, remove, set, preset }),
    [fixed, setFixed, magnet, setMagnet, drag, opts, pointerDown, add, remove, set, preset]);
}
