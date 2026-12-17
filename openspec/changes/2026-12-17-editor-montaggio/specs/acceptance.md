# Barra: editor di montaggio

Ogni riga esce non-zero se salta.

1. `bun test tests/edit-plan.test.ts`: validazione di `edit.json` (pezzi sovrapposti sulla stessa traccia rifiutati, ingresso < uscita, velocità 0,1-4), operazioni pure (taglio alla testina, trim, chiusura del buco, slip, snap) e tempo timeline → sorgente con la velocità.
2. `bun test tests/edit-render.test.ts`: il render del piano del drago dura 16,250 s ± 1 fotogramma e finisce con uno stop secco sul colpo di basso (ultimi 50 ms sopra -12 dB, nessuna dissolvenza: Attilio 17/12 «alla fine non dovrebbe sfumare ma fermarsi sul battito»), il primo fotogramma dopo il drop (10,417 s) viene dal pezzo «attacco» e l'audio parte all'offset dichiarato. La misura è sul file: ffprobe e confronto di fotogrammi.
3. `bun test tests/edit-parity.test.ts`: in 8 istanti (sui tagli, a metà dei pezzi a 1× e a 0,5×) il fotogramma dell'anteprima e quello del render differiscono di meno del 3% di pixel (vale per i pezzi a 1× e per i fotogrammi esatti dei pezzi rallentati).
4. Mutazione: se si rompe la mappa tempo → sorgente nell'anteprima (velocità ignorata), la riga 3 diventa rossa.
5. e2e Playwright `tests/e2e/editor.spec.ts`, con video `.webm` come prova. Su `/p/drago/video` si taglia un pezzo alla testina con B, si accorcia con W, si porta a 0,5× dall'inspector, si chiude un buco con Canc, si annulla con Cmd+Z, si esporta, e la clip nuova compare nella libreria. Screenshot a 1440×900 e 390×844, video verticale con il player di lato.
6. Quello che è verde resta verde: `bun test tests/video.test.ts tests/video-time.test.ts`. Lungomare apre ancora il Montaggio a battute.
