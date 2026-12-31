## Why

Attilio, 17/12, sul primo montaggio del videoclip del drago: «ma non dovrei vederlo in versione editor tipo capcut finalcut?» e poi «il software mi sembra molto lontano ancora da uno di montaggio top completo, quindi integra dai migliori software open source tutto il necessario (es. editroom se è valido)».

Oggi il Montaggio è la timeline a battute del videoclip di lungomare: scambia e allunga tagli già decisi da un piano Python, e l'anteprima è un mp4 rifatto a mano. Le clip non si tagliano, la velocità non si cambia, ogni ritocco passa da uno script. Per il drago ogni modifica la deve fare un agente.

## What Changes

Un editor nella vista Montaggio, per i progetti che hanno un `edit.json` (il drago). Lungomare resta com'è.

- **Piano unico `edit.json`** nella cartella del progetto: tracce video e audio, ogni pezzo con sorgente, ingresso, uscita, posizione, velocità ed effetti (flash, colpo di zoom, spinta lenta, dissolvenza). Anteprima e render leggono lo stesso file.
- **Libreria**: le clip del progetto (tabella `clips`) e la musica, trascinabili sulla timeline.
- **Timeline in secondi** con `@xzdarcy/react-timeline-editor` (MIT): trim di ingresso e uscita, taglio alla testina, eliminazione con chiusura del buco, slip, spostamento, snap ai beat, ai marker e ai bordi, zoom.
- **Musica e beat**: forma d'onda, griglia dei beat e marker del drop calcolati dal file (ffmpeg, niente Python), offset di partenza della canzone.
- **Anteprima immediata** nel browser senza render: decodifica con `mediabunny` (MPL-2.0, usato senza modificarlo) e composizione su canvas, velocità ed effetti compresi.
- **Esporta**: ffmpeg dal piano (rallenty con fotogrammi interpolati), il file finisce fra le clip del progetto.
- **Tasti** come Final Cut e Premiere: J/K/L, spazio, B taglia, Q/W trim alla testina, Canc chiude il buco, I/O, + e −, N snap, Cmd+Z.
- **Inspector** del pezzo selezionato: velocità (0,1-4×), effetti, ingresso e uscita al fotogramma.
- Il drago si rimonta nell'editor: la v1 diventa il primo `edit.json`.

Editroom (`robbietilton/Editroom`, MIT, app Mac in Swift) non si incorpora, perché non gira nel browser: se ne prendono l'elenco delle funzioni e la logica dei tagli sul beat.

## Barra

`specs/acceptance.md`.

## Fuori

Roll e slide, keyframe con curve libere, LUT per pezzo, più tracce video sovrapposte, titoli e testi, Safari, il Montaggio a battute di lungomare.

## Deciso da me

- Timeline `@xzdarcy/react-timeline-editor`, anteprima con `mediabunny` più canvas, render con ffmpeg sul server. Scartati per licenza Remotion, OpenVideo (a due livelli) ed etro (GPL). Scartato OpenCut come base, perché è un'app intera e non un componente.
- L'anteprima del rallenty ripete i fotogrammi, l'export li interpola: un test confronta anteprima e render nei punti dove devono coincidere.

## Non ancora specificato

- Rampe di velocità dentro un pezzo (da 0,5× a 1× in corsa): si aggiungono quando Attilio le chiede su una clip vera.
