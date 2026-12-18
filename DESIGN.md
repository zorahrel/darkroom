---
version: alpha
name: "Darkroom"
description: "Dashboard locale per gestire gallerie, ritoccare con l'AI e montare video; l'editor di montaggio è il pezzo più denso."
colors:
  background: "#121314"
  surface: "#0a0a0a"
  panel: "#171717"
  control: "#262626"
  border: "#262626"
  border-strong: "#525252"
  ink: "#f5f5f5"
  ink-secondary: "#a3a3a3"
  ink-disabled: "#737373"
  primary: "#f5f5f5"
  on-primary: "#171717"
  accent: "#e8974a"
  playhead: "#fb923c"
  curve: "#fbbf24"
  block: "#38bdf8"
  danger-bg: "#4c0519"
  danger-ink: "#ffe4e6"
  success: "#10b981"
typography:
  body:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, SF Pro Text, sans-serif"
    fontSize: 12px
    lineHeight: 1.5
  dense:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, SF Pro Text, sans-serif"
    fontSize: 10.5px
    lineHeight: 1.4
  label:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, SF Pro Text, sans-serif"
    fontSize: 11px
    lineHeight: 1.4
rounded:
  sm: 2px
  md: 4px
  full: 999px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: 8px
  button-normal:
    backgroundColor: "{colors.control}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: 8px
  button-danger:
    backgroundColor: "{colors.danger-bg}"
    textColor: "{colors.danger-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: 8px
  number-field:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.dense}"
    rounded: "{rounded.sm}"
  timeline:
    backgroundColor: "{colors.background}"
    textColor: "{colors.ink-secondary}"
    typography: "{typography.dense}"
---

# Darkroom

I valori veri stanno in `client/src/index.css`, `client/src/pages/edit/timeline.css` e nelle
classi Tailwind di `client/src/ui.tsx` e `client/src/pages/edit/*.tsx`: se non coincidono, vince
il CSS e questo file si riallinea. I grigi sono i `neutral` di Tailwind v4 (qui in esadecimale).

## Overview

Strumento scuro (`color-scheme: dark`), denso, da professionista: pochi colori, numeri piccoli e
allineati, niente decorazione. Il colore dice solo stato: arancio = tempo/selezione, ambra = curva,
azzurro = blocchi di clip. Il montaggio ("Montaggio", `pages/edit`) è un editor a pannelli:
libreria, monitor sorgente, anteprima, timeline, ispettore.

## Colors

- **Fondo montaggio** `#121314`; righe timeline `#161718`; pannelli `neutral-900` `#171717`; campi `neutral-950` `#0a0a0a`.
- **Bordi** `neutral-800` `#262626` (quasi sempre) e `neutral-900` tra le righe; bordo di un comando `neutral-600` `#525252`.
- **Testo**: primario `neutral-100`; secondario `neutral-400` `#a3a3a3` (il più usato, 33 volte); spento `neutral-500` `#737373`, solo per comandi disabilitati.
- **Accento arancio** `#e8974a` (maniglie di trim); **testina** `#fb923c`; **curva** ambra `#fbbf24`; **blocchi** sky (`sky-950` sfondo, `sky-200` testo); linea di trascinamento `rgba(125,211,252,.7)`.
- **Pericolo** `rose-950` con testo `rose-100`; **spunta** touch `#10b981`.

## Typography

Sistema (`ui-sans-serif, SF Pro Text`). Nell'editor il testo è piccolo: 10 px (10), 10.5 px nei campi, 11 px (17), 12 px (4), 9 px solo micro-frecce. I numeri sono sempre `tabular-nums` perché non ballino mentre scorrono. Tasti: `s` 10.5, `m` 12, `l` 13 px.

## Layout

Montaggio col video verticale: monitor a destra alto quanto l'editor, aperto dove il video riempie l'altezza, schede sulla linea della testata; ispettore con tetto (340-480 px, 456 di partenza), la libreria prende il resto in colonne. Ispettore su una griglia sola: etichetta 96 px + 8, controlli dalla stessa colonna (`InspectorRow`). La fascia dei mark (tastini) va fra la maniglia della timeline e il righello.

Pannelli a bordo sottile `neutral-800`, nessuno spazio decorativo: padding dei tasti 6/8/12 px orizzontali, 2/4/6 px verticali. Sotto i 1024 px le barre scorrono invece di andare a capo (`.fila-scorre`, `.barra-scorre`) perché l'altezza è la risorsa scarsa. Su touch ogni comando è almeno 44×44 px (`min-h-11 min-w-11`, spento da `sm`).

## Elevation & Depth

Piatto: la profondità viene dal riempimento (`#121314` → `#171717` → `#262626`), non da ombre. Unica ombra: il pomello degli slider touch `0 1px 4px rgba(0,0,0,.55)`. Scrollbar da 10 px (6 px nella timeline) con pollice `rgba(255,255,255,.12)`.

## Shapes

Angoli piccoli: `rounded-sm` 2 px (campi, checkbox, tasti s), `rounded` 4 px (tasti m), pillole 999 px solo per slider touch. Maniglie di trim larghe 8 px con filo arancio da 2 px al passaggio del mouse.

## Components

- **Bott** (`ui.tsx`): quattro pesi distinti dal pieno, non dal bordo. `primary` chiaro pieno, `normal` `neutral-800` con bordo `neutral-600`, `quiet` solo testo, `danger` rosa scuro. Spento: `neutral-900` con testo `neutral-500`. Attivo (interruttore): bordo `neutral-400`.
- **NumberField**: bordo `neutral-700`, fondo `neutral-950`, 10.5 px tabular-nums, frecce ▲▼ da 7 px; ↑/↓ cambiano di `step`, il valore si può scrivere, si limita al blur.
- **Checkbox**: 14 px, pieno `neutral-100` quando attivo; etichetta `neutral-400`, `neutral-200` se attivo.
- **Timeline** (`.edit-tl`): fondo `#121314`, tacche `rgba(255,255,255,.14)` e `.34` ogni cinque, numeri `#a3a3a3`.

## Do's and Don'ts

- Sì: ogni editor di valori ha tutti i gesti (sposta in 2D, aggiungi, togli, numeri scrivibili, annulla).
- Sì: la scala non cambia sotto il cursore durante un trascinamento.
- Sì: testo secondario almeno `neutral-400`; `neutral-500` solo per ciò che è spento.
- No: bordi `neutral-700` come unico segno di un comando (1,91:1, si intuisce e non si vede).
- No: tocco fuori da ciò che Attilio ha nominato.

## Riferimenti

- Lightroom: rail con anteprima grande e pipeline a lato (`project_mobile_editor_shell`).
- DaVinci/Lightroom per i cursori colore con binario che mostra l'effetto (`index.css`).

## Approvato, non toccare

- Editor su Detail: barra unica a tutte le larghezze (decisione 15/07/2026).
- I tre pesi dei tasti (`WEIGHT` in `ui.tsx`), misurati sopra 4,5:1.

## Feedback di Attilio

- 15/07 Editor: dopo un giro «solo mobile» ha ribaltato → l'editor è la barra unica a tutte le larghezze (`project_mobile_editor_shell`).
- 23/09 Immagini: ogni immagine vive dentro Darkroom (foto, versione, reference), i confronti si mostrano lì, mai collage fuori (`feedback_tutto_in_darkroom`).
- 27/07 Pane: dopo una verifica UI non chiudere il browser pane, lo vuole aperto per guardarci lui (`feedback_browser_pane`).
- 18/12 «quando modifico un punto è difficile gestirlo in maniera precisa perché si allarga la timeline, ha senso, ma non riesco però a spostare il punto orizzontalmente comunque, cancellarlo o aggiungerne... l'UI dovrebbe essere perfetta e completa per tutto» → ogni editor di valori ha tutti i gesti (sposta in 2D, aggiungi, togli, numeri scrivibili, annulla) e la scala non cambia sotto il cursore durante un trascinamento.
- 19/12 «rivedere bene tutta quanta l'interfaccia, l'impaginazione, perché ad esempio ora la parte solo grafica non mi sembra bene impaginata» → ispettore con tetto e griglia unica, preset in un menu che si chiude dopo la scelta, strumenti attaccati al grafico, niente scorrimento automatico; lo spazio liberato va al monitor.
- 18/12 «dovrei anche poter selezionare la traccia audio come un qualsiasi video editor, e tagliare ecc.» → la musica è una traccia di clip come il video: si sceglie con un clic, si taglia (B, ⌘B), si sposta, si rifila, ha dissolvenze a maniglia e volume in dB; stessi gesti e stessi tasti della traccia video, nessun pannello a parte.
- 19/12 «non riesco ancora a far in modo da quando iniziano a vedersi i draghi a quando attaccano più veloce, e dall'attacco naturale e sul drop. Mancano strumenti a vista, come la possibilità di lasciare un mark: sulla musica ma anche sulla clip, e vederli come tastini da qualche parte insieme alle solite shortcuts» → i momenti si segnano (mark di musica e di clip), stanno sempre a vista come tasti con le scorciatoie principali accanto, e un momento della clip si aggancia a uno della musica invece di indovinarlo coi punti della curva.
