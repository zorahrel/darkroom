import { useEffect, useState } from "react";
import { api } from "../../api/client";
import type { AnnotationMark } from "../../api/types";
import type { OverlayBox } from "./ZoomStage";

/**
 * I difetti che un agente ha segnato su una versione (annotazione author='agent' con marks),
 * disegnati sopra la foto: Attilio li vede dove sono, senza leggere la chat ne' aprire «annota».
 * Le annotazioni disegnate da lui (PNG) restano nel loro livello e qui non entrano.
 */

/** Altezza di un'etichetta sullo schermo, per impilarle senza sovrapporle. */
const LABEL_H = 20;
/** Sotto questa larghezza un'etichetta accanto al riquadro non si legge: va sotto il riquadro. */
const LABEL_MIN_W = 90;
const LABEL_MAX_W = 200;

export type AgentMarks = { marks: AnnotationMark[]; note: string; size: { w: number; h: number } | null };

/** La piu' recente annotazione agent con riquadri sulla versione, e i pixel veri dell'immagine. */
export function useAgentMarks(photoId: string, versionNumber: number | null, src: string | null): AgentMarks | null {
  const [found, setFound] = useState<{ marks: AnnotationMark[]; note: string } | null>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    setFound(null);
    if (versionNumber == null) return;
    let alive = true;
    api
      .annotations({ photo_id: photoId, version_number: versionNumber })
      .then((r) => {
        // Il server le ordina dalla piu' recente: la prima agent con riquadri e' quella valida.
        const a = r.annotations.find((x) => x.author === "agent" && x.marks?.length);
        if (alive) setFound(a ? { marks: a.marks!, note: a.note } : null);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [photoId, versionNumber]);
  // I riquadri sono in pixel del file della versione; l'anteprima e' ridotta, quindi la misura
  // si legge dal file vero (lo stesso che lo zoom carica comunque).
  useEffect(() => {
    setSize(null);
    if (!src || !found) return;
    const img = new Image();
    img.onload = () => setSize({ w: img.naturalWidth, h: img.naturalHeight });
    img.src = src;
    return () => {
      img.onload = null;
    };
  }, [src, found]);
  return found ? { ...found, size } : null;
}

/** Riquadri, numeri ed etichette dentro il riquadro zoomabile: seguono zoom e spostamento. */
export function DefectOverlay({
  marks,
  size,
  box,
  active,
}: {
  marks: AnnotationMark[];
  size: { w: number; h: number };
  /** Immagine a schermo (zoom compreso), suo spostamento e riquadro visibile. */
  box: OverlayBox;
  /** Numero del riquadro evidenziato dall'elenco, o null. */
  active: number | null;
}) {
  const sx = box.w / size.w;
  const sy = box.h / size.h;
  // I cerchi stanno sopra le etichette (z-10): un'etichetta vicina non nasconde mai un numero.
  // Etichette fuori dal riquadro, verso il bordo piu' vicino della foto. Se li' lo schermo non
  // ha posto (layout stretto: a 390 px l'etichetta partiva da x=-37), l'etichetta va sotto il
  // riquadro, larga quanto resta fino al bordo. Su ogni lato si impilano dall'alto.
  type Place = { side: boolean; top: number; style: React.CSSProperties };
  const places = new Map<number, Place>();
  for (const m of marks) {
    const side = (m.x0 + m.x1) / 2 < size.w / 2;
    // A sinistra piu' stacco: il cerchio del numero sporge 10 px dall'angolo in alto a sinistra.
    const room = side ? box.x + m.x0 * sx - 14 - 4 : box.stage.w - (box.x + m.x1 * sx + 6) - 4;
    if (room >= LABEL_MIN_W) {
      const maxWidth = Math.min(LABEL_MAX_W, room);
      places.set(m.n, {
        side,
        top: m.y0 * sy,
        style: side ? { right: box.w - m.x0 * sx + 14, maxWidth } : { left: m.x1 * sx + 6, maxWidth },
      });
    } else {
      const maxWidth = Math.max(LABEL_MIN_W, Math.min(LABEL_MAX_W, side ? box.stage.w - (box.x + m.x0 * sx) - 4 : box.x + m.x1 * sx - 4));
      places.set(m.n, {
        side,
        top: m.y1 * sy + 4,
        style: side ? { left: m.x0 * sx, maxWidth } : { right: box.w - m.x1 * sx, maxWidth },
      });
    }
  }
  const tops = new Map<number, number>();
  for (const side of [true, false]) {
    let bottom = -Infinity;
    marks
      .filter((m) => places.get(m.n)!.side === side)
      .sort((a, b) => places.get(a.n)!.top - places.get(b.n)!.top)
      .forEach((m) => {
        const t = Math.max(places.get(m.n)!.top, bottom + 2);
        tops.set(m.n, t);
        bottom = t + LABEL_H;
      });
  }
  return (
    <div className="absolute inset-0 pointer-events-none" data-testid="defect-overlay">
      {marks.map((m) => {
        const on = active === m.n;
        const dim = active != null && !on;
        return (
          <div key={m.n} className={dim ? "opacity-35" : undefined}>
            <div
              data-testid={`defect-box-${m.n}`}
              className={
                "absolute rounded-[2px] border-red-500 " +
                (on ? "border-2 bg-red-500/15" : "border-[1.5px]")
              }
              style={{ left: m.x0 * sx, top: m.y0 * sy, width: (m.x1 - m.x0) * sx, height: (m.y1 - m.y0) * sy }}
            >
              <span className="absolute -left-2.5 -top-2.5 z-10 grid h-5 w-5 place-items-center rounded-full bg-red-600 text-[11px] font-semibold tabular-nums text-white shadow">
                {m.n}
              </span>
            </div>
            <span
              className={
                "absolute truncate rounded px-1.5 text-[11px] leading-5 text-neutral-100 " +
                (on ? "bg-red-700/90" : "bg-black/75")
              }
              style={{ top: tops.get(m.n), ...places.get(m.n)!.style }}
            >
              <b className="mr-1 tabular-nums text-red-300">{m.n}</b>
              {m.label}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** Elenco numerato delle etichette, nel pannello accanto alla foto (sopra la coprirebbe):
 *  passandoci sopra si evidenzia il riquadro. */
export function DefectList({
  marks,
  note,
  onHover,
  placement,
}: {
  marks: AnnotationMark[];
  note: string;
  onHover: (n: number | null) => void;
  /** «rail»: nel pannello a destra, che c'e' solo da lg in su (nel foglio mobile sarebbe un
   *  doppione). «below»: sotto la foto, solo sotto lg, dove il pannello e' nascosto. */
  placement: "rail" | "below";
}) {
  return (
    <div
      data-testid={`defect-list-${placement}`}
      className={
        placement === "rail"
          ? "hidden lg:block border-t border-neutral-800 pb-2"
          : "lg:hidden shrink-0 max-h-[30dvh] overflow-y-auto border-t border-neutral-800 bg-neutral-950 pb-1"
      }
      onMouseLeave={() => onHover(null)}
    >
      {/* Stessa intestazione di «Pipeline · N passi», sopra. */}
      <div className="px-3 pt-2.5 pb-1 text-[10px] font-medium uppercase tracking-wider text-neutral-500">
        Difetti trovati dall'agente · {marks.length}{note ? ` · ${note}` : ""}
      </div>
      <ol className="px-2 text-sm text-neutral-200">
        {marks.map((m) => (
          <li
            key={m.n}
            className="flex gap-2 rounded px-1 py-1 hover:bg-red-500/15"
            onMouseEnter={() => onHover(m.n)}
            // Al tocco non c'e' hover: il tap evidenzia il riquadro.
            onClick={() => onHover(m.n)}
          >
            <span className="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full bg-red-600 text-[10px] font-semibold tabular-nums text-white">
              {m.n}
            </span>
            <span>{m.label}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
