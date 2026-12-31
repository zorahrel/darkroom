# Tracce

## A. Piano e render (server)
`server/edit.ts` + `server/routes/edit.ts`: schema `edit.json`, operazioni pure condivise col client (`shared/editPlan.ts`), beat e drop dalla musica con ffmpeg, render ffmpeg (minterpolate sotto 1×, flash, colpo di zoom, spinta, dissolvenza) in coda con stato, risultato archiviato come clip. Migrare la v1 del drago in `edit.json`.
Barra: acceptance 1, 2.

## B. Timeline e libreria (client)
`client/src/pages/edit/`: timeline `@xzdarcy/react-timeline-editor` con tracce video e musica, forma d'onda, griglia beat, marker, snap; libreria delle clip trascinabili; inspector; tasti; annulla e ripeti (`useHistory` esistente).
Barra: acceptance 5 (senza export).

## C. Anteprima (client)
Motore canvas con `mediabunny`: decodifica dei sorgenti, mappa tempo → fotogramma con la velocità, effetti come nel render, audio sincronizzato alla testina.
Barra: acceptance 3, 4.

## D. Rifinitura e prova
Export dalla UI, player di lato per i verticali (dal branch `topics/steely-flag`), e2e con video, screenshot.
Barra: acceptance 5, 6.

Ordine: A, poi B e C in parallelo (file diversi), poi D.
