/**
 * Foto profilo: si torna su v611 (la foto scelta da Attilio) e si corregge SOLO il viso,
 * con le sue foto vere evidenziate come riferimento. Niente character sheet in mezzo:
 * deciso da Attilio il 24/11 («tanto le reference le abbiamo prese»).
 * Ogni job allega 3 foto vere, a rotazione, scelte fra le evidenziate che non sono
 * selfie da vicino e non hanno occhiali (le altre schiacciavano il viso o appesantivano gli occhi).
 *
 *   bun run scripts/ritocca_foto_profilo.ts [--da 611] [--giri 8] [--stampa]
 *   bun run scripts/ritocca_foto_profilo.ts --luce --da 694   (cambia SOLO la luce, una variante per schema)
 *   bun run scripts/ritocca_foto_profilo.ts --sfondo --da 704  (toglie il tunnel di schermi: sfondo a sfumatura)
 *   bun run scripts/ritocca_foto_profilo.ts --senza-occhiali --da 722   (toglie gli occhiali da sole, la lama di luce cade sugli occhi)
 *   bun run scripts/ritocca_foto_profilo.ts --stile --da 716   (luce della reference G, trap-cover-12: 3 job con la foto allegata, 3 solo a parole)
 *   bun run scripts/ritocca_foto_profilo.ts --stile-x --da 738 --da2 740   (luce di refs/stile-x-01, senza occhiali: 2 lame per base, reference allegata)
 *   bun run scripts/ritocca_foto_profilo.ts --g-vera   (luce della G vera su due FOTO VERE di Attilio, non su una generata)
 *   bun run scripts/ritocca_foto_profilo.ts --g-da-zero   (generata da zero: foto vere per il viso, la G solo per la luce)
 *
 * --luce: Attilio il 25/11 («già così son fighi, solo la luce più figa, in ombra con contrasto»):
 * nessuna foto allegata, perché qui il viso non si tocca e un riferimento lo farebbe derivare.
 */
import { join } from "node:path";
import { existsSync } from "node:fs";
import { initSchema, db } from "../server/db.ts";
import { enqueueJob } from "../server/jobs.ts";
import { dirsFor, withProject } from "../server/project.ts";

const PROGETTO = "profilo";
const FOTO = "1";
const GRUPPI = [
  ["io-felpa-mano-1.png", "io-tre-quarti-2026-11-15.jpg", "io-libreria-48.jpg"],
  ["io-felpa-mano-1.png", "io-muro-dorato-7bc8b538.png", "io-libreria-23.jpg"],
  ["io-tre-quarti-2026-11-15.jpg", "io-libreria-37.jpg", "io-muro-dorato-d24c1465.png"],
  ["io-libreria-48.jpg", "io-felpa-mano-1.png", "io-libreria-5.jpg"],
];

const PROMPT = [
  "Image 1 is my profile photo: keep it. Images 2, 3 and 4 are REAL, unretouched photos of me, the same man.",
  "Edit image 1 changing ONLY the face of the man, so he is unmistakably the man of images 2-4.",
  "Copy from images 2-4 the facial proportions: face width relative to height, full cheeks, jaw and chin shape, nose length, bridge and tip, mouth width and lips, ears, eyebrows. Do NOT slim the face, do NOT sharpen the jaw or cheekbones, do NOT beautify or de-age: about 30 years old.",
  "Some of images 2-4 are phone photos at arm's length: ignore the wide-angle distortion (bigger nose and forehead), keep the real proportions as seen from two metres.",
  "SKIN: fair natural skin tone as in images 2-4, real pores, freshly and closely shaved, NO stubble grain, no beard dots; the dark mole on the cheek where it is in images 2-4, no extra moles.",
  "Keep EVERYTHING else of image 1 identical: framing, pose, head angle, lens and perspective, the sunglasses exactly as they are, my curls, the small gold hoop earring on the same ear, black t-shirt, background, light and colours. Same size and square format.",
  "From images 2-4 take ONLY the face. Ignore their background, light, clothes, glasses, hands, beard.",
  "The result must look like an untouched photograph, no smoothing, no CGI look.",
].join("\n");

// Schemi di luce low-key, uno per job: cambia solo da dove arriva la luce e quanta ombra lascia.
const LUCI = [
  "split light: one hard light from the camera-left side at 90 degrees lights exactly half of the face, the other half falls into deep shadow",
  "low-key Rembrandt light: one small hard source high at 45 degrees, a small triangle of light on the shadow cheek, everything else falls off into near-black",
  "hard overhead spotlight from straight above: bright top of the curls, nose and cheekbones, deep shadows under the sunglasses, nose and chin, background almost black",
  "backlit: strong cyan rim light from behind outlining the curls, ears and jawline, the front of the face in soft shadow with only a faint fill, very high contrast",
  "single hard light from below-left at a low angle like a phone torch in a dark room, dramatic shadows going upward, background swallowed by black",
  "night street flash: direct hard on-camera flash, crisp specular highlights on skin and lenses, short hard shadow behind the head, background dark and contrasty",
];
const PROMPT_LUCE = (luce: string) => [
  "Image 1 is my profile photo: keep it. Change ONLY the lighting, to a moody, low-key, high-contrast look like modern streetwear and rap editorials.",
  `New light: ${luce}.`,
  "Deep rich shadows and true blacks, strong contrast, but the face stays readable and correctly exposed where the light hits. Shadows keep a hint of detail, no crushed mud, no grey haze.",
  "Keep EVERYTHING else identical: the face and its proportions (do NOT reshape, slim, beautify or de-age it), skin tone and texture, the mole, the sunglasses, the curls, the small gold hoop earring on the same ear, the black t-shirt, pose, head angle, framing, lens and perspective. The background is the same place, only lit darker. Same size and square format.",
  "The result must look like an untouched photograph shot that way, not a filter: no vignette added, no glow, no smoothing, no CGI look, no text.",
].join("\n");

// Attilio il 25/11: «togliamo gli schermi dietro, facciamo solo sfumatura ad alto contrasto».
const SFONDI = [
  "a seamless studio backdrop with a high-contrast radial gradient: a soft cyan-blue glow right behind the head falling off fast into pure black at the edges",
  "a seamless studio backdrop with a high-contrast radial gradient: a cool steel-grey glow behind the head falling off fast into pure black at the edges, no colour cast",
];
const PROMPT_SFONDO = (sfondo: string) => [
  "Image 1 is my profile photo: keep it. Change ONLY the background behind me.",
  `Remove completely the tunnel of screens and lights. Replace it with ${sfondo}. Smooth, clean, no objects, no patterns, no screens, no bokeh shapes, no text.`,
  "Keep the lighting on me exactly as it is (same direction, same shadows, same rim light if there is one), only make it consistent with the new background.",
  "Keep EVERYTHING else identical: the face and its proportions (do NOT reshape, slim, beautify or de-age it), skin tone and texture, the mole, the sunglasses (their reflections may show the new dark background), the curls, the small gold hoop earring on the same ear, the black t-shirt, pose, head angle, framing, lens and perspective. Same size and square format.",
  "The result must look like an untouched photograph shot in a studio, not a cut-out: hair edges natural, no halo, no smoothing, no CGI look.",
].join("\n");

// Attilio il 26/11 sceglie come luce da raggiungere la G (refs/trap-cover-12.jpg): lama di luce calda
// solo sulla fascia degli occhi, resto del viso in ombra, corpo in blu freddo, fondo blu notte → blu acciaio,
// grana da pellicola. Tre posizioni della lama; ognuna una volta con la reference allegata e una solo a parole
// (la reference allegata rischia di portarsi dietro berretto e giaccone, il solo testo rischia di mancare il look).
const LAME = [
  "a narrow horizontal band of warm hard light falls exactly across the eyes, brows and sunglasses; above it the curls catch only cool blue light, below it nose, mouth and chin fall into deep shadow",
  "a narrow band of warm hard light crosses the face at the height of the sunglasses and cheekbones, slightly diagonal from camera-left; forehead and jaw stay in cool blue shadow",
  "a slightly wider band of warm hard light from a snoot, centred on the sunglasses and the bridge of the nose, edges falling off fast; the rest of the face and the neck in deep cool blue shadow",
];
const PROMPT_STILE = (lama: string, conRef: boolean) => [
  conRef
    ? "Image 1 is my profile photo: keep it. Image 2 is a LIGHTING REFERENCE only: copy its light, colour and backdrop, never its subject, beanie, jacket, hand or pose."
    : "Image 1 is my profile photo: keep it.",
  "Relight image 1 as a moody editorial portrait shot on film: low-key, high contrast, one shaped light plus cool blue everywhere else.",
  `Light: ${lama}.`,
  "The t-shirt, shoulders and the outline of the curls pick up a soft cool blue rim, true blacks in the clothes.",
  "Backdrop: a seamless studio backdrop in deep navy blue with a smooth gradient brightening towards a pale steel-blue glow at the lower left; no objects, no screens, no text, no vignette added.",
  "Colour and texture: warm natural skin only inside the light band, everything else cool blue; fine analog film grain, slightly soft like a medium-format film scan.",
  "Keep EVERYTHING else identical: the face and its proportions (do NOT reshape, slim, beautify or de-age it), skin texture, the mole, the sunglasses (the warm band reflects on the lenses), the curls, the small gold hoop earring on the same ear, the black t-shirt, pose, head angle, framing, lens and perspective. Same size and square format.",
  "The result must look like an untouched photograph shot that way, not a filter: no glow, no smoothing, no CGI look.",
].join("\n");

// Attilio il 26/11, davanti a v728-v732: «proviamo senza occhiali». Con la luce G la lama calda finisce
// sugli occhi, come nella reference. Il viso poi lo rimette FaceFusion, quindi qui conta solo la luce sugli occhi.
const SGUARDI = [
  "looking straight into the lens, calm and confident, eyelids relaxed",
  "eyes looking slightly down past the lens, calm, eyelids relaxed",
];
const PROMPT_SENZA_OCCHIALI = (sguardo: string) => [
  "Image 1 is my profile photo: keep it. Remove the sunglasses completely and show my natural eyes.",
  `Eyes: ${sguardo}; both eyes open, aligned and symmetrical, natural iris and catchlights, fresh rested look: NO dark circles, NO eye bags, NO hollow or sunken eyes, NO heavy lids.`,
  "The narrow band of warm hard light now falls exactly across the eyes and brows, like a snoot: the eyes are the brightest part of the face; above and below the band the face stays in cool blue shadow.",
  "No marks of glasses on the nose, no glasses pushed up on the head, no glasses anywhere.",
  "Keep EVERYTHING else identical: the face and its proportions (do NOT reshape, slim, beautify or de-age it), skin texture, the curls, the small gold hoop earring on the same ear, the black t-shirt, pose, head angle, framing, the navy blue gradient backdrop, the film grain and colours. Same size and square format.",
  "The result must look like an untouched film photograph, no smoothing, no CGI look.",
].join("\n");

// Attilio il 27/11: «la prima che hai trovato era la più figa, lavoriamo su quella» = refs/stile-x-01
// (Pinterest, banda calda stretta sugli occhi, fronte e bocca al buio, giacca nera, fondo blu notte → acciaio).
// Si parte dalle versioni senza occhiali col viso vero (v738 sguardo in basso, v740 in macchina): la banda
// cade sugli occhi nudi come nella reference. Il viso poi lo ripassa FaceFusion.
const REF_X = "stile-x-01-pinterest-blu-notte.jpg";
const BANDE_X = [
  "a very narrow horizontal band of warm hard light, like a projected slit, falls exactly across the eyes and eyebrows; the eyes are the brightest point of the image; above the band the forehead and the curls fall into near-black with only a faint cool blue rim; below it nose, mouth and chin sink into deep blue-black shadow",
  "a narrow band of warm hard light from a snoot crosses the eyes and the top of the cheekbones, edges falling off fast; forehead, mouth and jaw in deep cool blue shadow, almost black",
];
const PROMPT_STILE_X = (banda: string) => [
  "Image 1 is my profile photo: keep it. Image 2 is a LIGHTING REFERENCE only: copy exactly its light, its colours, its contrast and its backdrop, never its subject, face, clothes or pose.",
  "Relight image 1 like image 2: a moody editorial portrait shot on film, very low-key, extreme contrast, one slit of warm light and deep blue everywhere else.",
  `Light: ${banda}.`,
  "Both eyes open, aligned and symmetrical, natural irises with a warm catchlight, rested look: NO dark circles, NO eye bags, NO sunken eyes, NO heavy lids. No glasses anywhere.",
  "The black t-shirt and shoulders are true black, separated from the backdrop only by a faint cool blue rim.",
  "Backdrop: like image 2, a seamless deep navy blue backdrop with a smooth gradient brightening to a soft steel-blue glow; no objects, no screens, no text.",
  "Colour and texture: warm natural skin only inside the light band, everything else deep cool blue; fine analog film grain, slightly soft like a medium-format film scan.",
  "Keep EVERYTHING else identical: the face and its proportions (do NOT reshape, slim, beautify or de-age it), clean-shaven skin with its texture, the mole, the curls, the small gold hoop earring on the same ear, pose, head angle, gaze direction, framing, lens and perspective. Same size and square format.",
  "The result must look like an untouched photograph shot that way, not a filter: no glow, no smoothing, no CGI look.",
].join("\n");

// Attilio il 29/11: la reference giusta e' la G (copertina «Ex-Pectativa» di Keive), non la stile-x-01; e
// «sono fatto male» perche' tutta la catena v611→v748 nasceva da una generata (v611, a sua volta fatta con
// v565-look allegata come reference). Si riparte da sue foto vere: image 1 e' lui, image 2 solo la luce.
const REF_G = "g-keive-ex-pectativa.jpg"; // originale 1280×1600 (Pinterest); trap-cover-12 era la stessa a 828 px
const PARTENZE_VERE = ["io-felpa-mano-1.png", "io-libreria-5.jpg"];
const PROMPT_G_VERA = [
  "Image 1 is a real photo of me: keep me exactly as I am. Image 2 is a LIGHTING REFERENCE only: copy its light, colours, contrast and backdrop, never its subject, face, beanie, jacket or pose.",
  "Reshoot image 1 as a moody editorial studio portrait on film, lit exactly like image 2: one narrow band of warm hard light falls across my eyes and brows, the eyes are the brightest point; forehead, curls, nose, mouth and jaw sink into deep cool blue shadow, almost black, with only a faint cold blue rim on the hair and shoulders.",
  "Backdrop: like image 2, a seamless deep navy studio backdrop with a smooth gradient that brightens to a soft steel-blue glow at the bottom; replace the room completely: no furniture, no walls, no objects, no text.",
  "My clothes stay mine but read as near-black in the dark blue light.",
  "Keep my face EXACTLY: same proportions, same jaw width and chin, same nose, same eyes and brows, same curls and hairline, same earring; do NOT slim, lengthen, beautify, de-age or retouch the face. Keep my pose, head angle, gaze and hand as in image 1.",
  "Colour and texture: warm natural skin only inside the band of light, everything else deep cool blue; fine analog film grain, slightly soft like a medium-format scan. Square format.",
  "It must look like an untouched photograph shot that way, not a filter and not CGI.",
].join("\n");

// Attilio il 29/11: «falla generata direttamente corretta». Generazione da zero, nessuna partenza:
// le prime immagini sono SOLO foto vere sue (viso, ricci, orecchino, pelle rasata), l'ultima e' la G
// per la luce. MUST HAVE ripetuti nel prompt e verificati uno per uno prima di mostrarla.
// 30/11: tolta la libreria #5 (Attilio: «la prima reference togliamola»), al suo posto le foto
// evidenziate da rasato; piu' le due macro vere del suo occhio che ha scelto lui (io-occhio-01/02).
// Attilio il 01/12: «unisci 4 in 1 e gli occhi 2 in 1»: un foglio per il viso (felpa, selfie rasato con
// orecchino, rasato 2023, libreria 48: ritagli delle foto vere) e uno per gli occhi (macro 01 e 02).
// Attilio il 02/12: «hai nuovamente cambiato reference dalla 762, non dovevi». Le reference di v759-v762
// (che gli piacevano) sono queste e non si toccano senza un suo ok: foglio viso 4 in 1, foglio occhi 2 in 1, G.
const VISO_VERO = ["io-viso-4in1.jpg"];
// Attilio il 02/12 su v775-v779: «il colore e i tratti dei miei occhi non sono rispettati», «sopracciglio
// sinistro troppo spesso». Le due macro mostravano solo l'iride: ora a sinistra l'occhio intero col
// sopracciglio in luce naturale (io-occhio-07), a destra la macro dell'iride (io-occhio-01).
const OCCHI_VERI = ["io-occhio-e-sopracciglio-2in1.jpg"];
const FONDO_CARTA = process.argv.includes("--fondo-carta");
export const POSE_G = [
  "facing the camera straight on, eyes looking into the lens",
  "head slightly turned, eyes looking into the lens",
  "facing the camera, one hand raised loosely in front of the mouth like the collar in the lighting reference, eyes into the lens",
  "facing the camera, chin slightly down, eyes looking just past the lens",
];
// Attilio il 02/12: v783 «ancora non sono io, verificare tutte le proporzioni». scripts/misura_proporzioni.py
// (4a1b682) sulle sue frontali: sopracciglia troppo basse e piatte (-45%/-35% dalla palpebra, spessore -14%),
// mento corto (-12%) e mascella stretta sotto la bocca (-11%). Correzioni mirate qui sotto, reference invariate.
export const PROMPT_G_DA_ZERO = (posa: string) => {
  return [
  `Image 1 is a sheet of four real photos of me (same person in all four panels): it shows who I am. Two panels show me with glasses and one with a beard: ignore glasses and beard, they are not part of the result. Image 2 is a sheet of two real photos of MY OWN eye: on the left my whole eye and eyebrow in natural light (shape of the eye, lids, lashes, brow), on the right a macro of my iris (its colour and pattern). Image 3 is a LIGHTING REFERENCE only: copy its light, colours, contrast, backdrop and film look, never its person, face, beanie, jacket or pose.`,
  "Create a new photograph of ME: a head-and-shoulders editorial studio portrait for my profile picture, shot on medium-format film.",
  `Pose: ${posa}.`,
  "MUST HAVE, all of them:",
  `1. My real face from image 1: same face shape, same jaw width and rounded chin, same nose, same eyes and brows, same lips. A full oval lower face with a LONGER chin: the distance from my lips to the bottom of my chin equals the width of my mouth, the jaw does not narrow under the mouth. The face is slightly longer than wide. Thin upper lip, lower lip only slightly fuller, natural, not plump. Do NOT slim, sharpen, beautify or de-age it.`,
  `2. My real eyes and brows from image 2. Eyes: the same almond shape, the same upper-lid crease and lid height, the same lashes; the iris is olive green-hazel with a golden-brown ring around the pupil and fine radial fibres, and it stays olive green even inside the warm light: NOT amber, NOT gold, NOT brown, NOT lighter. Crisp, in focus, a small catchlight; the eyes are the sharpest thing in the photo. Relaxed lids, no dark circles, no bags, no sunken or tired eyes. Brows: sitting clearly HIGHER above the eyes, relaxed: the gap between each brow and its upper eyelid is almost half the width of an eye, never low, hooded or frowning; medium thickness like in my photos (not thin, not bushy), made of fine separate hairs with a gentle rise towards the outer end and a tapering tail, not straight flat bars, exactly like image 2; both brows the same thickness, the LEFT brow (on the right side of the picture) NOT thicker or darker than the other, NOT filled in or drawn.`,
  "3. My curly dark brown hair with its real volume and hairline, not taller, not a dome.",
  "4. Clean-shaven skin as in the top-right panel of image 1: no beard, no stubble, no shadow of stubble; real skin texture and my small moles where they are in the photos.",
  "5. My small earring exactly as in the photos, same colour and size, nothing bigger or shinier. No glasses of any kind.",
  "6. Light exactly like the lighting reference: one narrow band of warm hard light across the eyes and brows, the eyes are the brightest point; forehead, hair, nose, mouth and jaw fall into deep cool blue shadow, nearly black, with a faint cold blue rim on hair and shoulders.",
  // Attilio il 02/12: la sfumatura «spostata in basso, deve essere centrale» (come la sua foto profilo attuale).
  // Il blu del feed di Attilio misura tinta 200° (rgb 88,119,142), il fondo di v760-v773 224°: «leggermente più ciano».
  FONDO_CARTA
    ? "7. Backdrop: a REAL seamless paper backdrop photographed with a real light, slightly more cyan than the lighting reference: deep petrol-blue (dark areas around #12283A, not navy, not purple) with a soft cyan-steel glow (around #5A788C) CENTRED right behind my head and shoulders, falling off evenly and smoothly towards all four edges, darkest at the top corners, with the faint even texture of real matte paper over the whole surface, so it reads as a photographed surface and not a digital fill: no mottled or smeared patches, no blotches, no banding; nothing else: no room, no screens, no objects, no text."
    : "7. Backdrop like the lighting reference but slightly more cyan: seamless deep petrol-blue studio paper (dark areas around #12283A, a blue leaning a little towards cyan, not navy, not purple) with a smooth gradient: a soft cyan-steel glow (around #5A788C) CENTRED right behind my head and shoulders, falling off evenly towards all four edges, darkest at the top corners, never pushed to the bottom; nothing else: no room, no screens, no objects, no text.",
  "8. A plain black top, near-black in the blue light.",
  !process.argv.includes("--con-grana")
    ? "9. Clean photograph with NO grain and NO noise: the backdrop gradient is perfectly smooth, no speckles, no coloured dots, no blotches, no mottled or smeared patches, no banding in the dark blues; the skin keeps its real texture, nothing plastic, no glow. Square format."
    : "9. Fine analog film grain, slightly soft like a scan; it must look like an untouched photograph, not CGI, no smoothing, no glow. Square format.",
].join("\n");
};

/** Solo foto vere come reference: mai una versione generata (regola di Attilio, violata su v611 e v708-v709). */
function soloVere(paths: string[]): string[] {
  for (const p of paths) {
    const nome = p.split("/").pop() ?? p;
    if (/^v\d+/i.test(nome) || /face-sheet/i.test(nome) || p.includes("/generations/") || p.includes("/_cestino/"))
      throw new Error(`reference generata o scartata, rifiutata: ${nome}`);
    if (!existsSync(p)) throw new Error(`reference mancante: ${nome}`);
  }
  return paths;
}

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

// Solo da riga di comando: genera_openai_api.ts importa il prompt e non deve accodare job.
if (import.meta.main) withProject(PROGETTO, () => {
  initSchema();
  const da = Number(arg("da", "611"));
  const giri = Number(arg("giri", "8"));
  const src = db().query<{ image_path: string }, [string, number]>(
    "SELECT image_path FROM versions WHERE photo_id = ? AND version_number = ?").get(FOTO, da)?.image_path;
  if (!src || !existsSync(src)) throw new Error(`v${da} mancante`);
  const evid = new Set(db().query<{ file: string }, []>("SELECT file FROM reference_pick").all().map((r) => r.file));
  const refsDir = join(dirsFor(PROGETTO).DATA_DIR, "refs");
  if (process.argv.includes("--stampa")) { console.log(`da v${da}: ${src}\n${PROMPT}`); return; }
  if (process.argv.includes("--sfondo")) {
    for (const [i, sfondo] of SFONDI.entries()) {
      const job = enqueueJob(
        FOTO, PROMPT_SFONDO(sfondo), null, "chatgpt", null, "edit", src, null,
        JSON.stringify({ recipe: "profilo-sfondo-sfumatura", sources: [`1/v${da}.png`], sfondo: i + 1, cambiato: `solo lo sfondo: ${i === 0 ? "sfumatura ciano-nero" : "sfumatura grigio-nero"}` }),
        "openbrowser", null,
      );
      console.log(`job ${job.id}  da v${da}  sfondo ${i === 0 ? "ciano" : "grigio"}`);
    }
    return;
  }
  if (process.argv.includes("--senza-occhiali")) {
    for (const [i, sguardo] of SGUARDI.entries()) {
      const job = enqueueJob(
        FOTO, PROMPT_SENZA_OCCHIALI(sguardo), null, "chatgpt", null, "edit", src, null,
        JSON.stringify({ recipe: "profilo-senza-occhiali", sources: [`1/v${da}.png`], sguardo: i + 1, cambiato: `tolti gli occhiali, lama di luce sugli occhi (${i === 0 ? "sguardo in macchina" : "sguardo in basso"})` }),
        "openbrowser", null,
      );
      console.log(`job ${job.id}  da v${da}  sguardo ${i + 1}`);
    }
    return;
  }
  if (process.argv.includes("--g-da-zero")) {
    const nomi = [...VISO_VERO, ...OCCHI_VERI, REF_G];
    const solo = arg("pose"); // es. --pose 1,2
    const pose = solo ? solo.split(",").map((n) => POSE_G[Number(n) - 1]) : POSE_G;
    const refs = soloVere(nomi.map((f) => join(refsDir, f)));
    for (const [i, posa] of pose.entries()) {
      const job = enqueueJob(
        FOTO, PROMPT_G_DA_ZERO(posa), null, "chatgpt", null, "generate", null, JSON.stringify(refs),
        JSON.stringify({ recipe: "profilo-G-da-zero", sources: [], refs: nomi, posa: POSE_G.indexOf(posa) + 1, cambiato: `reference come v781-v784; corretti i tratti misurati: sopracciglia più alte e meno piatte, mento più lungo, mascella che non si stringe sotto la bocca; fondo più ciano${FONDO_CARTA ? ", fondale di carta vera" : ""}${process.argv.includes("--con-grana") ? ", grana da pellicola" : ", sfumature pulite senza grana"}` }),
        "openbrowser", JSON.stringify(nomi),
      );
      console.log(`job ${job.id}  posa ${POSE_G.indexOf(posa) + 1}`);
    }
    return;
  }
  if (process.argv.includes("--g-vera")) {
    const ref = soloVere([join(refsDir, REF_G)]);
    for (const partenza of PARTENZE_VERE) {
      const src0 = soloVere([join(refsDir, partenza)])[0];
      const job = enqueueJob(
        FOTO, PROMPT_G_VERA, null, "chatgpt", null, "edit", src0, JSON.stringify(ref),
        JSON.stringify({ recipe: "profilo-luce-G-su-foto-vera", sources: [partenza], refs: [REF_G], cambiato: "luce e fondo della G su una foto vera, viso intatto" }),
        "openbrowser", JSON.stringify([REF_G]),
      );
      console.log(`job ${job.id}  da ${partenza}`);
    }
    return;
  }
  if (process.argv.includes("--stile-x")) {
    const ref = join(refsDir, REF_X);
    if (!existsSync(ref)) throw new Error(`${REF_X} mancante`);
    const basi = [da, ...(arg("da2") ? [Number(arg("da2"))] : [])];
    for (const base of basi) {
      const sb = db().query<{ image_path: string }, [string, number]>(
        "SELECT image_path FROM versions WHERE photo_id = ? AND version_number = ?").get(FOTO, base)?.image_path;
      if (!sb || !existsSync(sb)) throw new Error(`v${base} mancante`);
      for (const [i, banda] of BANDE_X.entries()) {
        const job = enqueueJob(
          FOTO, PROMPT_STILE_X(banda), null, "chatgpt", null, "edit", sb, JSON.stringify(soloVere([ref])),
          JSON.stringify({ recipe: "profilo-luce-stile-x-01", sources: [`1/v${base}.png`], banda: i + 1, refs: [REF_X], cambiato: `solo luce e fondo, verso la reference stile-x-01 (banda ${i + 1})` }),
          "openbrowser", JSON.stringify([REF_X]),
        );
        console.log(`job ${job.id}  da v${base}  banda ${i + 1}`);
      }
    }
    return;
  }
  if (process.argv.includes("--stile")) {
    const ref = join(refsDir, "trap-cover-12.jpg");
    if (!existsSync(ref)) throw new Error("trap-cover-12.jpg mancante");
    for (const conRef of [true, false]) for (const [i, lama] of LAME.entries()) {
      const job = enqueueJob(
        FOTO, PROMPT_STILE(lama, conRef), null, "chatgpt", null, "edit", src, conRef ? JSON.stringify([ref]) : null,
        JSON.stringify({ recipe: "profilo-luce-reference-G", sources: [`1/v${da}.png`], lama: i + 1, refs: conRef ? ["trap-cover-12.jpg"] : [], cambiato: `solo luce e fondo, verso la reference G (lama ${i + 1}, ${conRef ? "con" : "senza"} reference allegata)` }),
        "openbrowser", conRef ? JSON.stringify(["trap-cover-12.jpg"]) : null,
      );
      console.log(`job ${job.id}  da v${da}  lama ${i + 1}  ${conRef ? "con" : "senza"} reference`);
    }
    return;
  }
  if (process.argv.includes("--luce")) {
    for (const [i, luce] of LUCI.entries()) {
      const job = enqueueJob(
        FOTO, PROMPT_LUCE(luce), null, "chatgpt", null, "edit", src, null,
        JSON.stringify({ recipe: "profilo-luce-low-key", sources: [`1/v${da}.png`], schema: i + 1, cambiato: `solo la luce: ${luce.split(":")[0]}` }),
        "openbrowser", null,
      );
      console.log(`job ${job.id}  luce ${i + 1}: ${luce.split(":")[0]}`);
    }
    return;
  }
  for (let g = 0; g < giri; g++) {
    const gruppo = GRUPPI[g % GRUPPI.length];
    for (const f of gruppo) {
      if (!evid.has(f)) throw new Error(`${f} non è fra le evidenziate`);
      if (!existsSync(join(refsDir, f))) throw new Error(`${f} mancante`);
    }
    const job = enqueueJob(
      FOTO, PROMPT, null, "chatgpt", null, "edit", src, JSON.stringify(gruppo.map((f) => join(refsDir, f))),
      JSON.stringify({ recipe: "profilo-viso-da-v611", sources: [`1/v${da}.png`], refs: gruppo, giro: g + 1, cambiato: "solo il viso, verso le foto vere" }),
      "openbrowser", JSON.stringify(gruppo),
    );
    console.log(`job ${job.id}  refs ${gruppo.join(", ")}`);
  }
});
