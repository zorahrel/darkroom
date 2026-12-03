/**
 * Porta in Darkroom le correzioni di v783 (correzioni_v783.py) come versioni della foto «1» del
 * progetto profilo, figlie di v783: una per zona e una con tutte le zone insieme.
 *
 *   bun run scripts/correzioni_v783_importa.ts MANIFEST.json
 *
 * MANIFEST: [{file, zone, model, credits, note}] nell'ordine in cui le versioni vanno numerate.
 * La preferita non cambia: resta v783 finché Attilio non sceglie.
 */
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withProject, dirsFor } from "../server/project.ts";
import { db, initSchema, nextVersionNumber } from "../server/db.ts";
import { setParent } from "../server/branches.ts";

const PROJECT = "profilo";
const PHOTO = "1";
// la versione da cui nasce: 783, o quella passata con PARENT=841 (giro 4: collo sopra v841)
const PARENT = Number(process.env.PARENT ?? 783);
type Item = { file: string; zone: string; model: string; credits: number; note: string; prompt: string };
const items = JSON.parse(readFileSync(process.argv[2], "utf8")) as Item[];
for (const it of items) if (!existsSync(it.file)) throw new Error(`manca ${it.file}`);

withProject(PROJECT, () => {
  initSchema();
  const fav = () => db().query<{ v: number | null }, [string]>("SELECT favorite_version_id AS v FROM photos WHERE id = ?").get(PHOTO)?.v;
  const favBefore = fav();
  const dir = join(dirsFor(PROJECT).GEN_DIR, PHOTO);
  const made: number[] = [];
  db().transaction(() => {
    for (const it of items) {
      const n = nextVersionNumber(PHOTO);
      const dest = join(dir, `v${n}.png`);
      if (existsSync(dest)) throw new Error(`esiste già ${dest}`);
      copyFileSync(it.file, dest);
      const cfg = JSON.stringify({ recipe: "correzioni-v783", zone: it.zone, model: it.model, from: PARENT, script: "scripts/correzioni_v783.py" });
      db().run(
        `INSERT INTO versions (photo_id, version_number, image_path, prompt_used, config, lineage, provider, credits, source, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'higgsfield', ?, 'generated', ?, ?)`,
        [PHOTO, n, dest, it.prompt, cfg, cfg, it.credits, it.note, Date.now() + made.length],
      );
      setParent(PHOTO, n, PARENT);
      made.push(n);
    }
  })();
  if (fav() !== favBefore) throw new Error("la preferita è cambiata: non doveva");
  console.log(JSON.stringify({ versions: made, favorite_version_id: fav() }));
});
