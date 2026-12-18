import type { MarkColor } from "../../../../../shared/editPlan";

/** The hex of each mark colour: the same on the bar, the ruler, the piece and the curve. */
export const MARK_HEX: Record<MarkColor, string> = {
  orange: "#fb923c",
  yellow: "#facc15",
  sky: "#7dd3fc",
  green: "#4ade80",
  pink: "#f472b6",
  purple: "#c084fc",
};

export const MARK_COLOR_NAME: Record<MarkColor, string> = {
  orange: "arancio", yellow: "giallo", sky: "azzurro", green: "verde", pink: "rosa", purple: "viola",
};

/** The shortcuts always on view in the mark bar: the ones used every minute. */
export const BAR_KEYS: [string, string][] = [
  ["M", "mark musica"],
  ["⇧M", "mark clip"],
  ["; '", "mark ← →"],
  ["spazio", "play"],
  ["← →", "fotogramma"],
  ["b", "taglia"],
  ["⌘Z", "annulla"],
  ["?", "tutti i tasti"],
];
