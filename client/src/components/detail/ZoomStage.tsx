import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { clampView, fitBox, fitView, zoomAround, type Box, type View } from "../../lib/panZoom";

/**
 * L'anteprima della foto, zoomabile: per guardare un occhio o una scritta senza aprire niente.
 *
 * Stessi gesti del lettore video: Ctrl/Cmd + rotella o pizzico zoomano sotto il cursore,
 * trascinare sposta, + - 0 da tastiera (0 = adatta). In piu', perche' le tavole sono alte
 * 8000 px: la rotella senza tasti scorre, e il doppio clic alterna "adatta" e 100%
 * (un pixel della foto = un pixel dello schermo) sul punto cliccato.
 *
 * L'anteprima e' larga 720 px: appena si zooma arriva il file a piena risoluzione (`hiSrc`),
 * altrimenti a 4x si guarderebbero pixel ingranditi della miniatura.
 *
 * "Tieni premuto per l'originale" resta, ma solo da adattata e dopo un attimo di pressione:
 * da zoomata premere vuol dire trascinare, e un doppio clic non deve far lampeggiare la base.
 */

/** Misura a schermo dell'immagine (zoom compreso), il suo spostamento nel riquadro e il
 *  riquadro visibile: serve a chi disegna sopra per non scrivere fuori dallo schermo. */
export type OverlayBox = Box & { x: number; y: number; stage: Box };

const HOLD_MS = 180;
/** Oltre al 100%, quanto si puo' ancora ingrandire: 8 pixel dello schermo per pixel della foto. */
const MAX_REAL = 8;
const STEP = 1.5;

export function ZoomStage({
  src,
  hiSrc,
  base,
  disabled = false,
  resetKey,
  onHold,
  title,
  overlay,
  children,
}: {
  /** L'anteprima leggera, sempre mostrata sotto. */
  src: string;
  /** Lo stesso contenuto a piena risoluzione, caricato solo da zoomata. */
  hiSrc: string;
  /** Lo strato "originale" che compare sopra (tieni premuto, o mentre carica). */
  base: { src: string; hiSrc: string; visible: boolean };
  /** Spento quando sopra c'e' altro (annotazione, schermo intero, anteprima Instagram). */
  disabled?: boolean;
  /** Cambiando foto si torna ad "adatta". Cambiando versione no: si confronta lo stesso punto. */
  resetKey: string;
  onHold: (on: boolean) => void;
  title?: string;
  /** Cio' che sta sopra la foto e SI zooma con lei (riquadri dei difetti): riceve la misura a
   *  schermo dell'immagine, zoom compreso. */
  overlay?: (box: OverlayBox) => ReactNode;
  /** Cio' che sta sopra la foto e non si zooma (etichette, bottoni). */
  children?: ReactNode;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<Box>({ w: 0, h: 0 });
  const [aspect, setAspect] = useState(0);
  /** Pixel veri della foto, letti dal file a piena risoluzione. */
  const [natural, setNatural] = useState<Box | null>(null);
  const [z, setZ] = useState<View>({ z: 1, x: 0, y: 0 });
  const [wantHi, setWantHi] = useState(false);
  const [hiLoaded, setHiLoaded] = useState<string | null>(null);
  // URLs that answered with an error. WebKit paints a failed <img> as a "?" icon plus its alt
  // text, even under other layers, so a layer whose URL failed is not rendered at all.
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const usable = (u: string) => !!u && !failed.has(u);
  const markFailed = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const u = e.currentTarget.getAttribute("src");
    if (u) setFailed((prev) => (prev.has(u) ? prev : new Set(prev).add(u)));
  };

  const fit = fitBox(stage, aspect);
  const view = clampView(z, stage, fit);
  const zoomed = view.z > 1.001;

  // Le ultime misure per gli ascoltatori nativi (rotella, tasti), che non si riagganciano a ogni render.
  const live = useRef({ stage, fit, view, natural, disabled });
  live.current = { stage, fit, view, natural, disabled };

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setStage({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    setZ({ z: 1, x: 0, y: 0 });
    setWantHi(false);
  }, [resetKey]);
  useEffect(() => setNatural(null), [hiSrc]);
  useEffect(() => {
    if (disabled) setZ({ z: 1, x: 0, y: 0 });
  }, [disabled]);

  /** Aggiorna subito anche `live`: due scatti di rotella nello stesso fotogramma non devono
   *  partire dalla stessa vista vecchia e perdersi uno zoom. */
  const apply = useCallback((v: View) => {
    live.current.view = v;
    setZ(v);
  }, []);

  const maxZoom = useCallback(() => {
    const { fit: f, natural: n } = live.current;
    return Math.max(8, n && f.w > 0 ? (MAX_REAL * n.w) / f.w : 8);
  }, []);

  const zoomTo = useCallback(
    (nz: number, cx: number, cy: number) => {
      const { stage: s, fit: f, view: v } = live.current;
      const next = Math.min(maxZoom(), Math.max(1, nz));
      if (next > 1.001) setWantHi(true);
      apply(zoomAround(v, next, cx, cy, s, f));
    },
    [maxZoom, apply],
  );
  const toFit = useCallback(() => {
    const { stage: s, fit: f } = live.current;
    apply(fitView(s, f));
  }, [apply]);

  // La rotella va agganciata a mano: React la registra "passive" e non potrebbe fermare lo scroll.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const { disabled: off, stage: s, fit: f, view: v } = live.current;
      if (off) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? s.h : 1;
      if (e.ctrlKey || e.metaKey) {
        // Il pizzico arriva con ctrlKey e deltaY piccolo; una rotella vera con 100 a scatto:
        // il tetto evita che uno scatto valga quasi 3x.
        const dy = Math.max(-50, Math.min(50, e.deltaY * unit));
        const r = el.getBoundingClientRect();
        zoomTo(v.z * Math.exp(-dy * 0.01), e.clientX - r.left, e.clientY - r.top);
        return;
      }
      // Senza tasti la rotella scorre: le tavole sono alte, e Maiusc gira lo scorrimento in orizzontale.
      const dx = (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * unit;
      const dy = (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * unit;
      apply(clampView({ z: v.z, x: v.x - dx, y: v.y - dy }, s, f));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomTo, apply]);

  // + - 0: nessun'altra scorciatoia della pagina li usa (← → [ ] g s f restano loro).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { disabled: off, stage: s, view: v } = live.current;
      if (off || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      // Solo se la foto e' davvero davanti: il flusso a tutto schermo usa gli stessi tasti per la
      // sua mappa, e sotto non deve zoomare niente.
      const el = stageRef.current;
      const r = el?.getBoundingClientRect();
      const hit = r && r.width > 0 ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
      if (!el || !hit || !el.contains(hit)) return;
      if (e.key === "+" || e.key === "=") zoomTo(v.z * STEP, s.w / 2, s.h / 2);
      else if (e.key === "-" || e.key === "_") zoomTo(v.z / STEP, s.w / 2, s.h / 2);
      else if (e.key === "0") toFit();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomTo, toFit]);

  /** I pixel veri servono al 100%: se il file grande non e' ancora arrivato, lo si aspetta. */
  const loadNatural = useCallback((): Promise<Box | null> => {
    const known = live.current.natural;
    if (known) return Promise.resolve(known);
    setWantHi(true);
    // Basta il caricamento, non la decodifica: le misure ci sono gia', e su una tavola da 8000 px
    // decodificarla una seconda volta ritardava il doppio clic di un secondo.
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const n = { w: img.naturalWidth, h: img.naturalHeight };
        // Subito in `live`: lo zoom che segue calcola il tetto (8 pixel veri) da queste misure.
        live.current.natural = n;
        setNatural(n);
        resolve(n);
      };
      img.onerror = () => resolve(null);
      img.src = hiSrc;
    });
  }, [hiSrc]);

  const onDoubleClick = (e: React.MouseEvent) => {
    if (live.current.disabled || isControl(e.target)) return;
    const r = stageRef.current!.getBoundingClientRect();
    const cx = e.clientX - r.left;
    const cy = e.clientY - r.top;
    if (live.current.view.z > 1.001) return toFit();
    void loadNatural().then((n) => {
      const f = live.current.fit;
      // 100% = un pixel della foto per pixel CSS. Una foto piu' piccola del riquadro si ingrandisce
      // comunque un po', se no il doppio clic non farebbe niente.
      const real = n && f.w > 0 ? n.w / f.w : 3;
      zoomTo(real > 1.05 ? real : 2, cx, cy);
    });
  };

  // Trascinare e pizzicare: eventi pointer, cosi' mouse, penna e dita passano dallo stesso codice.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ view: View; mid: { x: number; y: number }; dist: number } | null>(null);
  const startGesture = () => {
    const pts = [...pointers.current.values()];
    if (!pts.length) return void (gesture.current = null);
    const r = stageRef.current!.getBoundingClientRect();
    const mid = { x: avg(pts, "x") - r.left, y: avg(pts, "y") - r.top };
    const dist = spread(pts);
    gesture.current = { view: live.current.view, mid, dist };
  };
  const onPointerDown = (e: React.PointerEvent) => {
    if (disabled || isControl(e.target) || (e.pointerType === "mouse" && e.button !== 0)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    // Catturato sempre: un dito che si alza fuori dal riquadro deve comunque uscire dalla mappa,
    // se no il tocco dopo sembrerebbe un pizzico con un dito fantasma.
    stageRef.current?.setPointerCapture(e.pointerId);
    // Un dito solo da adattata e' "tieni premuto", non un trascinamento.
    if (pointers.current.size === 1 && !zoomed) return;
    cancelHold();
    startGesture();
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (!g) return;
    const pts = [...pointers.current.values()];
    const r = stageRef.current!.getBoundingClientRect();
    const mid = { x: avg(pts, "x") - r.left, y: avg(pts, "y") - r.top };
    const { stage: s, fit: f } = live.current;
    if (pts.length > 1 && g.dist > 0) {
      const nz = Math.min(maxZoom(), Math.max(1, (g.view.z * spread(pts)) / g.dist));
      if (nz > 1.001) setWantHi(true);
      // Il punto che era sotto le dita all'inizio segue il loro centro: zoom e spostamento insieme.
      const lx = (g.mid.x - g.view.x) / g.view.z;
      const ly = (g.mid.y - g.view.y) / g.view.z;
      apply(clampView({ z: nz, x: mid.x - nz * lx, y: mid.y - nz * ly }, s, f));
    } else {
      apply(clampView({ z: g.view.z, x: g.view.x + mid.x - g.mid.x, y: g.view.y + mid.y - g.mid.y }, s, f));
    }
  };
  const onPointerEnd = (e: React.PointerEvent) => {
    if (!pointers.current.delete(e.pointerId)) return;
    // Da due dita a una si continua a trascinare con quella rimasta, senza salti.
    if (gesture.current) startGesture();
  };

  // "Tieni premuto per l'originale", come prima ma con un attimo di ritardo.
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelHold = () => {
    if (holdTimer.current) clearTimeout(holdTimer.current);
    holdTimer.current = null;
    onHold(false);
  };
  const startHold = (multi: boolean) => {
    cancelHold();
    if (zoomed || multi) return;
    holdTimer.current = setTimeout(() => onHold(true), HOLD_MS);
  };
  useEffect(() => () => {
    if (holdTimer.current) clearTimeout(holdTimer.current);
  }, []);

  const hiShown = wantHi && hiLoaded === hiSrc;
  // The base layer falls back to its light preview if the full-size file fails, and is forced
  // visible when the graded preview fails, so there is always a real image on screen.
  const baseSrc = wantHi && usable(base.hiSrc) ? base.hiSrc : base.src;
  const baseVisible = base.visible || !usable(src);
  const boxStyle: React.CSSProperties =
    aspect > 0
      ? { width: fit.w * view.z, height: fit.h * view.z, transform: `translate(${view.x}px, ${view.y}px)` }
      : { width: "100%", height: "100%" };
  const img = "absolute inset-0 w-full h-full object-contain";
  const pct = natural && fit.w > 0 ? Math.round(((fit.w * view.z) / natural.w) * 100) : null;

  return (
    <div
      ref={stageRef}
      data-testid="zoom-stage"
      data-zoom={view.z.toFixed(3)}
      className={
        "relative flex-1 min-h-0 select-none overflow-hidden " +
        (disabled ? "" : zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in")
      }
      style={{ touchAction: disabled ? undefined : "none" }}
      onMouseDown={(e) => e.button === 0 && startHold(false)}
      onMouseUp={cancelHold}
      onMouseLeave={cancelHold}
      onTouchStart={(e) => startHold(e.touches.length > 1)}
      onTouchEnd={cancelHold}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onLostPointerCapture={onPointerEnd}
      onDoubleClick={onDoubleClick}
      title={title}
    >
      <div data-testid="zoom-box" className="absolute left-0 top-0 will-change-transform" style={boxStyle}>
        {usable(src) && (
          <img
            src={src}
            alt="anteprima gradata"
            className={img}
            draggable={false}
            onLoad={(e) => setAspect(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight)}
            onError={markFailed}
          />
        )}
        {wantHi && usable(hiSrc) && (
          <img
            src={hiSrc}
            alt="piena risoluzione"
            data-testid="zoom-hi"
            className={img + (hiShown ? "" : " opacity-0")}
            draggable={false}
            onLoad={(e) => {
              const i = e.currentTarget;
              setHiLoaded(i.getAttribute("src"));
              setNatural({ w: i.naturalWidth, h: i.naturalHeight });
            }}
            onError={markFailed}
          />
        )}
        {usable(baseSrc) && (
          <img
            src={baseSrc}
            alt="base"
            className={img + " transition-opacity " + (baseVisible ? "opacity-100" : "opacity-0")}
            draggable={false}
            // Without the graded preview the box would have no aspect ratio and zoom could not fit.
            onLoad={(e) => !aspect && setAspect(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight)}
            onError={markFailed}
          />
        )}
        {overlay && aspect > 0 && overlay({ w: fit.w * view.z, h: fit.h * view.z, x: view.x, y: view.y, stage })}
      </div>
      {zoomed && (
        <button
          type="button"
          onClick={toFit}
          title="Adatta ( 0 )"
          className="absolute top-2 right-2 z-20 h-7 px-2 rounded border border-neutral-500 bg-neutral-950/85 text-xs tabular-nums text-neutral-100 hover:border-neutral-200"
        >
          {pct != null ? `${pct}%` : `${view.z.toFixed(1)}×`} · adatta
        </button>
      )}
      {children}
    </div>
  );
}

/** Distanza fra le prime due dita (0 con una sola). */
function spread(pts: { x: number; y: number }[]) {
  const [a, b] = pts;
  return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
}

function avg(pts: { x: number; y: number }[], k: "x" | "y") {
  return pts.reduce((s, p) => s + p[k], 0) / pts.length;
}

/** Sui bottoni e sui link sopra la foto non si trascina: la cattura del puntatore ruberebbe il clic. */
function isControl(t: EventTarget | null) {
  return t instanceof Element && !!t.closest("button, a, input, textarea, select, label, [data-no-zoom]");
}
