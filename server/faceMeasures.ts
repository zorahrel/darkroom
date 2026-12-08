// Le misure del viso: quali landmark della Face Mesh e cosa rappresentano.
// Solo dati, nessun import: le usa il server per le proporzioni e la pagina di
// scansione per disegnarle sul frontale, e devono essere le stesse.

/** Ogni misura: due landmark e cosa sono. Gli indici sono quelli della Face Mesh
 *  canonica di MediaPipe. */
export const MEASURES: { key: string; a: number; b: number; what: string; axis?: "x" | "y" }[] = [
  { key: "larghezza_zigomi", a: 234, b: 454, what: "larghezza del viso agli zigomi" },
  { key: "larghezza_mandibola", a: 172, b: 397, what: "larghezza del viso agli angoli della mandibola" },
  { key: "occhi_mento", a: -1, b: 152, what: "dalla linea delle pupille al mento", axis: "y" },
  { key: "fronte_mento", a: 10, b: 152, what: "dal punto alto della fronte (non l'attaccatura) al mento", axis: "y" },
  { key: "lunghezza_naso", a: 168, b: 2, what: "dalla radice del naso alla base delle narici", axis: "y" },
  { key: "larghezza_naso", a: 64, b: 294, what: "larghezza delle ali del naso" },
  { key: "larghezza_bocca", a: 61, b: 291, what: "da un angolo all'altro della bocca" },
  { key: "altezza_labbra", a: 0, b: 17, what: "dal bordo alto del labbro superiore al bordo basso dell'inferiore", axis: "y" },
  { key: "naso_labbro", a: 2, b: 0, what: "dalla base delle narici al labbro superiore (filtro)", axis: "y" },
  { key: "bocca_mento", a: 17, b: 152, what: "dal labbro inferiore al mento", axis: "y" },
  { key: "angoli_interni_occhi", a: 133, b: 362, what: "fra gli angoli interni degli occhi" },
  { key: "angoli_esterni_occhi", a: 33, b: 263, what: "fra gli angoli esterni degli occhi" },
  { key: "occhio_larghezza_sx_foto", a: 33, b: 133, what: "larghezza dell'occhio a sinistra nella foto" },
  { key: "occhio_larghezza_dx_foto", a: 362, b: 263, what: "larghezza dell'occhio a destra nella foto" },
  { key: "occhio_apertura_sx_foto", a: 159, b: 145, what: "apertura dell'occhio a sinistra nella foto", axis: "y" },
  { key: "occhio_apertura_dx_foto", a: 386, b: 374, what: "apertura dell'occhio a destra nella foto", axis: "y" },
  { key: "sopracciglio_occhio_sx_foto", a: 52, b: 159, what: "dal bordo basso del sopracciglio alla palpebra, a sinistra nella foto", axis: "y" },
  { key: "sopracciglio_occhio_dx_foto", a: 282, b: 386, what: "dal bordo basso del sopracciglio alla palpebra, a destra nella foto", axis: "y" },
];

/** Coppie simmetriche (sinistra nella foto, destra nella foto). */
export const PAIRS: { key: string; l: number; r: number }[] = [
  { key: "zigomi", l: 234, r: 454 },
  { key: "mandibola", l: 172, r: 397 },
  { key: "angoli_esterni_occhi", l: 33, r: 263 },
  { key: "angoli_interni_occhi", l: 133, r: 362 },
  { key: "ali_naso", l: 64, r: 294 },
  { key: "angoli_bocca", l: 61, r: 291 },
  { key: "sopracciglia", l: 105, r: 334 },
];

/** La linea mediana: fronte, naso, labbra, mento. */
export const MIDLINE = [10, 151, 9, 8, 168, 6, 197, 195, 5, 4, 1, 2, 164, 0, 13, 14, 17, 18, 200, 199, 175, 152];

export const IRIS_R = 468;
export const IRIS_L = 473;
