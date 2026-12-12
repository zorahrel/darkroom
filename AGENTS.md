# Regole per gli agenti in Darkroom

- Prima di scrivere uno script in `tmp-lab/`: `bun run lab --help`. Se c'e' gia', si usa quello.
- Un pezzo di codice utile scritto per la seconda volta in `tmp-lab/` diventa un comando in `scripts/lab/` (con test e riga nel README, sezione «Lab tools»), mai una terza copia.
- Ad Attilio si mostra solo una versione uscita da `bun run lab deliver`. Un fail del revisore e' un fail: si corregge il lavoro o il criterio e si rifa' la revisione, mai «te la mostro lo stesso».
- La revisione (`bun run lab review`) la fa un agente diverso da chi ha prodotto la versione, contro la lista numerata dei feedback di Attilio per quella foto.
