# Esito: lab tools e cancello di consegna

## Portato (comando -> da dove viene in tmp-lab)
- `board` -> collo-spalla/board.py, lightwrap/board.py + final_board.py, fondo-v841/gate.py (zone 1x/2x/3x, schiarita, passa-alto)
- `check` / `measure` -> collo-spalla/check.py + seam.py + grainfix.py (misura grana), fondo-v841/measure.py: fuori zona, giuntura, grana dentro/fuori, linee chiare sottili, diff amplificata, soglie da CLI, exit 1
- `matte` -> lightwrap/birefnet.py + prep.py (BiRefNet HF Space, pymatting estimate_foreground_ml)
- `lightwrap`, `backdrop` -> lightwrap/comp.py, comp2.py, fondo-v841/comp*.py (holdout sfocato, finestra dal bordo, screen, composito)
- `import-version` -> profile-rim/import-*.ts (oltre 100 copie): server/lab.ts con db.ts, branches.setParent, withProject
- Cancello: tabelle `version_reviews` + `version_deliveries` (server/db.ts), `lab review`, `lab deliver`, `scripts/lab/deliver_guard.py` (stdin, exit 2)
- MCP: lab_board, lab_check, lab_import_version, lab_deliver (catalogo: voce «Controlli qualità»)
- AGENTS.md + CLAUDE.md (symlink), README sezione «Lab tools»

## Non portato, e perché
- Maschere disegnate a mano (poligoni di prep.py), percorso della «luce del collo» con coordinate fisse (check.py parte d), bagliore/tinta della lana di comp.py: specifici di una foto, non ricorrenti.
- Ricostruzione del cielo con grana copiata (prep.py): vista una volta sola.
- Test di `matte` con pymatting: saltato se pymatting non c'e' (qui non c'e'); testato il ramo senza rete.

## Fuori brief
- Typecheck era rosso su main (DestinationPreview.tsx:184, undefined dove serve string|null): corretto con `?? null`, commit a parte.
- Barra girata sul nodo Hetzner via offload (Mac carico, l'hook blocca le suite in locale).

## Barra
bun test tests/lab: 8 pass, 0 fail
python3 -m pytest -q scripts/lab: 7 passed, 1 skipped
bun run typecheck (tsc --noEmit): pulito
EXIT=0
