import { db } from "./db.ts";

/**
 * Difetti segnati da un agente su una versione: riquadri numerati con un'etichetta, in pixel
 * dell'immagine della versione. Il client li disegna sopra la foto, cosi' Attilio li vede
 * dentro Darkroom senza leggere la chat ne' aprire «annota».
 */
export type Mark = { n: number; x0: number; y0: number; x1: number; y1: number; label: string };

/** Valida e normalizza; null se l'input non e' una lista di riquadri sensati. */
export function parseMarks(raw: unknown): Mark[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: Mark[] = [];
  for (const [i, m] of raw.entries()) {
    if (!m || typeof m !== "object") return null;
    const r = m as Record<string, unknown>;
    const xs = [r.x0, r.y0, r.x1, r.y1].map(Number);
    if (xs.some((v) => !Number.isFinite(v) || v < 0)) return null;
    const [x0, y0, x1, y1] = xs as [number, number, number, number];
    if (x1 <= x0 || y1 <= y0) return null;
    const label = String(r.label ?? "").trim();
    if (!label) return null;
    const n = r.n == null ? i + 1 : Number(r.n);
    if (!Number.isInteger(n) || n <= 0) return null;
    out.push({ n, x0: Math.round(x0), y0: Math.round(y0), x1: Math.round(x1), y1: Math.round(y1), label });
  }
  return out;
}

/** Inserisce un'annotazione con soli riquadri (nessun PNG) nel DB del progetto corrente. */
export function insertMarksAnnotation(opts: {
  photo_id: string;
  version_number: number;
  marks: Mark[];
  note?: string;
  author?: string;
}): number {
  const ins = db().run(
    `INSERT INTO annotations (photo_id, version_number, ref_file, image_path, note, marks, author, created_at)
     VALUES (?, ?, NULL, '', ?, ?, ?, ?)`,
    [
      opts.photo_id,
      opts.version_number,
      (opts.note ?? "").trim(),
      JSON.stringify(opts.marks),
      opts.author?.trim() || "agent",
      Date.now(),
    ],
  );
  return Number(ins.lastInsertRowid);
}
