import { Hono } from "hono";
import { existsSync, unlinkSync } from "node:fs";
import {
  db,
  effectivePrompt,
  effectiveGrade,
  getGlobalPrompt,
  type VersionRow,
} from "../db.ts";
import { basename, join, sep } from "node:path";
import { derivateDir, genDir, rawDir, refsDir } from "../project.ts";
import { db as dbIngressi } from "../db.ts";
import { effectiveConfig, getPhoto, getVersionsFor, promptFor, withExtra } from "../photos.ts";
import { discardedVersions } from "../branches.ts";

/** Photos: the grid, one photo's detail, and its per-photo fields. */
export const photoRoutes = new Hono();

// ---- API: photos -----------------------------------------------------------

photoRoutes.get("/api/photos", (c) => {
  const filter = c.req.query("filter") ?? "all";
  const where: string[] = [];
  if (filter === "no_versions") {
    where.push("(SELECT COUNT(*) FROM versions v WHERE v.photo_id = p.id) = 0");
  } else if (filter === "with_versions") {
    where.push("(SELECT COUNT(*) FROM versions v WHERE v.photo_id = p.id) > 0");
  } else if (filter === "no_favorite") {
    where.push("p.favorite_version_id IS NULL");
  } else if (filter === "with_favorite") {
    where.push("p.favorite_version_id IS NOT NULL");
  } else if (filter === "in_queue") {
    where.push(
      "EXISTS (SELECT 1 FROM jobs j WHERE j.photo_id = p.id AND j.status IN ('pending','running'))",
    );
  } else if (filter === "failed") {
    where.push(
      "EXISTS (SELECT 1 FROM jobs j WHERE j.photo_id = p.id AND j.status = 'failed') AND NOT EXISTS (SELECT 1 FROM versions v WHERE v.photo_id = p.id)",
    );
  } else if (filter === "with_override") {
    where.push("p.config_override IS NOT NULL");
  } else if (filter === "picked") {
    where.push("p.picked = 1");
  } else if (filter === "not_picked") {
    where.push("p.picked = 0");
  } else if (filter === "pro") {
    // Render from the paid model: it is the master, distinct from the web draft.
    where.push(`EXISTS (
      SELECT 1 FROM versions v WHERE v.photo_id = p.id AND v.provider = 'higgsfield'
    )`);
  } else if (filter === "covers") {
    // The 7 covers, all together. It is the only image that decides whether
    // anybody opens the carousel, and until now they could only be looked at
    // one at a time by entering each post: that way you NEVER see whether the
    // profile, scrolled, is coherent.
    where.push("EXISTS (SELECT 1 FROM collections c WHERE c.cover_photo_id = p.id)");
  } else if (filter === "covers_todo") {
    // The covers that do NOT yet have the pro master: the first sensible batch
    // to pay for. The cover is the only image that decides whether anybody
    // opens the carousel, so it is worth the pro before every other photo in
    // the post.
    where.push(`EXISTS (SELECT 1 FROM collections c WHERE c.cover_photo_id = p.id)
      AND p.skipped = 0
      AND NOT EXISTS (
        SELECT 1 FROM versions v
         WHERE v.id = p.favorite_version_id AND v.provider = 'higgsfield'
      )`);
  } else if (filter === "pro_todo") {
    // The complement of "pro", and it is the question you really ask before
    // spending: what is LEFT to refine. Only photos already assigned to a post
    // and not skipped — the others will not go out, so a master on them is
    // money thrown away. And the FAVOURITE is what is looked at, not just any
    // version: it is the one that will end up in the post.
    where.push(`EXISTS (SELECT 1 FROM collection_photos cp WHERE cp.photo_id = p.id)
      AND p.skipped = 0
      AND NOT EXISTS (
        SELECT 1 FROM versions v
         WHERE v.id = p.favorite_version_id AND v.provider = 'higgsfield'
      )`);
  } else if (filter === "recent") {
    // The photos regenerated recently: after a round of changes to the prompt or
    // the grade, it is the only group worth looking at again. 24 hours, not 12:
    // ChatGPT's cap lasts half a day, so the last round almost always ends up
    // "yesterday evening" and with a short window it would disappear.
    where.push(`EXISTS (
      SELECT 1 FROM versions v WHERE v.photo_id = p.id
        AND v.created_at > (strftime('%s','now') - 24*3600) * 1000
    )`);
  } else if (filter === "unassigned") {
    // Not in any post yet: the working queue while you're still curating.
    where.push("NOT EXISTS (SELECT 1 FROM collection_photos cp WHERE cp.photo_id = p.id)");
  } else if (filter === "assigned") {
    where.push("EXISTS (SELECT 1 FROM collection_photos cp WHERE cp.photo_id = p.id)");
  } else if (filter === "non_giudicate") {
    // La coda del culling: cio' che non e' ancora stato guardato. Distinto da
    // "scartate": una foto a zero stelle e' stata giudicata, e non torna in coda.
    where.push("p.culling_stelle IS NULL AND p.culling_colore IS NULL");
  } else if (filter === "tenute") {
    where.push("(p.culling_stelle > 0 OR p.culling_colore IS NOT NULL)");
  } else if (filter === "scartate") {
    where.push("p.culling_stelle = 0 AND p.culling_colore IS NULL");
  } else if (filter === "primarie") {
    // Una per raffica, piu' gli scatti che raffica non sono: e' la cartella
    // vista senza i doppioni.
    where.push("(p.culling_primaria = 1 OR p.culling_gruppo IS NULL)");
  }
  const sql = `
    SELECT
      p.id,
      p.original_ext,
      -- Il percorso del file serve al guscio desktop, che chiede l'anteprima al
      -- motore nello stesso processo invece di passare da HTTP. Darkroom e' uno
      -- strumento locale: il percorso non e' un segreto, e' il documento.
      p.original_path,
      p.favorite_version_id,
      p.taken_at,
      p.feedback,
      p.picked,
      p.skipped,
      p.skip_reason,
      p.culling_stelle,
      p.culling_colore,
      p.culling_gruppo,
      p.culling_primaria,
      -- Il post di cui questa foto e' la COPERTINA. Serve nella vista
      -- "Copertine": sette foto affiancate senza il titolo di cio' che aprono
      -- sono sette foto qualsiasi, e la domanda vera e' se ognuna promette il
      -- suo post.
      (SELECT c.title FROM collections c WHERE c.cover_photo_id = p.id) AS cover_of,
      (SELECT COUNT(*) FROM versions v WHERE v.photo_id = p.id) AS version_count,
      (SELECT v.version_number FROM versions v
         WHERE v.photo_id = p.id AND v.id = p.favorite_version_id) AS favorite_version_number,
      (SELECT v.id FROM versions v
         WHERE v.photo_id = p.id ORDER BY v.id DESC LIMIT 1) AS latest_version_id,
      (SELECT v.version_number FROM versions v
         WHERE v.photo_id = p.id ORDER BY v.id DESC LIMIT 1) AS latest_version_number,
      -- Provider del render che si sta guardando. La versione web di ChatGPT è
      -- una bozza: serve a decidere l'inquadratura e il colore, ma esce a 1 MP
      -- e schiaccia i neri. Quella "pro" (GPT Image 2 via Higgsfield) è il
      -- master. In griglia devono distinguersi a colpo d'occhio, altrimenti non
      -- si sa cosa è già stato rifinito e cosa no.
      -- COALESCE invece di ORDER BY sulla preferita: dentro una sottoquery
      -- correlata SQLite non risolve la colonna esterna nella clausola ORDER BY,
      -- e l'intera lista falliva con 500. Qui si chiede prima il provider della
      -- preferita, poi quello dell'ultima.
      COALESCE(
        (SELECT v.provider FROM versions v WHERE v.id = p.favorite_version_id),
        (SELECT v.provider FROM versions v
           WHERE v.photo_id = p.id ORDER BY v.id DESC LIMIT 1)
      ) AS shown_provider
    FROM photos p
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY (p.taken_at IS NULL) ASC, p.taken_at ASC, p.id ASC
  `;
  const rows = db()
    .query<
      {
        id: string;
        original_ext: string;
        favorite_version_id: number | null;
        taken_at: number | null;
        feedback: string | null;
        picked: number;
        skipped: number;
        skip_reason: string | null;
        cover_of: string | null;
        version_count: number;
        favorite_version_number: number | null;
        latest_version_id: number | null;
        latest_version_number: number | null;
        shown_provider: string | null;
      },
      []
    >(sql)
    .all();
  return c.json({ photos: rows });
});

// Per-filter counts for the grid filter bar (one pass, conditional aggregation).
// Keys match the client Filter ids so the bar can index directly. MUST be
// registered before "/api/photos/:id" or that route captures "counts" as :id.
photoRoutes.get("/api/photos/counts", (c) => {
  const hasVersions = "(SELECT COUNT(*) FROM versions v WHERE v.photo_id = p.id)";
  const row = db()
    .query<Record<string, number>, []>(
      `SELECT
         COUNT(*) AS "all",
         SUM(CASE WHEN ${hasVersions} = 0 THEN 1 ELSE 0 END) AS no_versions,
         SUM(CASE WHEN ${hasVersions} > 0 THEN 1 ELSE 0 END) AS with_versions,
         SUM(CASE WHEN p.favorite_version_id IS NULL THEN 1 ELSE 0 END) AS no_favorite,
         SUM(CASE WHEN p.favorite_version_id IS NOT NULL THEN 1 ELSE 0 END) AS with_favorite,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM jobs j WHERE j.photo_id = p.id AND j.status IN ('pending','running')) THEN 1 ELSE 0 END) AS in_queue,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM jobs j WHERE j.photo_id = p.id AND j.status = 'failed') AND ${hasVersions} = 0 THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN p.config_override IS NOT NULL THEN 1 ELSE 0 END) AS with_override,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM collection_photos cp WHERE cp.photo_id = p.id) THEN 1 ELSE 0 END) AS assigned,
         SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM collection_photos cp WHERE cp.photo_id = p.id) THEN 1 ELSE 0 END) AS unassigned,
         SUM(CASE WHEN p.picked = 1 THEN 1 ELSE 0 END) AS picked,
         SUM(CASE WHEN p.picked = 0 THEN 1 ELSE 0 END) AS not_picked,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM versions v
               WHERE v.photo_id = p.id AND v.provider = 'higgsfield') THEN 1 ELSE 0 END) AS pro,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM collections c WHERE c.cover_photo_id = p.id)
               THEN 1 ELSE 0 END) AS covers,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM collections c WHERE c.cover_photo_id = p.id)
               AND p.skipped = 0
               AND NOT EXISTS (SELECT 1 FROM versions v
                     WHERE v.id = p.favorite_version_id AND v.provider = 'higgsfield')
               THEN 1 ELSE 0 END) AS covers_todo,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM versions v WHERE v.photo_id = p.id
               AND v.created_at > (strftime('%s','now') - 24*3600) * 1000) THEN 1 ELSE 0 END) AS recent
       FROM photos p`,
    )
    .get();
  return c.json({ counts: row ?? {} });
});

// Every photo that carries a review note — for distilling the next run's
// direction in one pass. Registered before "/api/photos/:id" so "feedback"
// isn't captured as an :id.
photoRoutes.get("/api/feedback", (c) => {
  const rows = db()
    .query<{ id: string; feedback: string; updated_at: number }, []>(
      "SELECT id, feedback, updated_at FROM photos WHERE feedback IS NOT NULL AND TRIM(feedback) <> '' ORDER BY updated_at DESC",
    )
    .all();
  return c.json({ feedback: rows, count: rows.length });
});

/**
 * Da cosa e' nata ogni versione: la foto di partenza e i riferimenti allegati,
 * nell'ordine in cui sono stati passati.
 *
 * PERCHE' STA QUI. L'utente guardava le versioni senza poter sapere con che
 * foto e che reference erano state fatte: il prompt c'era ma in un riquadro
 * chiuso, le immagini d'ingresso da nessuna parte. Cosi' non si accorgeva che
 * stavo passando una SUA foto ritoccata da me. La fonte e' `version_inputs`,
 * che registra gli allegati veri del lavoro — non il lineage, che e' cio' che
 * lo script dichiarava.
 *
 * `tipo` dice da che cartella viene il file, perche' e' quello che conta:
 *   originale  una foto dell'utente, intatta (`RAW/`)
 *   alterata   una foto dell'utente modificata da uno script (`derivate/`)
 *   generata   una versione gia' uscita dal generatore
 *   riferimento una reference
 */
type Ingresso = {
  ruolo: "partenza" | "riferimento";
  nome: string;
  tipo: "originale" | "alterata" | "generata" | "riferimento" | "altro";
  versione: number | null;
  /** Di quale foto e' la versione generata: puo' essere un'ALTRA foto del
   *  progetto (la v17 di kaumat-c19 usata come anatomia per kaumat-nuovo). */
  foto: string | null;
};

function tipoDi(path: string): Pick<Ingresso, "tipo" | "versione" | "foto"> {
  const dentro = (dir: string) => path.startsWith(dir + sep);
  const v = /^v(\d+)\.png$/.exec(basename(path));
  if (dentro(genDir()) && v) {
    const foto = path.slice(genDir().length + 1).split(sep)[0] ?? null;
    return { tipo: "generata", versione: Number(v[1]), foto };
  }
  if (dentro(derivateDir())) return { tipo: "alterata", versione: null, foto: null };
  if (dentro(rawDir())) return { tipo: "originale", versione: null, foto: null };
  if (dentro(refsDir())) return { tipo: "riferimento", versione: null, foto: null };
  return { tipo: "altro", versione: null, foto: null };
}

/**
 * Le righe piu' vecchie registrano solo il NOME del file («bocca-reale.png»),
 * non il percorso: lo si cerca nelle cartelle dove puo' stare. L'ordine conta
 * per i nomi che esistono in due posti: le derivate prima di RAW, perche' un
 * file alterato con lo stesso nome di un originale e' il caso da non
 * nascondere.
 */
function risolvi(nome: string, photoId: string): string {
  if (nome.startsWith(sep)) return nome;
  const candidati = [
    join(genDir(), photoId, nome),
    // «1/v744.png»: la forma che gli script mettono in `lineage.sources` (foto/versione).
    // Senza, la partenza finiva cercata in refs/ e la miniatura usciva rotta (29/11, foto profilo).
    join(genDir(), nome),
    join(derivateDir(), nome),
    join(rawDir(), nome),
    join(refsDir(), nome),
    join(refsDir(), "_cestino", nome),
  ];
  return candidati.find((c) => existsSync(c)) ?? nome;
}

function ingressiDelle(versions: { id: number; photo_id: string; lineage?: string | null }[]): Record<number, Ingresso[]> {
  const out: Record<number, Ingresso[]> = {};
  if (versions.length === 0) return out;
  const ids = versions.map((v) => v.id);
  const perId = new Map(versions.map((v) => [v.id, v]));
  // Le stesse partenze e gli stessi riferimenti tornano in centinaia di versioni:
  // risolverli una volta sola evita migliaia di existsSync (1 s su 609 versioni a
  // Mac carico, ed era il caricamento lento della pagina della foto).
  const risolti = new Map<string, string>();
  const risolviUnaVolta = (nome: string, photoId: string) => {
    const k = `${photoId}\0${nome}`;
    let r = risolti.get(k);
    if (r === undefined) risolti.set(k, (r = risolvi(nome, photoId)));
    return r;
  };
  const originali = new Map<string, string | undefined>();
  const originaleDi = (photoId: string) => {
    if (!originali.has(photoId)) originali.set(photoId, getPhoto(photoId)?.original_path);
    return originali.get(photoId);
  };
  const righe = dbIngressi()
    .query<{ version_id: number; kind: string; path: string; origin: string }, number[]>(
      `SELECT version_id, kind, path, origin FROM version_inputs
        WHERE version_id IN (${ids.map(() => "?").join(",")})
        ORDER BY version_id, CASE kind WHEN 'source' THEN 0 ELSE 1 END, position`,
    )
    .all(...ids);
  for (const r of righe) {
    const v = perId.get(r.version_id)!;
    let path = r.path;
    // Una partenza RICOSTRUITA (dedotta dopo, non registrata dal lavoro) e'
    // sbagliata quando lo script aveva dichiarato un'altra materia: v146 risulta
    // «foto 1» mentre e' nata da v141. Il lineage, qui, sa di piu'.
    if (r.kind === "source" && r.origin === "reconstructed" && v.lineage) {
      try {
        const m = (JSON.parse(v.lineage) as { materia?: string }).materia;
        if (m) path = m;
      } catch {
        /* lineage non JSON: resta la ricostruzione */
      }
    }
    // «1» come partenza = l'originale con cui la foto e' entrata nel progetto.
    if (r.kind === "source" && path === v.photo_id) path = originaleDi(v.photo_id) ?? path;
    const pieno = risolviUnaVolta(path, v.photo_id);
    const lista = (out[r.version_id] ??= []);
    // La partenza e' UNA: la prima sorgente. Le altre sorgenti sono foto
    // dell'utente allegate come riferimento d'identita'.
    const primaSorgente = r.kind === "source" && !lista.some((x) => x.ruolo === "partenza");
    // L'originale della foto puo' stare fuori da RAW/ (cartella collegata, es. profilo-pulito/originale/):
    // per percorso sembrerebbe «altro», e il client lo cercherebbe fra le reference (404, «?»).
    const orig = originaleDi(v.photo_id);
    lista.push({
      ruolo: primaSorgente ? "partenza" : "riferimento",
      nome: basename(pieno),
      ...(orig && pieno === orig ? { tipo: "originale" as const, versione: null, foto: v.photo_id } : tipoDi(pieno)),
    });
  }
  return out;
}

photoRoutes.get("/api/photos/:id", (c) => {
  const id = c.req.param("id");
  const photo = getPhoto(id);
  if (!photo) return c.json({ error: "not found" }, 404);
  const slim = c.req.query("slim") === "1";
  const versions = getVersionsFor(id, { withPrompt: !slim });
  const cfg = effectiveConfig(photo);
  // `slim=1` (la pagina della foto): niente prompt ne' discendenza nella lista,
  // che con centinaia di versioni pesavano megabyte; il prompt della versione
  // aperta arriva da /versions/:vid/prompt. Senza, la forma resta quella di sempre.
  return c.json({
    photo,
    versions: slim
      ? versions.map((v) => {
          // SELECT * porta anche lineage, che VersionRow non dichiara.
          const { lineage: _l, ...rest } = v as typeof v & { lineage?: string | null };
          return { ...rest, prompt_used: "" };
        })
      : versions,
    ingressi: ingressiDelle(versions),
    // Le versioni messe da parte nel Flusso: la striscia le nasconde col filtro «solo stellate».
    discarded: discardedVersions(id),
    effective_prompt: promptFor(withExtra(cfg, photo)),
    effective_config: cfg,
    has_override: photo.config_override !== null,
    legacy_prompt: effectivePrompt(photo),
    global_prompt: getGlobalPrompt(),
    effective_grade: effectiveGrade(photo),
    has_grade_override: photo.grade_override !== null,
  });
});

photoRoutes.get("/api/photos/:id/versions/:vid/prompt", (c) => {
  const row = db()
    .query<{ prompt_used: string }, [number, string]>(
      "SELECT prompt_used FROM versions WHERE id = ? AND photo_id = ?",
    )
    .get(Number(c.req.param("vid")), c.req.param("id"));
  if (!row) return c.json({ error: "version not found" }, 404);
  return c.json({ prompt_used: row.prompt_used });
});

photoRoutes.put("/api/photos/:id/favorite", async (c) => {
  const id = c.req.param("id");
  const photo = getPhoto(id);
  if (!photo) return c.json({ error: "not found" }, 404);
  const body = await c.req.json<{ version_id: number | null }>();
  if (body.version_id !== null) {
    const exists = db()
      .query<{ id: number }, [number, string]>(
        "SELECT id FROM versions WHERE id = ? AND photo_id = ?",
      )
      .get(body.version_id, id);
    if (!exists) return c.json({ error: "version not found" }, 400);
  }
  db().run(
    "UPDATE photos SET favorite_version_id = ?, updated_at = ? WHERE id = ?",
    [body.version_id, Date.now(), id],
  );
  return c.json({ ok: true });
});

photoRoutes.put("/api/photos/:id/prompt", async (c) => {
  const id = c.req.param("id");
  const photo = getPhoto(id);
  if (!photo) return c.json({ error: "not found" }, 404);
  const body = await c.req.json<{ prompt: string | null }>();
  db().run(
    "UPDATE photos SET custom_prompt = ?, updated_at = ? WHERE id = ?",
    [body.prompt, Date.now(), id],
  );
  return c.json({ ok: true });
});

photoRoutes.put("/api/photos/:id/extra", async (c) => {
  const id = c.req.param("id");
  const photo = getPhoto(id);
  if (!photo) return c.json({ error: "not found" }, 404);
  const body = await c.req.json<{ extra: string | null }>();
  const value = (body.extra ?? "").trim() || null;
  db().run(
    "UPDATE photos SET extra_instructions = ?, updated_at = ? WHERE id = ?",
    [value, Date.now(), id],
  );
  return c.json({ ok: true });
});

// Freeform per-photo review note jotted on the grid. Read in bulk (below) to
// steer the next run; NOT injected into the prompt.
photoRoutes.put("/api/photos/:id/feedback", async (c) => {
  const id = c.req.param("id");
  const photo = getPhoto(id);
  if (!photo) return c.json({ error: "not found" }, 404);
  const body = await c.req.json<{ feedback: string | null }>();
  const value = (body.feedback ?? "").trim() || null;
  db().run("UPDATE photos SET feedback = ?, updated_at = ? WHERE id = ?", [
    value,
    Date.now(),
    id,
  ]);
  return c.json({ ok: true, feedback: value });
});

/** Skip/resume a photo.
 *
 *  ChatGPT refuses certain photos (protected characters, third-party
 *  likenesses) and its "no" does not change on a retry: the flag takes it out
 *  of the bulk queueings. It sets itself when the refusal arrives, but it has
 *  to be reversible by hand — policies change, and a photo stopped for ever
 *  with no way of retrying it is a blind alley. */
photoRoutes.put("/api/photos/:id/skipped", async (c) => {
  const id = c.req.param("id");
  const photo = getPhoto(id);
  if (!photo) return c.json({ error: "not found" }, 404);
  const body = (await c.req
    .json<{ skipped?: boolean; reason?: string | null }>()
    .catch(() => ({}))) as { skipped?: boolean; reason?: string | null };
  const skipped = body.skipped !== false;
  const reason = skipped ? (body.reason ?? photo.skip_reason ?? "saltata a mano") : null;
  db().run("UPDATE photos SET skipped = ?, skip_reason = ?, updated_at = ? WHERE id = ?", [
    skipped ? 1 : 0,
    reason,
    Date.now(),
    id,
  ]);
  return c.json({ ok: true, skipped, reason });
});

/** "Like" on a photo: one click in the grid, nothing else. */
photoRoutes.put("/api/photos/:id/picked", async (c) => {
  const id = c.req.param("id");
  if (!getPhoto(id)) return c.json({ error: "not found" }, 404);
  const body = await c.req
    .json<{ picked?: boolean }>()
    .catch(() => ({}) as { picked?: boolean });
  const picked = body.picked ? 1 : 0;
  db().run("UPDATE photos SET picked = ?, updated_at = ? WHERE id = ?", [
    picked,
    Date.now(),
    id,
  ]);
  return c.json({ ok: true, picked: picked === 1 });
});

photoRoutes.delete("/api/photos/:id/versions/:vid", (c) => {
  const id = c.req.param("id");
  const vid = Number(c.req.param("vid"));
  const v = db()
    .query<VersionRow, [number, string]>(
      "SELECT * FROM versions WHERE id = ? AND photo_id = ?",
    )
    .get(vid, id);
  if (!v) return c.json({ error: "not found" }, 404);

  // If this is the favorite, clear it first
  db().run(
    "UPDATE photos SET favorite_version_id = NULL WHERE id = ? AND favorite_version_id = ?",
    [id, vid],
  );
  db().run("DELETE FROM versions WHERE id = ?", [vid]);

  // Remove the file from disk (only inside generations/)
  if (v.image_path.startsWith(genDir()) && existsSync(v.image_path)) {
    try {
      unlinkSync(v.image_path);
    } catch {}
  }

  return c.json({ ok: true });
});
