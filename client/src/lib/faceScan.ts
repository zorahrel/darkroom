// Geometria della scansione del volto: posa della testa dai landmark di
// MediaPipe, gli angoli da raccogliere e i controlli di qualita' del fotogramma.
// Funzioni pure, niente DOM: la pagina le usa sul video dal vivo, i test su
// landmark fissi.
//
// Perche' la posa viene dai landmark e non dalla matrice di trasformazione che
// MediaPipe restituisce: i segni della matrice (specchio, assi) si verificano
// solo con una testa che gira davvero, mentre tre punti della mesh danno la
// normale del viso con convenzioni leggibili — x verso destra nell'immagine,
// y in giu', z negativo verso la fotocamera.

export type Landmark = { x: number; y: number; z: number };

export type Pose = {
  /** Gradi. Positivo = la testa gira verso la PROPRIA sinistra, cioe' il naso
   *  punta a destra nell'immagine non specchiata. */
  yaw: number;
  /** Gradi. Positivo = sguardo in su. */
  pitch: number;
};

// Indici della Face Mesh di MediaPipe (478 punti con le iridi).
export const LM = {
  cheekR: 234, // zigomo destro della persona = sinistra dell'immagine
  cheekL: 454,
  forehead: 10,
  chin: 152,
  noseTip: 1,
  irisR: 468, // pupilla dell'occhio destro della persona
  irisL: 473,
} as const;

type V3 = [number, number, number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const deg = (r: number) => (r * 180) / Math.PI;

/** Landmark in pixel. z e' normalizzata come x (documentazione MediaPipe), quindi
 *  prende anche lei la larghezza: senza, un fotogramma 16:9 schiaccia la
 *  profondita' e lo yaw si legge piu' piccolo di quello che e'. */
function px(l: Landmark, w: number, h: number): V3 {
  return [l.x * w, l.y * h, l.z * w];
}

/** Posa della testa dalla normale del viso (zigomo-zigomo × mento-fronte). */
export function poseFromLandmarks(lm: Landmark[], w: number, h: number): Pose {
  const right = sub(px(lm[LM.cheekL]!, w, h), px(lm[LM.cheekR]!, w, h));
  const up = sub(px(lm[LM.forehead]!, w, h), px(lm[LM.chin]!, w, h));
  const n = cross(right, up);
  const len = Math.hypot(n[0], n[1], n[2]) || 1;
  const [nx, ny, nz] = [n[0] / len, n[1] / len, n[2] / len];
  return {
    yaw: deg(Math.atan2(nx, -nz)),
    pitch: deg(Math.atan2(-ny, Math.hypot(nx, nz))),
  };
}

export type Target = {
  id: string;
  yaw: number;
  pitch: number;
  /** Etichetta leggibile, usata anche nei nomi dei file delle reference. */
  label: string;
};

/** Gli angoli da raccogliere. Profili fino a ~60°, su e giu' fino a ~20°, le
 *  diagonali in mezzo: lo stesso giro che fa disegnare Face ID, scritto come
 *  punti perche' «finito» sia un conteggio e non un'impressione. */
export const TARGETS: Target[] = (() => {
  const t: Target[] = [];
  const side = (y: number) => (y > 0 ? "sx" : "dx");
  const vert = (p: number) => (p > 0 ? "su" : "giu");
  for (const y of [15, 30, 45, 60]) {
    for (const s of [1, -1]) t.push({ id: `y${s * y}`, yaw: s * y, pitch: 0, label: `girato-${side(s)}-${y}` });
  }
  for (const p of [12, 20]) {
    for (const s of [1, -1]) t.push({ id: `p${s * p}`, yaw: 0, pitch: s * p, label: `${vert(s)}-${p}` });
  }
  for (const [y, p] of [
    [25, 15],
    [45, 12],
  ] as const) {
    for (const sy of [1, -1]) {
      for (const sp of [1, -1]) {
        t.push({
          id: `y${sy * y}p${sp * p}`,
          yaw: sy * y,
          pitch: sp * p,
          label: `girato-${side(sy)}-${y}-${vert(sp)}-${p}`,
        });
      }
    }
  }
  return t;
})();

/** Quanti fotogrammi frontali tiene la fase di centratura. */
export const FRONTAL_FRAMES = 6;

export const TOLERANCE = { yaw: 6, pitch: 5 };

/** L'angolo su cui cade la posa, se c'e' (e non e' gia' preso). */
export function matchTarget(pose: Pose, done: ReadonlySet<string>): Target | null {
  let best: Target | null = null;
  let bestD = Infinity;
  for (const t of TARGETS) {
    if (done.has(t.id)) continue;
    const dy = Math.abs(pose.yaw - t.yaw);
    const dp = Math.abs(pose.pitch - t.pitch);
    if (dy > TOLERANCE.yaw || dp > TOLERANCE.pitch) continue;
    const d = dy / TOLERANCE.yaw + dp / TOLERANCE.pitch;
    if (d < bestD) {
      bestD = d;
      best = t;
    }
  }
  return best;
}

/** Dove punta il naso SULLO SCHERMO, con l'anteprima specchiata come un selfie:
 *  angolo in radianti (0 = destra, π/2 = giu') e un'ampiezza in cui 1 e' il
 *  bordo del cerchio (60° di lato, 20° su/giu'). */
export function screenDirection(pose: Pose): { angle: number; amount: number } {
  // Specchio: una testa girata verso la propria sinistra (yaw > 0) punta a
  // sinistra dello schermo, proprio come in uno specchio.
  const dx = -pose.yaw / 60;
  const dy = -pose.pitch / 20;
  return { angle: Math.atan2(dy, dx), amount: Math.hypot(dx, dy) };
}

/** Indice della tacca dell'anello per una direzione, con `n` tacche. */
export function ringTick(angle: number, n: number): number {
  const a = (angle + 2 * Math.PI) % (2 * Math.PI);
  return Math.round((a / (2 * Math.PI)) * n) % n;
}

/** Posizione sull'anello di un angolo (per accendere le tacche quando e' preso). */
export function targetTick(t: Target, n: number): number {
  return ringTick(screenDirection({ yaw: t.yaw, pitch: t.pitch }).angle, n);
}

/** Varianza del laplaciano su un'immagine grigia: il classico indice di nitidezza.
 *  Il valore assoluto dipende dal contenuto, quindi si confronta con i frontali
 *  della stessa persona, mai con un numero fisso. */
export function laplacianVariance(gray: Uint8ClampedArray | Uint8Array, w: number, h: number): number {
  let sum = 0;
  let sum2 = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const v = gray[i - 1]! + gray[i + 1]! + gray[i - w]! + gray[i + w]! - 4 * gray[i]!;
      sum += v;
      sum2 += v * v;
      n++;
    }
  }
  if (!n) return 0;
  const m = sum / n;
  return sum2 / n - m * m;
}

export type FaceBox = { x0: number; y0: number; x1: number; y1: number };

/** Riquadro del viso in coordinate normalizzate. */
export function faceBox(lm: Landmark[]): FaceBox {
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const l of lm) {
    if (l.x < x0) x0 = l.x;
    if (l.y < y0) y0 = l.y;
    if (l.x > x1) x1 = l.x;
    if (l.y > y1) y1 = l.y;
  }
  return { x0, y0, x1, y1 };
}

export type QualityInput = {
  box: FaceBox;
  /** Luminanza media del viso, 0–255. */
  brightness: number;
  /** Varianza del laplaciano sul viso. */
  sharpness: number;
  /** Nitidezza di riferimento (mediana dei frontali); 0 = non ancora nota. */
  sharpnessRef: number;
  /** Velocita' angolare della testa, gradi al secondo. */
  speed: number;
};

/** L'unico problema da dire adesso, o null se il fotogramma e' buono. Uno alla
 *  volta e in ordine di quanto blocca: un elenco di avvisi che nessuno riesce a
 *  seguire mentre gira la testa non e' una guida. */
export function frameProblem(q: QualityInput): string | null {
  const { box } = q;
  const margin = 0.02;
  if (box.x0 < margin || box.y0 < margin || box.x1 > 1 - margin || box.y1 > 1 - margin) {
    return "Metti tutto il viso dentro il cerchio";
  }
  const height = box.y1 - box.y0;
  if (height < 0.3) return "Avvicinati";
  if (height > 0.9) return "Allontanati un po'";
  if (q.brightness < 60) return "Più luce: mettiti davanti a una finestra o a una lampada";
  if (q.brightness > 235) return "Troppa luce sul viso";
  if (q.speed > 70) return "Più piano";
  if (q.sharpnessRef > 0 && q.sharpness < q.sharpnessRef * 0.45) return "Tieni fermo il telefono";
  return null;
}

/** Indicazione a parole verso l'angolo mancante piu' vicino. */
export function nextHint(pose: Pose, done: ReadonlySet<string>): string {
  let best: Target | null = null;
  let bestD = Infinity;
  for (const t of TARGETS) {
    if (done.has(t.id)) continue;
    const d = Math.hypot((t.yaw - pose.yaw) / 60, (t.pitch - pose.pitch) / 20);
    if (d < bestD) {
      bestD = d;
      best = t;
    }
  }
  if (!best) return "Fatto";
  const dy = best.yaw - pose.yaw;
  const dp = best.pitch - pose.pitch;
  // Parole nel riferimento dello specchio: «a sinistra» e' la sinistra di chi
  // si scansiona, che e' anche la sinistra dello schermo.
  const h = Math.abs(dy) > TOLERANCE.yaw ? (dy > 0 ? "a sinistra" : "a destra") : "";
  const v = Math.abs(dp) > TOLERANCE.pitch ? (dp > 0 ? "in su" : "in giù") : "";
  if (!h && !v) return "Tieni così";
  return `Gira piano la testa ${[h, v].filter(Boolean).join(" e ")}`;
}
