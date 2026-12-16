import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { currentProjectId, dirsFor, genDir } from "./project.ts";
import { DB_PATH } from "./config.ts";

// Paths are centralized in config.ts (env-driven). Re-exported here so existing
// imports from "./db.ts" keep working. These bind to the ENV/default project;
// per-project data dirs come from project.ts accessors (genDir(), rawDir()…).
export {
  ROOT,
  DATA_DIR,
  RAW_DIR,
  TEST1_DIR,
  GEN_DIR,
  FINAL_DIR,
  DB_PATH,
} from "./config.ts";

export const DEFAULT_GLOBAL_PROMPT = `Use image generation to edit this photo.

Base Rules: Use the original image as strict base. Editing only (no generation). Do NOT add/remove elements. Do NOT alter composition or structure.

Realism & Materials: Preserve textures, materials, and natural grain. Maintain full surface realism. No smoothing. No plastic effect. No artificial sharpening.

Lighting (Cinematic & Natural): Preserve original lighting direction and sources. Do NOT introduce new light or alter scene logic. Preserve original time-of-day and overall scene mood. Amplify existing light only: Increase light/shadow contrast (no detail loss). Gently boost natural highlights. Deepen shadows without crushing blacks. Add soft gradients following original light.

Bloom / Glare + White Enhancement: Apply ONLY on existing bright sources. Keep soft, diffused, physically plausible. No heavy glow or washed highlights. Subtle lens flare only if coherent. Gently lift whites ONLY where naturally illuminated. Increase brightness without clipping details. Preserve texture inside highlights. Blend whites seamlessly into bloom. Avoid flat pure white. Keep transitions soft, airy, and natural.

Color Grading: Preserve original color balance of the scene. Maintain natural greens and blues. Respect scene context (daylight, night tones, artificial lighting). Pink tones: Brighter, lighter, more airy, slightly desaturated. Slightly warm highlights. Neutral, clean shadows. Preserve smooth color transitions.

Enhancements: Remove only minor distractions. Apply subtle perspective correction. Maintain full detail fidelity.

Subject Handling: Keep subject sharp and naturally separated via light contrast. No artificial depth of field.

Motion Blur: Apply ONLY to already moving elements. Keep subtle and realistic.

Hard Constraints: No AI artifacts. No fake lighting. No inconsistent shadows. No HDR or overprocessed look.

Style: Cinematic, minimal, editorial photography. Soft atmospheric light. Delicate colors. Refined bloom. Premium editorial look with preserved texture and authentic mood.

OUTPUT THE EDITED IMAGE.`;

// Una connessione per percorso: il registro globale può condividere il database
// della galleria predefinita, senza aprire due handle sullo stesso file.
const _handles = new Map<string, Database>();

export function db(): Database {
  return openDatabase(dirsFor(currentProjectId()).DB_PATH);
}

/** Il registro globale deve restare raggiungibile anche rimuovendo un progetto. */
export function defaultDb(): Database {
  return openDatabase(DB_PATH);
}

function openDatabase(path: string): Database {
  const cached = _handles.get(path);
  if (cached) return cached;
  mkdirSync(dirname(path), { recursive: true });
  const d = new Database(path, { create: true });
  // BEFORE every other PRAGMA. WAL lets readers and a writer coexist but not two
  // writers, and SQLite's default is zero wait: any contention becomes an
  // immediate error instead of a pause of milliseconds.
  //
  // The order is not a matter of style: `journal_mode = WAL` is itself a write,
  // and with another process in the way it failed with SQLITE_BUSY_RECOVERY
  // *before* the timeout was set — the server did not start at all, dying while
  // importing app.ts. Actually seen, not theorised: the backend went down this
  // way while a second process opened the same DB.
  d.run("PRAGMA busy_timeout = 5000");
  d.run("PRAGMA journal_mode = WAL");
  d.run("PRAGMA foreign_keys = ON");
  // Registriamo prima di inizializzare, così eventuali chiamate annidate
  // durante la migrazione riusano la stessa connessione.
  _handles.set(path, d);
  initSchemaOn(d);
  return d;
}

const SCHEMA_STATEMENTS = [
  // Il registro sopravvive a MCP e backend: nessun dato della galleria cambia.
  `CREATE TABLE IF NOT EXISTS mcp_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tool TEXT NOT NULL,
    arguments TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'errore')),
    message TEXT NOT NULL,
    duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
    project TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_log_when ON mcp_log(created_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_log_filter ON mcp_log(tool, outcome, id DESC)`,
  `CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    original_path TEXT NOT NULL,
    original_ext TEXT NOT NULL,
    favorite_version_id INTEGER,
    custom_prompt TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    photo_id TEXT NOT NULL,
    version_number INTEGER NOT NULL,
    image_path TEXT NOT NULL,
    prompt_used TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('imported','generated')),
    created_at INTEGER NOT NULL,
    UNIQUE(photo_id, version_number),
    FOREIGN KEY(photo_id) REFERENCES photos(id) ON DELETE CASCADE
  )`,
  // Carries `id` so the gallery's "latest version per photo" subqueries
  // (`WHERE photo_id = ? ORDER BY id DESC LIMIT 1`) are covering.
  `CREATE INDEX IF NOT EXISTS idx_versions_photo_id ON versions(photo_id, id DESC)`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    photo_id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','running','done','failed','cancelled')),
    result_version_id INTEGER,
    error TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, created_at)`,
  // Video generation runs on one GPU over the network, so the queue is a
  // queue of one — but it still has to survive a restart: a WAN generation is
  // ninety seconds when it fits in memory and an hour when it doesn't, and a
  // reload in the middle would otherwise lose the fact that the card is busy.
  `CREATE TABLE IF NOT EXISTS video_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shot TEXT NOT NULL,
    take TEXT NOT NULL DEFAULT 'a',
    prompt TEXT NOT NULL,
    params TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','running','done','failed','cancelled')),
    prompt_id TEXT,
    frames INTEGER,
    log TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_video_jobs_status ON video_jobs(status, created_at)`,
  `CREATE TABLE IF NOT EXISTS orphans (
    filename TEXT PRIMARY KEY,
    source_path TEXT NOT NULL,
    assigned_photo_id TEXT,
    skipped INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  // Saved color-grade templates. `grade` is a full ColorGrade JSON; `source`
  // records where it came from (manual save, or an imported Lightroom/LUT/JSON
  // template) so the UI can badge provenance.
  // Recipes extracted from a reference image (REF-02). Kept apart from
  // `presets` (which are colour grades): here the body is the prompt text, and
  // `from_reference` holds the link to the image it was born from — without it,
  // six months later a recipe is a sentence with no provenance.
  `CREATE TABLE IF NOT EXISTS recipes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    body TEXT NOT NULL,
    from_reference TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS presets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    grade TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'manual',
    created_at INTEGER NOT NULL
  )`,
  // Quality control. `failure_modes` is the catalogue of ways a render can come
  // out wrong; each one is either a cheap pixel measurement or a yes/no question
  // for the local vision model, and can also contribute a clause to the prompt's
  // "Do not" block. `version_checks` records what each check said about a render.
  `CREATE TABLE IF NOT EXISTS failure_modes (
    code TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pixel','vlm')),
    question TEXT,
    negative_clause TEXT,
    threshold REAL,
    gate_enabled INTEGER NOT NULL DEFAULT 1,
    builtin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS version_checks (
    version_id INTEGER NOT NULL,
    code TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK (verdict IN ('hit','clear','unsure','error')),
    detail TEXT,
    checked_at INTEGER NOT NULL,
    PRIMARY KEY (version_id, code),
    FOREIGN KEY(version_id) REFERENCES versions(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_version_checks_code ON version_checks(code, verdict)`,
  // Storyboard characters: a named subject with a reference image, pinned on
  // panels so successive generations keep the same face/outfit. `reference_photo_id`
  // points at a photo of this same project (ON DELETE SET NULL: losing the
  // reference must not delete the character).
  `CREATE TABLE IF NOT EXISTS characters (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    reference_photo_id TEXT REFERENCES photos(id) ON DELETE SET NULL,
    description TEXT,
    created_at INTEGER NOT NULL
  )`,
  // Collections: the publishing unit. A gallery of 200 travel photos becomes a
  // handful of posts/carousels, each an ordered subset. A photo belongs to at
  // most one collection (`photo_id` is the PK of the membership table) —
  // publishing the same shot twice is a mistake, not a feature.
  `CREATE TABLE IF NOT EXISTS collections (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    caption TEXT,
    position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  // `reference_photo_id`: the photo that dictates the post's colour. It is
  // attached to EVERY generation in the group as a second image, so the model
  // sees the target instead of having to guess it. It is the difference between
  // harmonising (correcting afterwards, with a filter on top) and generating
  // already coherent.
  `CREATE INDEX IF NOT EXISTS idx_collections_position ON collections(position)`,
  `CREATE TABLE IF NOT EXISTS collection_photos (
    photo_id TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_collection_photos ON collection_photos(collection_id, position)`,
  // Collage: one carousel slide made of several photos. The photos composing it
  // stay ordinary members of the post (the same `collection_photos`) — the
  // collage does not consume them, it groups them: dissolving it puts them back
  // in line exactly where they were. `position` is the SLIDE's position in the
  // post, on the same scale as single photos. `mode` is the composition (hero,
  // mosaic, grid, stack, split): all full-bleed, with no frames and no visible
  // background. `layout` is only used by 'grid'.
  `CREATE TABLE IF NOT EXISTS collages (
    id TEXT PRIMARY KEY,
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    mode TEXT NOT NULL DEFAULT 'hero',
    layout TEXT NOT NULL DEFAULT '2x2',
    position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS collage_photos (
    photo_id TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
    collage_id TEXT NOT NULL REFERENCES collages(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_collage_photos ON collage_photos(collage_id, position)`,
  `CREATE INDEX IF NOT EXISTS idx_collages_collection ON collages(collection_id, position)`,

  // Cosa e' entrato davvero in una generazione, e in che ordine.
  //
  // Lo schema diceva «una versione appartiene a una foto» (`versions.photo_id`,
  // NOT NULL con chiave esterna) e il lavoro vero lo smentiva: una variante di
  // `profilo` nasce da TRE scatti piu' una reference di stile. Tutto cio' che
  // eccedeva la singola foto viveva in `versions.lineage`, JSON dentro una colonna
  // TEXT: nessun vincolo, non interrogabile, e nessuno si accorgeva se restava
  // vuota. Misurato su `profilo`: 12 versioni su 12 dichiaravano piu' di una
  // sorgente, e ZERO di quelle 36 righe era una relazione nel database.
  //
  // `path` c'e' sempre: e' il file allegato davvero. `photo_id` e' l'identita',
  // quando l'ingresso e' una foto del progetto e il nome si risolve. Averli
  // separati non e' ridondanza -- con `ON DELETE SET NULL` su `photo_id`,
  // cancellare una foto lascia una riga che dice ancora QUALE file e' entrato,
  // invece di far fallire la cancellazione su un CHECK.
  //
  // `position` sta nella chiave primaria, e non e' estetica: e' cio' che rende la
  // migrazione ripetibile con `INSERT OR IGNORE`, senza una tabella di stato che
  // questo progetto non ha.
  `CREATE TABLE IF NOT EXISTS version_inputs (
    version_id INTEGER NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    kind       TEXT    NOT NULL CHECK (kind IN ('source','reference')),
    path       TEXT    NOT NULL,
    photo_id   TEXT    REFERENCES photos(id) ON DELETE SET NULL,
    position   INTEGER NOT NULL DEFAULT 0,
    origin     TEXT    NOT NULL DEFAULT 'recorded'
                       CHECK (origin IN ('recorded','reconstructed')),
    PRIMARY KEY (version_id, kind, position),
    CHECK (kind = 'source' OR photo_id IS NULL)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_version_inputs_photo
     ON version_inputs(photo_id, version_id) WHERE photo_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_version_inputs_ref
     ON version_inputs(path) WHERE kind = 'reference'`,

  // A cosa serve una reference: a tenere il VISO (identita') o a imporre un
  // ASPETTO (stile). Sono due lavori opposti sulla stessa immagine — una
  // reference di identita' allegata come stile fa somigliare tutto a lei, una di
  // stile allegata come identita' cambia la faccia — e finora si distinguevano
  // solo dal nome del file, cioe' per convenzione fra umani.
  //
  // Tabella a parte e non colonna: le reference sono FILE su disco, elencati
  // leggendo la cartella. Una riga qui e' un'annotazione su un file, e un file
  // cancellato a mano lascia una riga orfana che non fa danno.
  // Segni e note di Attilio sopra una versione o una reference. Il PNG salvato
  // e' gia' composto (immagine + tratti): e' cio' che l'agente legge, e resta
  // leggibile anche senza Darkroom. Una fra versione e reference, mai entrambe.
  `CREATE TABLE IF NOT EXISTS annotations (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    photo_id       TEXT,
    version_number INTEGER,
    ref_file       TEXT,
    image_path     TEXT    NOT NULL,
    note           TEXT    NOT NULL DEFAULT '',
    created_at     INTEGER NOT NULL,
    CHECK ((photo_id IS NOT NULL AND version_number IS NOT NULL AND ref_file IS NULL)
        OR (photo_id IS NULL AND version_number IS NULL AND ref_file IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_annotations_target
     ON annotations(photo_id, version_number, ref_file)`,
  // Cancello di consegna (bun run lab review/deliver): una versione si mostra ad Attilio solo
  // dopo una revisione pass di chi NON l'ha prodotta. checklist = JSON, una voce per feedback
  // numerato del brief della foto, con esito e prova.
  `CREATE TABLE IF NOT EXISTS version_reviews (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    version_id INTEGER NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    reviewer   TEXT    NOT NULL,
    author     TEXT    NOT NULL,
    verdict    TEXT    NOT NULL CHECK (verdict IN ('pass','fail')),
    checklist  TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK (reviewer <> author)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_version_reviews_version ON version_reviews(version_id, id DESC)`,
  // Le versioni uscite da `lab deliver`: e' questa riga che scripts/lab/deliver_guard.py legge.
  `CREATE TABLE IF NOT EXISTS version_deliveries (
    version_id   INTEGER PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,
    review_id    INTEGER NOT NULL REFERENCES version_reviews(id),
    delivered_at INTEGER NOT NULL
  )`,
  // Le foto che chi lavora ha scelto per il PROSSIMO giro: e' un segno che si mette e si toglie,
  // separato dal ruolo (quello dice a cosa serve una reference, questo dice se oggi la voglio).
  `CREATE TABLE IF NOT EXISTS reference_pick (
    file TEXT PRIMARY KEY,
    picked_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS reference_meta (
    file TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK (role IN ('stile','identita','accessorio')),
    updated_at INTEGER NOT NULL
  )`,

  // Cosa C'E' DENTRO una reference, letto dall'immagine: luce, tonalita',
  // inquadratura, pelle, resa. Il motore esisteva gia' (`/api/reference/extract`)
  // ma il risultato finiva in una «ricetta» con un nome da inventare, staccata
  // dal file: in tre settimane di lavoro su profilo ne sono state salvate ZERO,
  // e intanto la luce della reference e' stata descritta a mano, male, sedici
  // volte.
  //
  // Tabella separata da `reference_meta` per lo stesso motivo per cui quella e'
  // separata dalle foto, e per uno in piu': il RUOLO e' una decisione di chi
  // lavora, la DESCRIZIONE e' un fatto derivato dall'immagine. Tenerli insieme
  // vorrebbe dire non poter descrivere un file finche' non gli si e' dato un
  // ruolo (`role` e' NOT NULL), che e' esattamente l'ordine sbagliato: si
  // guarda cosa c'e' dentro, poi si decide a cosa serve.
  `CREATE TABLE IF NOT EXISTS reference_prompt (
    file TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    aspects INTEGER NOT NULL,
    missing TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  )`,
  // I QR della scansione del volto dal telefono: il token nell'indirizzo e'
  // l'unica chiave della pagina di caricamento, e scade (massimo 24 ore).
  `CREATE TABLE IF NOT EXISTS scan_sessions (
    token TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    uploads INTEGER NOT NULL DEFAULT 0,
    last_folder TEXT
  )`,
];

/**
 * Riempie `version_inputs` per le versioni che non ce l'hanno ancora.
 *
 * Tre fonti, in ordine di precedenza, e nessuna invenzione:
 *
 *   1. `lineage.sources` / `lineage.refs` — cio' che era stato registrato al
 *      momento della generazione. `origin='recorded'`.
 *   2. `jobs.ref_paths` del job che ha prodotto la versione, quando il lineage
 *      non dice niente sui riferimenti: quel job quei file li ha allegati
 *      davvero. `origin='recorded'`.
 *   3. `versions.photo_id` come unica sorgente, quando ne' 1 ne' 2 dicono
 *      niente. `origin='reconstructed'` — ed e' il caso MAGGIORITARIO: sul DB
 *      del repo 2733 versioni su 3007 non hanno nemmeno un job collegato.
 *      Marcarle come dedotte e' cio' che impedisce alla vista di spacciarle per
 *      registrate.
 *
 * Ripetibile senza una tabella di stato delle migrazioni — che questo progetto
 * non ha, e introdurla qui sarebbe un secondo cambiamento travestito. A renderla
 * tale ci sono DUE cose, e misurandole si e' visto che bastano una per una:
 * togliere il `NOT EXISTS` lascia le prove verdi (le riscritture cadono sulla
 * chiave composta), e togliere l'`INSERT OR IGNORE` pure (le versioni gia'
 * fatte non vengono nemmeno guardate). Restano tutte e due perche' rispondono a
 * domande diverse: il filtro evita di ripercorrere tremila versioni a ogni
 * avvio, la chiave e' cio' che impedisce due ingressi nella stessa posizione —
 * e quella e' una regola dello schema, non un'ottimizzazione.
 */
function popolaVersionInputs(d: Database): void {
  // Una mappa per nome di file: i nomi nel lineage sono basename («1.PNG»,
  // «ChatGPT Image Aug 15….png») e vanno ricondotti a un id quando si puo'.
  // Quando non si puo', la riga si scrive lo stesso col nome grezzo: un ingresso
  // mezzo noto resta un ingresso, e buttarlo sarebbe lo stesso silenzio che
  // questa tabella corregge.
  const perNome = new Map<string, string>();
  for (const r of d
    .query<{ id: string; original_path: string }, []>(
      "SELECT id, original_path FROM photos WHERE original_path IS NOT NULL",
    )
    .all()) {
    const nome = r.original_path.split("/").pop();
    if (nome && !perNome.has(nome)) perNome.set(nome, r.id);
  }
  const idPer = (percorso: string): string | null => {
    const nome = percorso.split("/").pop() ?? percorso;
    return perNome.get(nome) ?? (perNome.has(percorso) ? perNome.get(percorso)! : null);
  };

  const scrivi = d.prepare(
    `INSERT OR IGNORE INTO version_inputs (version_id, kind, path, photo_id, position, origin)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );

  const versioni = d
    .query<{ id: number; photo_id: string; lineage: string | null }, []>(
      `SELECT v.id, v.photo_id, v.lineage FROM versions v
        WHERE NOT EXISTS (SELECT 1 FROM version_inputs vi WHERE vi.version_id = v.id)`,
    )
    .all();
  if (versioni.length === 0) return;

  const refDelJob = new Map<number, string[]>();
  for (const j of d
    .query<{ result_version_id: number; ref_paths: string | null }, []>(
      `SELECT result_version_id, ref_paths FROM jobs
        WHERE result_version_id IS NOT NULL AND ref_paths IS NOT NULL`,
    )
    .all()) {
    try {
      const v = JSON.parse(j.ref_paths ?? "[]");
      if (Array.isArray(v) && v.length) refDelJob.set(j.result_version_id, v.map(String));
    } catch {
      // Un lineage o un ref_paths illeggibile non ferma la migrazione: la
      // versione ricade sul caso dedotto, che e' sempre disponibile.
    }
  }

  const tutto = d.transaction(() => {
    for (const v of versioni) {
      let sorgenti: string[] = [];
      let riferimenti: string[] = [];
      if (v.lineage) {
        try {
          const l = JSON.parse(v.lineage) as { sources?: unknown; refs?: unknown };
          if (Array.isArray(l.sources)) sorgenti = l.sources.map(String);
          if (Array.isArray(l.refs)) riferimenti = l.refs.map(String);
        } catch {
          /* vedi sopra */
        }
      }
      if (riferimenti.length === 0) riferimenti = refDelJob.get(v.id) ?? [];

      const dedotta = sorgenti.length === 0;
      if (dedotta) sorgenti = [v.photo_id];
      const provenienza = dedotta ? "reconstructed" : "recorded";

      sorgenti.forEach((p, i) => {
        scrivi.run(v.id, "source", p, dedotta ? v.photo_id : idPer(p), i, provenienza);
      });
      riferimenti.forEach((p, i) => {
        scrivi.run(v.id, "reference", p, null, i, "recorded");
      });
    }
  });
  tutto();
}

function hasColumn(d: Database, table: string, col: string): boolean {
  const rows = d
    .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
    .all();
  return rows.some((r) => r.name === col);
}

/** Create tables + run idempotent migrations on a specific handle. Called once
 *  per project when its DB is first opened (see db()). Exported so tests can
 *  exercise the migration path on a throwaway handle (including a "legacy" DB
 *  built with the v0 schema) without going through the per-project cache. */
export function initSchemaOn(d: Database): void {
  for (const stmt of SCHEMA_STATEMENTS) {
    d.run(stmt);
  }

  // Migrations: structured prompt config columns (added later than v0 schema).
  if (!hasColumn(d, "versions", "config")) {
    d.run("ALTER TABLE versions ADD COLUMN config TEXT");
  }
  if (!hasColumn(d, "photos", "config_override")) {
    d.run("ALTER TABLE photos ADD COLUMN config_override TEXT");
  }
  if (!hasColumn(d, "jobs", "config")) {
    d.run("ALTER TABLE jobs ADD COLUMN config TEXT");
  }
  if (!hasColumn(d, "photos", "taken_at")) {
    d.run("ALTER TABLE photos ADD COLUMN taken_at INTEGER");
  }
  // Multi-provider jobs: 'chatgpt' (default, CDP/Codex worker) or 'higgsfield'.
  if (!hasColumn(d, "jobs", "provider")) {
    d.run("ALTER TABLE jobs ADD COLUMN provider TEXT NOT NULL DEFAULT 'chatgpt'");
  }
  // For higgsfield jobs: JSON {model, params:{...}} driving generate_image.
  if (!hasColumn(d, "jobs", "provider_params")) {
    d.run("ALTER TABLE jobs ADD COLUMN provider_params TEXT");
  }
  // Human-readable current step while a job is running (e.g. "upload", "generate").
  if (!hasColumn(d, "jobs", "progress")) {
    d.run("ALTER TABLE jobs ADD COLUMN progress TEXT");
  }
  // Where the version this job will produce comes from: recipe, set of sources,
  // references. The tree needs it to group variants.
  //
  // Without it, generations made through the queue all ended up under "origin
  // not recorded" while only those launched from a hand-written script had a
  // lineage: the perverse effect is that the CORRECT route gave the worse
  // result, and to get a readable tree you were better off writing INSERTs by
  // hand. That is how two failures were born in a single day: a path outside
  // the convention (thumbnails at 500) and timestamps in seconds instead of
  // milliseconds (chronological order reversed).
  if (!hasColumn(d, "jobs", "lineage")) {
    d.run("ALTER TABLE jobs ADD COLUMN lineage TEXT");
  }

  // `piano` -> `shot`. The column was the last Italian name in the schema, and
  // a name that only half the codebase can read is a name that gets read
  // wrong: the row came back as `{piano}` while the type said `{shot}`, which
  // TypeScript cannot catch across a `SELECT *`. Renamed in place, so an
  // existing queue survives the upgrade.
  if (hasColumn(d, "video_jobs", "piano") && !hasColumn(d, "video_jobs", "shot")) {
    d.run("ALTER TABLE video_jobs RENAME COLUMN piano TO shot");
  }
  // Which channel to work THIS job with: cdp, codex, codex-http, openai.
  //
  // It used to be a global-only choice, read when the process started: to
  // generate with a different backend you had to restart the service, and the
  // restart changes the behaviour of every project instead of the single
  // generation. NULL = use the system one, which stays the default.
  if (!hasColumn(d, "jobs", "backend")) {
    d.run("ALTER TABLE jobs ADD COLUMN backend TEXT");
  }
  // Acknowledged-by-user flag: hides a failed job from the alert list (kept in
  // the per-photo generation log until retention prunes it).
  if (!hasColumn(d, "jobs", "seen")) {
    d.run("ALTER TABLE jobs ADD COLUMN seen INTEGER NOT NULL DEFAULT 0");
  }
  // How many times this job was actually picked up by a worker (retries on
  // rate-limit increment this), and when it first started — so the log can show
  // real total elapsed instead of a per-attempt timer that resets on requeue.
  // Terzo ruolo di una reference: ACCESSORIO. Un oggetto da indossare o
  // tenere (occhiali, giacca) si allega per copiarne forma e dettagli, non per
  // la faccia (identita') ne' per luce e colore (stile). Finora gli occhiali
  // stavano fra le reference senza ruolo, e il prompt era l'unico posto che
  // diceva a cosa servissero. SQLite non modifica un CHECK: la tabella si
  // ricostruisce, una volta sola, quando il vincolo vecchio non lo conosce.
  const metaSql = (d.query("SELECT sql FROM sqlite_master WHERE name = 'reference_meta'").get() as
    | { sql: string }
    | null)?.sql;
  if (metaSql && !metaSql.includes("accessorio")) {
    d.transaction(() => {
      d.run(`CREATE TABLE reference_meta_nuova (
        file TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK (role IN ('stile','identita','accessorio')),
        updated_at INTEGER NOT NULL
      )`);
      d.run("INSERT INTO reference_meta_nuova SELECT file, role, updated_at FROM reference_meta");
      d.run("DROP TABLE reference_meta");
      d.run("ALTER TABLE reference_meta_nuova RENAME TO reference_meta");
    })();
  }
  if (!hasColumn(d, "jobs", "attempts")) {
    d.run("ALTER TABLE jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn(d, "jobs", "first_started_at")) {
    d.run("ALTER TABLE jobs ADD COLUMN first_started_at INTEGER");
  }
  // Record on each version which engine + settings produced it.
  if (!hasColumn(d, "versions", "provider")) {
    d.run("ALTER TABLE versions ADD COLUMN provider TEXT");
  }
  if (!hasColumn(d, "versions", "provider_params")) {
    d.run("ALTER TABLE versions ADD COLUMN provider_params TEXT");
  }
  // Credits spent to produce this version (Higgsfield). NULL for free/chatgpt.
  if (!hasColumn(d, "versions", "credits")) {
    d.run("ALTER TABLE versions ADD COLUMN credits REAL");
  }
  // Every call to a paid backend, successful or not.
  //
  // The cost sat only on `versions`, that is, what ended up in the gallery was
  // what got counted. But it is the CALL that is paid for: a discarded
  // generation, one that failed after the model had already produced the image,
  // or a calibration trial launched from a script all cost the same and left no
  // trace. Measured on 26/08: 21 images generated, 6 counted, $1.26 shown
  // against ~$4.47 real. The number on the bar was not imprecise, it was
  // structurally incomplete.
  d.run(`CREATE TABLE IF NOT EXISTS api_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    quality TEXT,
    output_tokens INTEGER,
    cost_usd REAL NOT NULL,
    ok INTEGER NOT NULL DEFAULT 1,
    origin TEXT,
    created_at INTEGER NOT NULL
  )`);
  d.run("CREATE INDEX IF NOT EXISTS api_calls_created ON api_calls(created_at)");

  // Remember the last Higgsfield selection (model + params) chosen for a photo.
  if (!hasColumn(d, "photos", "higgsfield_selection")) {
    d.run("ALTER TABLE photos ADD COLUMN higgsfield_selection TEXT");
  }
  // Per-photo extra instructions, appended to the prompt on top of the config.
  if (!hasColumn(d, "photos", "extra_instructions")) {
    d.run("ALTER TABLE photos ADD COLUMN extra_instructions TEXT");
  }
  // Per-photo color-grade override (JSON ColorGrade). NULL = use the global grade.
  if (!hasColumn(d, "photos", "grade_override")) {
    d.run("ALTER TABLE photos ADD COLUMN grade_override TEXT");
  }
  // Per-photo freeform review note the human jots on the grid ("too dark",
  // "keep the sign", "recompose tighter"). Distinct from extra_instructions:
  // NOT auto-injected into the prompt — it's read in bulk to distill the next
  // run's generic + per-photo direction. NULL = no note.
  if (!hasColumn(d, "photos", "feedback")) {
    d.run("ALTER TABLE photos ADD COLUMN feedback TEXT");
  }
  // 'original' = imported source photo; 'generated' = created from scratch via a
  // text-to-image job (no source file; the first render becomes its original).
  if (!hasColumn(d, "photos", "kind")) {
    d.run("ALTER TABLE photos ADD COLUMN kind TEXT NOT NULL DEFAULT 'original'");
  }
  // 'edit' = transform photo.original_path with the prompt (default);
  // 'generate' = text-to-image, no source image.
  if (!hasColumn(d, "jobs", "mode")) {
    d.run("ALTER TABLE jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'edit'");
  }
  // Override input image for an edit job. NULL = use photo.original_path.
  // Set by the bake orchestrator so a generative ('ai') step edits the working
  // image produced by the previous step (enables multi-pass pipelines).
  if (!hasColumn(d, "jobs", "input_path")) {
    d.run("ALTER TABLE jobs ADD COLUMN input_path TEXT");
  }

  // ---- Culling ------------------------------------------------------------
  // Il giudizio dato allo scatto mentre si sceglie cosa lavorare. Distinto dalla
  // stella della versione, che dice quale *render* di una foto e' quello buono:
  // qui si dice se lo scatto merita di essere lavorato, prima che esista un render.
  //
  // NULL non e' zero. Una foto senza stelle e' "non ancora giudicata", una a zero
  // stelle e' "guardata e scartata", e chi riprende il lavoro il giorno dopo deve
  // poterle distinguere.
  if (!hasColumn(d, "photos", "culling_stelle")) {
    d.run("ALTER TABLE photos ADD COLUMN culling_stelle INTEGER");
  }
  // rosso | giallo | verde | blu | viola. Il colore esce nel sidecar XMP.
  if (!hasColumn(d, "photos", "culling_colore")) {
    d.run("ALTER TABLE photos ADD COLUMN culling_colore TEXT");
  }
  // Gruppo della raffica a cui lo scatto appartiene, e se ne e' la primaria.
  if (!hasColumn(d, "photos", "culling_gruppo")) {
    d.run("ALTER TABLE photos ADD COLUMN culling_gruppo TEXT");
  }
  if (!hasColumn(d, "photos", "culling_primaria")) {
    d.run("ALTER TABLE photos ADD COLUMN culling_primaria INTEGER NOT NULL DEFAULT 0");
  }
  // Vero quando il raggruppamento e' stato corretto a mano: le correzioni umane
  // sopravvivono a un nuovo giro dell'algoritmo, le sue no.
  if (!hasColumn(d, "photos", "culling_gruppo_manuale")) {
    d.run("ALTER TABLE photos ADD COLUMN culling_gruppo_manuale INTEGER NOT NULL DEFAULT 0");
  }
  // Firma percettiva, calcolata dal motore: struttura (64 bit come stringa,
  // perche' SQLite non ha interi senza segno), colore, nitidezza.
  if (!hasColumn(d, "photos", "firma_struttura")) {
    d.run("ALTER TABLE photos ADD COLUMN firma_struttura TEXT");
  }
  if (!hasColumn(d, "photos", "firma_colore")) {
    d.run("ALTER TABLE photos ADD COLUMN firma_colore TEXT");
  }
  if (!hasColumn(d, "photos", "firma_nitidezza")) {
    d.run("ALTER TABLE photos ADD COLUMN firma_nitidezza REAL");
  }
  d.run("CREATE INDEX IF NOT EXISTS photos_culling_gruppo ON photos(culling_gruppo)");

  // ---- Storyboard ---------------------------------------------------------
  // A storyboard is an ordinary project whose photos are panels: same
  // versioning, same job queue, plus an order and a duration. A photo gallery
  // simply leaves these NULL and behaves exactly as before.
  if (!hasColumn(d, "photos", "sequence_index")) {
    d.run("ALTER TABLE photos ADD COLUMN sequence_index INTEGER");
  }
  // Panel duration in ms, mirroring Storyboarder's board.duration.
  if (!hasColumn(d, "photos", "duration_ms")) {
    d.run("ALTER TABLE photos ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 3000");
  }
  // Free-text scene/shot label ("INT. BAR - NIGHT"), exported as board.dialogue-less notes.
  if (!hasColumn(d, "photos", "scene_label")) {
    d.run("ALTER TABLE photos ADD COLUMN scene_label TEXT");
  }
  // JSON array of character ids pinned on this panel.
  if (!hasColumn(d, "photos", "character_ids")) {
    d.run("ALTER TABLE photos ADD COLUMN character_ids TEXT");
  }
  // JSON array of extra reference images attached to the generation request
  // (character references). NULL = single-image request, the historical path.
  if (!hasColumn(d, "jobs", "ref_paths")) {
    d.run("ALTER TABLE jobs ADD COLUMN ref_paths TEXT");
  }
  // The human judgement on ONE VARIANT, distinct from the "pick" that sits on
  // the photo: choosing among variants and choosing among photos are two
  // different gestures, and keeping them on the same field would force you to
  // pick just one of them.
  // NULL = not judged yet, which is not the same thing as "discarded".
  if (!hasColumn(d, "versions", "verdict")) {
    d.run("ALTER TABLE versions ADD COLUMN verdict TEXT"); // keep | maybe | discard
  }

  // The verdicts stored on a version were Italian words the whole UI compared
  // against. Renaming only the code would have made every judgement already
  // made read as "never looked at" — the work of going through a set one
  // render at a time, silently undone, so the values move with the code.
  for (const [from, to] of [["tieni", "keep"], ["forse", "maybe"], ["scarta", "discard"]] as const) {
    d.run("UPDATE versions SET verdict = ? WHERE verdict = ?", [to, from]);
  }
  // The reason for the choice. Without it only the survivors come back and not
  // the why, which is the only part reusable for the next pass.
  if (!hasColumn(d, "versions", "note")) {
    d.run("ALTER TABLE versions ADD COLUMN note TEXT");
  }
  // What the variant was born from: sources, references, recipe, preamble.
  // On historical rows it stays NULL, and the view says so instead of making it
  // up.
  //
  // COLONNA STORICA. Dopo `version_inputs` la verita' sugli ingressi sta nella
  // tabella: qui continuano a essere scritti anche `recipe`, `refset` e
  // `preamble`, che sono istruzioni e non ingressi, ed e' per quelli che serve
  // ancora. Se un giorno i due divergono, vince la tabella. Un campo che sembra
  // autorevole e non lo e' e' peggio di un campo assente, quindi sta scritto qui.
  if (!hasColumn(d, "versions", "lineage")) {
    d.run("ALTER TABLE versions ADD COLUMN lineage TEXT");
  }

  // Un ritocco (LUT, grade, file fatto in locale) sta SOTTO la generazione da
  // cui nasce invece che in fila con le altre. Il numero globale e il file
  // `vNNN.png` restano quelli: cambia solo chi e' il padre, cosi' nessun `?v=`
  // e nessuna miniatura si rompe.
  if (!hasColumn(d, "versions", "parent_version_id")) {
    d.run("ALTER TABLE versions ADD COLUMN parent_version_id INTEGER");
  }
  if (!hasColumn(d, "versions", "retouch_number")) {
    d.run("ALTER TABLE versions ADD COLUMN retouch_number INTEGER");
  }
  d.run(
    `CREATE INDEX IF NOT EXISTS idx_versions_parent ON versions(parent_version_id)
       WHERE parent_version_id IS NOT NULL`,
  );
  backfillRetouches(d);

  // Un job puo' DICHIARARE quali riferimenti allega. NULL = non ha dichiarato
  // niente, ed e' tutto lo storico: il controllo non morde.
  if (!hasColumn(d, "jobs", "declared_refs")) {
    d.run("ALTER TABLE jobs ADD COLUMN declared_refs TEXT");
  }

  popolaVersionInputs(d);

  // Only the rows of an actual storyboard land in this index.
  d.run(
    `CREATE INDEX IF NOT EXISTS idx_photos_sequence ON photos(sequence_index)
       WHERE sequence_index IS NOT NULL`,
  );

  // "Pick": the human choice on ONE photo, made while scrolling the grid. It is
  // deliberately separate from favorite_version_id (which render of that photo
  // is the good one) and from posts: first you say what is worth keeping, then
  // you group.
  if (!hasColumn(d, "collections", "reference_photo_id")) {
    d.run("ALTER TABLE collections ADD COLUMN reference_photo_id TEXT");
  }
  // The cover is a HUMAN CHOICE, and as such it cannot live at position 0 of a
  // list that gets reordered: a chronological reorder erases it without saying
  // anything. Here it is a field of its own, surviving any reorganisation of
  // the post.
  if (!hasColumn(d, "collections", "cover_photo_id")) {
    d.run("ALTER TABLE collections ADD COLUMN cover_photo_id TEXT");
  }
  if (!hasColumn(d, "photos", "picked")) {
    d.run("ALTER TABLE photos ADD COLUMN picked INTEGER NOT NULL DEFAULT 0");
  }
  // Photos ChatGPT refuses to process (copyright-protected characters,
  // likeness of third parties). The refusal is not a transient error: retrying
  // produces the same "no" and burns a queue slot every time. Marked here, the
  // photo drops out of the bulk enqueues and the reason stays written beside
  // it, so you know why it is idle instead of finding it empty.
  if (!hasColumn(d, "photos", "skipped")) {
    d.run("ALTER TABLE photos ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn(d, "photos", "skip_reason")) {
    d.run("ALTER TABLE photos ADD COLUMN skip_reason TEXT");
  }
  // Difetti trovati dagli agenti, disegnati come riquadri sopra la versione invece che
  // composti in un PNG: marks = JSON [{n, x0, y0, x1, y1, label}] in pixel della versione.
  // Un'annotazione con soli marks non ha file: image_path resta '' (la colonna e' NOT NULL
  // dal primo schema, e ricreare la tabella per toglierlo non comprerebbe niente).
  if (!hasColumn(d, "annotations", "marks")) {
    d.run("ALTER TABLE annotations ADD COLUMN marks TEXT");
  }
  if (!hasColumn(d, "annotations", "author")) {
    d.run("ALTER TABLE annotations ADD COLUMN author TEXT NOT NULL DEFAULT 'attilio'");
  }
  d.run("CREATE INDEX IF NOT EXISTS idx_photos_skipped ON photos(skipped) WHERE skipped = 1");
  d.run("CREATE INDEX IF NOT EXISTS idx_photos_picked ON photos(picked) WHERE picked = 1");

  // ---- Index hygiene ------------------------------------------------------
  // `idx_versions_photo_id` (see SCHEMA_STATEMENTS) makes the gallery's
  // "latest version per photo" subqueries covering — measured on the real
  // 190-photo / 1647-version DB: 2.48 → 0.48 ms per gallery query. The older
  // photo_id-only index is a strict prefix of it, hence pure write overhead.
  d.run("DROP INDEX IF EXISTS idx_versions_photo");

  const has = d
    .query("SELECT value FROM settings WHERE key = 'global_prompt'")
    .get();
  if (!has) {
    d.run("INSERT INTO settings (key, value) VALUES ('global_prompt', ?)", [
      DEFAULT_GLOBAL_PROMPT,
    ]);
  }

  // Reset stale running jobs after a crash/restart
  d.run(
    "UPDATE jobs SET status='pending', started_at=NULL WHERE status='running'",
  );
}

/** Ensure the active project's DB exists and is schema-initialized. */
export function initSchema(): void {
  db();
}

export type PhotoRow = {
  id: string;
  original_path: string;
  original_ext: string;
  favorite_version_id: number | null;
  custom_prompt: string | null;
  config_override: string | null;
  higgsfield_selection: string | null;
  extra_instructions: string | null;
  grade_override: string | null;
  feedback: string | null;
  culling_stelle: number | null;
  culling_colore: string | null;
  culling_gruppo: string | null;
  culling_primaria: number;
  culling_gruppo_manuale: number;
  firma_struttura: string | null;
  firma_colore: string | null;
  firma_nitidezza: number | null;
  /** "Like": 1 = I keep it. Independent of the post and of the favourite version. */
  picked: number;
  /** 1 = ChatGPT refuses this photo: do not enqueue it again. */
  skipped: number;
  skip_reason: string | null;
  kind: "original" | "generated";
  taken_at: number | null;
  /** Storyboard: 0-based panel order. NULL = not part of a sequence (a plain photo). */
  sequence_index: number | null;
  /** Storyboard: panel duration in ms (Storyboarder's board.duration). */
  duration_ms: number;
  /** Storyboard: free-text scene/shot label. */
  scene_label: string | null;
  /** Storyboard: JSON array of pinned character ids. */
  character_ids: string | null;
  created_at: number;
  updated_at: number;
};

export type CharacterRow = {
  id: string;
  name: string;
  reference_photo_id: string | null;
  description: string | null;
  created_at: number;
};

/** A carousel slide composed of several photos. */
export type CollageMode = "hero" | "mosaic" | "grid" | "stack" | "split";

export type CollageRow = {
  id: string;
  collection_id: string;
  mode: CollageMode;
  layout: string;
  position: number;
  created_at: number;
};

/** A post/carousel: an ordered subset of the gallery, ready to publish. */
export type CollectionRow = {
  id: string;
  title: string;
  caption: string | null;
  position: number;
  /** Colour reference photo: attached to every generation in the post. */
  reference_photo_id: string | null;
  /** Cover chosen by hand: survives reorderings of the list. */
  cover_photo_id: string | null;
  created_at: number;
};

/**
 * Dove va un ritocco fatto sopra `baseVersionId`: la principale e il prossimo
 * numero di ritocco. Un ritocco di un ritocco si appiattisce sulla principale
 * (r1, r2, r3 della stessa generazione, mai r1.1).
 */
export function retouchSlotOn(
  d: Database,
  baseVersionId: number,
): { parent_version_id: number; retouch_number: number } | null {
  const base = d
    .query<{ id: number; parent_version_id: number | null }, [number]>(
      "SELECT id, parent_version_id FROM versions WHERE id = ?",
    )
    .get(baseVersionId);
  if (!base) return null;
  const parent = base.parent_version_id ?? base.id;
  const row = d
    .query<{ n: number }, [number]>(
      "SELECT COALESCE(MAX(retouch_number), 0) AS n FROM versions WHERE parent_version_id = ?",
    )
    .get(parent);
  return { parent_version_id: parent, retouch_number: (row?.n ?? 0) + 1 };
}

export function retouchSlot(baseVersionId: number) {
  return retouchSlotOn(db(), baseVersionId);
}

/** Il numero di versione scritto nel lineage come partenza: «v318», «v348.png»
 *  o un percorso assoluto che finisce cosi'. Il resto («1» = l'originale) no. */
function versionNumberIn(ref: unknown): number | null {
  if (typeof ref !== "string") return null;
  const m = /(?:^|\/)v(\d+)(?:\.png)?$/.exec(ref);
  return m ? Number(m[1]) : null;
}

/**
 * Riempie padre e numero sui ritocchi gia' esistenti. Solo le versioni
 * `local` con una partenza che esiste sulla stessa foto: le generazioni nate
 * da un'altra versione sono rigenerazioni, non ritocchi, e restano principali.
 * In ordine di id, cosi' un ritocco di un ritocco trova il padre gia' scritto
 * e si appiattisce. Idempotente: tocca solo righe senza padre.
 */
function backfillRetouches(d: Database): void {
  const rows = d
    .query<{ id: number; photo_id: string; lineage: string | null }, []>(
      `SELECT id, photo_id, lineage FROM versions
        WHERE provider = 'local' AND parent_version_id IS NULL AND lineage IS NOT NULL
        ORDER BY id`,
    )
    .all();
  if (rows.length === 0) return;
  const byNumber = d.query<{ id: number }, [string, number]>(
    "SELECT id FROM versions WHERE photo_id = ? AND version_number = ?",
  );
  const set = d.query("UPDATE versions SET parent_version_id = ?, retouch_number = ? WHERE id = ?");
  d.transaction(() => {
    for (const r of rows) {
      let l: { partenza?: unknown; materia?: unknown; sources?: unknown };
      try {
        l = JSON.parse(r.lineage!);
      } catch {
        continue;
      }
      // `partenza` e' quella dichiarata; gli script Kaumat scrivevano solo
      // `materia` o `sources`, che li' dicono la stessa cosa.
      const first = Array.isArray(l.sources) ? l.sources[0] : null;
      const n = versionNumberIn(l.partenza) ?? versionNumberIn(l.materia) ?? versionNumberIn(first);
      if (n == null) continue;
      const base = byNumber.get(r.photo_id, n);
      if (!base || base.id === r.id) continue;
      const slot = retouchSlotOn(d, base.id);
      if (!slot || slot.parent_version_id === r.id) continue;
      set.run(slot.parent_version_id, slot.retouch_number, r.id);
    }
  })();
}

export type VersionRow = {
  id: number;
  photo_id: string;
  version_number: number;
  image_path: string;
  prompt_used: string;
  config: string | null;
  provider: string | null;
  provider_params: string | null;
  credits: number | null;
  source: "imported" | "generated";
  created_at: number;
  /** La principale sotto cui sta questo ritocco; NULL = e' una principale. */
  parent_version_id?: number | null;
  /** r1, r2… dentro la principale; NULL sulle principali. */
  retouch_number?: number | null;
};

/**
 * Un ingresso di una versione: un file che e' entrato davvero in quella
 * generazione, con la sua posizione nell'ordine di allegamento.
 *
 * `origin` dice se e' un fatto o una deduzione: `recorded` scritto al momento
 * della generazione, `reconstructed` dedotto dalla migrazione. Serve perche' la
 * maggioranza dello storico non ha un job collegato e la sua unica sorgente e'
 * `versions.photo_id` — un'inferenza ragionevole, non una registrazione. Senza
 * questa colonna la vista spaccerebbe per registrato cio' che e' stato indovinato.
 */
export type VersionInputRow = {
  version_id: number;
  kind: "source" | "reference";
  path: string;
  photo_id: string | null;
  position: number;
  origin: "recorded" | "reconstructed";
};

export type JobRow = {
  id: number;
  photo_id: string;
  prompt: string;
  config: string | null;
  provider: "chatgpt" | "higgsfield";
  provider_params: string | null;
  mode: "edit" | "generate";
  input_path: string | null;
  /** JSON array of extra reference images attached to the request (characters). */
  ref_paths: string | null;
  /** Where the version this job will produce comes from: recipe, set of
   *  sources, references. Copied onto the version when the work finishes. */
  lineage: string | null;
  /** I riferimenti PROMESSI, come nomi. Diverso da `ref_paths`, che e' cio' che
   *  si e' riusciti ad allegare: se al momento di partire non ci sono tutti, il
   *  job fallisce invece di generare un'immagine diversa in silenzio. NULL su
   *  tutto lo storico, e NULL vuol dire «non ho promesso niente». */
  declared_refs: string | null;
  /** This job's channel: cdp, codex, codex-http, openai. NULL = the system one.
   *  It exists so that changing channel for one generation need not cost the
   *  restart of a service that serves every project. */
  backend: string | null;
  progress: string | null;
  seen: number;
  attempts: number;
  first_started_at: number | null;
  status: "pending" | "running" | "done" | "failed" | "cancelled";
  result_version_id: number | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
};

export type OrphanRow = {
  filename: string;
  source_path: string;
  assigned_photo_id: string | null;
  skipped: number;
  created_at: number;
};

export function getGlobalPrompt(): string {
  const row = db()
    .query<{ value: string }, []>(
      "SELECT value FROM settings WHERE key = 'global_prompt'",
    )
    .get();
  return row?.value ?? DEFAULT_GLOBAL_PROMPT;
}

export function setGlobalPrompt(value: string): void {
  db().run("UPDATE settings SET value = ? WHERE key = 'global_prompt'", [value]);
}

export function effectivePrompt(photo: PhotoRow): string {
  return photo.custom_prompt ?? getGlobalPrompt();
}

export function getDefaultConfig(): string | null {
  const row = db()
    .query<{ value: string }, []>(
      "SELECT value FROM settings WHERE key = 'default_config'",
    )
    .get();
  return row?.value ?? null;
}

export function setDefaultConfig(json: string): void {
  db().run(
    `INSERT INTO settings (key, value) VALUES ('default_config', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [json],
  );
}

// ---- Color grade (local, deterministic look applied on top of generations) --
// The color pipeline is an ORDERED LIST of steps (WB · levels · sakura · LUT ·
// color). Each step can be toggled, has its own params, and the order is
// editable. The same structure is overridable per photo (photos.grade_override).
// Stored as JSON in settings.color_grade.
// 'ai' is a GENERATIVE step: it re-renders the working image through a provider
// (ChatGPT/Higgsfield) using an embedded PromptConfig. It is NOT part of the
// live/deterministic color pipeline (the /graded preview skips it) — it only
// runs during a "bake", where its output feeds the next step.
export type GradeStepType = "white_balance" | "levels" | "sakura" | "sky" | "bloom" | "skin" | "grain" | "lut" | "hsl" | "curve" | "split_tone" | "color" | "match" | "ai";

export type GradeStep = {
  /** stable id (React keys / reordering). */
  id: string;
  type: GradeStepType;
  enabled: boolean;
  /** Restrict the step to night or day scenes. Undefined = always.
   *  It is needed because a correction that is right at night (taking the amber
   *  off stone under floodlights) flattens by day the colours that make food
   *  work. Dosed on the same continuous ramp as the LUT, not on a threshold. */
  only?: "night" | "day";
  /** Type-specific params. For deterministic steps these are scalars
   *  (dose/lut for 'lut', temp/tint… for 'color'…); for an 'ai' step they hold
   *  { provider, config: Partial<PromptConfig> } — hence the loose value type. */
  params: Record<string, unknown>;
};

export type ColorGrade = {
  /** Master switch: off = serve the ungraded original. */
  enabled: boolean;
  /** Steps executed in order. */
  steps: GradeStep[];
};

/** LUT id = path relative to LUT_DIR (see config.ts). "" = no LUT. */
export const DEFAULT_LUT = "CMG SUMMER 17 LUT/CMG SUMMER LUT '18.cube";

/** Default chain: WB → levels → sakura → LUT → color. Purely DETERMINISTIC —
 *  AI generation is NOT a chain step, it's the Input bookend (from-zero prompt or
 *  regenerate favorites). Keeping generation out of the middle removes the
 *  confusing "repeated + disabled AI step" and matches the input→steps→output model. */
export function defaultSteps(): GradeStep[] {
  return [
    // AI edit = first step of the full pipeline: it re-renders the working image
    // (empty config = inherits the "set look"). Skipped by the /graded display,
    // run only in the multi-pass bake. See grade.ts deterministicSteps.
    { id: "ai", type: "ai", enabled: true, params: { provider: "chatgpt", config: {} } },
    { id: "wb", type: "white_balance", enabled: true, params: { awb: true, scene_match: true } },
    { id: "levels", type: "levels", enabled: true, params: { black: 0.4, white: 99.6 } },
    { id: "sakura", type: "sakura", enabled: true, params: {} },
    { id: "lut", type: "lut", enabled: true, params: { lut: DEFAULT_LUT, dose: 80, auto_dose: true, dose_night: 30 } },
    { id: "sky_mixer", type: "hsl", enabled: true, params: { hue_aqua: 12, sat_aqua: -35, lum_aqua: -8, sat_blue: -12, lum_blue: -6 } },
    { id: "color", type: "color", enabled: false, params: { temp: 0, tint: 0, saturation: 0, brightness: 0, contrast: 0 } },
  ];
}

export const DEFAULT_COLOR_GRADE: ColorGrade = { enabled: false, steps: defaultSteps() };

const STEP_TYPES: GradeStepType[] = ["white_balance", "levels", "sakura", "sky", "bloom", "skin", "grain", "lut", "hsl", "curve", "split_tone", "color", "match", "ai"];
let _sid = 0;

/** Build steps from the old flat format (back-compat migration). */
function stepsFromLegacy(f: Record<string, unknown>): GradeStep[] {
  const awb = typeof f.awb === "boolean" ? f.awb : true;
  const scene = typeof f.scene_match === "boolean" ? f.scene_match : true;
  return [
    { id: "ai", type: "ai", enabled: true, params: { provider: "chatgpt", config: {} } },
    { id: "wb", type: "white_balance", enabled: awb || scene, params: { awb, scene_match: scene } },
    { id: "levels", type: "levels", enabled: true, params: { black: 0.4, white: 99.6 } },
    { id: "sakura", type: "sakura", enabled: typeof f.pop === "boolean" ? f.pop : true, params: {} },
    {
      id: "lut", type: "lut", enabled: true,
      params: {
        lut: typeof f.lut === "string" ? f.lut : DEFAULT_LUT,
        dose: Number(f.dose ?? 80),
        auto_dose: typeof f.auto_dose === "boolean" ? f.auto_dose : true,
        dose_night: Number(f.dose_night ?? 30),
      },
    },
    { id: "sky_mixer", type: "hsl", enabled: true, params: { hue_aqua: 12, sat_aqua: -35, lum_aqua: -8, sat_blue: -12, lum_blue: -6 } },
    { id: "color", type: "color", enabled: false, params: { temp: 0, tint: 0, saturation: 0, brightness: 0, contrast: 0 } },
  ];
}

/** Sanitize/validate an arbitrary list of steps (from client or storage). */
export function sanitizeSteps(raw: unknown): GradeStep[] {
  if (!Array.isArray(raw)) return defaultSteps();
  const out: GradeStep[] = [];
  for (const s of raw) {
    if (!s || typeof s !== "object") continue;
    const o = s as Record<string, unknown>;
    if (!STEP_TYPES.includes(o.type as GradeStepType)) continue;
    const params = o.params && typeof o.params === "object" ? (o.params as Record<string, unknown>) : {};
    const only = o.only === "night" || o.only === "day" ? o.only : undefined;
    out.push({
      id: typeof o.id === "string" && o.id ? o.id : `s${++_sid}_${Date.now().toString(36)}`,
      type: o.type as GradeStepType,
      enabled: o.enabled !== false,
      ...(only ? { only } : {}),
      params,
    });
  }
  return out.length ? out : defaultSteps();
}

/** Normalize any stored/received value into a step-based ColorGrade, migrating
 *  the old flat format if necessary. */
export function normalizeGrade(parsed: unknown): ColorGrade {
  if (parsed && typeof parsed === "object") {
    const o = parsed as Record<string, unknown>;
    if (Array.isArray(o.steps)) {
      return { enabled: o.enabled === true, steps: sanitizeSteps(o.steps) };
    }
    // old flat format → migrate
    return { enabled: o.enabled === true, steps: stepsFromLegacy(o) };
  }
  return { enabled: false, steps: defaultSteps() };
}

export function getColorGrade(): ColorGrade {
  const row = db()
    .query<{ value: string }, []>(
      "SELECT value FROM settings WHERE key = 'color_grade'",
    )
    .get();
  if (!row?.value) return { enabled: false, steps: defaultSteps() };
  try {
    return normalizeGrade(JSON.parse(row.value));
  } catch {
    return { enabled: false, steps: defaultSteps() };
  }
}

export function setColorGrade(cfg: ColorGrade): void {
  db().run(
    `INSERT INTO settings (key, value) VALUES ('color_grade', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [JSON.stringify(cfg)],
  );
}

/** Effective grade for a photo: per-photo override if present, else the global. */
export function effectiveGrade(photo: PhotoRow): ColorGrade {
  if (photo.grade_override) {
    try {
      return normalizeGrade(JSON.parse(photo.grade_override));
    } catch {
      /* corrupt override → fall back to the global */
    }
  }
  return getColorGrade();
}

// ---- Presets (saved color-grade templates) --------------------------------

export type PresetRow = {
  id: number;
  name: string;
  grade: string; // ColorGrade JSON
  source: string;
  created_at: number;
};

export type Preset = {
  id: number;
  name: string;
  grade: ColorGrade;
  source: string;
  created_at: number;
};

function rowToPreset(r: PresetRow): Preset {
  let grade: ColorGrade;
  try {
    grade = normalizeGrade(JSON.parse(r.grade));
  } catch {
    grade = { enabled: false, steps: defaultSteps() };
  }
  return { id: r.id, name: r.name, grade, source: r.source, created_at: r.created_at };
}

export function listPresets(): Preset[] {
  return db()
    .query<PresetRow, []>("SELECT * FROM presets ORDER BY created_at DESC, id DESC")
    .all()
    .map(rowToPreset);
}

export function getPreset(id: number): Preset | null {
  const r = db()
    .query<PresetRow, [number]>("SELECT * FROM presets WHERE id = ?")
    .get(id);
  return r ? rowToPreset(r) : null;
}

export function createPreset(name: string, grade: ColorGrade, source = "manual"): Preset {
  const now = Date.now();
  const clean = { enabled: grade.enabled === true, steps: sanitizeSteps(grade.steps) };
  const res = db().run(
    "INSERT INTO presets (name, grade, source, created_at) VALUES (?, ?, ?, ?)",
    [name.trim() || "Senza nome", JSON.stringify(clean), source, now],
  );
  return { id: Number(res.lastInsertRowid), name: name.trim() || "Senza nome", grade: clean, source, created_at: now };
}

export function renamePreset(id: number, name: string): void {
  db().run("UPDATE presets SET name = ? WHERE id = ?", [name.trim() || "Senza nome", id]);
}

export function deletePreset(id: number): void {
  db().run("DELETE FROM presets WHERE id = ?", [id]);
}

/**
 * A version's file name. ONE rule, in ONE place.
 *
 * It used to be rebuilt by hand in three places (`jobs.ts`, `bake.ts`, and by
 * hand in the scripts), and the client rebuilds it in turn in `thumbGenUrl` to
 * ask for the thumbnail. As long as everybody writes the same string it is
 * fine; on 27/08 two covers were recorded as
 * `generations/cover-scena-gel-high.png` instead of `generations/1/v30.png`,
 * and the result was the worst possible one: the row was in the database, the
 * API returned it, the tree showed the variant, and in place of the photo came
 * a 500. Data that is "present but invisible" goes unnoticed until somebody
 * goes looking for that exact one.
 */
export function versionFileName(versionNumber: number): string {
  return `v${String(versionNumber).padStart(2, "0")}.png`;
}

/** Where a version's file MUST be: `<gen>/<photo_id>/vNN.png`. */
export function versionPath(photoId: string, versionNumber: number): string {
  return join(genDir(), photoId, versionFileName(versionNumber));
}

/**
 * Checks that a path respects the convention, and explains why it does not.
 *
 * It deliberately does not block the write: versions imported from elsewhere
 * (`source='imported'`) legitimately live somewhere else, and an old project
 * can have historical paths nobody wants to break right now. It is there to
 * call the problem by its name at the point where it is born, instead of
 * discovering it weeks later from a thumbnail that will not load.
 */
export function pathOutsideConvention(
  photoId: string,
  versionNumber: number,
  imagePath: string,
): string | null {
  const expected = versionPath(photoId, versionNumber);
  if (imagePath === expected) return null;
  return (
    `la versione ${versionNumber} di "${photoId}" punta a ${imagePath} ` +
    `invece di ${expected}: la miniatura verra' cercata all'indirizzo giusto e ` +
    `rispondera' 500, con la variante visibile nell'albero e l'immagine no`
  );
}

/**
 * When a version was born, in milliseconds.
 *
 * The project's convention is `Date.now()`, that is MILLISECONDS, and it holds
 * for every table. Versions recorded by hand from a script on 27/08 used
 * `Math.floor(Date.now()/1000)` — seconds — and the result was a chronological
 * order putting the three most recent ones at the bottom: a number a thousand
 * times smaller than all the others looks fifty years old.
 *
 * Nothing broke and nobody noticed until the tree started sorting by date. From
 * here on this is what gets called, instead of writing the expression by hand
 * every time.
 */
export function now(): number {
  return Date.now();
}

/** Is an instant in seconds instead of milliseconds? Useful for spotting data
 *  already written wrong, which no future check can prevent. */
export function suspectInstant(t: number): boolean {
  // 100000000000 ms = March 1973; no real data sits below that, while ANY
  // timestamp in seconds from this century sits comfortably below it.
  return t > 0 && t < 100_000_000_000;
}

export function nextVersionNumber(photoId: string): number {
  const row = db()
    .query<{ n: number }, [string]>(
      "SELECT COALESCE(MAX(version_number), 0) AS n FROM versions WHERE photo_id = ?",
    )
    .get(photoId);
  return (row?.n ?? 0) + 1;
}
