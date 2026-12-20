import { useCallback } from "react";

/**
 * The divider between two panels.
 *
 * The good widths depend on the screen and on what you are doing: somebody
 * looking for a shot wants a wide library, somebody comparing alternatives
 * wants a wide inspector, and on a laptop there is no room for both. So it is
 * dragged, and the size stays in the browser — it is a preference of whoever is
 * watching, not a property of the cut.
 *
 * The visible bar is thin, the grip is not: an invisible strip 2 px wider on
 * each side takes the pointer, so the zone you can grab is at least 9 px.
 * A double click puts the panel back to its default size (`onReset`).
 */

type Props = {
  /** "col" separates two columns (dragged horizontally), "row" two bands. */
  toward: "col" | "row";
  /** The current value in pixels. */
  value: number;
  /** What it is worth after dragging by `d` pixels: the caller decides the
   *  sign, because a handle to the right of a panel widens it by going right
   *  and the one on the left does the opposite. */
  compute: (value0: number, d: number) => number;
  onChange: (v: number) => void;
  /** Called once at the end of a drag that moved (a plain click is not a choice). */
  onEnd?: (v: number) => void;
  /** Double click: back to the default size. */
  onReset?: () => void;
  title?: string;
  testId?: string;
};

export default function Handle({ toward, value, compute, onChange, onEnd, onReset, title, testId }: Props) {
  const col = toward === "col";
  const down = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const target = e.currentTarget;
    const id = e.pointerId;
    // Capture: the drag keeps going when the pointer leaves the window or crosses an
    // iframe/canvas that would otherwise swallow the move and the release.
    try { target.setPointerCapture(id); } catch { /* synthetic events have no live pointer */ }
    const p0 = col ? e.clientX : e.clientY;
    const v0 = value;
    let last = v0;
    let moved = false;
    // The cursor stays a resize cursor over every panel the pointer crosses.
    const prev = { cursor: document.body.style.cursor, select: document.body.style.userSelect };
    document.body.style.cursor = col ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      const p = col ? ev.clientX : ev.clientY;
      if (p !== p0) moved = true;
      last = compute(v0, p - p0);
      onChange(last);
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      document.body.style.cursor = prev.cursor;
      document.body.style.userSelect = prev.select;
      try { target.releasePointerCapture(id); } catch { /* already released */ }
      if (moved) onEnd?.(last);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }, [col, value, compute, onChange, onEnd]);

  return (
    <div
      onPointerDown={down}
      onDoubleClick={onReset}
      title={onReset ? `${title ?? ""}${title ? " · " : ""}doppio clic: misura predefinita` : title}
      role="separator"
      aria-orientation={col ? "vertical" : "horizontal"}
      data-testid={testId}
      className={`relative shrink-0 group bg-neutral-900 hover:bg-neutral-600 transition-colors touch-none
                  flex items-center justify-center
                  ${col ? "w-[5px] cursor-col-resize" : "h-[6px] cursor-row-resize"}`}>
      {/* The grip: wider than the bar, on top of the neighbours' edges. */}
      <div aria-hidden className={`absolute z-10 ${col ? "inset-y-0 -inset-x-[2px]" : "inset-x-0 -inset-y-[2px]"}`} />
      <div className={`bg-neutral-700 group-hover:bg-neutral-300 rounded-full
                       ${col ? "w-[2px] h-8" : "h-[2px] w-10"}`} />
    </div>
  );
}
