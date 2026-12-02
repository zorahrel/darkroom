/**
 * Soul ID di Attilio su Higgsfield: un'identità addestrata sulle sue foto vere.
 * Perché: GPT Image (web, API, Higgsfield) con le reference allegate resta ad ArcFace 0,37-0,54
 * e sbaglia sopracciglia e iride; un modello addestrato sul viso non deve ricostruirlo ogni volta.
 * Costo (higgsfield.ai, help center Soul ID): 25 crediti una volta, poi 0,125 a immagine Soul 2.0.
 *
 *   bun run scripts/soul_id.ts train --name Attilio --type soul_2 --list tmp-lab/soul-id-foto.txt
 *   bun run scripts/soul_id.ts status <soul_id>
 *   bun run scripts/soul_id.ts list
 *
 * La lista ha un file per riga (nome dentro data/refs, «# ...» è un commento): solo foto vere,
 * lo script rifiuta versioni generate, il cestino e i fogli composti.
 */
import { join } from "node:path";
import { existsSync, readFileSync, appendFileSync } from "node:fs";
import { mcpCall, uploadImage, balance } from "../server/higgsfield.ts";

const REFS_DIR = join(process.env.HOME!, "Darkroom/projects/profilo/data/refs");
// Fogli composti e macro: non sono una foto del viso, confonderebbero l'addestramento.
const NOT_A_PHOTO = /viso-4in1|cheatsheet|tre-foto|volti-|identita-nei|due-foto|rasati-tre|tavola-|scelte|2in1|unica|occhio-/;

function arg(name: string, dflt?: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}

/** Le foto della lista, controllate una per una prima di caricare qualunque cosa. */
function photosFrom(listPath: string): string[] {
  const names = readFileSync(listPath, "utf8").split("\n")
    .map((l) => l.replace(/#.*/, "").trim()).filter(Boolean).map((l) => l.split(/\s+/)[0]);
  for (const f of names) {
    if (!f.startsWith("io-") || NOT_A_PHOTO.test(f) || /^v\d+/.test(f) || f.includes("/"))
      throw new Error(`non è una foto vera singola, rifiutata: ${f}`);
    if (!existsSync(join(REFS_DIR, f))) throw new Error(`manca: ${f}`);
  }
  if (names.length < 5 || names.length > 20) throw new Error(`Soul vuole 5-20 foto per addestramento, qui ${names.length}`);
  return names;
}

const cmd = process.argv[2];
if (cmd === "list") {
  console.log(JSON.stringify(await mcpCall("show_characters", { action: "list" })).slice(0, 2000));
} else if (cmd === "status") {
  console.log(JSON.stringify(await mcpCall("show_characters", { action: "status", soul_id: process.argv[3] })).slice(0, 2000));
} else if (cmd === "train") {
  const listPath = arg("list")!;
  const names = photosFrom(listPath);
  const before = (await balance()).credits;
  console.log(`${names.length} foto · saldo prima ${before}`);
  if (process.argv.includes("--dry-run")) process.exit(0);
  const ids: string[] = [];
  for (const f of names) ids.push(await uploadImage(join(REFS_DIR, f)));
  const out = await mcpCall("show_characters", {
    action: "train", type: arg("type", "soul_2"), name: arg("name", "Attilio"), images: ids,
  });
  console.log(JSON.stringify(out).slice(0, 1500));
  // Il soul_id resta accanto all'elenco delle foto che l'hanno fatto.
  appendFileSync(listPath, `\n# addestramento ${new Date().toISOString()}: ${JSON.stringify(out).slice(0, 400)}\n`);
} else {
  throw new Error("uso: train --list FILE [--name N] [--type soul_2] | status <soul_id> | list");
}
