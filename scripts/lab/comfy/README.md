# Workflow ComfyUI del lab (PC di casa, 3090)

## qwen21-inpaint-cropstitch.api.json

Inpainting con Qwen-Image 2.1 (int8 convrot, encoder Heretic fp8) dentro una maschera, formato API di ComfyUI.
Provato il 21/12/2026 sul collo della v1306 (profilo-pulito, v1309 e v1310).

- Crop&Stitch (`ComfyUI-Inpaint-CropAndStitch`, in `C:\Users\zorah\ComfyUI\custom_nodes`): contesto da una
  maschera a parte (bocca, mento, collo, colletto, spalle), ridimensionato a 1088x960, multipli di 32 come la
  griglia di Qwen-Image 2.1; `TextEncodeQwenImage21` con `resolution 0`, quindi la reference image_1 e' allineata
  pixel per pixel al latente che si campiona.
- Differential Diffusion + `SetLatentNoiseMask`, 25 passi, cfg 1, euler/simple, niente LoRA Lightning.
- VAE `texture_fix_vae_for_qwen_image_2.1_bf16` (madebyollin), in `models\vae`.
- Lo Stitch allarga la maschera di `mask_blend_pixels`: la maschera che entra va erosa dello stesso numero di px,
  e il composito finale rimette la base fuori dalla maschera originale (0 px cambiati fuori).

Rilancio: carica `qc_base.png`, `qc_mask.png` (maschera erosa), `qc_ctx.png` (contesto), `qc_ref.png` con
`POST /upload/image`, poi `POST /prompt` con questo grafo. Lo script che lo fa (misure comprese) e' in
`tmp-lab/qwen-comfy/run.py` (copia locale): `python3.14 run.py BASE MASK REF OUT PROMPT [--ref-box x0,y0,x1,y1]`, ~100 s a giro.

Esito sul collo: niente righe ad anelli (anisotropia 1,94 contro 9,31 di `lab edit-region` con 2509+Lightning),
grana uguale alla base, giuntura pulita; ma il modello non esegue la modifica (collo piu' chiaro, non piu' stretto)
e disegna un alone chiaro sul bordo contro il cielo.
