/**
 * Foto profilo generata con l'API OpenAI Images invece che con ChatGPT web.
 * Perché: sul web 29 generazioni dalle stesse reference si fermano ad ArcFace 0,45-0,66 e la
 * geometria del viso esce sbagliata; l'API è l'unico posto dove la fedeltà alle immagini di
 * ingresso si controlla (input_fidelity, o alta fedeltà automatica sui modelli gpt-image-2+).
 * Stesse tre reference e stesso prompt di v785-v788 (`--g-da-zero`, posa 1), così il confronto vale.
 *
 *   bun run scripts/genera_openai_api.ts --dry-run          (solo stima, nessuna spesa)
 *   bun run scripts/genera_openai_api.ts --n 4 [--model gpt-image-2.6-sunburst] [--fidelity high|omit] [--pose 1]
 *
 * La chiave la legge lo script dal Keychain (servizio openai, account darkroom), o da OPENAI_API_KEY:
 * mai su riga di comando, mai su file, mai stampata.
 */
import { join } from "node:path";
import { existsSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { withProject, dirsFor } from "../server/project.ts";
import { db, initSchema, nextVersionNumber } from "../server/db.ts";
import { scriviIngressiVariante } from "../server/jobs.ts";
import { PROMPT_G_DA_ZERO, POSE_G } from "./ritocca_foto_profilo.ts";

const PROJECT = "profilo";
const PHOTO = "1";
const RECIPE = "profilo-G-da-zero-openai-api";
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

const model = arg("model", "gpt-image-2.6-sunburst")!;
const n = Number(arg("n", "4"));
const pose = Number(arg("pose", "1"));
// «omit»: i modelli gpt-image-2 e successivi rifiutano il parametro e lavorano sempre ad alta fedeltà.
const fidelity = arg("fidelity", "high")!;
const quality = arg("quality", "high")!;
const size = arg("size", "1024x1024")!;
const capUsd = Number(arg("cap", "5"));
const dryRun = process.argv.includes("--dry-run");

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

/** Spesa già registrata in Darkroom da questo script: il tetto vale sul totale, non sul singolo giro. */
function spentSoFar(): number {
  const rows = db().query<{ config: string }, [string]>(
    "SELECT config FROM versions WHERE photo_id = ? AND config LIKE '%" + RECIPE + "%'").all(PHOTO);
  // Il costo è per richiesta: ogni versione ne porta la sua quota, quindi si sommano le quote.
  return rows.reduce((s, r) => s + (JSON.parse(r.config).cost_usd_share ?? 0), 0);
}

await withProject(PROJECT, async () => {
  initSchema();
  const posa = POSE_G[pose - 1];
  if (!posa) throw new Error(`posa ${pose} inesistente`);
  const prompt = PROMPT_G_DA_ZERO(posa);
  const refsDir = join(dirsFor(PROJECT).DATA_DIR, "refs");
  const refs = REFS.map((f) => join(refsDir, f));
  for (const p of refs) if (!existsSync(p)) throw new Error(`reference mancante: ${p}`);

  const estimate = (n * EST.outPerImage * PRICE.imageOut + REFS.length * EST.inPerRef * PRICE.imageIn + EST.textIn * PRICE.textIn) / 1e6;
  const spent = spentSoFar();
  console.log(`modello ${model} · n ${n} · posa ${pose} · fidelity ${fidelity} · stima ≤ $${estimate.toFixed(2)} · già spesi $${spent.toFixed(3)} · tetto $${capUsd}`);
  if (spent + estimate > capUsd) throw new Error("oltre il tetto di spesa: fermo");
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
  const secs = Math.round((Date.now() - t0) / 1000);
  console.log(`usage ${JSON.stringify(usage)} · costo $${cost.toFixed(4)} · ${secs}s`);

  const outDir = join(dirsFor(PROJECT).DATA_DIR, "generations", PHOTO);
  const fidelityNote = fidelityUsed === "omit" ? "input_fidelity omesso (alta fedeltà automatica del modello)" : `input_fidelity ${fidelityUsed}`;
  for (const [i, img] of body.data.entries()) {
    const num = nextVersionNumber(PHOTO);
    const dest = join(outDir, `v${num}.png`);
    writeFileSync(dest, Buffer.from(img.b64_json, "base64"));
    const params = { model, n, quality, size, input_fidelity: fidelityUsed === "omit" ? null : fidelityUsed, output_format: "png" };
    const cfg = JSON.stringify({
      recipe: RECIPE, sources: [], refs: REFS, posa: pose, provider: "openai-api", ...params,
      usage, cost_usd_request: cost, cost_usd_share: cost / body.data.length, index: i + 1,
      cambiato: `stesso prompt e reference di v785-v788, ma API OpenAI ${model} (${fidelityNote}) invece di ChatGPT web`,
    });
    const id = db().query<{ id: number }, (string | number | null)[]>(
      `INSERT INTO versions (photo_id, version_number, image_path, prompt_used, config, provider, provider_params, source, note, created_at)
       VALUES (?, ?, ?, ?, ?, 'openai', ?, 'generated', ?, ?) RETURNING id`,
    ).get(PHOTO, num, dest, prompt, cfg, JSON.stringify(params), `API OpenAI ${model}, ${fidelityNote}`, Date.now())!.id;
    scriviIngressiVariante(id, [], refs);
    console.log(`v${num} ← ${model} #${i + 1}`);
  }
});
