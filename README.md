# Darkroom

Local-first dashboard to **manage photo galleries and batch‑edit or generate images with AI** — for free through ChatGPT's web app (no API costs), or through Higgsfield. It indexes a folder of originals, keeps multiple versions per photo, lets you craft prompts visually, mark favorites, and export the final set. A built‑in MCP server lets you drive the whole thing from Claude.

> Darkroom started as a tool to finish post‑production on a few hundred travel photos without paying per‑image API fees. It edits images by automating the same ChatGPT web app you already pay for as a human.

## Features

- **Culling (RAW)** — the step *before* editing: from a few thousand frames pick the few hundred worth working on. Keyboard-first (1-5 stars, 6-0 colour labels, X rejects, `\` puts it back in the queue), burst grouping, and XMP sidecars written next to the RAWs so Lightroom sees your choices. A native Rust engine reads the JPEG the camera already wrote inside the RAW instead of re-demosaicing it: **2.1 ms per frame** against the 1859 ms of `sips` — 16 seconds instead of an hour on two thousand frames. Build it once with `bun run core:build`.
- **Gallery management** — index a folder of originals, browse a grid, filter by state (no versions / no favorite / with favorite).
- **Batch editing** — queue every photo with one click; the worker runs them one at a time in the background.
- **Generate from scratch** — text‑to‑image with no source photo; results land in the gallery like any other item.
- **Versioning** — every render is a numbered version with the exact prompt + settings used; pick a favorite per photo.
- **Visual prompt builder** — compose looks from labeled controls (film stock, time of day, bloom, skin tones…) with on‑disk previews. Options name the failure they prevent rather than an adjective: *neutral-strict* white balance says wood and whites must not stay amber under tungsten, *strict* food says raw fish must not go grey and yolks must not look rotten.
- **Clips (video from a render)** — a render can become a video: the clip is archived with its first frame (the version), model, prompt, duration, audio and cost, plays in the photo page (seekable, with sound), and a one-click **Salva in Download** copies the *original* file to `~/Downloads` — byte for byte, never re-encoded, so it is the maximum quality the model produced. `bun run scripts/import_clip.ts <project> <photo> <file.mp4> --version N --model M` archives one. Removing a clip from the list never deletes the file.
- **Flow (photos and videos on one tree)** — every version knows the one it came from and every clip the version it starts from, so a photo reads as a branching history instead of a flat list. The *Flusso* button opens it full screen in three views that always look at the **same selection**, so switching never loses your place (keys `1` `2` `3`): **Foglia** puts one node in the middle with where it comes from above (the references used and the parents, even discarded ones) and what was born from it below, with its **sisters** next to it, or an honest "no sisters" / "it is a leaf"; **Ramo** is the road from the root to it, with every fork declared (`⑂ N sorelle` opens them inline, picking one moves the road onto it) and straight stretches folded into "⋯ N steps"; **Mappa** draws every branch at once, the selected road in yellow; drag to pan, wheel to scroll, Ctrl/Cmd+wheel or pinch to zoom under the cursor, `Adatta` (0) fits and centres everything, `Foto` (z) blows the selected node up to fill the window (zoom goes up to 16×, and the thumbnail is re-requested at the size the screen really needs, up to 3200 px, so it stays sharp), `Centra` (c) puts the selection in the middle — the canvas has half a window of margin on every side, so even a node on the edge can be centred. Keys, the same in all three views: `1` `2` `3` switch view, `↑` parent, `↓` child on the main branch, `←` `→` sisters, `Enter` centre on the leaf, `f` final, `d` put aside, `?` help (the flow owns the arrows and `g` while it is open). The header is the same in every view: photo + view tabs + help + close on top, then the selection with four on-screen arrows (lit only where the step leads somewhere), its thumbnail, final / put-aside buttons, and the road from the root as clickable steps; it never changes height. From any of them you decide what is a **final leaf** (a photo *or* a video, as many as you like — not the gallery favourite) and what to put aside (**scarta**: it stays in the tree, faded). Parents are recorded in `version_parents`; `scripts/seed_parents.ts` fills them from the notes of an older history.
- **Music track of the montage** — the music is a track of clips like the video: click a clip to pick it (the inspector shows its volume in dB, the two fades and the stretch of the song it plays), `B` or `⌘B` cuts it at the playhead, a drag moves it (snapping to playhead, beats, drop and marks), the edges trim it, the two squares at its top corners drag the fades, `⌫` removes it, the speaker in the track head mutes the track. The clip draws the song's real waveform (measured once by the server, `GET /api/edit/waveform`, cached like the thumbnails) shaped by its gain and fades. What belongs to the song follows it: moving or slipping a music clip carries the music's marks and the beat grid along, trimming or cutting does not move them. Render and preview read one list of voices (`audioVoices` in `shared/editPlan.ts`). Plans saved with the old single `music` field are read as one clip of the music track with the same sound, sample for sample.
- **Anchor options (montage)** — a piece's anchors take four optional rules, kept in `retime` so every moved mark solves the curve again with them: `rampIn` (soft entry of the rise), `lead` per anchor (the hit falls N frames before its music mark and settles at 1x), `minSpeed` (never below natural) and `end` (the piece ends on a music mark with the whole clip, or stops early rather than slow down).
- **Video player** — built for judging a video, not just watching it: wheel/pinch zoom with pan, frame step (`,` `.`), slow motion down to 0.1×, loop, scrub and fullscreen (native when the page stays visible, a full-window layer otherwise). Keys: space, ←/→, `[` `]`, `f`, `m`, `l`, `+` `-` `0`.
- **Video generation (Higgsfield)** — `bun run scripts/gen_video.ts <project> <photo> --version N --prompt-file p.txt` quotes the same first frame and prompt on MiniMax H3, Kling 3.0, Seedance 2.0 and Veo 3.1 **without spending anything**; add `--yes --max-credits N` to launch them together and archive each result as a clip next to the others, ready to compare with the zoom.
- **Motion check of a render** — `bun run scripts/edit_motion.ts video.mp4 --cuts 62,74` measures the luma difference between consecutive frames and flags a frame shown twice inside motion (difference under 0.3 while the neighbours move over 0.8) and a jump where two pieces meet (peak over 3× its neighbours); exit 1 when either shows up. `tests/edit-motion.test.ts` renders a small plan on the dragon take with it.
- **Pluggable backends** — ChatGPT web (default, free), Codex CLI, or Higgsfield (optional, paid).
- **MCP server** — list galleries, enqueue edits/generations, check jobs, set favorites, export — all from Claude.
- **Local color grade** — one uniform look for the whole set (3D `.cube` LUT + robust AWB + pink pop + a sky step that can drain postcard-cyan skies without touching greens or blue signage), previewed live in the grid and baked into the full‑res export. Drop your LUTs in `data/luts/`.
- **Pipeline & run browser** — run the whole chain (regenerate favorites → color grade → promote → export) as one action, and filter the grid by generation batch ("run") from a dropdown.
- **Pick (♥)** — one click on a grid tile marks a photo as a keeper. Deliberately separate from the favorite star (which picks *which render* of a photo is the good one) and from collections: first you say what is worth keeping, then you group. Filter the grid by "Mi piace" / "Da guardare" to work through the set.
- **Collections (posts)** — group the gallery into the units you actually publish: each collection is an ordered subset (a post or carousel) with a title and a caption. Group the grid by "Post", assign a selection in bulk, rename or dissolve a post from its header, drag tiles to set the running order (slide 1 is the cover, numbered in place), and filter by "Non assegnate" to work through what is not published yet. Membership is exclusive, so a photo can't silently go out twice.
- **Collage slides** (off by default) — merge photos of a post into one carousel slide: *hero*, *mosaic*, *grid*, *stacked* or *split*, all full-bleed. Only earns its keep when the photos are the same subject repeated; enable with `localStorage.darkroom.collage = "1"`.
- **Post colour reference** — every AI render picks its own colour in isolation, so a carousel shot in one afternoon drifts frame to frame. Rather than filtering it back into line afterwards, each post nominates a reference photo: it is attached to every generation in that group as a second image, with an explicit "match its colour treatment, never its subject" clause. The coherent colour is *rendered*, not corrected. A deterministic `match` grade step (Lab chroma transfer, luminance untouched) remains available for sets that cannot be regenerated.
- **Export** — copy all favorites into a clean `final/` folder (graded full‑res JPGs when the grade is on).
- **Quality checks** — measure every render against a catalogue of known failure modes: free pixel checks (blown highlights, crushed blacks, near-duplicate re-renders) plus yes/no questions for a local vision model (garbled signage, deformed anatomy, watermarks). The gate flags and suggests a favourite; it never deletes or promotes on its own. What it keeps catching can be turned into a clause in the prompt's "Do not" block.
- **Face scan from the phone** — a QR (References page, or `bun run scripts/face_scan_qr.ts <project> <file.png>`) opens a Face ID-style capture on the phone: MediaPipe Face Landmarker runs in Safari, guides the head around a ring and shoots ~26 frames by itself (frontals plus angles to ±60° sideways and ±20° up/down) and a video of the turn. A web page cannot read the TrueDepth sensor, so this is a guided multi-angle capture, not a depth scan. Everything lands in `refs/scan-YYYYMMDD-HHMM/` with the 478 landmarks per frame and a `proportions.json` (face measures on the face plane, in interpupillary units, with symmetry); the sharpest frontals become identity references. The camera needs HTTPS: by default the QR points at `tailscale serve --https=8443` (tailnet only), override with `DARKROOM_PUBLIC_URL`; the token in the QR expires within 24 hours. A second mode, **Mi riprende un amico**, is the better capture for 3D: he stays still and a friend walks round him with the *rear* camera (highest resolution Safari grants, 4K where it can). The page reads where the phone is around the head from MediaPipe's face transformation matrix, fills a 27-cell dome (yaw −90°…+90° on three heights: eyes, ~20° above, ~15° below) one sharp, steady frame at a time, and tells the friend one thing at a time with a big arrow: which way to walk, raise or lower the phone, slower, step back until the shoulders fit. Frames (named by yaw/pitch), the full video and the landmarks land in `refs/scan-YYYYMMDD-HHMM-orbita/`, uploaded in 8 MB pieces that resume after a dropped connection and are written byte for byte; a video or photos from the camera roll take the same route. `?mode=orbit` opens it directly, `&demo=<video>` runs it on a recorded video instead of the camera.
- **Storyboard** — turn a beat sheet into ordered panels (one generation each), give them durations, scene labels and a pinned cast whose reference images ride along with every generation, then export to [Storyboarder](https://github.com/wonderunit/storyboarder)'s native format for 3D blocking and print.

## Stack

- **Engine** — a Rust crate (`core/`) with no OS-specific API in it: RAW previews, the
  four-level pyramid, XMP sidecars, perceptual signatures. Full RAW decoding runs in a
  **separate process**, because the system decoder kills the process on a corrupt file
  instead of returning an error — and, at a warm pipeline, a reused decoder hands back
  *the previous photo* on an unreadable one, which does not look like a fault at all.
- **Backend** — [Bun](https://bun.sh) + [Hono](https://hono.dev) + `bun:sqlite` (port 3535)
- **Frontend** — Vite + React 19 + Tailwind v4 (port 5173, proxied to the backend)
- **Worker** — a Python subprocess (`scripts/edit_batch.py`) that talks to a dedicated Chrome over CDP, or the Codex CLI, or the Higgsfield HTTP API

## Requirements

1. **Bun** ≥ 1.3 — `brew install oven-sh/bun/bun` (or see bun.sh)
2. **Python 3** with `websockets` — for the ChatGPT‑web backend: `pip install websockets`
3. **Google Chrome / Chromium** — only for the ChatGPT‑web backend. Darkroom launches a dedicated instance with its own profile; you log in to chatgpt.com once and it persists.
4. **ffmpeg + Python `numpy`/`Pillow`** — only for the optional local color grade (`scripts/color_grade.py`): `brew install ffmpeg && pip install numpy pillow`.
5. **Rust** — for the native engine: `bun run core:build`. Without it RAW files are not
   indexed and thumbnails fall back to `sips`, which is 800× slower.
6. **libraw** (`brew install libraw`) — only to decode a RAW past the size of its embedded
   preview. On a Sony ARW that preview stops at 1616 px, so the viewer needs it; on a Nikon
   NEF it is as large as the frame and you never pay for it.

## Setup

```bash
git clone https://github.com/zorahrel/darkroom
cd darkroom
bun install
cp .env.example .env          # optional — defaults store everything under ~/Darkroom

bun run db:init               # create schema + seed the global prompt
# put your originals in ~/Darkroom/data/RAW/ (or set GALLERY_RAW_DIR)
bun run import                # index originals
bun run server/cli.ts stats   # see what's in the DB
```

Everything Darkroom stores lives under `GALLERY_ROOT` (default `~/Darkroom`). Nothing is hardcoded — see [`server/config.ts`](server/config.ts) and `.env.example`.

## Run

```bash
bun run dev                   # backend + frontend, auto-picks free ports
# or separately:
PORT=3535 bun run server
bun run client
```

Open the URL printed by `bun run dev` (default http://localhost:5173).

```bash
bun run jobs:watch            # follow the queue until it drains, one line per job
bun run jobs:watch --once     # just print the current state and exit
```

`jobs:watch` exits non-zero if any job failed, so it chains: queue a batch, wait
for it, and only run the next step if everything landed.

## Workflow

1. **Pick a backend.** Default is ChatGPT web. On first use, click the “Browser offline” banner (or `POST /api/browser/launch`) — a dedicated Chrome opens; log in to chatgpt.com once.
2. **Grid** — filter “No versions” and click **Generate missing** to queue every unedited photo with the current prompt.
3. **Generate from scratch** — open the Generate panel, type a prompt and a count; new items appear in the gallery.
4. **Photo detail** (`/photo/:id`) — original on the left, render carousel on the right.
   - `←/→` switch version · `F` favorite · `S` star the open version · `G` new render · `[`/`]` prev/next photo
   - The version strip has a ★ on every thumbnail (on hover; always on touch) and a «solo stellate» filter that keeps only starred versions plus the favourite and the open one, hiding the ones put aside in the Flow. The star is the `keep` verdict, the same one the Tree page uses.
   - Tune the per‑photo prompt and **Save override** when the global look isn't enough. Each version records the exact prompt used.
5. **Export favorites** — copies every favorite into `<root>/data/final/<photo_id>.png`.

## Tools and projects

Two floors, and the header shows both. **Strumenti** (the home) is what Darkroom can do;
**Progetti** is what you are doing it to.

The home lists every capability with the one line that says whether it is what you need, whether
it works *right now* on this machine — and if not, the thing that is missing, phrased as the
gesture that fixes it — and how to begin: open it inside a project you already have, make a new
project already switched to the right view, or just use it (type a prompt and generate, point a
folder at a new gallery, turn a beat sheet into a storyboard, run the quality pass, export).

That list is not written in the UI. It comes from a catalogue in
[`server/tools.ts`](server/tools.ts) that the MCP server reads too (`list_tools`), so a
new capability shows up in both the day it exists — and a test ties every entry to routes that
are actually mounted and MCP tools that actually exist, in both directions, so the catalogue
can't drift into a brochure.

## Projects

Darkroom runs several local projects side by side. A project is a folder with its
own SQLite DB and data dirs; the Studio page is the list of them, and the header
tells you which one you are in.

- **New project** — a name is all you type. The id is derived from it and the
  folder is created under `~/Darkroom/projects/<name>` (override with
  `DARKROOM_PROJECTS_DIR`). "Bring your own folder" is one click away for an
  existing directory.
- **What it's for** — *photo* (a gallery to finish) or *storyboard* (panels in
  sequence). It only decides which views the UI offers: generation, colour grade
  and quality checks are the same pipeline for both, which is the point — a
  storyboard is drawn by the same engine that edits photos.
- **Photos** — point a project at a folder and choose per folder: **link** (index
  the files where they are, nothing copied — the default) or **copy** (bring them
  into the project, for a card or a downloads folder you'll empty). Add more
  folders any time from *Foto del progetto*; "Rileggi" picks up files added since.
- **Removing** — a project can be taken out of the list; its folder, database and
  renders stay on disk. Darkroom never deletes your work.

## Quality checks

Open a photo, then the **Qualità** panel in the pipeline dock (or drive it from
Claude). Two kinds of check:

- **pixel** — histogram and perceptual-hash measurements. Free, instant, need only
  ffmpeg: blown highlights, crushed blacks, and re-renders that came out nearly
  identical to a sibling.
- **vision** — a yes/no question put to a local vision model (the
  [Moondream](https://moondream.ai) CLI; set `MOONDREAM_BIN` if it is not on PATH)
  for what needs semantics: garbled signage, deformed anatomy, watermarks.

Two rules the gate sticks to: **it reports, it never deletes** — the favourite
stays a human choice, suggested at most — and **an unsure answer counts as a
pass**, because a model that hedges is not evidence of a defect.

The catalogue also feeds generation: every failure mode can carry a negative
clause that joins the prompt's "Do not" block, so what the checks keep catching
becomes what the next render is told to avoid. Add your own with
`POST /api/verify/modes` (or the `add_failure_mode` MCP tool) — a recurring
complaint becomes a check and a prompt clause instead of a note nobody reads.

## Lab tools

Strumenti condivisi per il ritocco locale (ex script usa-e-getta di `tmp-lab/`). `bun run lab --help` li elenca, ogni comando ha `--help`. Python: numpy, scipy, Pillow (`matte` vuole anche `gradio_client` e `pymatting`).

- `bun run lab board CAND REF... --box x0,y0,x1,y1 [--scales 1,2,3] [--gain K] [--highpass S] --out t.png`: tavola di revisione di una zona.
- `bun run lab check BASE CAND --zone BOX|mask.png [--max-outside N --max-seam-ratio R --min-grain-ratio G --max-thin-lines L --max-grain-anisotropy A] [--diff-out d.png]`: barra numerica in JSON, exit 1 se salta una soglia; la soglia sulla grana (default 1,3) ferma la grana strisciata in una direzione da uno spostamento frazionario per riga (`measure` = solo misura); `--min-slope-grain-ratio R` (default 0,6) misura la grana anche sulle zone in pendenza cambiate (un bordo morbido, una luce che sale: `slope_grain_ratio` e la finestra peggiore `slope_grain_ratio_at`, grana residua dopo il gradiente locale contro la grana piatta del candidato) e ferma la fascia lisciata che la misura sui pixel piatti non vede.
- `bun run lab regen PROGETTO FOTO --from N --prompt-file p.txt [--ref foto-vera ...] [--count 3] [--note T]`: rigenerazione intera da vN con ChatGPT web (gratis), al massimo 3 candidati; ognuno entra come versione figlia «non revisionato» e passa da check, review e deliver. Rifiuta una versione generata come reference.
- `bun run lab matte IMG [--alpha a.png] --alpha-out a.png --fg-out f.png`: alpha BiRefNet (HF Space) e primo piano decontaminato.
- `bun run lab lightwrap|backdrop --fg F --alpha A --bg B --out O`: light wrap 2D dal fondo nuovo, composito.
- `bun run lab head3d-surface PROGETTO JOB [--steps prep,tsdf,trim] [--name N] [--keep-min 0.85]`: testa solida dallo stesso lavoro di `head3d` sul PC (stesse foto, pose e maschere Sapiens): 2DGS, mesh TSDF con i colori proiettati dalle foto, taglio di collo e vestiti; installa nei refs `3d-N.glb` (il visore lo preferisce allo splat), `3d-N.splat`, punti, render frontale e `3d-N-coverage.json` (imbardata e beccheggio coperti dalle foto: il visore non gira oltre).
- `bun run lab head3d-panohead PROGETTO SCAN [--views a.jpg,b.jpg] [--eye-weight 1] [--steps setup,crop,invert,dome,distill,install] [--name panohead]`: testa da PanoHead (GAN 3D a 360 gradi, pesi CC BY-NC-SA 4.0 da HF dylanebert/PanoHead) sul PC di casa: inversione con pivotal tuning su piu' foto (camere da 3DDFA_V2 come la guida), render da una cupola di camere note e distillazione in uno splat con quelle camere esatte; installa `3d-<nome>.*` nei refs senza farlo predefinito (mtime sotto il modello piu' recente). Il confronto a posa misurata con lo stesso stimatore delle foto e' `scripts/lab/panohead/fair.py` + `compose.py`.
- `bun run lab chatgpt-inpaint BASE --region zona.png --prompt-file p.txt --raw grezza.png --out ricomposta.png [--ref vera.png] [--compose-only]`: rifà la zona col pennello «Cancella» di ChatGPT web (gratis), intercettando la richiesta per mettere il nostro testo al posto di «Rimuovi l'area selezionata». Il pennello si calibra sul canvas e non tocca mai fuori zona (se lo fa, non si invia). ChatGPT ridisegna tutta l'immagine, quindi si ricompone sempre: fuori zona la base identica (exit 1 se cambia anche un pixel), dentro l'uscita con sfumatura verso l'interno, nel cielo il livello dell'uscita con la grana della base.
- `bun run lab edit-region IMG --box x0,y0,x1,y1 --prompt "..." [--ref R]... [--mask m.png --feather 8] [--seed N --steps 8 --denoise 1] --out o.png`: rifà la zona con Qwen-Image-Edit-2509 su ComfyUI del PC di casa (gratis, la foto non esce dalla rete), incolla con la maschera sfumata. `--engine flux-fill --mask m.png --soft 4` usa FLUX.1 Fill dev (GGUF Q5, licenza non commerciale), `--soft N` accende differential diffusion: inpainting vero, rifà solo la maschera con la grana del contesto, fuori pixel identici (filo della mascella della v1044, 20/12: 22 render su 22 con 0 px cambiati fuori e `lab check` verde, ma 0 su 22 con il filo come la v841: la luce disegnata esce 1,6-2,8 volte troppo forte).
- `bun run lab head3d <progetto> <scan-…> [--frames-from-video 120] [--keep auto|head|bust] [--name X] [--no-install] [--depth-reg W --depth-from sapiens|vggt] [--poses mediapipe|vggt] [--prior testa.ply --prior-cam cam.json --prior-weight 0.2]`: modello 3D della testa da una scansione col QR (`refs/scan-*`). Sul Mac solo i file; sul PC (RTX 3090, venv `C:\Users\zorah\head3d\venv`: torch 2.4.1+cu124, gsplat 1.5.3, mediapipe, transformers) maschere BiRefNet-portrait, pose della testa da un bundle adjustment sui 478 punti MediaPipe (niente COLMAP: la testa gira e lo sfondo sta fermo), visual hull, gaussian splatting con esposizione per fotogramma e potatura degli splat smentiti. Installa `3d-<nome>.splat`, `-landmarks.json` (metri) e `-frontale.png` nei refs: il piu' recente e' il predefinito di `/api/model3d` (`&model=<nome>` sceglie). Tre fotogrammi (frontale, 45, 60) restano fuori e fanno la prova contro il modello precedente: tavole ed errori in `~/.topics/media/head3d/<nome>/`. `--keep auto` ricostruisce le spalle solo se il busto girava con la testa. **Modo orbita** (`scan.json` `{"mode":"orbit"}` o cartella `*-orbita`, oppure `--mode orbit`): persona ferma e camera che gira, quindi pose da SfM (pycolmap) sui fotogrammi interi, punti del viso triangolati per il riferimento in metri, busto e spalle sempre tenuti. `--extra 'io-360-*.jpg'` aggiunge foto dei refs come viste con posa, focale ed esposizione proprie; `--shape-only GLOB` solo per pose e forma (altra sessione, barba o capelli diversi); `--neck-ratio 0.77` toglie cio' che sotto il mento esce di lato oltre collo/zigomi (proporzioni-collo.md). La potatura degli splat smentiti dai fotogrammi avviene al 72% dell'addestramento, poi quelli isolati. Il colore che cambia con la vista resta di grado 1 (`--sh-degree`): il `.splat` del visore tiene solo la base, e col grado 0 i riflessi della fronte finivano nel colore e rigavano le sopracciglia. `--strategy mcmc [--scale-reg 0.01 --cap-max N]` usa la densificazione MCMC di gsplat (meno frammenti volanti); dal video si prendono i fotogrammi piu' nitidi di ogni finestra, scartando le finestre mosse. Con una prova (`--holdout`) e un modello da battere, in `--boards-dir/<nome>/` arrivano anche `giro-nuovo.mp4` (giro da -75 a +75 gradi e ritorno, 1080x1080, fondo grigio), `giro-affiancato.mp4` (a sinistra il modello da battere) e `tavola-pose.jpg` (fotogramma vero, vecchio e nuovo alla posa dei fotogrammi tenuti fuori, con l'errore); `--no-media` li salta. `--flame [--flame-pos-reg 0.01 --flame-scale-reg 1 --flame-lap 0.1]`: FLAME 2023 agganciato ai punti del viso e alle silhouette (come VHAP, asset in `C:\Users\zorah\flame`: `flame_vhap/` da LAM_human_model.tar di 3DAIGC/LAM-assets e `mp_emb.npz` di metrical-tracker) e splat legati ai suoi triangoli (GaussianAvatars): il `.splat` e' la posa neutra, l'avatar animabile va in `out/avatar.npz`, la mesh in `out/flame.obj`. Provato il 18/12 sulla scansione 08/12: vince il frontale, perde 45 e 60 gradi (studio-3/stato-arte.md). `--p3dmm` aggiunge all'aggancio le UV per pixel di Pixel3DMM (venv di LAM sul PC). Se il python3 del PATH non ha numpy: `DARKROOM_LAB_PY=python3.11`.
- `bun run lab liquify IMG --side left|right --current "x,y x,y ..."|pts.json --target ... [--inner-radius 70 --outer-pad 25 --max-shift N] [--report r.json] --out o.png`: fluidifica un bordo (es. lato del collo) sul contorno voluto, warp puro senza pixel nuovi; il bordo vero si misura dai pixel, il cielo dietro non si muove, la grana persa dove lo sfondo e' stirato si rimette. `--side/--current/--target` ripetibili. `--outer-mode carry [--carry-band 6 --outer-pad 40 --inner-band 8]`: la maglia non si stira, viaggia rigida col bordo fino a una cucitura scelta dove l'originale le somiglia (oltre il bordo vecchio, mai attraverso il cielo); la luce di bordo resta rigida per `--inner-band` px e la compressione cade nella pelle piu' interna. `--inner-target left:inner.json [--inner-compress crest|light --inner-blend 6]`: secondo contorno, dove deve cadere il lato pelle della luce di bordo (misurato a meta' fra picco e pelle); serve quando il bordo esterno rientra piu' del collo, cosi' il lato pelle non fa strozzature: la luce fra i due si comprime, con `light` ogni tratto cede spazio quanto e' scuro e la cresta resta larga; ai capi si torna al modo rigido su `--inner-blend` righe. `--protect mask.png`: i pixel bianchi della maschera (es. il viso sopra la mascella) restano quelli d'origine e la compressione si spegne prima di toccarli. `--whole-px`: spostamento arrotondato al pixel per riga.
- **Modello 3D in trasparenza**: se i refs del progetto hanno un render `3d-<nome>-frontale.png` (PNG con alpha), la pagina della foto mostra «Modello 3D»: il modello si posa sul viso della versione (`GET /api/model3d?photo_id&version&align=1`, script nel venv `tmp-lab/venv-seg` o `DARKROOM_MEDIAPIPE_PY`, cache in `data/model3d/`), opacità 0-100, «sposta» (trascina, Alt/Shift + rotella scala), segue zoom e pan; `?modello=1` lo apre acceso. **Ottica**: se accanto al PNG ci sono `3d-<nome>.splat` e `3d-<nome>-landmarks.json` (`scripts/model3d_prepare.py`, una volta dal .ply e dal render posato), `scripts/face_pose.py` stima posa e focale della versione (solvePnP sui 478 punti, focale col minimo errore di riproiezione fra 14 e 200 mm equivalenti) e il modello si disegna in 3D nel browser con quella camera ([gaussian-splats-3d](https://github.com/mkkellogg/GaussianSplats3D), MIT, caricato solo all'accensione): «ruota» (trascina, orbita attorno alla testa), «Posizione corretta» torna a posa e focale stimate; accanto allo slider la focale equivalente e l'errore in px. Senza ottica stimabile o senza WebGL resta il PNG posato con una similarità su occhi e mento (`scripts/face_landmarks.py`), con scritto «ottica non stimata».
- `bun run lab annotate <project> <photo> <version> --mark "x0,y0,x1,y1:etichetta" [--mark ...] [--note T]`: difetti di una versione come riquadri numerati (pixel della versione, annotazione `author='agent'` senza PNG); la pagina della foto li disegna sopra l'immagine col bottone «Difetti (N)», si vede la piu' recente.
- `bun run lab despike IMG --zone x0,y0,x1,y1|mask.png [--lim 12] --out o.png`: puntini chiari e tacche scure larghi 1-2 px (granelli di fibra portati accanto a un contorno, tacche al contatto) dopo una ricomposizione: un pixel che si stacca di oltre `--lim` da entrambi i vicini a ±2, in riga o in colonna, prende la loro media; il resto della grana non si tocca.
- `bun run lab heal IMG 'ellipse:cx,cy,rx,ry'|'poly:x,y;...'|'box:x0,y0,x1,y1'[@dx,dy[,k]][~E|#S] ... --out o.png`: pennello correttivo su piccole zone (macchie, tacche, cuspidi agli attacchi): le basse frequenze si rifanno per interpolazione armonica dal bordo, oppure con `~E` per colonna fra le righe sopra e sotto (una luce che sale sfuma, una fascia chiara torna ai valori vicini), oppure con `#S` si sfocano; la grana resta quella del posto o con `@dx,dy` si prende vera dalla zona accanto, mai rumore sintetico.
- `bun run lab import-version <project> <photo> <file.png> --parent N --note "..."`: registra una versione fatta a mano.
- `bun run lab review <project> <photo> <v> --reviewer X --author Y --verdict pass|fail --checklist c.json`: revisione di un agente diverso dall'autore, una voce per feedback numerato.
- `bun run lab deliver <project> <photo> <v>`: consegna solo se l'ultima revisione e' pass; `scripts/lab/deliver_guard.py` (stdin, exit 2) blocca i messaggi che mostrano versioni non consegnate.

MCP: `lab_board`, `lab_check`, `lab_import_version`, `lab_deliver`.

## Storyboard

A storyboard is an ordinary project whose photos are panels: same versioning, same queue,
plus an order, a duration and an optional cast. Open `/p/:pid/storyboard`.

1. **Write the beats** — one shot per line. Each becomes a panel, appended in order, with its
   generation already queued. Thumbnails fill in as the worker gets to them.
2. **Cast** — create a character with a reference photo. That image is attached to every
   generation the character appears in, which is what keeps the same face across panels.
3. **Board** — drag to re‑order, set per‑panel duration and scene label; the running time is
   shown on each panel. Existing gallery photos can be pulled in too.
4. **Export** — writes `<root>/data/final/storyboard/<project>/<project>.storyboarder` plus an
   `images/` folder, in [Storyboarder](https://github.com/wonderunit/storyboarder)'s native
   format. Open it there for 3D shot blocking, hand‑drawn fixes and print/PDF — the half
   Darkroom deliberately does not reimplement.

Everything above is also drivable from Claude over MCP (`create_panels`, `set_sequence`,
`set_character`, `export_storyboard`), which is the point: describe the story in chat, let the
queue draw it.

## Backends

| Backend | Cost | Setup |
|---|---|---|
| **ChatGPT web (CDP)** — default | Free (uses your ChatGPT plan) | Chrome + one‑time login |
| **Codex CLI** | Per your Codex plan | `WORKER_BACKEND=codex`, `CODEX_BIN=…` |
| **Higgsfield** | Paid (credits) | Complete the OAuth flow, or `HIGGSFIELD_ENABLED=1` |

Select with `WORKER_BACKEND=cdp|codex`. Higgsfield runs alongside as a per‑job choice and is **off unless** a token file exists or `HIGGSFIELD_ENABLED=1`. None of these are affiliated with Darkroom — you bring your own account.

## MCP server (drive Darkroom from Claude)

Darkroom ships an MCP server that wraps the local API. Start the backend, then register the server:

```jsonc
// ~/.claude.json  (or your MCP client config)
{
  "mcpServers": {
    "darkroom": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/darkroom/mcp/server.ts"],
      "env": { "DARKROOM_API": "http://localhost:3535" }
    }
  }
}
```

Start with **`list_tools`**: it returns the capability catalogue — what each tool is for,
which project views it lives in, whether it is usable *right now* on this machine (and if not,
what is missing), and how to start it. **`start_tool`** then does the thing in one call, creating
the project it needs if it needs one. That catalogue is the same one the home page renders, so
Claude and the UI can never disagree about what Darkroom can do.

Under it, one tool per operation: `list_photos`, `get_photo`, `edit_photo`, `generate_image`,
`generate_missing`, `list_jobs`, `set_favorite`, `set_global_prompt`, `color_grade`,
`add_photos`, `rescan_photos`, `list_collections`, `assign_photos`, `export_favorites`, the
storyboard set (`list_storyboard`, `create_panels`, `set_sequence`, `update_panel`,
`list_characters`, `set_character`, `export_storyboard`), the quality set (`check_photo`,
`verification_summary`, `list_failure_modes`, `add_failure_mode`), the video set (`video_shots`,
`video_cuts`, `video_judge`, `video_pin`, `video_duration`, `video_forcings`, `video_rebuild`,
`video_rebuild_status`, `video_check`, `video_generate`, `video_generations`) and the project set
(`list_projects`, `add_project`, `update_project`, `status`). See [`mcp/README.md`](mcp/README.md).

## API

| Verb | Path | Description |
|---|---|---|
| GET | `/api/health` | Backend + ChatGPT browser status |
| POST | `/api/browser/launch` | Launch the dedicated Chrome (CDP) |
| GET | `/api/photos?filter=all\|no_versions\|no_favorite\|with_favorite` | Gallery grid |
| GET | `/api/photos/:id` | Photo + versions + effective prompt |
| PUT | `/api/photos/:id/favorite` | `{version_id\|null}` |
| PUT | `/api/photos/:id/prompt` | `{prompt: string\|null}` (null reverts to global) |
| DELETE | `/api/photos/:id/versions/:vid` | Remove a version (never the original) |
| POST | `/api/photos/:id/generate` | Enqueue one edit job |
| POST | `/api/generate-missing` | Enqueue every photo with 0 versions |
| POST | `/api/generate-new` | Generate a brand‑new image from a prompt |
| GET/PUT | `/api/settings/global-prompt` | Global prompt |
| GET | `/api/jobs` | Queue snapshot |
| POST | `/api/export-favorites` | Copy favorites into `final/` |
| GET/POST | `/api/photos/:id/clips` | List the clips of a photo · archive one (`{path, version_number?, model?, prompt?, ...}`) |
| GET | `/api/clips/:id/file` | Play the clip (supports `Range`, so it can be scrubbed) |
| GET | `/api/clips/:id/download` | Download the original, byte for byte |
| POST | `/api/clips/:id/save-to-downloads` | Copy the original to `~/Downloads` (never overwrites) |
| DELETE | `/api/clips/:id` | Remove the clip from the list (the file stays in the archive) |
| GET | `/api/photos/:id/branches` | The flow: every version and clip with its parent, plus the final leaves |
| PUT | `/api/photos/:id/finals` | `{kind: "version"\|"clip", ref, final}` — mark or unmark a final leaf |
| PUT | `/api/photos/:id/discards` | `{kind: "version"\|"clip", ref, discarded}` — put a branch aside or take it back |
| PUT | `/api/photos/:id/versions/:n/parent` | `{parent: number\|null}` — which version this one comes from |
| GET | `/api/storyboard` | Panels (in order) + cast + board settings |
| POST | `/api/storyboard/panels` | `{beats: [{description, duration_ms?, scene_label?, character_ids?}]}` |
| PUT | `/api/storyboard/sequence` | `{ids}` → panels 0..N‑1, in that order |
| PATCH | `/api/storyboard/panels/:id` | Duration, scene label, pinned cast |
| POST | `/api/storyboard/characters` | Create/update a character |
| POST | `/api/storyboard/export` | Write the `.storyboarder` file + `images/` |
| GET/POST | `/api/verify/modes` | The failure-mode catalogue |
| POST | `/api/verify/photos/:id` | Check every render of a photo + favourite suggestion |
| POST | `/api/verify/batch` | Background pass over unchecked renders |
| GET | `/api/verify/summary` | What gets flagged, how often, and the trend |
| GET | `/api/tools` | The tool catalogue + what is ready on this machine |
| POST | `/api/tools/:id/start` | Start a tool (creating its project if needed) |
| GET/POST | `/api/studio/projects` | List projects · create one from a name |
| DELETE | `/api/studio/projects/:pid` | Forget a project (files stay) |
| GET/POST | `/api/sources` | Photo folders of the active project (link/copy) |
| POST | `/api/sources/rescan` | Re-read them for new files |

## Configuration

All settings are environment variables with sane defaults — see [`.env.example`](.env.example). Highlights:

- `GALLERY_ROOT` — where data + DB live (default `~/Darkroom`)
- `PORT` — backend port (default 3535)
- `WORKER_BACKEND` — `cdp` (default) or `codex`
- `CHROME_BIN` — override Chrome auto‑detection
- `CHATGPT_CDP_PORT` — debugging port for the dedicated Chrome (default 19223)

## Troubleshooting

- **“Browser offline” banner** — click it, or `curl -X POST http://localhost:3535/api/browser/launch`. Log in to chatgpt.com in the window that opens.
- **Jobs stuck `failed`** — click the photo id in the Jobs panel for the error. The Python worker saves a screenshot to `logs/fail_*.png` when the page breaks.
- **Session expired (~7 days)** — if several jobs time out in a row, log in again in the dedicated Chrome window.
- **Throughput** — the queue runs one job at a time. A few hundred photos at ~60s each is a multi‑hour batch; leave it running.

## How it works

Darkroom never reverse‑engineers any private API. The ChatGPT‑web backend automates the public web app over the Chrome DevTools Protocol: it opens a new chat, uploads (or skips, for generation), sends your prompt, waits for the rendered image, and downloads it — exactly the steps a human would take. You are responsible for using it within the terms of whatever account you connect.

## License

MIT — see [LICENSE](LICENSE).
