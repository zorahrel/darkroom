import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { app } from "../server/app.ts";
import { db } from "../server/db.ts";
import { refsDir } from "../server/project.ts";
import {
  MAX_TTL_HOURS,
  computeProportions,
  createSession,
  getSession,
  sessionProblem,
  type Point,
  type ScanFrame,
} from "../server/faceScan.ts";
import {
  FRONTAL_FRAMES,
  TARGETS,
  matchTarget,
  nextHint,
  poseFromLandmarks,
  screenDirection,
  type Landmark,
} from "../client/src/lib/faceScan.ts";

/**
 * La scansione del volto dal telefono. Quello che conta e che qui si prova:
 * il segno della posa (un yaw al contrario manda la gente a girare la testa
 * dalla parte sbagliata), le proporzioni su un viso di misure note, e il
 * caricamento che crea la cartella senza sovrascrivere niente.
 */

process.env.DARKROOM_PUBLIC_URL = "https://prova.example:8443";

/** Viso sintetico: punti del modello in un sistema del viso (x verso la
 *  sinistra della persona = destra dell'immagine, y in giu', z verso
 *  l'interno), ruotato di yaw e proiettato. */
function syntheticFace(yawDeg: number, pitchDeg = 0): Landmark[] {
  const lm: Landmark[] = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
  const model: Record<number, [number, number, number]> = {
    234: [-0.1, 0, 0.05],
    454: [0.1, 0, 0.05],
    10: [0, -0.15, 0.02],
    152: [0, 0.15, 0.02],
  };
  const y = (yawDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  for (const [i, [x0, y0, z0]] of Object.entries(model)) {
    // yaw positivo: il naso (z negativo) va verso +x
    let x = x0 * Math.cos(y) - z0 * Math.sin(y);
    let z = x0 * Math.sin(y) + z0 * Math.cos(y);
    // pitch positivo: il naso va in su (y negativo)
    const yy = y0 * Math.cos(p) + z * Math.sin(p);
    z = -y0 * Math.sin(p) + z * Math.cos(p);
    lm[Number(i)] = { x: 0.5 + x, y: 0.5 + yy, z };
  }
  return lm;
}

describe("posa della testa", () => {
  test("frontale = zero", () => {
    const p = poseFromLandmarks(syntheticFace(0), 1000, 1000);
    expect(Math.abs(p.yaw)).toBeLessThan(0.5);
    expect(Math.abs(p.pitch)).toBeLessThan(0.5);
  });

  test("yaw: segno e ampiezza", () => {
    for (const a of [-60, -30, 15, 45]) {
      expect(poseFromLandmarks(syntheticFace(a), 1000, 1000).yaw).toBeCloseTo(a, 0);
    }
  });

  test("pitch: positivo = sguardo in su", () => {
    expect(poseFromLandmarks(syntheticFace(0, 20), 1000, 1000).pitch).toBeCloseTo(20, 0);
    expect(poseFromLandmarks(syntheticFace(0, -12), 1000, 1000).pitch).toBeCloseTo(-12, 0);
  });

  test("sullo schermo specchiato, testa girata a sinistra = punto a sinistra", () => {
    const d = screenDirection({ yaw: 30, pitch: 0 });
    expect(Math.cos(d.angle)).toBeLessThan(-0.99);
    expect(nextHint({ yaw: 0, pitch: 0 }, new Set(TARGETS.filter((t) => t.id !== "y15").map((t) => t.id)))).toBe(
      "Gira piano la testa a sinistra",
    );
  });

  test("bersagli: profili a 60°, su e giu' a 20°, 24-36 scatti in tutto", () => {
    expect(Math.max(...TARGETS.map((t) => t.yaw))).toBe(60);
    expect(Math.min(...TARGETS.map((t) => t.yaw))).toBe(-60);
    expect(Math.max(...TARGETS.map((t) => t.pitch))).toBe(20);
    const total = TARGETS.length + FRONTAL_FRAMES;
    expect(total).toBeGreaterThanOrEqual(24);
    expect(total).toBeLessThanOrEqual(36);
    expect(matchTarget({ yaw: 44, pitch: 11 }, new Set())?.id).toBe("y45p12");
    expect(matchTarget({ yaw: 44, pitch: 11 }, new Set(["y45p12"]))).toBeNull();
  });
});

/** Fotogramma frontale con misure note: pupille a 100 px, zigomi a 260. */
function frame(field: string, extra: Partial<ScanFrame> = {}, shiftL = 0): ScanFrame {
  const W = 1000;
  const H = 1000;
  const pts: Point[] = Array.from({ length: 478 }, () => [0.5, 0.5, 0]);
  const set = (i: number, x: number, y: number) => (pts[i] = [x / W, y / H, 0]);
  set(468, 450, 400); // pupilla destra della persona (sinistra nella foto)
  set(473, 550, 400);
  set(234, 370, 450);
  set(454, 630 + shiftL, 450);
  set(152, 500, 640);
  for (const i of [10, 151, 9, 8, 168, 6, 197, 195, 5, 4, 1, 2, 164, 0, 13, 14, 17, 18, 200, 199, 175]) set(i, 500, 300 + i);
  set(152, 500, 640);
  return {
    field,
    target: "frontale",
    label: "frontale",
    yaw: 0,
    pitch: 0,
    sharpness: 100,
    brightness: 120,
    width: W,
    height: H,
    frontal: true,
    landmarks: pts,
    ...extra,
  };
}

describe("proporzioni", () => {
  test("in unita' di distanza interpupillare, mediana sui frontali", () => {
    const p = computeProportions(
      { version: 1, started_at: 0, frames: [frame("frame_00"), frame("frame_01"), frame("frame_02", {}, 40)] },
      "scan-x",
    );
    if (!p.ok) throw new Error(p.error);
    expect(p.misure.larghezza_zigomi!.valore).toBe(2.6);
    expect(p.misure.occhi_mento!.valore).toBe(2.4);
    expect(p.simmetria.coppie.zigomi!.differenza_pct).toBe(0);
    expect(p.fotogrammi_frontali).toHaveLength(3);
  });

  test("uno zigomo piu' largo si legge come asimmetria, dal lato giusto", () => {
    const p = computeProportions({ version: 1, started_at: 0, frames: [frame("frame_00", {}, 26)] }, "scan-x");
    if (!p.ok) throw new Error(p.error);
    // zigomo a destra nella foto 156 px dalla mediana, a sinistra 130
    expect(p.simmetria.coppie.zigomi!.dx_foto).toBeGreaterThan(p.simmetria.coppie.zigomi!.sx_foto);
    expect(p.simmetria.coppie.zigomi!.differenza_pct).toBeCloseTo(18.2, 0);
  });

  test("un viso girato non entra nelle misure", () => {
    const p = computeProportions({ version: 1, started_at: 0, frames: [frame("frame_00", { yaw: 30 })] }, "scan-x");
    expect(p.ok).toBe(false);
  });
});

describe("sessioni", () => {
  test("scadono, e non oltre 24 ore", () => {
    const s = createSession(100, 1_000);
    expect(s.expires_at - s.created_at).toBe(MAX_TTL_HOURS * 3600_000);
    expect(sessionProblem(getSession(s.token), 2_000)).toBeNull();
    expect(sessionProblem(getSession(s.token), s.expires_at + 1)).toContain("scaduto");
    expect(sessionProblem(getSession("non-esiste-proprio-no"))).toContain("non valido");
  });
});

describe("caricamento", () => {
  test("crea la cartella, le proporzioni e le reference d'identita', senza token niente", async () => {
    const r = (await (await app.request("/api/scan/session", { method: "POST", body: "{}" })).json()) as {
      token: string;
      url: string;
    };
    expect(r.url).toMatch(new RegExp(`^https://prova\\.example:8443/p/[^/]+/scan\\?t=${r.token}$`));

    const jpg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" });
    const frames = [frame("frame_00", { sharpness: 50 }), frame("frame_01", { sharpness: 90 }), frame("frame_02", { target: "y30", label: "girato-sx-30", yaw: 30, frontal: false })];
    const form = () => {
      const f = new FormData();
      f.append("meta", JSON.stringify({ version: 1, started_at: 0, frames }));
      for (const fr of frames) f.append(fr.field, jpg, `${fr.field}.jpg`);
      f.append("video", new Blob([new Uint8Array(10)], { type: "video/mp4" }), "rotazione");
      return f;
    };

    expect((await app.request("/api/scan/upload/token-sbagliato-davvero", { method: "POST", body: form() })).status).toBe(403);

    const res = await app.request(`/api/scan/upload/${r.token}`, { method: "POST", body: form() });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { folder: string; references: string[] };
    const dir = join(refsDir(), out.folder);
    expect(out.folder).toMatch(/^scan-\d{8}-\d{4}$/);
    expect(readdirSync(join(dir, "frames"))).toHaveLength(3);
    expect(existsSync(join(dir, "rotazione.mp4"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "proportions.json"), "utf8")).ok).toBe(true);
    // Il frontale piu' nitido e' il primo.
    expect(out.references[0]).toMatch(/^io-scansione-volto-\d{4}-frontale-1\.jpg$/);
    expect(out.references).toContain(out.references.find((f) => f.endsWith("girato-sx-30.jpg"))!);
    const role = db().query<{ role: string }, [string]>("SELECT role FROM reference_meta WHERE file = ?").get(out.references[0]!);
    expect(role?.role).toBe("identita");

    // Una seconda scansione nello stesso minuto non tocca la prima.
    const res2 = await app.request(`/api/scan/upload/${r.token}`, { method: "POST", body: form() });
    const out2 = (await res2.json()) as { folder: string; references: string[] };
    expect(out2.folder).not.toBe(out.folder);
    expect(out2.references[0]).not.toBe(out.references[0]);

    const qr = await app.request(`/api/scan/session/${r.token}/qr.svg`);
    expect(qr.headers.get("content-type")).toContain("svg");
  });

  test("la versione del WASM di MediaPipe e' quella del pacchetto", () => {
    const pkg = JSON.parse(readFileSync("node_modules/@mediapipe/tasks-vision/package.json", "utf8")) as { version: string };
    const page = readFileSync("client/src/pages/FaceScan.tsx", "utf8");
    expect(page).toContain(`MEDIAPIPE_VERSION = "${pkg.version}"`);
  });
});
