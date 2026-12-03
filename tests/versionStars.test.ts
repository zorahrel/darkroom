import { beforeAll, describe, expect, test } from "bun:test";
import { app } from "../server/app.ts";
import { db } from "../server/db.ts";
import { setDiscard } from "../server/branches.ts";
import { isStarred, visibleWhenStarredOnly } from "../client/src/components/detail/VersionStrip.tsx";
import type { Version } from "../client/src/api/types.ts";

/**
 * La stella della striscia delle versioni: e' il verdetto `keep` (lo stesso dell'Albero), si
 * accende e si spegne dalla route del verdetto, e la pagina foto la riceve nella lista leggera
 * insieme alle versioni messe da parte, che il filtro «solo stellate» nasconde.
 */
const PHOTO = "stelle_photo";
const patch = (vid: number, body: unknown) =>
  app.request(`/api/versions/${vid}/verdict`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const detail = async () => (await app.request(`/api/photos/${PHOTO}?slim=1`)).json();

beforeAll(() => {
  const now = Date.now();
  db().run(
    "INSERT OR IGNORE INTO photos (id, original_path, original_ext, created_at, updated_at) VALUES (?, '', '.jpg', ?, ?)",
    [PHOTO, now, now],
  );
  db().run("DELETE FROM versions WHERE photo_id = ?", [PHOTO]);
  for (const n of [1, 2, 3]) {
    db().run(
      "INSERT INTO versions (photo_id, version_number, image_path, prompt_used, source, created_at) VALUES (?, ?, ?, '', 'generated', ?)",
      [PHOTO, n, `/x/v${n}.png`, now + n],
    );
  }
});

describe("stella di una versione", () => {
  test("si accende con keep e si spegne con null, e la lista leggera la porta", async () => {
    const before = await detail();
    const v2 = before.versions.find((v: { version_number: number }) => v.version_number === 2);
    expect(v2.verdict).toBeNull();

    const on = await patch(v2.id, { verdict: "keep" });
    expect(on.status).toBe(200);
    expect((await on.json()).verdict).toBe("keep");
    expect((await detail()).versions.find((v: { id: number }) => v.id === v2.id).verdict).toBe("keep");

    const off = await patch(v2.id, { verdict: null });
    expect(off.status).toBe(200);
    expect((await off.json()).verdict).toBeNull();
    expect((await detail()).versions.find((v: { id: number }) => v.id === v2.id).verdict).toBeNull();
  });

  test("un verdetto fuori elenco e una versione inesistente non passano", async () => {
    const { versions } = await detail();
    expect((await patch(versions[0].id, { verdict: "star" })).status).toBe(400);
    expect((await patch(99999999, { verdict: "keep" })).status).toBe(404);
  });

  test("le versioni messe da parte arrivano con il dettaglio", async () => {
    expect((await detail()).discarded).toEqual([]);
    setDiscard(PHOTO, "version", 3, true);
    expect((await detail()).discarded).toEqual([3]);
    setDiscard(PHOTO, "version", 3, false);
    expect((await detail()).discarded).toEqual([]);
  });
});

describe("filtro «solo stellate»", () => {
  const ver = (id: number, n: number, extra: Partial<Version> = {}): Version => ({
    id,
    photo_id: "p",
    version_number: n,
    image_path: "",
    prompt_used: "",
    source: "generated",
    created_at: 0,
    ...extra,
  });
  const versions = [
    ver(10, 1, { verdict: "keep" }),
    ver(11, 2),
    ver(12, 3, { verdict: "keep" }), // stellata ma scartata
    ver(13, 4), // preferita
    ver(14, 5), // aperta
    ver(15, 6, { verdict: "maybe" }),
    ver(16, 7), // principale di un ritocco stellato
    ver(17, 8, { parent_version_id: 16, retouch_number: 1, verdict: "keep" }),
  ];

  test("restano stellate, preferita e aperta; le scartate no", () => {
    const vis = visibleWhenStarredOnly(versions, { favoriteVersionId: 13, openId: 14, discarded: [3] });
    expect([...vis].sort((a, b) => a - b)).toEqual([10, 13, 14, 16, 17]);
  });

  test("la versione aperta resta anche se scartata", () => {
    const vis = visibleWhenStarredOnly(versions, { favoriteVersionId: null, openId: 12, discarded: [3] });
    expect(vis.has(12)).toBe(true);
  });

  test("solo keep vale come stella", () => {
    expect(versions.filter(isStarred).map((v) => v.id)).toEqual([10, 12, 17]);
  });
});
