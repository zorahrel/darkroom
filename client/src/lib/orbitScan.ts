// Scansione «a orbita»: lui sta fermo, l'amico gli gira intorno con la
// fotocamera posteriore. Qui c'e' solo la logica pura (posa, celle della
// cupola, indicazione da dare), cosi' si prova senza fotocamera.
//
// Convenzioni, le stesse scritte in scan.json:
// - yaw = dove sta la fotocamera attorno alla testa, in gradi; positivo = alla
//   SINISTRA di lui (la fotocamera vede la sua guancia sinistra). Per l'amico,
//   che lo guarda in faccia, la sinistra di lui e' la propria destra: sulla
//   mappa il positivo sta a destra.
// - pitch = altezza della fotocamera rispetto agli occhi; positivo = sopra.
// - Entrambi relativi alla posa presa all'inizio (amico davanti, all'altezza
//   degli occhi): conta dove sta il telefono rispetto al suo sguardo.

export type OrbitPose = { yaw: number; pitch: number; roll: number };

const DEG = 180 / Math.PI;

/** Posa della fotocamera rispetto alla testa, dalla matrice di trasformazione
 *  del volto di MediaPipe (4x4, colonne di seguito, come la legge three.js).
 *  Spazio della fotocamera: x a destra nell'immagine, y in su, z verso chi
 *  guarda; il modello del volto guarda verso +z. La terza colonna e' quindi
 *  la direzione del naso, la seconda il «su» della testa. */
export function orbitPoseFromMatrix(m: ArrayLike<number>): OrbitPose {
  const fx = m[8]!, fy = m[9]!, fz = m[10]!;
  const ux = m[4]!, uy = m[5]!;
  // Amico alla sinistra di lui: il naso punta verso la sinistra dell'immagine
  // (fx < 0), quindi il segno si inverte.
  const yaw = -Math.atan2(fx, fz) * DEG;
  // Telefono sopra gli occhi: la testa sembra guardare in giu' (fy < 0).
  const pitch = Math.atan2(-fy, Math.hypot(fx, fz)) * DEG;
  const roll = Math.atan2(ux, uy) * DEG;
  return { yaw, pitch, roll };
}

export type Band = { id: "occhi" | "sopra" | "sotto"; label: string; center: number; min: number; max: number };

/** Tre fasce di altezza: all'altezza degli occhi, sopra (~+20°), sotto (~-15°).
 *  In ordine di cattura: prima il giro che serve di piu'. */
export const BANDS: Band[] = [
  { id: "occhi", label: "occhi", center: 0, min: -7, max: 9 },
  { id: "sopra", label: "sopra", center: 20, min: 9, max: 35 },
  { id: "sotto", label: "sotto", center: -15, min: -28, max: -7 },
];

export const YAW_STEP = 20;
/** Centri delle colonne: -80…+80 ogni 20°, coprono da -90 a +90. */
export const YAW_CENTERS = Array.from({ length: 9 }, (_, i) => -80 + i * YAW_STEP);

export type Cell = { id: string; band: Band["id"]; yaw: number; yawMin: number; yawMax: number };

export const CELLS: Cell[] = BANDS.flatMap((b) =>
  YAW_CENTERS.map((y) => ({ id: `${b.id}${y}`, band: b.id, yaw: y, yawMin: y - YAW_STEP / 2, yawMax: y + YAW_STEP / 2 })),
);

export function bandOf(pitch: number): Band | null {
  return BANDS.find((b) => pitch >= b.min && pitch < b.max) ?? null;
}

export function cellAt(yaw: number, pitch: number): Cell | null {
  const b = bandOf(pitch);
  if (!b || yaw < -90 || yaw > 90) return null;
  const col = Math.min(8, Math.floor((yaw + 90) / YAW_STEP));
  return CELLS.find((c) => c.band === b.id && c.yaw === YAW_CENTERS[col]) ?? null;
}

/** La prossima cella vuota: si chiude una fascia prima di passare alla
 *  successiva (come i tre giri di Object Capture), e dentro la fascia si va
 *  alla piu' vicina, cosi' l'amico fa un arco continuo e non avanti e indietro. */
export function nextCell(pose: Pick<OrbitPose, "yaw">, filled: ReadonlySet<string>): Cell | null {
  for (const b of BANDS) {
    const empty = CELLS.filter((c) => c.band === b.id && !filled.has(c.id));
    if (!empty.length) continue;
    // a parita' di distanza vince la sinistra di lui: una scelta fissa, non a caso
    return empty.sort((a, c) => Math.abs(a.yaw - pose.yaw) - Math.abs(c.yaw - pose.yaw) || c.yaw - a.yaw)[0]!;
  }
  return null;
}

/** Testa e spalle nell'inquadratura. Si misura l'altezza del viso (fronte →
 *  mento) sul lato corto del fotogramma, non la larghezza: di profilo la
 *  larghezza cala di un terzo e manderebbe l'amico ad avvicinarsi a ogni
 *  lato. Con l'ottica principale dell'iPhone a un metro vale circa 0,24. */
export const DISTANCE = { tooClose: 0.33, tooFar: 0.15 };

export const LIMITS = {
  /** Luminanza media del viso sotto cui e' troppo buio. */
  minBrightness: 50,
  /** Telefono storto oltre questi gradi. */
  maxRoll: 12,
  /** Gradi al secondo attorno alla testa (o del giroscopio) oltre cui si dice «più piano». */
  tooFast: 35,
  /** Sotto questi si scatta. */
  stillEnough: 20,
  /** Nitidezza minima rispetto a quella presa da fermi all'inizio. */
  sharpRatio: 0.6,
};

export type GuideInput = {
  pose: OrbitPose | null;
  /** Altezza del viso / lato corto del fotogramma. */
  faceSize: number;
  /** Centro del viso, coordinate normalizzate. */
  faceCenter: { x: number; y: number };
  brightness: number;
  sharpness: number;
  /** Nitidezza di riferimento; 0 = non ancora nota. */
  sharpRef: number;
  /** Velocita' attorno alla testa, gradi al secondo. */
  speed: number;
  /** Rotazione del telefono dal giroscopio, gradi al secondo; null se Safari non la da'. */
  shake: number | null;
  filled: ReadonlySet<string>;
  /** Falso nella prova col video: un selfie non ha la distanza di un metro. */
  checkDistance?: boolean;
};

export type Arrow = "left" | "right" | "up" | "down";

export type Guide = {
  /** block: non si puo' scattare finche' non si risolve · fix: aggiusta · move: vai verso la cella · hold: fermo, si scatta · done */
  kind: "block" | "fix" | "move" | "hold" | "done";
  text: string;
  arrow: Arrow | null;
  cell: Cell | null;
  target: Cell | null;
  capture: boolean;
};

/** L'unica indicazione da dare adesso, in ordine di quanto blocca: chi cammina
 *  attorno a una persona col telefono in mano ne legge una, non un elenco. */
export function guide(q: GuideInput): Guide {
  const g = (kind: Guide["kind"], text: string, extra: Partial<Guide> = {}): Guide => ({
    kind,
    text,
    arrow: null,
    cell: null,
    target: null,
    capture: false,
    ...extra,
  });
  if (!q.pose) return g("block", "Non vedo il viso: inquadralo");
  if (q.brightness < LIMITS.minBrightness) return g("block", "Troppo buio: serve più luce sul viso");
  if (q.checkDistance !== false) {
    if (q.faceSize > DISTANCE.tooClose) return g("fix", "Allontanati: devono entrare le spalle");
    if (q.faceSize < DISTANCE.tooFar) return g("fix", "Avvicinati");
  }
  if (Math.abs(q.faceCenter.x - 0.5) > 0.25 || q.faceCenter.y < 0.12 || q.faceCenter.y > 0.75) {
    return g("fix", "Tieni il viso al centro");
  }
  if (Math.abs(q.pose.roll) > LIMITS.maxRoll) return g("fix", "Tienilo dritto");
  if (q.speed > LIMITS.tooFast || (q.shake ?? 0) > LIMITS.tooFast) return g("fix", "Più piano");

  const target = nextCell(q.pose, q.filled);
  if (!target) return g("done", "Fatto: copertura completa");
  const cell = cellAt(q.pose.yaw, q.pose.pitch);
  if (cell && !q.filled.has(cell.id)) {
    const still = q.speed < LIMITS.stillEnough && (q.shake ?? 0) < LIMITS.stillEnough;
    const sharp = q.sharpRef <= 0 || q.sharpness >= q.sharpRef * LIMITS.sharpRatio;
    if (still && sharp) return g("hold", "Fermo così…", { cell, target: cell, capture: true });
    return g("hold", "Fermo un attimo", { cell, target: cell });
  }
  const band = BANDS.find((b) => b.id === target.band)!;
  if (q.pose.pitch < band.min) return g("move", "Alza il telefono", { arrow: "up", cell, target });
  if (q.pose.pitch >= band.max) return g("move", "Abbassati un po'", { arrow: "down", cell, target });
  // la sinistra di lui e' la destra dell'amico: la freccia punta a destra
  return target.yaw > q.pose.yaw
    ? g("move", "Gira verso la sua sinistra", { arrow: "right", cell, target })
    : g("move", "Gira verso la sua destra", { arrow: "left", cell, target });
}

/** Nome parlante del fotogramma: dice da dove e' stato preso. */
export function frameName(yaw: number, pitch: number): string {
  return `yaw${Math.round(yaw)}_pitch${Math.round(pitch)}`;
}

/** Posizione sulla mappa (vista dall'alto, lui al centro, l'amico davanti in
 *  basso): yaw 0 in basso, la sinistra di lui a destra. r in unita' della mappa. */
export function mapPoint(yaw: number, r: number): { x: number; y: number } {
  const a = (yaw * Math.PI) / 180;
  return { x: Math.sin(a) * r, y: Math.cos(a) * r };
}

/** Raggio della fascia sulla mappa: dall'alto, piu' la fotocamera sale piu' e'
 *  vicina al centro. */
export const BAND_RADIUS: Record<Band["id"], number> = { sopra: 46, occhi: 66, sotto: 86 };

export function pitchRadius(pitch: number): number {
  // interpolazione lineare fra i centri delle fasce, limitata alla cupola
  const p = Math.max(-28, Math.min(35, pitch));
  if (p >= 0) return 66 - (p / 20) * 20;
  return 66 + (-p / 15) * 20;
}
