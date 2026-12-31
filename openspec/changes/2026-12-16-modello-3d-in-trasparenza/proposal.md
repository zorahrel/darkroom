## Why

Attilio vuole confrontare collo e spalle delle versioni con la sua anatomia vera: «la possibilità di mettere sopra il mio modello 3D scannerizzato, in opacità». Il modello c'è (splat FaceLift da un selfie, con testa, collo e attacco delle spalle), ma finora viveva solo in tavole fatte a mano in tmp-lab.

## What Changes

- Render frontale trasparente del modello nei refs del progetto (`refs/3d-facelift-frontale.png`, 1254², dal render alla posa della foto profilo già calcolato in `tmp-lab/profile-3d`).
- `GET /api/model3d?photo_id&version[&align=1]`: dice se il progetto ha un render `3d-*-frontale.png`; con `align=1` restituisce la similarità (scala, rotazione, spostamento) da occhi e mento MediaPipe del render e della versione, in cache in `data/model3d/<foto>/v<N>.json` (invalidata dagli mtime).
- Pagina della foto: bottone «Modello 3D» accanto a «Difetti (N)», opacità 0-100 (default 50%), «sposta» (trascina; Alt/Shift + rotella scala), − / +, «ripristina». Il modello sta nel riquadro zoomabile come i riquadri dei difetti. `?modello=1` lo apre acceso.

## Fuori

Render del modello da altre pose o a risoluzione più alta (il rasterizzatore CPU di tmp-lab basta, si rifà quando serve), modello per progetti diversi da profilo-pulito, salvataggio del ritocco a mano.
