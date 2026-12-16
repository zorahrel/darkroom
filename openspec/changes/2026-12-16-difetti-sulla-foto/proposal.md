## Why

I difetti che gli agenti trovano su una versione arrivano ad Attilio in chat, o come PNG già composto visibile solo aprendo «annota». Per sapere cosa non va in una versione deve leggere la chat e incrociare i numeri a mano. Il punto va visto sulla foto, dentro Darkroom.

## What Changes

- `annotations` guadagna `marks` (JSON `[{n, x0, y0, x1, y1, label}]` in pixel della versione) e `author` (default `attilio`). Un'annotazione di soli riquadri ha `image_path = ''`: niente ricostruzione della tabella, la migrazione è un `ALTER TABLE` idempotente.
- `POST /api/annotations` accetta `{photo_id, version_number, marks, note, author}` senza PNG; il GET restituisce `marks` e `author`.
- Pagina della foto: la più recente annotazione agent della versione aperta si disegna sopra l'immagine (riquadri rossi sottili, numero, etichetta corta su fondo scuro) e segue zoom e spostamento. Bottone «Difetti (N)», acceso di default; elenco numerato in basso a sinistra, il passaggio del mouse evidenzia il riquadro.
- `bun run lab annotate <project> <photo> <version> --mark "x0,y0,x1,y1:etichetta" ...` scrive nel DB del progetto, come `import-version`.
- I 14 difetti «[revisione]» di `profilo-pulito` rifatti come riquadri.

## Fuori

Modificare o cancellare riquadri dalla UI, riquadri sulle reference, disegni di Attilio convertiti in riquadri (restano PNG come sono).
