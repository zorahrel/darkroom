import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "../server/app.ts";
import { db } from "../server/db.ts";
import { model3dFor, similarity, type FacePoints, type Pt } from "../server/model3d.ts";
import { currentProjectId, dirs, refsDir } from "../server/project.ts";
import { importVersion } from "../server/lab.ts";

/** Modello 3D in trasparenza: la posa sul viso e la cache per versione. */
const PHOTO = "m3d_photo";
const MODEL = "3d-prova-frontale.png";

afterAll(() => {
  rmSync(join(refsDir(), MODEL), { force: true });
  rmSync(join(dirs().DATA_DIR, "model3d", PHOTO), { recursive: true, force: true });
});

describe("similarity", () => {
  test("ritrova scala, rotazione e spostamento noti", () => {
    const s = 1.3, th = 0.2, tx = 40, ty = -12;
    const a = s * Math.cos(th), b = s * Math.sin(th);
    const src: Pt[] = [[100, 200], [300, 210], [205, 420]];
    const dst = src.map(([x, y]) => [a * x - b * y + tx, b * x + a * y + ty] as Pt);
    const t = similarity(src, dst);
    expect(t.a).toBeCloseTo(a, 9);
    expect(t.b).toBeCloseTo(b, 9);
    expect(t.tx).toBeCloseTo(tx, 6);
    expect(t.ty).toBeCloseTo(ty, 6);
  });
});

describe("/api/model3d", () => {
  test("senza render nei refs il bottone non compare", async () => {
    rmSync(join(refsDir(), MODEL), { force: true });
    const r = await (await app.request(`/api/model3d?photo_id=${PHOTO}&version=1`)).json();
    expect(r.available).toBe(false);
    expect((await app.request("/api/model3d?photo_id=../x&version=1")).status).toBe(400);
  });

  test("con il render calcola la posa una volta e poi la legge dalla cache", () => {
    mkdirSync(refsDir(), { recursive: true });
    writeFileSync(join(refsDir(), MODEL), "png finto");
    const now = Date.now();
    db().run(
      "INSERT OR IGNORE INTO photos (id, original_path, original_ext, created_at, updated_at) VALUES (?, '', '.jpg', ?, ?)",
      [PHOTO, now, now],
    );
    const src = join(refsDir(), "versione-finta.png");
    writeFileSync(src, "png finto");
    const { version } = importVersion(currentProjectId(), PHOTO, src);
    rmSync(src);
    const face = (k: number, dx: number): FacePoints => ({ w: 1000, h: 1000, eye_l: [400 * k + dx, 500 * k], eye_r: [600 * k + dx, 500 * k], chin: [500 * k + dx, 800 * k] });
    let calls = 0;
    const detect = (paths: string[]) => {
      calls++;
      return { [paths[0]!]: face(1, 0), [paths[1]!]: face(0.5, 100) };
    };
    const r1 = model3dFor(PHOTO, version, { align: true, detect });
    expect(r1).toMatchObject({ available: true, version: { w: 1000, h: 1000 } });
    const t = (r1 as { transform: { a: number; b: number; tx: number; ty: number } }).transform;
    expect(t.a).toBeCloseTo(0.5, 9);
    expect(t.b).toBeCloseTo(0, 9);
    expect(t.tx).toBeCloseTo(100, 6);
    expect(existsSync(join(dirs().DATA_DIR, "model3d", PHOTO, `v${version}.json`))).toBe(true);
    const r2 = model3dFor(PHOTO, version, { align: true, detect });
    expect(calls).toBe(1);
    expect(r2).toMatchObject({ model: { w: 1000, h: 1000 } });
  });
});
