/**
 * A history step's label read for the panel: what changed first, the piece apart.
 *
 * The labels name the piece in the middle («curva di «volo → attacco → combattimento»:
 * punto a 2×»): on a 320 px row every step of the same piece was cut at the same place,
 * on the piece's name, and the rows all read alike. The panel shows the change on the
 * first line and the piece on the second; the stored label stays as it is (the server
 * keeps it, undo titles use it).
 */
export type StepTitle = { what: string; piece: string | null };

// The last «name» introduced by di/su/da/a/alla/della (the piece), with that word.
const PIECE = /\s+(?:di|su|da|a|alla|della|dalla|sulla)\s+«([^«»]+)»(?!.*«)/;

export function stepTitle(label: string): StepTitle {
  const m = PIECE.exec(label);
  if (!m) return { what: label, piece: null };
  const what = (label.slice(0, m.index) + label.slice(m.index + m[0].length))
    .replace(/\s+([:,])/g, "$1")
    .replace(/:\s*·/g, " ·")
    .replace(/\s{2,}/g, " ")
    .trim();
  return { what: what || label, piece: m[1]! };
}

/** «1 pezzo», «3 pezzi». */
export const piecesLabel = (n: number) => (n === 1 ? "1 pezzo" : `${n} pezzi`);
