/**
 * Foto profilo generata con GPT Image fuori da ChatGPT web: API OpenAI Images oppure Higgsfield.
 * Perché: sul web 29 generazioni dalle stesse reference si fermano ad ArcFace 0,45-0,66 e la
 * geometria del viso esce sbagliata; l'API è l'unico posto dove la fedeltà alle immagini di
 * ingresso si controlla (input_fidelity, o alta fedeltà automatica sui modelli gpt-image-2+).
 * Stesse tre reference e stesso prompt di v785-v788 (`--g-da-zero`, posa 1), così il confronto vale.
 *
 *   bun run scripts/genera_openai_api.ts --dry-run          (solo stima, nessuna spesa)
 *   bun run scripts/genera_openai_api.ts --n 4 [--model gpt-image-2.6-sunburst] [--fidelity high|omit] [--pose 1]
 *   bun run scripts/genera_openai_api.ts --via higgsfield --n 4 [--model gpt_image_2_6] [--cap 20]
 *   bun run scripts/genera_openai_api.ts --via higgsfield --model soul_2 --soul-id ID --n 4 [--style-ref g-keive-ex-pectativa.jpg] [--cap 35]
 *
 * OpenAI: la chiave la legge lo script dal Keychain (servizio openai, account darkroom), o da
 * OPENAI_API_KEY: mai su riga di comando, mai su file, mai stampata. Tetto in USD (default 5).
 * Higgsfield: token OAuth di server/higgsfield.ts; tetto in crediti (default 20). Il modello
 * gpt_image_2_6 lì non espone input_fidelity: le reference vanno col ruolo image_references.
 */
import { join } from "node:path";
import { existsSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { withProject, dirsFor } from "../server/project.ts";
import { db, initSchema, nextVersionNumber } from "../server/db.ts";
import { scriviIngressiVariante } from "../server/jobs.ts";
import { generateEdit, generaDaTesto, getCost, balance } from "../server/higgsfield.ts";
import { PROMPT_G_DA_ZERO, POSE_G } from "./ritocca_foto_profilo.ts";

const PROJECT = "profilo";
const PHOTO = "1";
// Soul (identità addestrata) ha la sua ricetta: la spesa e il tetto si contano a parte.
const IS_SOUL = /^soul/.test(process.argv[process.argv.indexOf("--model") + 1] ?? "");
const RECIPE = IS_SOUL ? "profilo-soul-id" : "profilo-G-da-zero-openai-api";
// Le reference di v785-v788, in quest'ordine: viso, occhio+sopracciglio, luce della G. Mai una generata.
const REFS = ["io-viso-4in1.jpg", "io-occhio-e-sopracciglio-2in1.jpg", "g-keive-ex-pectativa.jpg"];
// Prezzi in USD per milione di token (pricing ufficiale, uguali per gpt-image-2, 2.5 e 2.6).
const PRICE = { textIn: 5, imageIn: 8, imageOut: 30 };
// Stima prudente prima di spendere: token di uscita per immagine 1024 high e di ingresso per reference.
const EST = { outPerImage: 8000, inPerRef: 6000, textIn: 1200 };

function arg(name: string, dflt?: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}

const via = arg("via", "openai")!;
if (via !== "openai" && via !== "higgsfield") throw new Error(`--via ${via}: solo openai o higgsfield`);
const model = arg("model", via === "higgsfield" ? "gpt_image_2_6" : "gpt-image-2.6-sunburst")!;
const n = Number(arg("n", "4"));
const pose = Number(arg("pose", "1"));
// «omit»: i modelli gpt-image-2 e successivi rifiutano il parametro e lavorano sempre ad alta fedeltà.
const fidelity = arg("fidelity", "high")!;
const quality = arg("quality", "high")!;
const size = arg("size", "1024x1024")!;
const resolution = arg("resolution", "2k")!; // solo Higgsfield: 1k|2k|4k, quadrato via aspect_ratio 1:1
const cap = Number(arg("cap", via === "higgsfield" ? "20" : "5"));
const dryRun = process.argv.includes("--dry-run");
const soulId = arg("soul-id");
// Soul accetta UNA immagine (ruolo image): la G entra solo come riferimento di luce, mai di viso.
const styleRef = arg("style-ref");
// Elenco delle foto che hanno addestrato il Soul usato: finisce nella nota della versione.
const SOUL_LIST = arg("soul-list", "tmp-lab/soul-id-foto.txt")!;
// --short: v805-v812 col prompt lungo ignorano proprio le ultime voci (maglia, fondo) e la banda;
// il sospetto è che Soul tagli o diluisca un prompt di 3000 caratteri: qui le stesse richieste in breve.
const SHORT = process.argv.includes("--short");
const PROMPT_SOUL_SHORT = (posa: string) => [
  `Frontal head-and-shoulders studio portrait of this man, square, ${posa}.`,
  "He wears a black crew-neck T-shirt, shoulders and chest fully covered.",
  "Completely clean-shaven, smooth skin, no stubble, no beard, no five o'clock shadow.",
  "Olive green eyes, eyebrows with a gentle arch, his real curly dark brown hair, his small earring, no glasses.",
  "Lighting: a narrow strip of warm light across the eyes; the forehead above and the nose, mouth, cheeks and chin below fall into deep cool blue shadow.",
  // Attilio il 02/12 su v813-v816: la striscia nel fondo nasce dal lessico «orizzontale» della luce:
  // nel fondo niente «band» né direzioni, solo un alone rotondo.
  "Background: one soft ROUND cyan-blue glow, like a large circular halo, centred directly behind the head, fading evenly to dark petrol blue at all four edges, smooth and clean.",
  "Medium-format film look, no grain.",
].join(" ");

/**
 * Il prompt --g-da-zero adattato a Soul: Soul non riceve il foglio viso né quello degli occhi
 * (l'identità sta nel Soul ID), quindi spariscono «image 1/2»; restano le correzioni misurate
 * (sopracciglia alte con arco, mento lungo, iride verde oliva), la luce a banda e il fondo centrato.
 * Attilio il 02/12 su v793-v796 (le prime in cui è lui): barba corta visibile, torso nudo, luce su
 * quasi tutto il viso, striscia orizzontale nel fondo: rasato, maglia nera, banda SOLO sugli occhi, bagliore tondo.
 */
const PROMPT_SOUL = (posa: string, withLightRef: boolean) => [
  withLightRef
    ? "The attached image is a LIGHTING REFERENCE only: copy its light, colours, contrast, backdrop and film look, never its person, face, beanie, jacket or pose."
    : null,
  "A frontal head-and-shoulders editorial studio portrait of this man for his profile picture, square, shot on medium-format film.",
  `Pose: ${posa}.`,
  "MUST HAVE, all of them:",
  "1. His real face: same face shape, same jaw width and rounded chin, same nose, eyes, brows and lips. A full oval lower face with a LONGER chin: the distance from the lips to the bottom of the chin equals the width of the mouth, the jaw does not narrow under the mouth. The face is slightly longer than wide. Thin upper lip, lower lip only slightly fuller, natural, not plump. Do NOT slim, sharpen, beautify or de-age it.",
  "2. Eyes: almond shape, natural upper-lid crease; the iris is olive green-hazel with a golden-brown ring around the pupil and fine radial fibres, and it stays olive green even inside the warm light: NOT amber, NOT gold, NOT brown. Crisp, in focus, a small catchlight; the eyes are the sharpest thing in the photo. Relaxed lids, no dark circles, no bags. Brows: sitting clearly HIGHER above the eyes, relaxed: the gap between each brow and its upper eyelid is almost half the width of an eye, never low, hooded or frowning; medium thickness, made of fine separate hairs with a gentle arch rising towards the outer end and a tapering tail, not straight flat bars; both brows the same thickness, not filled in or drawn.",
  "3. His real curly dark brown hair with its real volume and hairline, not taller, not a dome.",
  "4. Completely clean-shaven, freshly shaved smooth skin, no beard, no stubble, no five o'clock shadow; real skin texture and his small moles.",
  "5. His small earring exactly as in his photos, nothing bigger or shinier. No glasses of any kind.",
  "6. Light: one narrow horizontal band of warm hard light ONLY across the eyes and eyebrows, the eyes are the brightest point; the forehead above and the nose, mouth, cheeks and chin below fall into deep cool blue shadow, nearly black, with a faint cold blue rim on hair and shoulders.",
  "7. Backdrop: seamless deep petrol-blue studio paper with one soft round cyan-blue glow (around #5A788C) centred right behind the head, falling off evenly to dark petrol blue (around #12283A, not navy, not purple) at all edges, darkest at the top corners; no horizontal streak, no stripes, smooth and clean; nothing else: no room, no screens, no objects, no text.",
  "8. A black crew-neck T-shirt, shoulders and chest fully covered, near-black in the blue light.",
  "9. Clean photograph with NO grain and NO noise: the backdrop gradient is perfectly smooth, no speckles, no coloured dots, no blotches, no mottled or smeared patches, no banding in the dark blues; the skin keeps its real texture, nothing plastic, no glow. Square format.",
].filter(Boolean).join("\n");

function apiKey(): string {
  if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY;
  return execFileSync("security", ["find-generic-password", "-s", "openai", "-a", "darkroom", "-w"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

type Usage = {
  input_tokens?: number; output_tokens?: number;
  input_tokens_details?: { text_tokens?: number; image_tokens?: number };
};
function costOf(u: Usage): number {
  const text = u.input_tokens_details?.text_tokens ?? 0;
  const img = u.input_tokens_details?.image_tokens ?? (u.input_tokens ?? 0) - text;
  return (text * PRICE.textIn + img * PRICE.imageIn + (u.output_tokens ?? 0) * PRICE.imageOut) / 1e6;
}

/** Spesa già registrata da questo script su quel canale: il tetto vale sul totale, non sul singolo giro. */
function spentSoFar(): number {
  const rows = db().query<{ config: string }, [string]>(
    "SELECT config FROM versions WHERE photo_id = ? AND config LIKE '%" + RECIPE + "%'").all(PHOTO);
  return rows.reduce((s, r) => {
    const c = JSON.parse(r.config);
    // Le versioni OpenAI non hanno «via»: sono del primo canale.
    if ((c.via ?? "openai") !== via) return s;
    return s + (via === "higgsfield" ? c.credits ?? 0 : c.cost_usd_share ?? 0);
  }, 0);
}

/** Quante foto hanno addestrato il Soul ID (righe non commento della lista). */
function soulPhotos(): number {
  return readFileSync(SOUL_LIST, "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#")).length;
}

/** Una versione della foto 1 con il prompt esatto e le 3 reference, come le altre di Darkroom. */
function saveVersion(png: Buffer, prompt: string, refs: string[], o: {
  provider: string; providerParams: object; note: string; credits: number | null; extra: object;
}): number {
  const num = nextVersionNumber(PHOTO);
  const dest = join(dirsFor(PROJECT).DATA_DIR, "generations", PHOTO, `v${num}.png`);
  writeFileSync(dest, png);
  const cfg = JSON.stringify({ recipe: RECIPE, via, sources: [], refs: refs.map((p) => p.split("/").pop()), posa: pose, ...o.providerParams, ...o.extra });
  const id = db().query<{ id: number }, (string | number | null)[]>(
    `INSERT INTO versions (photo_id, version_number, image_path, prompt_used, config, provider, provider_params, credits, source, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'generated', ?, ?) RETURNING id`,
  ).get(PHOTO, num, dest, prompt, cfg, o.provider, JSON.stringify(o.providerParams), o.credits, o.note, Date.now())!.id;
  scriviIngressiVariante(id, [], refs);
  return num;
}

async function viaOpenAI(prompt: string, refs: string[]) {
  const estimate = (n * EST.outPerImage * PRICE.imageOut + REFS.length * EST.inPerRef * PRICE.imageIn + EST.textIn * PRICE.textIn) / 1e6;
  const spent = spentSoFar();
  console.log(`openai ${model} · n ${n} · posa ${pose} · fidelity ${fidelity} · stima ≤ $${estimate.toFixed(2)} · già spesi $${spent.toFixed(3)} · tetto $${cap}`);
  if (spent + estimate > cap) throw new Error("oltre il tetto di spesa: fermo");
  if (dryRun) return;

  type Body = { data?: { b64_json: string }[]; usage?: Usage; error?: { message: string; param?: string } };
  const call = async (withFidelity: boolean) => {
    const form = new FormData();
    for (const p of refs) form.append("image[]", Bun.file(p), p.split("/").pop());
    form.append("prompt", prompt);
    form.append("model", model);
    form.append("n", String(n));
    form.append("quality", quality);
    form.append("size", size);
    form.append("output_format", "png");
    if (withFidelity) form.append("input_fidelity", fidelity);
    const res = await fetch("https://api.openai.com/v1/images/edits", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey()}` },
      body: form,
      signal: AbortSignal.timeout(20 * 60_000),
    });
    return { res, body: await res.json() as Body };
  };

  const t0 = Date.now();
  let { res, body } = await call(fidelity !== "omit");
  // I doc dicono che gpt-image-2 e successivi rifiutano input_fidelity (alta fedeltà sempre attiva):
  // un 400 su quel parametro non costa nulla, si riprova una volta senza e la nota lo dice.
  let fidelityUsed = fidelity;
  if (res.status === 400 && fidelity !== "omit" && /input_fidelity/.test(`${body.error?.param} ${body.error?.message}`)) {
    console.log(`input_fidelity rifiutato da ${model}: ${body.error?.message} · riprovo senza`);
    fidelityUsed = "omit";
    ({ res, body } = await call(false));
  }
  if (!res.ok || !body.data?.length) {
    console.error(`HTTP ${res.status}: ${body.error?.message ?? "nessuna immagine"}${body.error?.param ? ` (param ${body.error.param})` : ""}`);
    process.exit(2);
  }
  const usage = body.usage ?? {};
  const cost = costOf(usage);
  console.log(`usage ${JSON.stringify(usage)} · costo $${cost.toFixed(4)} · ${Math.round((Date.now() - t0) / 1000)}s`);

  const fidelityNote = fidelityUsed === "omit" ? "input_fidelity omesso (alta fedeltà automatica del modello)" : `input_fidelity ${fidelityUsed}`;
  const params = { model, n, quality, size, input_fidelity: fidelityUsed === "omit" ? null : fidelityUsed, output_format: "png" };
  for (const [i, img] of body.data.entries()) {
    const num = saveVersion(Buffer.from(img.b64_json, "base64"), prompt, refs, {
      provider: "openai", providerParams: params, note: `API OpenAI ${model}, ${fidelityNote}`, credits: null,
      extra: {
        provider: "openai-api", usage, cost_usd_request: cost, cost_usd_share: cost / body.data.length, index: i + 1,
        cambiato: `stesso prompt e reference di v785-v788, ma API OpenAI ${model} (${fidelityNote}) invece di ChatGPT web`,
      },
    });
    console.log(`v${num} ← ${model} #${i + 1}`);
  }
}

async function viaHiggsfield(prompt: string, refs: string[]) {
  // Il modello non ha un parametro di fedeltà alle reference (models_explore get gpt_image_2_6):
  // la qualità e la risoluzione sono le uniche manopole, e le reference passano come image_references.
  if (IS_SOUL && !soulId) throw new Error("--soul-id obbligatorio con un modello soul");
  // Soul: qualità a tier (2k) e soul_id; GPT Image: qualità, risoluzione e lotto.
  const params: Record<string, unknown> = IS_SOUL
    ? { quality: "2k", aspect_ratio: "1:1", soul_id: soulId }
    : { quality, resolution, aspect_ratio: "1:1", batch_size: 1 };
  const unit = (await getCost(model, prompt, params))?.credits_exact;
  if (unit == null) throw new Error("preventivo Higgsfield non disponibile: fermo");
  const spent = spentSoFar();
  const bal = await balance();
  console.log(`higgsfield ${model} · n ${n} · posa ${pose} · ${JSON.stringify(params)} · preventivo ${unit} crediti/immagine = ${unit * n} · già spesi ${spent} · tetto ${cap} · saldo ${bal.credits}`);
  if (spent + unit * n > cap) throw new Error("oltre il tetto di crediti: fermo");
  if (dryRun) return;

  const tmp = join(dirsFor(PROJECT).DATA_DIR, "generations", PHOTO, `_hf_tmp_${process.pid}.png`);
  let spentNow = 0;
  // Una richiesta per immagine: generateEdit segue un job solo, e quattro estrazioni indipendenti
  // sono il confronto giusto con le quattro generazioni web.
  for (let i = 1; i <= n; i++) {
    if (spent + spentNow + unit > cap) { console.log("tetto raggiunto: mi fermo"); break; }
    const t0 = Date.now();
    try {
      const r = !IS_SOUL
        ? await generateEdit({
            imagePath: refs[0], extraImagePaths: refs.slice(1), mediaRole: "image_references",
            prompt, model, params, outputPath: tmp, onLog: () => {},
          })
        : refs.length
          ? await generateEdit({ imagePath: refs[0], mediaRole: "image", prompt, model, params, outputPath: tmp })
          : await generaDaTesto({ prompt, model, params, outputPath: tmp });
      const credits = r.credits ?? unit;
      spentNow += credits;
      const png = readFileSync(tmp);
      unlinkSync(tmp);
      const num = saveVersion(png, prompt, refs, {
        provider: "higgsfield", providerParams: { model, params }, credits,
        note: IS_SOUL
          ? `Higgsfield ${model}, Soul ID ${arg("soul-name", "Attilio")} (${soulPhotos()} foto, elenco in ${SOUL_LIST}), 2k 1:1, ${refs.length ? "G solo come riferimento di luce" : "solo testo"}; ${credits} crediti`
          : `Higgsfield ${model} (GPT Image 2.6 Sunburst), quality ${quality}, ${resolution} 1:1, reference image_references; nessun parametro di fedeltà nel modello; ${credits} crediti`,
        extra: {
          credits, index: i,
          cambiato: IS_SOUL
            ? `prompt --g-da-zero adattato a Soul (senza fogli viso/occhi), identità dal Soul ID ${soulId}`
            : `stesso prompt e reference di v785-v788, ma GPT Image 2.6 via Higgsfield invece di ChatGPT web`,
        },
      });
      console.log(`v${num} ← ${model} #${i} · ${credits} crediti · ${Math.round((Date.now() - t0) / 1000)}s`);
    } catch (e) {
      // Una generazione fallita può aver già speso: si conta il preventivo, per stare dalla parte del tetto.
      spentNow += unit;
      console.error(`#${i} fallita: ${e instanceof Error ? e.message.slice(0, 200) : e}`);
    }
  }
  console.log(`saldo dopo: ${(await balance()).credits}`);
}

await withProject(PROJECT, async () => {
  initSchema();
  const posa = POSE_G[pose - 1];
  if (!posa) throw new Error(`posa ${pose} inesistente`);
  const prompt = IS_SOUL ? (SHORT ? PROMPT_SOUL_SHORT(posa) : PROMPT_SOUL(posa, !!styleRef)) : PROMPT_G_DA_ZERO(posa);
  const refs = (IS_SOUL ? (styleRef ? [styleRef] : []) : REFS).map((f) => join(dirsFor(PROJECT).DATA_DIR, "refs", f));
  for (const p of refs) if (!existsSync(p)) throw new Error(`reference mancante: ${p}`);
  if (via === "higgsfield") await viaHiggsfield(prompt, refs);
  else await viaOpenAI(prompt, refs);
});
