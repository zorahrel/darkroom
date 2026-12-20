import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { api } from "../../api/client";
import type { Model3dInfo } from "../../api/types";
import type { OverlayBox } from "./ZoomStage";
import { pq } from "../../api/http";
import { cleanBelowJaw, headPolygon, jawMaskUrl } from "./jawMask";

/**
 * Il modello 3D scannerizzato di Attilio sopra la versione, in trasparenza: per confrontare
 * collo e spalle della generata con la sua anatomia vera. La posa arriva dal server
 * (similarita' da occhi e mento MediaPipe, in cache per versione); qui si aggiunge solo un
 * ritocco a mano (sposta, scala) che «ripristina» azzera.
 */

// three + viewer (~600 KB) solo quando si accende il modello.
const Model3dSplat = lazy(() => import("./Model3dSplat"));

export type Model3dAdjust = { dx: number; dy: number; s: number };
/** Cosa fa il trascinamento sulla foto: niente (sposta la foto), ruota il modello, sposta il modello. */
export type Model3dMode = "none" | "rotate" | "move";
export const NO_ADJUST: Model3dAdjust = { dx: 0, dy: 0, s: 1 };
/** Rotazione del giro di immagini rispetto alla posa della foto, in gradi. */
export type GridOffset = { yaw: number; pitch: number };
export const NO_OFFSET: GridOffset = { yaw: 0, pitch: 0 };
/** Gradi per pixel di trascinamento e passi della griglia (3 gradi di imbardata, 5 di beccheggio). */
const DEG_PER_PX = 0.35, YAW_STEP = 3, PITCH_STEP = 5;

/** Sapere se il modello c'e' costa una lettura di cartella; la posa solo quando lo si accende. */
export function useModel3d(photoId: string, versionNumber: number | null, on: boolean, offset: GridOffset = NO_OFFSET) {
  const [info, setInfo] = useState<Model3dInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const shown = useRef("");
  useEffect(() => {
    // Ruotando il giro resta la vista vecchia finche' arriva la nuova: si azzera solo cambiando foto o versione.
    const key = `${photoId}|${versionNumber}|${on}`;
    if (shown.current !== key) setInfo(null);
    shown.current = key;
    if (versionNumber == null) return;
    let alive = true;
    setLoading(on);
    api
      .model3d(photoId, versionNumber, on, offset)
      .then((r) => alive && setInfo(r))
      .catch((e) => alive && setInfo({ available: true, file: "", url: "", error: String(e?.message ?? e) }))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [photoId, versionNumber, on, offset.yaw, offset.pitch]);
  return { info, loading };
}

/** Il render posato sul viso, dentro il riquadro zoomabile: segue zoom e spostamento. */
export function Model3dOverlay({
  info,
  box,
  opacity,
  adjust,
  mode,
  resetKey,
  onAdjust,
  onSplatFail,
  splatFailed,
  gridOffset = NO_OFFSET,
  onGridOffset,
}: {
  info: Model3dInfo & { transform: NonNullable<Model3dInfo["transform"]>; version: { w: number; h: number }; model: { w: number; h: number } };
  box: OverlayBox;
  opacity: number;
  adjust: Model3dAdjust;
  mode: Model3dMode;
  /** Cambia a ogni «Posizione corretta»: il modello torna nella posa stimata. */
  resetKey: number;
  onAdjust: (a: Model3dAdjust) => void;
  /** Lo splat non si puo' disegnare (WebGL assente, file illeggibile): si ripiega sul PNG. */
  onSplatFail: (why: string) => void;
  splatFailed: boolean;
  /** Giro di immagini: «ruota» passa da una vista all'altra della griglia, dentro i suoi limiti. */
  gridOffset?: GridOffset;
  onGridOffset?: (o: GridOffset) => void;
}) {
  const editing = mode === "move";
  const { a, b, tx, ty } = info.transform;
  const k = box.w / info.version.w;
  // Centro della scala a mano: il centro della versione, cosi' «scala» non fa scappare il viso.
  const cx = info.version.w / 2, cy = info.version.h / 2;
  const s = adjust.s;
  const m = [s * a, s * b, -s * b, s * a, s * (tx - cx) + cx + adjust.dx, s * (ty - cy) + cy + adjust.dy].map((v) => v * k);

  // Con l'ottica stimata il modello si disegna in 3D con la camera della foto; altrimenti il PNG
  // posato con la similarita' 2D (occhi e mento), che resta anche il ripiego senza WebGL.
  const useSplat = !!(info.splatUrl && info.center && info.optics?.ok && !splatFailed);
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
  const turn = useRef<{ x: number; y: number; start: GridOffset } | null>(null);
  const grid = info.grid;
  // 30 px della foto (circa 15 sullo schermo a foto intera), portati in pixel della vista
  const far = grid && Math.abs(grid.viewPose.yaw) > 10 ? (grid.viewPose.yaw > 0 ? "right" : "left") : null;
  // Maschera e pulizia solo alla posa della foto, dove si confronta con la foto vera. Ruotata su un'altra vista la
  // testa si mostra intera come nel visore (decisione di Attilio): mascherata sembrava una maschera che galleggia.
  const atPhoto = grid?.atPhoto !== false;
  const jawMask = atPhoto && grid?.jaw?.length ? jawMaskUrl(grid.jaw, info.model.w, info.model.h, 30 / Math.hypot(a, b), far) : null;
  // Su un'altra vista la testa girata e' piu' stretta di quella frontale della foto: oltre la sua sagoma spuntavano
  // guancia, orecchio e orecchino della foto (viso doppio a strisce). Sotto il modello va il fondo del visore, dentro
  // lo stesso livello dell'opacita': al 100% si vede solo il modello, al 50% resta la trasparenza.
  const turned = !!grid && !atPhoto;
  // La vista del giro passa da un canvas: sotto la mascella restano solo i colori della pelle (via il pile di PanoHead).
  const [cleanSrc, setCleanSrc] = useState<string | null>(null);
  const jawKey = grid?.jaw ? JSON.stringify(grid.jaw) : "";
  useEffect(() => {
    const jaw = grid?.jaw;
    if (!jaw?.length || !atPhoto) return setCleanSrc(null);
    let alive = true, made: string | null = null;
    const img = new Image();
    img.onload = () => {
      if (!alive) return;
      const w = img.naturalWidth, h = img.naturalHeight;
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.fillStyle = "#fff";
      ctx.beginPath();
      headPolygon(jaw, w).forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
      ctx.fill();
      const head = ctx.getImageData(0, 0, w, h).data;
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0);
      const px = ctx.getImageData(0, 0, w, h);
      cleanBelowJaw(px.data, head);
      ctx.putImageData(px, 0, 0);
      c.toBlob((b) => {
        if (!alive || !b) return;
        made = URL.createObjectURL(b);
        setCleanSrc(made);
      });
    };
    img.src = pq(info.url);
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info.url, jawKey, atPhoto]);
  const imgSrc = atPhoto && grid?.jaw?.length ? cleanSrc : pq(info.url);
  return (
    <>
      {useSplat ? (
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            opacity,
            transformOrigin: "50% 50%",
            transform: `translate(${adjust.dx * k}px, ${adjust.dy * k}px) scale(${s})`,
          }}
        >
          <div className={mode === "rotate" ? "pointer-events-auto" : undefined}>
            <Suspense fallback={null}>
              <Model3dSplat
                splatUrl={pq(info.splatUrl!)}
                optics={info.optics!}
                center={info.center!}
                rotating={mode === "rotate"}
                resetKey={resetKey}
                onReady={() => {}}
                onFail={onSplatFail}
              />
            </Suspense>
          </div>
        </div>
      ) : imgSrc ? (
        <div className="absolute inset-0 pointer-events-none" style={{ opacity }}>
        {turned && <div data-testid="model3d-backdrop" className="absolute inset-0 bg-neutral-900" />}
        <img
          // Il progetto nella query: /refs/ senza progetto risponde 404 e WebKit disegna l'icona rotta.
          src={imgSrc}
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
            ...(jawMask ? { maskImage: jawMask, WebkitMaskImage: jawMask, maskSize: "100% 100%", WebkitMaskSize: "100% 100%", maskRepeat: "no-repeat", WebkitMaskRepeat: "no-repeat" } : {}),
          }}
        />
        </div>
      ) : null}
      {grid && mode === "rotate" && onGridOffset && (
        <div
          data-no-zoom
          data-testid="model3d-grid-rotate"
          className="absolute inset-0 cursor-grab"
          style={{ touchAction: "none" }}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            turn.current = { x: e.clientX, y: e.clientY, start: gridOffset };
          }}
          onPointerMove={(e) => {
            const t = turn.current;
            if (!t) return;
            // a destra la faccia gira verso destra (yaw +, testa verso la propria sinistra), in su guarda in su
            const lim = grid.limits;
            const clamp = (v: number, r: [number, number] | undefined, at: number) => (r ? Math.min(r[1] - at, Math.max(r[0] - at, v)) : v);
            const yaw = Math.round(clamp(t.start.yaw + (e.clientX - t.x) * DEG_PER_PX, lim?.yaw, grid.photoPose.yaw) / YAW_STEP) * YAW_STEP;
            const pitch = Math.round(clamp(t.start.pitch - (e.clientY - t.y) * DEG_PER_PX, lim?.pitch, grid.photoPose.pitch) / PITCH_STEP) * PITCH_STEP;
            if (yaw !== gridOffset.yaw || pitch !== gridOffset.pitch) onGridOffset({ yaw, pitch });
          }}
          onPointerUp={() => (turn.current = null)}
          onPointerCancel={() => (turn.current = null)}
        />
      )}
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

/** Opacita', ottica, ruota/sposta/scala e «Posizione corretta»: sopra la fila dei bottoni. */
export function Model3dControls({
  opacity,
  onOpacity,
  mode,
  onMode,
  canRotate,
  adjust,
  onAdjust,
  onReset,
  status,
  optics,
}: {
  opacity: number;
  onOpacity: (v: number) => void;
  mode: Model3dMode;
  onMode: (m: Model3dMode) => void;
  /** Ruotare ha senso solo col modello in 3D (ottica stimata e WebGL). */
  canRotate: boolean;
  adjust: Model3dAdjust;
  onAdjust: (a: Model3dAdjust) => void;
  onReset: () => void;
  status: string | null;
  /** Focale equivalente ed errore, o il motivo per cui l'ottica non c'e'. */
  optics: { text: string; title?: string } | null;
}) {
  const btn = "h-7 px-2 rounded border text-xs whitespace-nowrap ";
  const quiet = "border-neutral-600 bg-neutral-900 text-neutral-100 hover:border-neutral-300";
  const on = "border-sky-400 bg-sky-500/20 text-sky-100";
  const toggle = (m: Model3dMode) => onMode(mode === m ? "none" : m);
  return (
    <div
      data-testid="model3d-controls"
      data-no-zoom
      className="absolute bottom-12 right-2 z-20 w-[min(320px,calc(100%-1rem))] space-y-2 rounded border border-neutral-700 bg-neutral-950/90 p-2 text-xs text-neutral-200"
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
      {optics && (
        <p data-testid="model3d-optics" className="text-[11px] tabular-nums text-neutral-400" title={optics.title}>
          {optics.text}
        </p>
      )}
      {status ? (
        <p className="text-neutral-400">{status}</p>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          {canRotate && (
            <button
              type="button"
              aria-pressed={mode === "rotate"}
              data-testid="model3d-rotate"
              onClick={() => toggle("rotate")}
              title="Trascina per ruotare il modello attorno alla testa"
              className={btn + (mode === "rotate" ? on : quiet)}
            >
              {mode === "rotate" ? "✓ ruota" : "ruota"}
            </button>
          )}
          <button
            type="button"
            aria-pressed={mode === "move"}
            onClick={() => toggle("move")}
            title="Trascina per spostare il modello, Alt o Shift + rotella per scalarlo"
            className={btn + (mode === "move" ? on : quiet)}
          >
            {mode === "move" ? "✓ sposta" : "sposta"}
          </button>
          <button type="button" className={btn + quiet} aria-label="rimpicciolisci il modello" onClick={() => onAdjust({ ...adjust, s: adjust.s / 1.02 })}>
            −
          </button>
          <button type="button" className={btn + quiet} aria-label="ingrandisci il modello" onClick={() => onAdjust({ ...adjust, s: adjust.s * 1.02 })}>
            +
          </button>
          <button type="button" data-testid="model3d-reset" className={btn + quiet} onClick={onReset} title="Torna a posa e focale stimate">
            Posizione corretta
          </button>
        </div>
      )}
    </div>
  );
}
