import { afterAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { app } from "../server/app.ts";
import { refsDir } from "../server/project.ts";
import { createSession } from "../server/faceScan.ts";
import {
  CELLS,
  cellAt,
  frameName,
  guide,
  nextCell,
  orbitPoseFromMatrix,
  type GuideInput,
} from "../client/src/lib/orbitScan.ts";
import { UploadError, uploadOrbit } from "../client/src/lib/orbitUpload.ts";

/**
 * «Mi riprende un amico». Quello che conta: il segno della posa (una freccia
 * al contrario manda l'amico dalla parte sbagliata), l'ordine delle
 * indicazioni, e il caricamento a pezzi che ricompone il file identico anche
 * quando un pezzo si perde.
 */

process.env.DARKROOM_PUBLIC_URL = "https://prova.example:8443";

const created: string[] = [];
afterAll(() => {
  for (const f of created) rmSync(join(refsDir(), f), { recursive: true, force: true });
});

const rad = (d: number) => (d * Math.PI) / 180;

/** Matrice del volto (colonne di seguito) con la fotocamera spostata di `yaw`
 *  verso la sinistra di lui e alzata di `pitch`. */
function matrix(yaw: number, pitch: number, roll = 0): number[] {
  const f = [-Math.sin(rad(yaw)) * Math.cos(rad(pitch)), -Math.sin(rad(pitch)), Math.cos(rad(yaw)) * Math.cos(rad(pitch))];
  const up = [Math.sin(rad(roll)), Math.cos(rad(roll)), 0];
  return [1, 0, 0, 0, up[0]!, up[1]!, up[2]!, 0, f[0]!, f[1]!, f[2]!, 0, 0, 0, -50, 1];
}

describe("posa della fotocamera dalla matrice", () => {
  test("amico alla sinistra di lui = yaw positivo, telefono sopra = pitch positivo", () => {
    const p = orbitPoseFromMatrix(matrix(40, 0));
    expect(p.yaw).toBeCloseTo(40, 5);
    expect(p.pitch).toBeCloseTo(0, 5);
    const q = orbitPoseFromMatrix(matrix(-60, 20));
    expect(q.yaw).toBeCloseTo(-60, 5);
    expect(q.pitch).toBeCloseTo(20, 5);
    expect(orbitPoseFromMatrix(matrix(0, 0, 15)).roll).toBeCloseTo(15, 5);
  });
});

describe("celle della cupola", () => {
  test("tre fasce per nove colonne", () => {
    expect(CELLS.length).toBe(27);
    expect(cellAt(0, 0)?.id).toBe("occhi0");
    expect(cellAt(45, 22)?.id).toBe("sopra40");
    expect(cellAt(-85, -15)?.id).toBe("sotto-80");
    expect(cellAt(89.9, 0)?.id).toBe("occhi80");
    expect(cellAt(95, 0)).toBeNull();
    expect(cellAt(0, 40)).toBeNull();
  });

  test("la prossima cella: la piu' vicina, una fascia alla volta", () => {
    expect(nextCell({ yaw: 5 }, new Set())?.id).toBe("occhi0");
    expect(nextCell({ yaw: 5 }, new Set(["occhi0"]))?.id).toBe("occhi20");
    const eyes = new Set(CELLS.filter((c) => c.band === "occhi").map((c) => c.id));
    expect(nextCell({ yaw: -75 }, eyes)?.id).toBe("sopra-80");
    expect(nextCell({ yaw: 0 }, new Set(CELLS.map((c) => c.id)))).toBeNull();
  });
});

describe("indicazione all'amico", () => {
  const ok: GuideInput = {
    pose: { yaw: 0, pitch: 0, roll: 0 },
    faceSize: 0.24,
    faceCenter: { x: 0.5, y: 0.4 },
    brightness: 130,
    sharpness: 100,
    sharpRef: 100,
    speed: 5,
    shake: 3,
    filled: new Set(),
  };
  const all = new Set(CELLS.map((c) => c.id));

  test("i blocchi vengono prima di tutto", () => {
    expect(guide({ ...ok, pose: null })).toMatchObject({ kind: "block", capture: false });
    expect(guide({ ...ok, brightness: 30 })).toMatchObject({ kind: "block", text: "Troppo buio: serve più luce sul viso" });
  });

  test("distanza dalla misura del viso: testa e spalle", () => {
    expect(guide({ ...ok, faceSize: 0.4 }).text).toBe("Allontanati: devono entrare le spalle");
    expect(guide({ ...ok, faceSize: 0.1 }).text).toBe("Avvicinati");
    expect(guide({ ...ok, faceSize: 0.4, checkDistance: false }).capture).toBe(true);
  });

  test("telefono storto, troppo veloce", () => {
    expect(guide({ ...ok, pose: { yaw: 0, pitch: 0, roll: 20 } }).text).toBe("Tienilo dritto");
    expect(guide({ ...ok, speed: 50 }).text).toBe("Più piano");
    expect(guide({ ...ok, shake: 60 }).text).toBe("Più piano");
  });

  test("cella vuota: scatta solo se nitido e fermo", () => {
    expect(guide(ok)).toMatchObject({ kind: "hold", capture: true, cell: { id: "occhi0" } });
    expect(guide({ ...ok, sharpness: 40 })).toMatchObject({ kind: "hold", capture: false });
    expect(guide({ ...ok, speed: 25 })).toMatchObject({ kind: "hold", capture: false });
  });

  test("verso la prossima cella, con la freccia dalla parte dell'amico", () => {
    // occhi0 fatta: la piu' vicina e' a +20 (alla sinistra di lui = destra dell'amico)
    const g = guide({ ...ok, pose: { yaw: 3, pitch: 0, roll: 0 }, filled: new Set(["occhi0"]) });
    expect(g).toMatchObject({ kind: "move", text: "Gira verso la sua sinistra", arrow: "right", target: { id: "occhi20" } });
    const lefts = new Set(CELLS.filter((c) => c.band === "occhi" && c.yaw >= 0).map((c) => c.id));
    expect(guide({ ...ok, pose: { yaw: 70, pitch: 0, roll: 0 }, filled: lefts })).toMatchObject({
      text: "Gira verso la sua destra",
      arrow: "left",
    });
  });

  test("cambio di fascia: alza il telefono, poi abbassati", () => {
    const eyes = CELLS.filter((c) => c.band === "occhi").map((c) => c.id);
    expect(guide({ ...ok, filled: new Set(eyes) })).toMatchObject({ text: "Alza il telefono", arrow: "up" });
    const upper = CELLS.filter((c) => c.band !== "sotto").map((c) => c.id);
    expect(guide({ ...ok, pose: { yaw: 0, pitch: 22, roll: 0 }, filled: new Set(upper) })).toMatchObject({
      text: "Abbassati un po'",
      arrow: "down",
    });
    expect(guide({ ...ok, filled: all }).kind).toBe("done");
  });

  test("nome parlante del fotogramma", () => {
    expect(frameName(-39.6, 20.2)).toBe("yaw-40_pitch20");
  });
});

const sha = (b: Uint8Array | Buffer) => createHash("sha256").update(b).digest("hex");

async function startFolder(token: string): Promise<string> {
  const r = await app.request(`/api/scan/orbit/${token}/start`, { method: "POST" });
  expect(r.status).toBe(200);
  const { folder } = (await r.json()) as { folder: string };
  created.push(folder);
  return folder;
}

describe("caricamento a pezzi", () => {
  test("pezzi, ripresa e chiusura: file identico byte per byte", async () => {
    const s = createSession();
    const folder = await startFolder(s.token);
    const data = randomBytes(3 * 1024 * 1024 + 123);
    const base = `/api/scan/orbit/${s.token}/${folder}`;
    const id = `kind=video&index=0&name=orbita.mov`;
    const put = (offset: number, end: number, last = false) =>
      app.request(`${base}/chunk?${id}&offset=${offset}&total=${data.length}${last ? "&last=1" : ""}`, {
        method: "PUT",
        body: data.subarray(offset, end),
      });
    const c = 1_200_000;
    expect((await put(0, c)).status).toBe(200);
    expect((await put(c, 2 * c)).status).toBe(200);
    // pezzo rimandato (risposta persa): si riscrive dallo stesso punto, senza doppioni
    expect((await put(c, 2 * c)).status).toBe(200);
    // un buco si rifiuta e dice quanto c'e'
    const gap = await put(2 * c + 10, data.length);
    expect(gap.status).toBe(409);
    expect(((await gap.json()) as { have: number }).have).toBe(2 * c);
    const st = (await (await app.request(`${base}/status?${id}`)).json()) as { have: number; done: boolean };
    expect(st).toEqual({ have: 2 * c, done: false });
    expect((await put(2 * c, data.length, true)).status).toBe(200);
    expect(sha(readFileSync(join(refsDir(), folder, "orbita.mov")))).toBe(sha(data));

    const frame = randomBytes(50_000);
    await app.request(`${base}/chunk?kind=photo&index=0&name=yaw-40_pitch0.jpg&offset=0&total=${frame.length}&last=1`, {
      method: "PUT",
      body: frame,
    });
    const fin = await app.request(`${base}/finish`, {
      method: "POST",
      body: JSON.stringify({
        user_agent: "prova",
        frames: [{ index: 0, cell: "occhi-40", yaw: -40, pitch: 0, landmarks: [[0.5, 0.5, 0]] }],
        coverage: { filled: ["occhi-40"], total: 27 },
        mode: "altro",
      }),
    });
    expect(fin.status).toBe(200);
    const dir = join(refsDir(), folder);
    expect(readdirSync(join(dir, "frames"))).toEqual(["001-yaw-40_pitch0.jpg"]);
    const scan = JSON.parse(readFileSync(join(dir, "scan.json"), "utf8"));
    expect(scan.mode).toBe("orbit");
    expect(scan.video).toBe("orbita.mov");
    expect(scan.coverage.total).toBe(27);
    const lm = JSON.parse(readFileSync(join(dir, "landmarks.json"), "utf8"));
    expect(lm.frames[0].file).toBe("frames/001-yaw-40_pitch0.jpg");
  });

  test("la pagina riprende da sola dopo una risposta persa", async () => {
    const s = createSession();
    const video = new Blob([randomBytes(2_500_000)]);
    const photo = new Blob([randomBytes(80_000)]);
    let chunkCalls = 0;
    // il secondo pezzo arriva al server ma la risposta si perde
    const flaky = async (url: string, init?: RequestInit) => {
      const res = await app.request(url, init);
      if (url.includes("/chunk") && ++chunkCalls === 2) throw new TypeError("rete caduta");
      return res;
    };
    let last = 0;
    const res = await uploadOrbit(
      [
        { kind: "photo", index: 0, name: "yaw0_pitch0.jpg", blob: photo },
        { kind: "video", index: 0, name: "orbita.mp4", blob: video },
      ],
      { frames: [] },
      { token: s.token, project: "", fetchImpl: flaky, chunkSize: 1_000_000, backoffMs: 1, onProgress: (n) => (last = n) },
    );
    created.push(res.folder);
    expect(last).toBe(video.size + photo.size);
    const dir = join(refsDir(), res.folder);
    expect(sha(readFileSync(join(dir, "orbita.mp4")))).toBe(sha(new Uint8Array(await video.arrayBuffer())));
    expect(sha(readFileSync(join(dir, "frames", "001-yaw0_pitch0.jpg")))).toBe(
      sha(new Uint8Array(await photo.arrayBuffer())),
    );
    expect(existsSync(join(dir, "landmarks.json"))).toBe(false);
  });

  test("QR scaduto: rifiutato su ogni passo", async () => {
    const live = createSession();
    const folder = await startFolder(live.token);
    const old = createSession(1, Date.now() - 3 * 3600_000);
    expect((await app.request(`/api/scan/orbit/${old.token}/start`, { method: "POST" })).status).toBe(403);
    const base = `/api/scan/orbit/${old.token}/${folder}`;
    expect((await app.request(`${base}/chunk?kind=photo&index=0&name=a.jpg&offset=0`, { method: "PUT", body: "x" })).status).toBe(403);
    expect((await app.request(`${base}/status?kind=photo&index=0&name=a.jpg`)).status).toBe(403);
    expect((await app.request(`${base}/finish`, { method: "POST", body: "{}" })).status).toBe(403);
    const err = await uploadOrbit([{ kind: "photo", index: 0, name: "a.jpg", blob: new Blob(["x"]) }], {}, {
      token: old.token,
      project: "",
      fetchImpl: (u, i) => app.request(u, i),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect((err as UploadError).status).toBe(403);
  });

  test("cartella fuori dalle scansioni: rifiutata", async () => {
    const s = createSession();
    const r = await app.request(`/api/scan/orbit/${s.token}/..%2F..%2Fdata/chunk?kind=photo&index=0&name=a.jpg&offset=0`, {
      method: "PUT",
      body: "x",
    });
    expect([400, 404]).toContain(r.status);
  });
});
