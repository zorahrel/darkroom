/**
 * Porta in Darkroom le tavole di differenza fatte da tavole_differenza.py: una foto del progetto
 * «profilo» il cui originale è la panoramica (tavola-00) e le tavole 1-12 come sue versioni in
 * ordine, così Attilio le sfoglia con le frecce invece di aprire collage sparsi.
 *
 * Uso: bun run scripts/importa_tavole_differenza.ts [cartella] [versione]
 *   default: data/generations/differenze-v783-tue-foto, v783
 * Rilanciato, riscrive le versioni della stessa foto (le tavole si rigenerano, la foto resta una).
 * Le versioni vengono copiate come vNN.png: la route /gen/:photo/:file e il client cercano quel nome.
 *
 * La prima serie (differenze-<gen>-foto-vere, 10 tavole) usava come «vere» anche foto generate:
 * resta in Darkroom, ma la sua nota dice che è superata e da quale foto.
 */
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withProject, dirsFor } from "../server/project.ts";
import { db, initSchema } from "../server/db.ts";

const PROJECT = "profilo";
const ZONES = [
  "Contorno del viso e mascella", "Mento", "Sopracciglia", "Occhi: forma, apertura, palpebre", "Iride: colore",
  "Naso", "Bocca e labbra", "Fronte, attaccatura e capelli", "Orecchie e orecchino", "Pelle: nei, barba, texture",
  "Proporzioni del volto", "Collo",
];

/**
 * Schede «a colpo d'occhio» (schede_differenza.py): `--schede CARTELLA FOTO_ID` legge schede.json
 * [{file, name, title}] e fa della prima scheda l'originale e delle altre le versioni 1..n-1.
 * Con OLD_ID e NOTA in più, la serie vecchia resta ma la sua nota dice che è superata e perché.
 */
function importCards(dir: string, photoId: string, oldId?: string, why?: string) {
  const cards = JSON.parse(readFileSync(join(dir, "schede.json"), "utf8")) as { file: string; name: string; title: string }[];
  for (const c of cards) if (!existsSync(c.file)) throw new Error(`manca ${c.file}`);
  const now = Date.now();
  db().transaction(() => {
    if (db().query("SELECT 1 FROM photos WHERE id = ?").get(photoId)) {
      db().run("UPDATE photos SET original_path = ?, updated_at = ? WHERE id = ?", [cards[0].file, now, photoId]);
      db().run("DELETE FROM versions WHERE photo_id = ?", [photoId]);
    } else {
      db().run(
        `INSERT INTO photos (id, original_path, original_ext, kind, created_at, updated_at) VALUES (?, ?, '.png', 'generated', ?, ?)`,
        [photoId, cards[0].file, now, now],
      );
    }
    cards.slice(1).forEach((c, i) => {
      const n = i + 1;
      const dest = join(dir, `v${String(n).padStart(2, "0")}.png`);
      copyFileSync(c.file, dest);
      const cfg = JSON.stringify({ recipe: "schede-differenza", card: n + 1, script: "scripts/schede_differenza.py" });
      db().run(
        `INSERT INTO versions (photo_id, version_number, image_path, prompt_used, config, lineage, provider, source, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'local', 'generated', ?, ?)`,
        [photoId, n, dest, c.title, cfg, cfg, c.title, now + n],
      );
    });
    if (oldId && why) {
      db().run("UPDATE photos SET feedback = ?, updated_at = ? WHERE id = ?", [`Superata da ${photoId}: ${why}`, now, oldId]);
    }
  })();
  console.log(`${photoId}: originale ${cards[0].title}, ${cards.length - 1} versioni${oldId ? `; ${oldId} segnata come superata` : ""}`);
}

withProject(PROJECT, () => {
  initSchema();
  if (process.argv[2] === "--schede") return importCards(process.argv[3], process.argv[4], process.argv[5], process.argv[6]);
  const gen = process.argv[3] ?? "v783";
  const photoId = `differenze-${gen}-tue-foto`;
  const oldId = `differenze-${gen}-foto-vere`;
  const dir = process.argv[2] ?? join(dirsFor(PROJECT).DATA_DIR, "generations", photoId);
  const board = (n: number) => join(dir, `tavola-${String(n).padStart(2, "0")}.png`);
  for (let n = 0; n <= ZONES.length; n++) if (!existsSync(board(n))) throw new Error(`manca ${board(n)}`);
  const verdicts = existsSync(join(dir, "verdetti.json"))
    ? (JSON.parse(readFileSync(join(dir, "verdetti.json"), "utf8")) as Record<string, { verdict?: string; light?: string }>)
    : {};
  const now = Date.now();
  db().transaction(() => {
    const exists = db().query("SELECT 1 FROM photos WHERE id = ?").get(photoId);
    if (exists) {
      db().run("UPDATE photos SET original_path = ?, updated_at = ? WHERE id = ?", [board(0), now, photoId]);
      db().run("DELETE FROM versions WHERE photo_id = ?", [photoId]);
    } else {
      db().run(
        `INSERT INTO photos (id, original_path, original_ext, kind, created_at, updated_at) VALUES (?, ?, '.png', 'generated', ?, ?)`,
        [photoId, board(0), now, now],
      );
    }
    ZONES.forEach((name, i) => {
      const n = i + 1;
      const v = verdicts[String(n)] ?? {};
      // il «prompt» di una tavola è il suo verdetto: è il testo che Darkroom mostra accanto alla versione
      const text = [`Tavola ${n} · ${name} · ${gen} contro le tue foto`, v.verdict ?? "", v.light ?? ""].filter(Boolean).join("\n");
      const dest = join(dir, `v${String(n).padStart(2, "0")}.png`);
      copyFileSync(board(n), dest);
      const cfg = JSON.stringify({ recipe: "tavole-differenza", generated: gen, zone: n, refs: "reference_pick", script: "scripts/tavole_differenza.py" });
      db().run(
        `INSERT INTO versions (photo_id, version_number, image_path, prompt_used, config, lineage, provider, source, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'local', 'generated', ?, ?)`,
        [photoId, n, dest, text, cfg, cfg, `${n} · ${name}`, now + n],
      );
    });
    const note = `Superata da ${photoId}: questa serie usava come «vere» anche foto generate da AI, non solo le tue.`;
    db().run("UPDATE photos SET feedback = ?, updated_at = ? WHERE id = ? AND (feedback IS NULL OR feedback NOT LIKE 'Superata%')",
      [note, now, oldId]);
  })();
  console.log(`${photoId}: originale tavola-00, ${ZONES.length} versioni; ${oldId} segnata come superata`);
});
