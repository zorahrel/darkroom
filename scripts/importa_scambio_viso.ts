/**
 * Porta in Darkroom, come versioni della foto profilo («1»), le uscite dello scambio di viso
 * fatto con FaceFusion sul PC (viso delle foto vere di Attilio sopra una versione generata).
 * Provato il 25/11 su richiesta di Attilio («proviamo giusto per»).
 *
 * Uso: bun run scripts/importa_scambio_viso.ts <file.png>...
 * Il nome del file dice bersaglio e impostazione: v694_hyperswap1a_multi.png
 */
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { withProject, dirsFor } from "../server/project.ts";
import { db, initSchema, nextVersionNumber } from "../server/db.ts";
import { scriviIngressiVariante } from "../server/jobs.ts";

const PROGETTO = "profilo";
const FOTO = "1";
const file = process.argv.slice(2).filter((a) => !a.startsWith("--"));
// --ripara: niente import, riscrive prompt e riferimenti delle versioni FaceFusion gia' importate.
const RIPARA = process.argv.includes("--ripara");
// Quali foto vere hanno dato il viso, per impostazione (dal nome del file).
const RASATO = ["io-rasato-2025-03-08-m08.jpg", "io-rasato-2025-03-08-m13.jpg", "io-rasato-2025-03-08-m16.jpg"];
const sorgentiDi = (imp: string) =>
  imp === "rasatoA" ? RASATO
  : imp === "rasatoB" ? [...RASATO, "io-felpa-mano-1.png"]
  : ["io-felpa-mano-1.png", "io-libreria-48.jpg"];
if (!file.length && !RIPARA) throw new Error("uso: <file.png>... | --ripara");

/**
 * Prompt e riferimenti visibili in Darkroom per una versione FaceFusion.
 * Attilio il 29/11: «non vedo nella UI le reference e il prompt». FaceFusion non ha un prompt suo,
 * quindi la versione mostra la catena intera: il passo FaceFusion con le foto vere che hanno dato il
 * viso, poi il prompt e i riferimenti di luce della versione ChatGPT da cui parte.
 */
function catena(da: number, impostazione: string) {
  const padre = db().query<{ id: number; prompt_used: string }, [string, number]>(
    "SELECT id, prompt_used FROM versions WHERE photo_id = ? AND version_number = ?").get(FOTO, da);
  if (!padre) throw new Error(`v${da} mancante`);
  const refsPadre = db().query<{ path: string }, [number]>(
    "SELECT path FROM version_inputs WHERE version_id = ? AND kind = 'reference' ORDER BY position").all(padre.id).map((r) => r.path);
  const refsDir = join(dirsFor(PROGETTO).DATA_DIR, "refs");
  const viso = sorgentiDi(impostazione).map((f) => join(refsDir, f));
  const prompt = [
    `Passo 2 · FaceFusion 3.9.2 (hyperswap_1a_256, occhi e pelle dal viso vero, occhiali e luce del bersaglio intatti)`,
    `Viso da: ${sorgentiDi(impostazione).join(", ")}`,
    ``,
    `Passo 1 · v${da} su ChatGPT${refsPadre.length ? `, riferimenti: ${refsPadre.map((p) => p.split("/").pop()).join(", ")}` : ""}`,
    padre.prompt_used,
  ].join("\n");
  // Fra i riferimenti SOLO le foto vere date a FaceFusion: la reference di luce l'ha vista ChatGPT nel
  // passo 1 (sta sulla versione padre), e mostrarla qui faceva credere che fosse entrata anche qui.
  // Su v708/v709 portava in vista v565-look, una generata (Attilio, 29/11).
  return { padreId: padre.id, prompt, riferimenti: viso };
}

withProject(PROGETTO, () => {
  initSchema();
  if (RIPARA) {
    const vs = db().query<{ id: number; version_number: number; config: string }, [string]>(
      "SELECT id, version_number, config FROM versions WHERE photo_id = ? AND config LIKE '%scambio-viso-facefusion%'").all(FOTO);
    for (const v of vs) {
      const cfg = JSON.parse(v.config) as { sources: string[]; impostazione: string };
      const da = Number(cfg.sources[0].match(/v(\d+)/)![1]);
      const c = catena(da, cfg.impostazione);
      db().run("UPDATE versions SET prompt_used = ?, parent_version_id = ? WHERE id = ?", [c.prompt, c.padreId, v.id]);
      db().run("DELETE FROM version_inputs WHERE version_id = ?", [v.id]);
      scriviIngressiVariante(v.id, [`1/v${da}.png`], c.riferimenti);
      console.log(`v${v.version_number}: ${c.riferimenti.length} riferimenti`);
    }
    return;
  }
  const out = join(dirsFor(PROGETTO).DATA_DIR, "generations", FOTO);
  for (const f of file) {
    const m = f.match(/v(\d+)_([\w]+)\.png$/);
    if (!m) throw new Error(`nome inatteso: ${f}`);
    const [, da, impostazione] = m;
    const n = nextVersionNumber(FOTO);
    const dest = join(out, `v${n}.png`);
    execFileSync("sips", ["-s", "format", "png", f, "--out", dest]);
    const cfg = JSON.stringify({ recipe: "scambio-viso-facefusion", sources: [`1/v${da}.png`], impostazione, sorgenti: sorgentiDi(impostazione) });
    const c = catena(Number(da), impostazione);
    const id = db().query<{ id: number }, (string | number)[]>(
      `INSERT INTO versions (photo_id, version_number, image_path, prompt_used, config, lineage, provider, source, note, created_at, parent_version_id)
       VALUES (?, ?, ?, ?, ?, ?, 'local', 'generated', ?, ?, ?) RETURNING id`,
    ).get(FOTO, n, dest, c.prompt, cfg, cfg, `scambio di viso ${impostazione} su v${da}`, Date.now(), c.padreId)!.id;
    scriviIngressiVariante(id, [`1/v${da}.png`], c.riferimenti);
    console.log(`v${n} ← ${f.split("/").pop()}`);
  }
});
