import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { db, nextVersionNumber } from "./db.ts";
import { setParent } from "./branches.ts";
import { insertMarksAnnotation, parseMarks } from "./annotationMarks.ts";
import { dirsFor, getProject, withProject } from "./project.ts";

/**
 * Lab tools lato database: registrare una versione fatta a mano (ex 13+ import*.ts di tmp-lab),
 * la revisione di un altro agente e la consegna. La consegna e' il cancello: senza una revisione
 * pass di chi non ha prodotto la versione, ad Attilio non si mostra niente.
 */

export class LabError extends Error {}

export type ChecklistItem = { item: string | number; status: string; evidence: string; feedback?: string };

function requireProject(project: string): void {
  if (!getProject(project)) throw new LabError(`progetto sconosciuto: ${project}`);
}

function versionId(photo: string, version: number): number {
  const row = db()
    .query<{ id: number }, [string, number]>("SELECT id FROM versions WHERE photo_id = ? AND version_number = ?")
    .get(photo, version);
  if (!row) throw new LabError(`la foto ${photo} non ha la versione v${version}`);
  return row.id;
}

export function importVersion(
  project: string,
  photo: string,
  file: string,
  opts: { parent?: number; note?: string; recipe?: string } = {},
): { version: number; path: string } {
  requireProject(project);
  if (!existsSync(file)) throw new LabError(`file inesistente: ${file}`);
  return withProject(project, () => {
    const d = db();
    if (!d.query("SELECT 1 FROM photos WHERE id = ?").get(photo)) throw new LabError(`foto sconosciuta: ${photo}`);
    if (opts.parent !== undefined) versionId(photo, opts.parent);
    return d.transaction(() => {
      const version = nextVersionNumber(photo);
      const dir = join(dirsFor(project).GEN_DIR, photo);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `v${String(version).padStart(2, "0")}.png`);
      // COPYFILE_EXCL: un file gia' presente con quel nome non si sovrascrive mai
      copyFileSync(file, path, 1);
      const note = opts.note ?? "";
      const config = JSON.stringify({ recipe: opts.recipe ?? "lab", parent: opts.parent ?? null });
      d.run(
        `INSERT INTO versions (photo_id, version_number, image_path, prompt_used, config, lineage, provider, credits, source, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'local', 0, 'generated', ?, ?)`,
        [photo, version, path, note, config, config, note, Date.now()],
      );
      if (opts.parent !== undefined) setParent(photo, version, opts.parent);
      return { version, path };
    })();
  });
}

export function recordReview(
  project: string,
  photo: string,
  version: number,
  r: { reviewer: string; author: string; verdict: string; checklist: unknown },
): { id: number } {
  requireProject(project);
  const reviewer = r.reviewer?.trim();
  const author = r.author?.trim();
  if (!reviewer || !author) throw new LabError("servono --reviewer e --author");
  if (reviewer === author) throw new LabError(`il revisore (${reviewer}) e' chi ha prodotto la versione: serve un altro agente`);
  if (r.verdict !== "pass" && r.verdict !== "fail") throw new LabError("--verdict deve essere pass o fail");
  if (!Array.isArray(r.checklist) || r.checklist.length === 0) {
    throw new LabError("checklist vuota: una voce per ogni feedback numerato del brief della foto");
  }
  const items = r.checklist as ChecklistItem[];
  for (const [i, it] of items.entries()) {
    if (!it || typeof it !== "object" || it.item === undefined || typeof it.status !== "string") {
      throw new LabError(`voce ${i + 1} della checklist malformata: serve {item, status, evidence}`);
    }
    if (!it.evidence || !String(it.evidence).trim()) throw new LabError(`voce ${it.item}: manca la prova (evidence)`);
  }
  const notOk = items.filter((it) => it.status !== "ok");
  if (r.verdict === "pass" && notOk.length) {
    throw new LabError(`verdict pass con voci non ok: ${notOk.map((it) => `${it.item}=${it.status}`).join(", ")}`);
  }
  return withProject(project, () => {
    const vid = versionId(photo, version);
    const res = db().run(
      "INSERT INTO version_reviews (version_id, reviewer, author, verdict, checklist, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      [vid, reviewer, author, r.verdict, JSON.stringify(items), Date.now()],
    );
    return { id: Number(res.lastInsertRowid) };
  });
}

export function versionLink(project: string, photo: string, version: number): string {
  const ui = (process.env.DARKROOM_UI ?? "http://localhost:3535").replace(/\/$/, "");
  return `${ui}/p/${encodeURIComponent(project)}/photo/${encodeURIComponent(photo)}?v=${version}`;
}

export function deliver(project: string, photo: string, version: number): { link: string; review: number } {
  requireProject(project);
  return withProject(project, () => {
    const vid = versionId(photo, version);
    const last = db()
      .query<{ id: number; verdict: string; reviewer: string }, [number]>(
        "SELECT id, verdict, reviewer FROM version_reviews WHERE version_id = ? ORDER BY id DESC LIMIT 1",
      )
      .get(vid);
    if (!last) throw new LabError(`v${version} non ha nessuna revisione: prima \`bun run lab review\` da un altro agente`);
    if (last.verdict !== "pass") {
      throw new LabError(`l'ultima revisione di v${version} (${last.reviewer}) e' fail: si corregge e si rifa' la revisione`);
    }
    db().run(
      `INSERT INTO version_deliveries (version_id, review_id, delivered_at) VALUES (?, ?, ?)
       ON CONFLICT(version_id) DO UPDATE SET review_id = excluded.review_id, delivered_at = excluded.delivered_at`,
      [vid, last.id, Date.now()],
    );
    return { link: versionLink(project, photo, version), review: last.id };
  });
}

/** `--mark "x0,y0,x1,y1:etichetta"`: l'etichetta e' tutto cio' che segue i primi due punti. */
export function parseMarkArg(arg: string, n: number) {
  const i = arg.indexOf(":");
  const nums = (i < 0 ? arg : arg.slice(0, i)).split(",").map((v) => Number(v.trim()));
  if (i < 0 || nums.length !== 4) throw new LabError(`--mark non valido (x0,y0,x1,y1:etichetta): ${arg}`);
  const [x0, y0, x1, y1] = nums as [number, number, number, number];
  return { n, x0, y0, x1, y1, label: arg.slice(i + 1).trim() };
}

/**
 * Difetti di una versione come riquadri numerati (annotazione author='agent', senza PNG):
 * la pagina della foto li disegna sopra l'immagine. Scrive nel DB del progetto, come import-version.
 */
export function annotateVersion(
  project: string,
  photo: string,
  version: number,
  marks: unknown[],
  note = "",
): { annotation: number; marks: number } {
  requireProject(project);
  const parsed = parseMarks(marks);
  if (!parsed) throw new LabError("marks non validi: servono x1>x0, y1>y0 e un'etichetta");
  return withProject(project, () => {
    versionId(photo, version);
    return { annotation: insertMarksAnnotation({ photo_id: photo, version_number: version, marks: parsed, note, author: "agent" }), marks: parsed.length };
  });
}
