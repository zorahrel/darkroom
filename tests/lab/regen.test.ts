import { beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "../../server/db.ts";
import { importVersion } from "../../server/lab.ts";
import { currentProjectId } from "../../server/project.ts";
import { regen } from "../../scripts/lab/regen.ts";

/** Rigenerazione intera da una versione base: ogni candidato diventa una versione figlia della base, marcata non revisionata. */
const PHOTO = "lab_regen_photo";
const P = currentProjectId();
const tmp = mkdtempSync(join(tmpdir(), "regen-"));
const png = join(tmp, "base.png");
const realRef = join(tmp, "io-vero.jpg");
let base = 0;

beforeAll(() => {
  const now = Date.now();
  db().run("INSERT OR IGNORE INTO photos (id, original_path, original_ext, created_at, updated_at) VALUES (?, '', '.jpg', ?, ?)", [PHOTO, now, now]);
  writeFileSync(png, "finto png");
  writeFileSync(realRef, "foto vera");
  base = importVersion(P, PHOTO, png, { note: "base" }).version;
});

describe("lab regen", () => {
  test("ogni candidato riuscito e' una versione figlia della base; un fallimento non si importa", async () => {
    const seen: { image: string; refs?: string[] }[] = [];
    let n = 0;
    const worker = async (i: { image: string; prompt: string; output: string; refs?: string[] }) => {
      seen.push({ image: i.image, refs: i.refs });
      if (++n === 2) return { status: "error" as const, error: "cap" };
      copyFileSync(i.image, i.output);
      return { status: "ok" as const, output: i.output, duration_s: 1, size_kb: 1 };
    };
    const r = await regen({ project: P, photo: PHOTO, from: base, prompt: "rifai", refs: [realRef], count: 3, note: "giro 1", worker, pauseMs: 0, outDir: tmp });
    expect(r.filter((x) => x.version).length).toBe(2);
    expect(r[1]!.error).toContain("cap");
    expect(seen.every((s) => s.image.endsWith(`v${String(base).padStart(2, "0")}.png`) && s.refs?.[0] === realRef)).toBe(true);
    const v = r[2]!.version!;
    const row = db().query("SELECT note FROM versions WHERE photo_id = ? AND version_number = ?").get(PHOTO, v) as { note: string };
    expect(row.note).toContain("giro 1");
    expect(row.note).toContain("candidato 3/3");
    expect(row.note).toContain("non revisionato");
    const par = db().query("SELECT parent FROM version_parents WHERE photo_id = ? AND version_number = ?").get(PHOTO, v) as { parent: number };
    expect(par.parent).toBe(base);
  });

  test("a quota finita si ferma al primo candidato", async () => {
    let calls = 0;
    const worker = async () => (calls++, { status: "error" as const, error: "chatgpt-throttled: quota immagini esaurita" });
    const r = await regen({ project: P, photo: PHOTO, from: base, prompt: "x", refs: [], count: 3, worker, pauseMs: 0, outDir: tmp });
    expect([calls, r.length]).toEqual([1, 1]);
  });

  test("una versione generata come reference si rifiuta prima di generare", async () => {
    let called = false;
    const worker = async () => ((called = true), { status: "error" as const, error: "non doveva partire" });
    const genRef = join(tmp, "generations", "1", "v841.png");
    await expect(regen({ project: P, photo: PHOTO, from: base, prompt: "x", refs: [genRef], count: 1, worker, pauseMs: 0, outDir: tmp })).rejects.toThrow(/generata/);
    expect(called).toBe(false);
  });
});
