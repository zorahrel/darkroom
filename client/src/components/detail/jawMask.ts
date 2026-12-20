/**
 * Maschera dell'overlay del giro di immagini sulla foto: la vista resta piena sopra la linea della mascella e si
 * spegne sotto in `fade` pixel della vista. Collo e spalle di PanoHead sono inventati: sulla foto non devono
 * sembrare un dato. Spegne solo sotto la curva della mascella misurata (cambia con la vista). Lato vicino e frontale:
 * contorno intero fino all'orecchio, poi in diagonale verso il bordo per il 40% della strada fino al mento (il lobo resta,
 * le spalle di PanoHead, che a beccheggio -10 arrivano all'altezza della bocca, no). Lato lontano di una vista girata:
 * li' MediaPipe mette l'ovale in verticale DENTRO la guancia (a +27 gradi da (556,400) a (540,605), sagoma a x 590), e
 * seguirlo tagliava la guancia con una riga dritta: dal mento lo si segue finche' resta piu' piatto di 60 gradi, poi in
 * orizzontale, mai su verso gli occhi. `far`: lato lontano nell'immagine (yaw + = viso verso destra = lontano a destra).
 */
export function jawMaskUrl(jaw: [number, number][], w: number, h: number, fade: number, far: "right" | "left" | null = null): string {
  // da destra a sinistra nell'immagine, cosi' il poligono si chiude sui lati giusti
  const pts = jaw[0]![0] >= jaw[jaw.length - 1]![0] ? jaw : [...jaw].reverse();
  // sfumatura gaussiana: dal 90% al 10% in circa 2,56 sigma; il bordo scende di 1,28 sigma, cosi' sul mento resta ~90%
  const sigma = fade / 2.56, dy = 1.28 * sigma, pad = 4 * sigma;
  const f = (v: number) => v.toFixed(1);
  const steep = (a: [number, number], b: [number, number]) => Math.abs(b[1] - a[1]) > 1.73 * Math.abs(b[0] - a[0]);
  const k = pts.reduce((best, p, i) => (p[1] > pts[best]![1] ? i : best), 0);
  let r = 0, l = pts.length - 1;
  if (far === "right") for (r = k; r > 0 && !steep(pts[r]!, pts[r - 1]!); r--);
  if (far === "left") for (l = k; l < pts.length - 1 && !steep(pts[l]!, pts[l + 1]!); l++);
  const kept = pts.slice(r, l + 1);
  const chin = pts[k]![1] + dy;
  const side = (y: number) => y + dy + 0.4 * (chin - (y + dy));
  const yR = far === "right" ? kept[0]![1] + dy : side(kept[0]![1]);
  const yL = far === "left" ? kept[kept.length - 1]![1] + dy : side(kept[kept.length - 1]![1]);
  const path = [
    `M${f(-pad)},${f(-pad)}`, `L${f(w + pad)},${f(-pad)}`, `L${f(w + pad)},${f(yR)}`,
    ...kept.map(([x, y]) => `L${f(x)},${f(y + dy)}`),
    `L${f(-pad)},${f(yL)}`, "Z",
  ].join(" ");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><filter id="f" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="${f(sigma)}"/></filter><path d="${path}" fill="white" filter="url(#f)"/></svg>`;
  return `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;
}

/** Contorno della testa per la pulizia dei colori: sopra la mascella grezza (contorno intero, poi in orizzontale ai bordi). */
export function headPolygon(jaw: [number, number][], w: number): [number, number][] {
  const pts = jaw[0]![0] >= jaw[jaw.length - 1]![0] ? jaw : [...jaw].reverse();
  return [[-1, -1], [w + 1, -1], [w + 1, pts[0]![1]], ...pts, [-1, pts[pts.length - 1]![1]]];
}

/**
 * Sotto la mascella restano solo i colori della pelle illuminata: l'alpha scende a zero quando il rapporto rosso/verde va
 * da 1,14 a 1,02 e quando la luminanza va da 58 a 28 (a -30 gradi accanto al mento restava una macchia bruna di pile e
 * collo in ombra, luminanza 33, rosso/verde 1,48). Toglie il pile di PanoHead, verde o grigio scuro, che sul lato
 * lontano di una vista girata sale sopra la quota della mascella (a +27 gradi da y 577, 18 mila pixel) e che nessun
 * taglio geometrico prende senza tagliare anche la guancia. `head`: RGBA di una maschera, rosso > 127 = dentro la testa.
 */
export function cleanBelowJaw(px: Uint8ClampedArray, head: Uint8ClampedArray): void {
  for (let i = 0; i < px.length; i += 4) {
    if (head[i]! > 127 || px[i + 3] === 0) continue;
    const ratio = (px[i]! + 1) / (px[i + 1]! + 1);
    const lum = 0.299 * px[i]! + 0.587 * px[i + 1]! + 0.114 * px[i + 2]!;
    const keep = Math.min(1, Math.max(0, (ratio - 1.02) / 0.12)) * Math.min(1, Math.max(0, (lum - 28) / 30));
    px[i + 3] = Math.round(px[i + 3]! * keep);
  }
}
