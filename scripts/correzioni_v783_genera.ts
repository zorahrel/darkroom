/**
 * Un candidato per una zona di v783 (correzioni_v783.py): il ritaglio della zona va a un modello di
 * edit di Higgsfield, con accanto (se chiesti) ritagli di foto vere di Attilio come riferimento.
 *
 * Perché un ritaglio e non la foto intera: il modello lavora più in grande sulla zona e cambia meno
 * il resto; tanto poi si rimette su v783 solo ciò che sta dentro la maschera.
 *
 *   bun run scripts/correzioni_v783_genera.ts --zone lobo-dx --tag a --prompt-file p.txt [--refs a.png,b.png]
 *        [--input ritaglio.png] [--log log-giro2.jsonl] [--model nano_banana_2] [--params '{"resolution":"1k"}'] [--dry-run] [--max-credits 20]
 *
 * --dry-run chiede solo il preventivo (gratis). Ogni generazione finisce in log.jsonl con crediti e
 * saldo prima/dopo; --max-credits blocca se la somma del log più questa supererebbe il tetto.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { balance, generateEdit, getCost } from "../server/higgsfield.ts";

const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
// CORREZIONI_WORK: la cartella di un altro giro, come in correzioni_v783.py
const WORK = process.env.CORREZIONI_WORK ?? join(import.meta.dir, "..", "tmp-lab", "correzioni-v783");
const ZONE = arg("--zone");
const TAG = arg("--tag") ?? "a";
const MODEL = arg("--model") ?? "nano_banana_2";
const ASPECT: Record<string, string> = {
  "orecchino-sx": "1:1", "lobo-dx": "1:1", "orecchino-dx-928": "1:1", "orecchino-dx": "1:1", "orecchio-dx": "1:1", collo: "4:3", "collo-lati": "4:3",
  "huggie-dx": "1:1", "huggie-sx": "1:1", "collo-fianchi": "4:3", "collo-apertura": "4:3",
  "orecchio-sx-968": "1:1", "mascella-sx-968": "1:1", "orecchio-dx-968": "1:1", "guancia-dx-968": "1:1",
  "collo-sx-968": "1:1", "spalla-sx-968": "1:1", "spalla-dx-968": "1:1", "collo-dx-968": "1:1",
  "collo-scollo": "4:3", sopracciglia: "3:2", occhi: "3:2", iridi: "3:2", nei: "4:3",
};
if (!ZONE || !(ZONE in ASPECT)) throw new Error(`--zone fra ${Object.keys(ASPECT).join(", ")}`);
const PARAMS = { resolution: "1k", aspect_ratio: ASPECT[ZONE], ...JSON.parse(arg("--params") ?? "{}") };
const promptFile = arg("--prompt-file");
if (!promptFile) throw new Error("serve --prompt-file");
const PROMPT = readFileSync(promptFile, "utf8").trim();
const CAP = Number(arg("--max-credits") ?? 20);
// un registro per giro: il tetto di crediti vale per giro (--log log-giro2.jsonl)
const LOG = join(WORK, arg("--log") ?? "log.jsonl");

// --input: un ritaglio diverso da quello di v783 (es. un candidato già composto, per un secondo passo)
const input = arg("--input") ?? join(WORK, `crop-${ZONE}.png`);
// --refs a.png,b.png: ritagli di foto vere di Attilio (mai versioni generate), allegati dopo il ritaglio
const REFS = (arg("--refs") ?? "").split(",").filter(Boolean);
for (const r of REFS) {
  if (/muro-dorato|\/v\d+\.png$/.test(r)) throw new Error(`non è una foto vera di Attilio: ${r}`);
  if (!existsSync(r)) throw new Error(`manca ${r}`);
}
if (!existsSync(input)) throw new Error(`manca ${input}: lancia prima correzioni_v783.py prepara`);

const cost = await getCost(MODEL, PROMPT, PARAMS);
const spent = existsSync(LOG)
  ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).reduce((s, l) => s + (JSON.parse(l).credits ?? 0), 0)
  : 0;
console.log(`preventivo ${MODEL} ${JSON.stringify(PARAMS)}: ${cost?.credits_exact ?? "?"} crediti · già spesi ${spent}/${CAP}`);
if (process.argv.includes("--dry-run")) process.exit(0);
if (cost == null) throw new Error("preventivo non disponibile: non parto alla cieca");
if (spent + cost.credits_exact > CAP) throw new Error(`oltre il tetto: ${spent} + ${cost.credits_exact} > ${CAP}`);

const before = (await balance()).credits;
const out = join(WORK, `cand-${ZONE}-${TAG}.png`);
const t0 = Date.now();
const { credits } = await generateEdit({
  imagePath: input,
  prompt: PROMPT,
  model: MODEL,
  params: PARAMS,
  outputPath: out,
  mediaRole: "image_references",
  extraImagePaths: REFS,
  onLog: (m) => console.log(`[hf ${MODEL}] ${m}`),
});
const after = (await balance()).credits;
const row = {
  zone: ZONE, tag: TAG, input, model: MODEL, params: PARAMS, refs: REFS, prompt: PROMPT, out,
  // il delta del saldo può contenere spese di altre sessioni: fa fede il costo del job, il delta resta come controllo
  credits: credits ?? cost.credits_exact, balance_delta: Math.round((before - after) * 1000) / 1000, balance_before: before,
  balance_after: after, seconds: Math.round((Date.now() - t0) / 1000),
};
appendFileSync(LOG, JSON.stringify(row) + "\n");
console.log(JSON.stringify(row));
