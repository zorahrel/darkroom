import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { db } from "../../server/db.ts";
import { LabError, deliver, importVersion, recordReview } from "../../server/lab.ts";
import { currentProjectId } from "../../server/project.ts";

/**
 * Il cancello di consegna: una versione arriva ad Attilio solo dopo la revisione pass di un
 * agente diverso da chi l'ha prodotta. Si protegge il rifiuto, non solo il caso felice.
 */
const PHOTO = "lab_photo";
const P = currentProjectId();
const ok = [{ item: 1, feedback: "collo senza linea chiara", status: "ok", evidence: "check: thin_lines_added 0" }];
const tmp = mkdtempSync(join(tmpdir(), "lab-"));
const png = join(tmp, "c.png");

beforeAll(() => {
  const now = Date.now();
  db().run(
    "INSERT OR IGNORE INTO photos (id, original_path, original_ext, created_at, updated_at) VALUES (?, '', '.jpg', ?, ?)",
    [PHOTO, now, now],
  );
  writeFileSync(png, "finto png");
});

describe("import-version", () => {
  test("registra file, genitore e nota", () => {
    const a = importVersion(P, PHOTO, png, { note: "base" });
    const b = importVersion(P, PHOTO, png, { parent: a.version, note: "ritocco collo" });
    expect(b.version).toBe(a.version + 1);
    expect(existsSync(b.path)).toBe(true);
    const row = db().query("SELECT note FROM versions WHERE photo_id = ? AND version_number = ?").get(PHOTO, b.version) as any;
    expect(row.note).toBe("ritocco collo");
    const par = db().query("SELECT parent FROM version_parents WHERE photo_id = ? AND version_number = ?").get(PHOTO, b.version) as any;
    expect(par.parent).toBe(a.version);
  });

  test("un genitore inesistente e' rifiutato", () => {
    expect(() => importVersion(P, PHOTO, png, { parent: 9999 })).toThrow(LabError);
  });
});

describe("review", () => {
  test("reviewer == author rifiutato", () => {
    const { version } = importVersion(P, PHOTO, png);
    expect(() => recordReview(P, PHOTO, version, { reviewer: "s1", author: "s1", verdict: "pass", checklist: ok })).toThrow(
      /chi ha prodotto/,
    );
  });

  test("checklist vuota o pass con voci non ok rifiutati", () => {
    const { version } = importVersion(P, PHOTO, png);
    expect(() => recordReview(P, PHOTO, version, { reviewer: "r", author: "a", verdict: "pass", checklist: [] })).toThrow(/vuota/);
    const bad = [...ok, { item: 2, status: "fail", evidence: "board: alone sul colletto" }];
    expect(() => recordReview(P, PHOTO, version, { reviewer: "r", author: "a", verdict: "pass", checklist: bad })).toThrow(/non ok/);
    // lo stesso esito con verdict fail e' una revisione legittima
    expect(recordReview(P, PHOTO, version, { reviewer: "r", author: "a", verdict: "fail", checklist: bad }).id).toBeGreaterThan(0);
  });
});

describe("deliver", () => {
  test("senza revisione, o con l'ultima fail, rifiutato", () => {
    const { version } = importVersion(P, PHOTO, png);
    expect(() => deliver(P, PHOTO, version)).toThrow(/nessuna revisione/);
    recordReview(P, PHOTO, version, { reviewer: "r", author: "a", verdict: "pass", checklist: ok });
    recordReview(P, PHOTO, version, { reviewer: "r2", author: "a", verdict: "fail", checklist: [{ ...ok[0], status: "fail" }] });
    expect(() => deliver(P, PHOTO, version)).toThrow(/fail/);
  });

  test("con l'ultima pass segna la consegna e da' il link", () => {
    const { version } = importVersion(P, PHOTO, png);
    recordReview(P, PHOTO, version, { reviewer: "revisore", author: "autore", verdict: "pass", checklist: ok });
    const r = deliver(P, PHOTO, version);
    expect(r.link).toContain(`/photo/${PHOTO}?v=${version}`);
    const row = db()
      .query("SELECT 1 AS x FROM version_deliveries d JOIN versions v ON v.id = d.version_id WHERE v.photo_id = ? AND v.version_number = ?")
      .get(PHOTO, version) as any;
    expect(row?.x).toBe(1);
  });

  test("deliver_guard legge le consegne dallo schema vero", () => {
    const guard = (text: string) =>
      spawnSync("python3", [join(import.meta.dir, "../../scripts/lab/deliver_guard.py")], { input: text, encoding: "utf8" });
    const shown = importVersion(P, PHOTO, png);
    expect(guard(`Ecco: ${shown.path}`).status).toBe(2);
    recordReview(P, PHOTO, shown.version, { reviewer: "revisore", author: "autore", verdict: "pass", checklist: ok });
    deliver(P, PHOTO, shown.version);
    expect(guard(`Ecco: ${shown.path}`).status).toBe(0);
  });

  test("la CLI esce 1 con il motivo", () => {
    const { version } = importVersion(P, PHOTO, png);
    const r = spawnSync("bun", ["run", "scripts/lab/cli.ts", "deliver", P, PHOTO, String(version)], {
      cwd: join(import.meta.dir, "../.."),
      encoding: "utf8",
      env: process.env,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("rifiutato");
  });
});
