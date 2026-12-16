import { useEffect, useRef, useState } from "react";
import { api } from "../../api/client";
import type { Model3dInfo } from "../../api/types";
import type { OverlayBox } from "./ZoomStage";
import { pq } from "../../api/http";

/**
 * Il modello 3D scannerizzato di Attilio sopra la versione, in trasparenza: per confrontare
 * collo e spalle della generata con la sua anatomia vera. La posa arriva dal server
 * (similarita' da occhi e mento MediaPipe, in cache per versione); qui si aggiunge solo un
 * ritocco a mano (sposta, scala) che «ripristina» azzera.
 */

export type Model3dAdjust = { dx: number; dy: number; s: number };
export const NO_ADJUST: Model3dAdjust = { dx: 0, dy: 0, s: 1 };

/** Sapere se il modello c'e' costa una lettura di cartella; la posa solo quando lo si accende. */
export function useModel3d(photoId: string, versionNumber: number | null, on: boolean) {
  const [info, setInfo] = useState<Model3dInfo | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    setInfo(null);
    if (versionNumber == null) return;
    let alive = true;
    setLoading(on);
    api
      .model3d(photoId, versionNumber, on)
      .then((r) => alive && setInfo(r))
      .catch((e) => alive && setInfo({ available: true, file: "", url: "", error: String(e?.message ?? e) }))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [photoId, versionNumber, on]);
  return { info, loading };
}

/** Il render posato sul viso, dentro il riquadro zoomabile: segue zoom e spostamento. */
export function Model3dOverlay({
  info,
  box,
  opacity,
  adjust,
  editing,
  onAdjust,
}: {
  info: Model3dInfo & { transform: NonNullable<Model3dInfo["transform"]>; version: { w: number; h: number }; model: { w: number; h: number } };
  box: OverlayBox;
  opacity: number;
  adjust: Model3dAdjust;
  /** Allineamento a mano: trascinare sposta il modello invece della foto. */
  editing: boolean;
  onAdjust: (a: Model3dAdjust) => void;
}) {
  const { a, b, tx, ty } = info.transform;
  const k = box.w / info.version.w;
  // Centro della scala a mano: il centro della versione, cosi' «scala» non fa scappare il viso.
  const cx = info.version.w / 2, cy = info.version.h / 2;
  const s = adjust.s;
  const m = [s * a, s * b, -s * b, s * a, s * (tx - cx) + cx + adjust.dx, s * (ty - cy) + cy + adjust.dy].map((v) => v * k);

  const layer = useRef<HTMLDivElement>(null);
  const live = useRef({ adjust, k, onAdjust });
  live.current = { adjust, k, onAdjust };
  // Rotella + Alt o Shift = scala il modello. Ascoltatore nativo sul livello: quello dello
  // ZoomStage e' nativo sul genitore, e uno di React arriverebbe dopo di lui.
  useEffect(() => {
    const el = layer.current;
    if (!el || !editing) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.altKey && !e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      const { adjust: cur, onAdjust: set } = live.current;
      set({ ...cur, s: Math.min(3, Math.max(0.3, cur.s * Math.exp(-(e.deltaY || e.deltaX) * 0.0015))) });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [editing]);

  const drag = useRef<{ x: number; y: number; start: Model3dAdjust } | null>(null);
  return (
    <>
      <img
        // Il progetto nella query: /refs/ senza progetto risponde 404 e WebKit disegna l'icona rotta.
        src={pq(info.url)}
        alt="modello 3D"
        data-testid="model3d-img"
        draggable={false}
        className="absolute left-0 top-0 max-w-none pointer-events-none select-none"
        style={{
          width: info.model.w,
          height: info.model.h,
          // Dimensione naturale del render: la matrice porta i suoi pixel sui pixel di schermo.
          transformOrigin: "0 0",
          transform: `matrix(${m.join(",")})`,
          opacity,
        }}
      />
      {editing && (
        <div
          ref={layer}
          data-no-zoom
          data-testid="model3d-drag"
          className="absolute inset-0 cursor-move"
          style={{ touchAction: "none" }}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { x: e.clientX, y: e.clientY, start: live.current.adjust };
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d) return;
            const kk = live.current.k;
            onAdjust({ ...d.start, dx: d.start.dx + (e.clientX - d.x) / kk, dy: d.start.dy + (e.clientY - d.y) / kk });
          }}
          onPointerUp={() => (drag.current = null)}
          onPointerCancel={() => (drag.current = null)}
        />
      )}
    </>
  );
}

/** Opacita', allineamento a mano e ripristina: sopra la fila dei bottoni, in basso a destra. */
export function Model3dControls({
  opacity,
  onOpacity,
  editing,
  onEditing,
  adjust,
  onAdjust,
  status,
}: {
  opacity: number;
  onOpacity: (v: number) => void;
  editing: boolean;
  onEditing: (v: boolean) => void;
  adjust: Model3dAdjust;
  onAdjust: (a: Model3dAdjust) => void;
  status: string | null;
}) {
  const btn = "h-7 px-2 rounded border text-xs whitespace-nowrap ";
  const quiet = "border-neutral-600 bg-neutral-900 text-neutral-100 hover:border-neutral-300";
  const moved = adjust.dx !== 0 || adjust.dy !== 0 || adjust.s !== 1;
  return (
    <div
      data-testid="model3d-controls"
      data-no-zoom
      className="absolute bottom-12 right-2 z-20 w-[min(300px,calc(100%-1rem))] space-y-2 rounded border border-neutral-700 bg-neutral-950/90 p-2 text-xs text-neutral-200"
      onMouseDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
    >
      <label className="flex items-center gap-2">
        <span className="shrink-0 text-neutral-400">Opacità</span>
        <input
          type="range"
          min={0}
          max={100}
          value={Math.round(opacity * 100)}
          onChange={(e) => onOpacity(Number(e.target.value) / 100)}
          className="min-w-0 flex-1"
          aria-label="opacità del modello 3D"
        />
        <span className="w-9 shrink-0 text-right tabular-nums">{Math.round(opacity * 100)}%</span>
      </label>
      {status ? (
        <p className="text-neutral-400">{status}</p>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            aria-pressed={editing}
            onClick={() => onEditing(!editing)}
            title="Trascina per spostare il modello, Alt o Shift + rotella per scalarlo"
            className={btn + (editing ? "border-sky-400 bg-sky-500/20 text-sky-100" : quiet)}
          >
            {editing ? "✓ sposta" : "sposta"}
          </button>
          <button type="button" className={btn + quiet} aria-label="rimpicciolisci il modello" onClick={() => onAdjust({ ...adjust, s: adjust.s / 1.02 })}>
            −
          </button>
          <button type="button" className={btn + quiet} aria-label="ingrandisci il modello" onClick={() => onAdjust({ ...adjust, s: adjust.s * 1.02 })}>
            +
          </button>
          <button type="button" disabled={!moved} className={btn + quiet + " disabled:opacity-40"} onClick={() => onAdjust(NO_ADJUST)}>
            ripristina
          </button>
          {editing && <span className="text-[10px] text-neutral-500">Alt/Shift + rotella = scala</span>}
        </div>
      )}
    </div>
  );
}
