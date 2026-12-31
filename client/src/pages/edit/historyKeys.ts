import { useEffect, useRef } from "react";

/**
 * ⌘Z / ⌘⇧Z / ⌘Y (Ctrl on Windows and Linux) and H for the History panel, listened to in
 * the CAPTURE phase on window. Two reasons, both seen on the drago:
 * - a number field of the inspector stops its keydown from bubbling (NumberField calls
 *   stopPropagation for its arrows), and the editor's bubbling listener also skipped any
 *   key typed into an input: with the focus left in "velocità", ⌘Z never reached the plan;
 * - the field's own text undo cannot help there: React rewrites the value on every
 *   keystroke, so the browser's undo stack has nothing to give back.
 * A field keeps ⌘Z for itself only while it holds text typed and not yet in the plan
 * (the piece's name before Enter): then it is the field's own undo that is meant.
 */

/** The keys panel's lines for the history (the rest is KEY_HELP in logic.ts). */
export const HISTORY_KEY_HELP: [string, string][] = [
  ["⌘Y · ctrl+Y", "rifai (anche ⇧⌘Z); con il focus su un campo numerico annulla il piano"],
  ["h", "cronologia: tutti i passi, clic su uno per tornarci"],
];

export type HistoryKey = "undo" | "redo" | "panel";

export type KeyLike = {
  key: string; code?: string; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean;
};

export function historyKey(e: KeyLike): HistoryKey | null {
  if (e.altKey) return null;
  const mod = !!(e.metaKey || e.ctrlKey);
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  // The physical key as a fallback: a layout that does not produce "z" on KeyZ.
  const z = k === "z" || e.code === "KeyZ";
  const y = k === "y" || e.code === "KeyY";
  if (mod && z) return e.shiftKey ? "redo" : "undo";
  if (mod && y && !e.shiftKey) return "redo";
  if (!mod && !e.shiftKey && k === "h") return "panel";
  return null;
}

export const isTextField = (el: EventTarget | null): el is HTMLInputElement | HTMLTextAreaElement | HTMLElement =>
  el instanceof HTMLElement && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);

/** Fields with text typed since focus that has NOT gone into the plan. */
const typed = new WeakSet<EventTarget>();
/** Each field gets a stable key while it lives: what groups a typed number into one step. */
const keys = new WeakMap<EventTarget, string>();
let nextKey = 1;

export function fieldGroup(el: Element | null): string | undefined {
  if (!isTextField(el)) return undefined;
  let k = keys.get(el);
  if (!k) { k = `field-${nextKey++}`; keys.set(el, k); }
  return k;
}

/** The plan took the field's text (its onChange applied it): ⌘Z belongs to the plan again. */
export function markCommitted(el: Element | null) {
  if (el) typed.delete(el);
}

export function useHistoryKeys(h: {
  undo: () => void; redo: () => void; panel: () => void; leaveField: () => void;
}) {
  const ref = useRef(h);
  ref.current = h;
  useEffect(() => {
    const onInput = (e: Event) => { if (isTextField(e.target)) typed.add(e.target!); };
    const onBlur = (e: FocusEvent) => {
      if (!isTextField(e.target)) return;
      typed.delete(e.target!);
      ref.current.leaveField();
    };
    const onKey = (e: KeyboardEvent) => {
      const k = historyKey(e);
      if (!k) return;
      const el = e.target;
      if (isTextField(el) && (k === "panel" || typed.has(el))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat && k === "panel") return;
      if (k === "undo") ref.current.undo();
      else if (k === "redo") ref.current.redo();
      else ref.current.panel();
    };
    window.addEventListener("input", onInput, true);
    window.addEventListener("focusout", onBlur, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("input", onInput, true);
      window.removeEventListener("focusout", onBlur, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);
}
