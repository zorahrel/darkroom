/**
 * Maschera dell'overlay del giro di immagini sulla foto: la vista resta piena sopra la linea della mascella e si
 * spegne sotto in `fade` pixel della vista. Collo e spalle di PanoHead sono inventati: sulla foto non devono
 * sembrare un dato. Segue la mascella misurata (cambia con la vista), non una riga dritta fissa; dagli orecchi scende in
 * diagonale verso il bordo per il 40% della strada fino al mento: il lobo resta, i pezzi di spalla ai bordi no
 * (fino all'altezza del mento passavano due ciuffi scuri).
 */
export function jawMaskUrl(jaw: [number, number][], w: number, h: number, fade: number): string {
  // da destra a sinistra nell'immagine, cosi' il poligono si chiude sui lati giusti
  const pts = jaw[0]![0] >= jaw[jaw.length - 1]![0] ? jaw : [...jaw].reverse();
  // sfumatura gaussiana: dal 90% al 10% in circa 2,56 sigma; il bordo scende di 1,28 sigma, cosi' sul mento resta ~90%
  const sigma = fade / 2.56, dy = 1.28 * sigma, pad = 4 * sigma;
  const f = (v: number) => v.toFixed(1);
  const chin = Math.max(...pts.map((p) => p[1])) + dy;
  const side = (y: number) => y + dy + 0.4 * (chin - (y + dy));
  const path = [
    `M${f(-pad)},${f(-pad)}`, `L${f(w + pad)},${f(-pad)}`, `L${f(w + pad)},${f(side(pts[0]![1]))}`,
    ...pts.map(([x, y]) => `L${f(x)},${f(y + dy)}`),
    `L${f(-pad)},${f(side(pts[pts.length - 1]![1]))}`, "Z",
  ].join(" ");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><filter id="f" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="${f(sigma)}"/></filter><path d="${path}" fill="white" filter="url(#f)"/></svg>`;
  return `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;
}
