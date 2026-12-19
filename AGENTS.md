# Regole per gli agenti in Darkroom

- Prima di scrivere uno script in `tmp-lab/`: `bun run lab --help`. Se c'e' gia', si usa quello.
- Un pezzo di codice utile scritto per la seconda volta in `tmp-lab/` diventa un comando in `scripts/lab/` (con test e riga nel README, sezione «Lab tools»), mai una terza copia.
- Ad Attilio si mostra solo una versione uscita da `bun run lab deliver`. Un fail del revisore e' un fail: si corregge il lavoro o il criterio e si rifa' la revisione, mai «te la mostro lo stesso».
- La revisione (`bun run lab review`) la fa un agente diverso da chi ha prodotto la versione, contro la lista numerata dei feedback di Attilio per quella foto.
- Il metro e' la reference vera (la foto che Attilio chiama naturale, per la foto profilo v841), mai la versione precedente. Prima voce di ogni revisione: candidato accanto alla reference a 1x e 2x SENZA schiarire, e la domanda «cosa noterebbe un fotografo?». Un difetto presente anche nella versione precedente resta un difetto: «identico a vN» non lo assolve. Le viste schiarite e le misure vengono dopo, per localizzare, non per assolvere.
- Prove del Montaggio: Playwright (muto da solo, navigator.webdriver) o il pannello di Topics in una scheda TUA con `?muted=1`, mai nella scheda che sta usando Attilio. Mai in Helium: e' il browser di Attilio, una scheda `?muted=1` lasciata li' gli toglie l'audio.
