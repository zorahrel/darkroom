import { useEffect, useMemo, useRef, useState } from "react";
import { pq } from "../../api/http";
import type { Model3dCoverage, Model3dEntry } from "../../api/types";
import { clampToCoverage } from "./viewAngles";

type Angles = { yaw: number; pitch: number };
type Overlay = {
  photoUrl: string; transform: { a: number; b: number; tx: number; ty: number };
  image: { w: number; h: number }; photo: { w: number; h: number }; opacity: number;
};

function template(url: string, yaw: number, pitch: number): string {
  return url.replace(/%7Byaw%7D|\{yaw\}/gi, String(yaw)).replace(/%7Bpitch%7D|\{pitch\}/gi, String(pitch));
}
function wrapYaw(yaw: number) { return ((yaw + 180) % 360 + 360) % 360 - 180; }
function nearest(value: number, min: number, max: number, step: number, wrap = false) {
  const clamped = wrap ? wrapYaw(value) : Math.max(min, Math.min(max, value));
  return Math.round((clamped - min) / step) * step + min;
}

export default function ImageGridViewer({
  model, view, forcedView, overlay, coverage, onDoubleTap, onReady, onAngles, onLimit,
}: {
  model: Model3dEntry; coverage?: Model3dCoverage | null; onLimit?: (blocked: boolean) => void; view?: Angles | null; forcedView?: Angles | null; overlay?: Overlay | null; onDoubleTap: () => void; onReady: () => void; onAngles: (a: Angles) => void;
}) {
  const angles = useMemo(() => forcedView ?? view ?? { yaw: 0, pitch: 0 }, [forcedView?.yaw, forcedView?.pitch, view?.yaw, view?.pitch]);
  const [drag, setDrag] = useState<Angles>(angles);
  // Pronto = l'URL che ha finito di caricare e' quello della vista corrente. Un booleano azzerato in un effetto
  // perdeva la gara con le immagini gia' in cache (precaricate): il load arrivava prima dell'azzeramento e la
  // piena non veniva piu' montata, il visore restava sulla bassa risoluzione.
  const [loadedLow, setLoadedLow] = useState("");
  const [loadedFull, setLoadedFull] = useState("");
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const lastTap = useRef(0);
  const root = useRef<HTMLDivElement>(null);
  const [stageWidth, setStageWidth] = useState(0);
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStageWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => { setDrag(angles); }, [angles.yaw, angles.pitch]);
  const grid = model.yaw && model.pitch ? model : null;
  const yaw = grid ? nearest(drag.yaw, grid.yaw!.min, grid.yaw!.max, grid.yaw!.step, grid.yaw!.wrap) : 0;
  const pitch = grid ? nearest(drag.pitch, grid.pitch!.min, grid.pitch!.max, grid.pitch!.step) : 0;
  const key = `y${yaw}_p${pitch}`;
  const lowUrl = grid?.lowUrl ? pq(template(grid.lowUrl, yaw, pitch)) : "";
  const fullUrl = grid?.viewsUrl ? pq(template(grid.viewsUrl, yaw, pitch)) : "";
  const fullReady = !!fullUrl && loadedFull === fullUrl;

  useEffect(() => {
    if (!grid?.lowUrl || !grid.viewsUrl || !grid.yaw || !grid.pitch) return;
    const nearby: Angles[] = [];
    for (const [dy, dp] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, 1]] as const) {
      nearby.push({
        yaw: nearest(yaw + dy * grid.yaw.step, grid.yaw.min, grid.yaw.max, grid.yaw.step, grid.yaw.wrap),
        pitch: nearest(pitch + dp * grid.pitch.step, grid.pitch.min, grid.pitch.max, grid.pitch.step),
      });
    }
    let active = true;
    for (const n of nearby) {
      const low = new Image();
      low.src = pq(template(grid.lowUrl, n.yaw, n.pitch));
      low.onload = () => {
        if (!active) return;
        const full = new Image();
        full.src = pq(template(grid.viewsUrl!, n.yaw, n.pitch));
      };
    }
    return () => { active = false; };
  }, [model.name, yaw, pitch]);

  const format = (n: number) => `${n > 0 ? "+" : ""}${Math.round(n)}°`;
  const stageScale = overlay && overlay.photo.w ? stageWidth / overlay.photo.w : 1;

  return (
    <div
      ref={root}
      data-testid="model3d-image-grid"
      data-view={key}
      className="absolute inset-0 overflow-hidden bg-neutral-900 touch-none select-none"
      onDoubleClick={onDoubleTap}
      onPointerDown={(ev) => {
        ev.currentTarget.setPointerCapture(ev.pointerId);
        pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        if (ev.pointerType === "touch" && pointers.current.size === 1) {
          const now = performance.now();
          if (now - lastTap.current < 300) onDoubleTap();
          lastTap.current = now;
        }
      }}
      onPointerMove={(ev) => {
        const prev = pointers.current.get(ev.pointerId);
        if (!prev || forcedView) return;
        pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        setDrag((a) => {
          // dentro la copertura la griglia e' pulita: ai bordi si ferma come lo splat, niente giro oltre
          const raw = { yaw: a.yaw + (ev.clientX - prev.x) * 0.35, pitch: a.pitch + (ev.clientY - prev.y) * 0.35 };
          const free = coverage ? raw : { yaw: wrapYaw(raw.yaw), pitch: Math.max(grid?.pitch?.min ?? -90, Math.min(grid?.pitch?.max ?? 90, raw.pitch)) };
          const { angles: next, blocked } = clampToCoverage(free, coverage ?? null);
          if (blocked) onLimit?.(true);
          onAngles(next);
          return next;
        });
      }}
      onPointerUp={(ev) => pointers.current.delete(ev.pointerId)}
      onPointerCancel={(ev) => pointers.current.delete(ev.pointerId)}
    >
      <img src={lowUrl} alt="" draggable={false} data-testid="model3d-grid-low" onLoad={() => setLoadedLow(lowUrl)} className="pointer-events-none absolute inset-0 h-full w-full select-none object-contain" style={{ opacity: fullReady ? 0 : 1 }} />
      <img src={fullUrl} alt="" draggable={false} data-testid="model3d-grid-full" data-loaded={fullReady ? "1" : "0"}
        ref={(el) => { if (el?.complete && el.naturalWidth > 0 && loadedFull !== fullUrl) setLoadedFull(fullUrl); }}
        onLoad={() => { setLoadedFull(fullUrl); onReady(); }}
        className="pointer-events-none absolute inset-0 h-full w-full select-none object-contain" style={{ opacity: fullReady ? 1 : 0 }} />
      {overlay && fullReady && (() => {
        const t = overlay.transform;
        return <img
          src={pq(overlay.photoUrl)} alt="" draggable={false}
          className="pointer-events-none absolute left-0 top-0 select-none"
          style={{ width: `${overlay.image.w * stageScale}px`, height: `${overlay.image.h * stageScale}px`, transformOrigin: "top left", transform: `matrix(${t.a},${t.b},${-t.b},${t.a},${t.tx * stageScale},${t.ty * stageScale})`, opacity: overlay.opacity / 100 }}
        />;
      })()}
      <span className="pointer-events-none absolute left-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-[11px] text-neutral-200 tabular-nums">{format(yaw)} · {format(pitch)}</span>
    </div>
  );
}
