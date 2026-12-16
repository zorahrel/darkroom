## Why

Attilio: «allinealo già all'ottica eventualmente riscontrata» e «posso ruotare poi il 3D direttamente e poi resettarlo in posizione corretta». Il PNG posato con una similarità 2D non ha la prospettiva della foto e non si può girare: per confrontare collo e spalle serve il modello visto con la stessa camera.

## What Changes

- `scripts/model3d_prepare.py` (una volta): dal .ply FaceLift un `.splat` compatto (47 → 6,3 MB, specchio già applicato) e i 478 punti MediaPipe in 3D, retroproiettati dal render posato.
- `scripts/face_pose.py`: posa e focale della versione con solvePnP su una griglia di focali 14-200 mm equivalenti, errore di riproiezione minimo; «stimata» solo se il minimo è interno e la curva risale.
- `/api/model3d` restituisce anche `optics`, `splatUrl`, `center`, in cache per versione.
- Nel browser, a richiesta, `@mkkellogg/gaussian-splats-3d` (MIT) su three: camera con la focale e la posa stimate, «ruota» (orbita attorno alla testa), «Posizione corretta». Focale ed errore accanto allo slider. Ripiego sul PNG con «ottica non stimata» o senza WebGL.

## Fuori

Armoniche sferiche nel colore (il `.splat` tiene solo il colore base), stima della distorsione dell'obiettivo, salvataggio della rotazione.
