import { useEffect, useState } from "react";

/**
 * A number field that commits on Enter, on blur and on each arrow press, never on every
 * keystroke: what is typed is ONE undo step, and "1,8" (comma) is read as 1.8.
 * Esc puts back the current value.
 */
export default function CurveNumber({ value, onCommit, step, digits = 2, disabled, width = 64, testId, label, title }: {
  value: number | null;
  onCommit: (v: number) => void;
  /** Arrow step for the current value (Shift: ten of them). */
  step: (v: number) => number;
  digits?: number;
  disabled?: boolean;
  width?: number;
  testId?: string;
  label: string;
  title?: string;
}) {
  const shown = value === null ? "" : value.toFixed(digits).replace(".", ",");
  const [text, setText] = useState(shown);
  const [editing, setEditing] = useState(false);
  useEffect(() => { if (!editing) setText(shown); }, [shown, editing]);

  const parse = (s: string) => Number(s.trim().replace(",", "."));
  const commit = () => {
    setEditing(false);
    const n = parse(text);
    if (value === null || !Number.isFinite(n) || text.trim() === "") { setText(shown); return; }
    if (Math.abs(n - value) > 1e-9) onCommit(n);
    else setText(shown);
  };

  return (
    <input
      type="text" inputMode="decimal" aria-label={label} title={title} data-testid={testId}
      disabled={disabled || value === null} value={text}
      // No point picked: a dash, not an empty box that looks broken.
      placeholder={value === null ? "—" : undefined}
      onFocus={(e) => { setEditing(true); e.currentTarget.select(); }}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        // The editor's keys (space, J K L, arrows) must not fire while typing here.
        e.stopPropagation();
        if (e.key === "Enter") { e.preventDefault(); commit(); (e.currentTarget as HTMLInputElement).blur(); }
        else if (e.key === "Escape") { e.preventDefault(); setEditing(false); setText(shown); (e.currentTarget as HTMLInputElement).blur(); }
        else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && value !== null) {
          e.preventDefault();
          const base = Number.isFinite(parse(text)) ? parse(text) : value;
          const d = step(base) * (e.shiftKey ? 10 : 1) * (e.key === "ArrowUp" ? 1 : -1);
          const next = Math.round((base + d) * 10 ** digits) / 10 ** digits;
          setText(next.toFixed(digits).replace(".", ","));
          onCommit(next);
        }
      }}
      style={{ width }}
      className="rounded-sm border border-neutral-700 bg-neutral-950 px-1.5 py-0.5 text-[11px] text-neutral-100 tabular-nums
                 outline-none focus:border-[#e8974a] placeholder:text-neutral-400 disabled:opacity-60 disabled:cursor-not-allowed"
    />
  );
}
