import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "../server/app.ts";
import { db } from "../server/db.ts";
import { findModel, fitLine, frameOptics, gridPoseFit, imageGridForFrame, opticsAngles, listModels, listScans, model3dFor, nominalPose, similarity, type FacePoints, type Optics, type Pt, splatHeadCenter, eyeSimilarity, faceSimilarity } from "../server/model3d.ts";
import { currentProjectId, dirs, refsDir } from "../server/project.ts";
import { importVersion } from "../server/lab.ts";

/** Modello 3D in trasparenza: la posa sul viso e la cache per versione. */
const PHOTO = "m3d_photo";
const MODEL = "3d-prova-frontale.png";

afterAll(() => {
  rmSync(join(refsDir(), MODEL), { force: true });
  rmSync(join(refsDir(), "3d-prova.splat"), { force: true });
  rmSync(join(refsDir(), "3d-prova-landmarks.json"), { force: true });
  rmSync(join(refsDir(), "3d-prova-vecchio-frontale.png"), { force: true });
  rmSync(join(dirs().DATA_DIR, "model3d", PHOTO), { recursive: true, force: true });
  rmSync(join(refsDir(), "scan-29990101-0000"), { recursive: true, force: true });
  rmSync(join(refsDir(), "3d-visore-prova.splat"), { force: true });
  rmSync(join(refsDir(), "3d-visore-prova-landmarks.json"), { force: true });
  rmSync(join(refsDir(), "3d-visore-grid"), { recursive: true, force: true });
  rmSync(join(dirs().DATA_DIR, "model3d", "_frames", "visore-prova"), { recursive: true, force: true });
  rmSync(join(dirs().DATA_DIR, "model3d", "_grid", "visore-grid"), { recursive: true, force: true });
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

describe("findModel", () => {
  test("predefinito il modello piu' recente, un nome sceglie quello", async () => {
    mkdirSync(refsDir(), { recursive: true });
    const old = join(refsDir(), "3d-prova-vecchio-frontale.png");
    writeFileSync(old, "png finto");
    writeFileSync(join(refsDir(), MODEL), "png finto");
    utimesSync(old, new Date(1000), new Date(1000));
    expect(findModel()).toBe(MODEL);
    expect(findModel("prova-vecchio")).toBe("3d-prova-vecchio-frontale.png");
    expect(findModel("manca")).toBeNull();
    expect((await app.request(`/api/model3d?photo_id=${PHOTO}&version=1&model=../x`)).status).toBe(400);
    rmSync(old, { force: true });
    rmSync(join(refsDir(), MODEL), { force: true });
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

  test("con splat e punti 3D restituisce l'ottica, la mette in cache e ripiega se la stima fallisce", () => {
    writeFileSync(join(refsDir(), "3d-prova.splat"), "splat finto");
    writeFileSync(join(refsDir(), "3d-prova-landmarks.json"), JSON.stringify({ points: [], center: [0, -0.5, 0] }));
    const now = Date.now();
    db().run(
      "INSERT OR IGNORE INTO photos (id, original_path, original_ext, created_at, updated_at) VALUES (?, '', '.jpg', ?, ?)",
      [PHOTO, now, now],
    );
    const src = join(refsDir(), "versione-finta-2.png");
    writeFileSync(src, "png finto");
    const { version } = importVersion(currentProjectId(), PHOTO, src);
    rmSync(src);
    const face: FacePoints = { w: 1000, h: 1000, eye_l: [400, 500], eye_r: [600, 500], chin: [500, 800] };
    const detect = (paths: string[]) => ({ [paths[0]!]: face, [paths[1]!]: face });
    const optics = { ok: true, reason: null, f35: 29.6, f_px: 1213, R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 2], rms_px: 10, w: 1000, h: 1000 };
    let poses = 0;
    const pose = () => (poses++, optics);
    const r1 = model3dFor(PHOTO, version, { align: true, detect, pose });
    expect(r1).toMatchObject({ splatUrl: "/refs/3d-prova.splat", center: [0, -0.5, 0], optics: { f35: 29.6, ok: true } });
    model3dFor(PHOTO, version, { align: true, detect, pose });
    expect(poses).toBe(1);

    // Una stima che esplode non rompe l'allineamento: optics null, la similarita' resta.
    rmSync(join(dirs().DATA_DIR, "model3d", PHOTO, `v${version}.json`));
    const r3 = model3dFor(PHOTO, version, { align: true, detect, pose: () => { throw new Error("cv2"); } });
    expect(r3).toMatchObject({ optics: null });
    expect((r3 as { transform?: unknown }).transform).toBeDefined();
  });
});

describe("visore 3D a schermo intero", () => {
  const SCAN = "scan-29990101-0000";
  const setup = () => {
    mkdirSync(join(refsDir(), SCAN, "frames"), { recursive: true });
    writeFileSync(join(refsDir(), SCAN, "frames", "01-frontale.jpg"), "jpg finto");
    writeFileSync(join(refsDir(), SCAN, "frames", "09-girato-sx-45-su-12.jpg"), "jpg finto");
    writeFileSync(join(refsDir(), "3d-visore-prova.splat"), "splat finto");
    writeFileSync(join(refsDir(), "3d-visore-prova-landmarks.json"), JSON.stringify({ points: [], center: [0.1, 0.2, 0.3] }));
  };

  const setupGrid = () => {
    setup();
    const root = join(refsDir(), "3d-visore-grid");
    mkdirSync(join(root, "views"), { recursive: true });
    mkdirSync(join(root, "low"), { recursive: true });
    const manifest = {
      type: "image-grid", version: 1, size: 12, low_size: 4,
      yaw: { min: -3, max: 3, step: 3, wrap: true }, pitch: { min: 0, max: 0, step: 5 },
      views: "views/y{yaw}_p{pitch}.webp", low: "low/y{yaw}_p{pitch}.webp", frontal: "views/y0_p0.webp",
      limits: { yaw: [-3, 3], pitch: [-10, 25] },
      measured: { "y-3_p0.webp": [-20, 0, "pose"], "y3_p0.webp": [-4.8, 1.5, "pose"] },
    };
    writeFileSync(join(root, "grid.json"), JSON.stringify(manifest));
    writeFileSync(join(root, "poses.json"), JSON.stringify({ frames: { "01-frontale.jpg": [-4.9, 1.6] } }));
    for (const yaw of [-3, 0, 3]) {
      writeFileSync(join(root, "views", `y${yaw}_p0.webp`), `view ${yaw}`);
      writeFileSync(join(root, "low", `y${yaw}_p0.webp`), `low ${yaw}`);
    }
  };

  test("il centro della testa e' la mediana delle posizioni dello .splat, non il centro dei punti del viso", () => {
    // 32 byte per gaussiana, posizione = 3 float32 in testa: tre splat sulla faccia (z=0) e cinque dietro (z=0.15)
    const pos = [[0, 0, 0], [0.01, 0, 0], [-0.01, 0, 0], [0, 0, 0.15], [0, 0.02, 0.15], [0, -0.02, 0.15], [0.05, 0, 0.15], [-0.05, 0, 0.15]];
    const buf = Buffer.alloc(32 * pos.length);
    pos.forEach((p, i) => p.forEach((v, k) => buf.writeFloatLE(v, i * 32 + k * 4)));
    const file = join(refsDir(), "3d-visore-centro.splat");
    writeFileSync(file, buf);
    try {
      const c = splatHeadCenter(file)!;
      expect(c[2]).toBeCloseTo(0.15, 6);
      expect(c[0]).toBeCloseTo(0, 6);
      expect(splatHeadCenter(join(refsDir(), "non-esiste.splat"))).toBeNull();
    } finally {
      rmSync(file, { force: true });
    }
  });

  test("il giro si allinea sui due occhi: stessa distanza fra gli occhi e stesso centro della foto", () => {
    const src: FacePoints = { w: 768, h: 768, eye_l: [300, 330], eye_r: [460, 330], chin: [380, 600] };
    // foto: occhi distanti 230 px invece di 160, centro altrove, mento che il modello non rispetta (non deve contare)
    const dst: FacePoints = { w: 1080, h: 1920, eye_l: [425, 900], eye_r: [655, 900], chin: [540, 1500] };
    const t = eyeSimilarity(src, dst);
    const map = ([x, y]: [number, number]): [number, number] => [t.a * x - t.b * y + t.tx, t.b * x + t.a * y + t.ty];
    const [lx, ly] = map(src.eye_l), [rx, ry] = map(src.eye_r);
    expect(lx).toBeCloseTo(425, 6); expect(ly).toBeCloseTo(900, 6);
    expect(rx).toBeCloseTo(655, 6); expect(ry).toBeCloseTo(900, 6);
    expect(Math.hypot(rx - lx, ry - ly) / 230).toBeCloseTo(1, 9);
    expect(t.b).toBeCloseTo(0, 9);
  });

  test("la mascella conta: occhi + contorno basso, con gli occhi entro il 3%", () => {
    // modello: occhi a 160 px; la foto ha il contorno del viso 6% piu' largo rispetto agli occhi (camera piu' lontana)
    const jaw = (cx: number, cy: number, k: number): Pt[] => Array.from({ length: 21 }, (_, i) => {
      const t = Math.PI * (i / 20);
      return [cx + k * 170 * Math.cos(t), cy + k * 60 + k * 200 * Math.sin(t)] as Pt;
    });
    const src: FacePoints = { w: 768, h: 768, eye_l: [300, 330], eye_r: [460, 330], chin: [380, 590], jaw: jaw(380, 330, 1) };
    const dst: FacePoints = { w: 1254, h: 1254, eye_l: [500, 600], eye_r: [692, 600], chin: [596, 912], jaw: jaw(596, 600, 1.2 * 1.06) };
    const map = (t: { a: number; b: number; tx: number; ty: number }, [x, y]: Pt): Pt => [t.a * x - t.b * y + t.tx, t.b * x + t.a * y + t.ty];
    const jawErr = (t: { a: number; b: number; tx: number; ty: number }) => Math.max(...src.jaw!.map((p, i) => Math.hypot(map(t, p)[0] - dst.jaw![i]![0], map(t, p)[1] - dst.jaw![i]![1])));
    const eyeErr = (t: { a: number; b: number; tx: number; ty: number }) => {
      const [l, r] = [map(t, src.eye_l), map(t, src.eye_r)];
      return Math.abs(Math.hypot(r[0] - l[0], r[1] - l[1]) / 192 - 1);
    };
    const eyes = eyeSimilarity(src, dst), face = faceSimilarity(src, dst);
    expect(jawErr(eyes)).toBeGreaterThan(15);
    expect(jawErr(face)).toBeLessThan(jawErr(eyes) / 2);
    expect(eyeErr(face)).toBeLessThanOrEqual(0.03);
    // contorno che chiederebbe +15%: gli occhi restano comunque entro il 3%
    const far = { ...dst, jaw: jaw(596, 600, 1.2 * 1.15) };
    expect(eyeErr(faceSimilarity(src, far))).toBeLessThanOrEqual(0.03);
    // senza contorno (vecchia cache, rilevatore senza jaw) resta la similitudine sugli occhi
    expect(faceSimilarity({ ...src, jaw: undefined }, dst)).toEqual(eyes);
  });

  test("la posa nominale si legge dal nome del fotogramma", () => {
    expect(nominalPose("09-girato-sx-45-su-12.jpg")).toEqual({ yaw: 45, pitch: 12 });
    expect(nominalPose("17-girato-dx-45-giu-12.jpg")).toEqual({ yaw: -45, pitch: -12 });
    expect(nominalPose("01-frontale.jpg")).toEqual({ yaw: 0, pitch: 0 });
  });

  test("elenca modelli e scansioni, e serve i fotogrammi", async () => {
    setup();
    const m = listModels().find((x) => x.name === "visore-prova");
    expect(m).toMatchObject({ splatUrl: "/refs/3d-visore-prova.splat", center: [0.1, 0.2, 0.3], poseable: true });
    const s = listScans().find((x) => x.name === SCAN)!;
    expect(s.frames.map((f) => f.file)).toEqual(["01-frontale.jpg", "09-girato-sx-45-su-12.jpg"]);
    const r = await app.request(s.frames[0]!.url);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("jpg finto");
    expect((await app.request(`/api/model3d/frame/${SCAN}/..%2F..%2Fx`)).status).toBe(404);
    const v = await (await app.request("/api/model3d/viewer")).json();
    expect(v.models.some((x: { name: string }) => x.name === "visore-prova")).toBe(true);
  });

  test("la griglia e' il modello predefinito, serve solo i suoi asset e allinea la posa misurata", async () => {
    setupGrid();
    const models = listModels();
    // il giro di PanoHead e' il predefinito; gli splat restano nel menu
    expect(models[0]).toMatchObject({ name: "visore-grid", kind: "image-grid" });
    expect(models.some((m) => m.name === "visore-prova" && m.kind === "splat")).toBe(true);
    const grid = models.find((m) => m.name === "visore-grid");
    expect(grid).toMatchObject({ kind: "image-grid", yaw: { min: -3, max: 3, step: 3 }, coverage: { yaw: [-3, 3], pitch: [-10, 25] } });
    expect(findModel("visore-grid")).toBeNull();
    expect(await (await app.request("/api/model3d/image/visore-grid/grid.json")).text()).toContain("image-grid");
    expect((await app.request("/api/model3d/image/visore-grid/%2e%2e%2fgrid.json")).status).toBe(404);
    const face = (dx: number): FacePoints => ({ w: 12, h: 12, eye_l: [3 + dx, 4], eye_r: [8 + dx, 4], chin: [5 + dx, 9] });
    let bgSeen: string | undefined;
    const aligned = imageGridForFrame("visore-grid", SCAN, "01-frontale.jpg", (paths, bg) => ((bgSeen = bg), { [paths[0]!]: face(0), [paths[1]!]: face(2) }));
    // la vista si compone sul fondo del visore, non sul bianco: sul bianco a 45 gradi la scala usciva del 9% piu' grande
    expect(bgSeen).toBe("23,23,23");
    expect(aligned).toMatchObject({ gridView: { yaw: 3, pitch: 0 }, viewPose: { yaw: -4.8, pitch: 1.5 }, photoPose: { yaw: -4.9, pitch: 1.6 }, transform: { a: 1, b: 0, tx: 2, ty: 0 } });
  });

  test("sopra una versione la griglia prende la vista della posa della foto, portata sulle pose misurate", () => {
    setupGrid();
    const root = join(refsDir(), "3d-visore-grid");
    const manifest = JSON.parse(readFileSync(join(root, "grid.json"), "utf8"));
    writeFileSync(join(root, "grid.json"), JSON.stringify({ ...manifest, pose_landmarks: "visore-prova" }));
    writeFileSync(join(refsDir(), SCAN, "frames", "13-girato-sx-15.jpg"), "jpg finto");
    // camere sintetiche: face_pose vede (yaw, pitch) grezzi, la griglia li ha misurati con yaw' = -yaw - 5, pitch' = -0,8·pitch + 9,6
    const raw: Record<string, [number, number]> = { "01-frontale.jpg": [0, 10], "09-girato-sx-45-su-12.jpg": [-45, 20], "13-girato-sx-15.jpg": [-10, 5], versione: [-5, 10] };
    const grid = (r: [number, number]): Pt => [-r[0] - 5, -0.8 * r[1] + 9.6];
    writeFileSync(join(root, "poses.json"), JSON.stringify({ frames: Object.fromEntries(["01-frontale.jpg", "09-girato-sx-45-su-12.jpg", "13-girato-sx-15.jpg"].map((f) => [f, grid(raw[f]!)])) }));
    const center = [0.1, 0.2, 0.3];
    const cam = ([y, p]: [number, number]): Optics => {
      const r = 0.4, Y = (y * Math.PI) / 180, P = (p * Math.PI) / 180;
      const d = [Math.sin(Y) * Math.cos(P) * r, -Math.sin(P) * r, -Math.cos(Y) * Math.cos(P) * r];
      return { ok: true, reason: null, f35: 24, f_px: 1200, R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: d.map((v, i) => -(v + center[i]!)), rms_px: 2, w: 12, h: 12 };
    };
    expect(opticsAngles(cam([-30, 12]), center).yaw).toBeCloseTo(-30, 6);
    expect(opticsAngles(cam([-30, 12]), center).pitch).toBeCloseTo(12, 6);
    expect(fitLine([[0, 1], [1, 3], [2, 5]])).toMatchObject({ k: 2, c: 1, maxRes: 0 });
    const pose = (img: string) => cam(raw[Object.keys(raw).find((k) => img.endsWith(k)) ?? "versione"]!);
    const fit = gridPoseFit("visore-grid", pose)!;
    expect(fit.yaw.k).toBeCloseTo(-1, 6);
    expect(fit.yaw.c).toBeCloseTo(-5, 6);
    expect(fit.pitch.k).toBeCloseTo(-0.8, 6);
    // una versione: posa (0; 1,6) nella griglia -> la vista y0, posata coi due occhi
    const src = join(refsDir(), "versione-griglia.png");
    writeFileSync(src, "png finto");
    const { version } = importVersion(currentProjectId(), PHOTO, src);
    const face = (dx: number): FacePoints => ({ w: 12, h: 12, eye_l: [3 + dx, 4], eye_r: [8 + dx, 4], chin: [5 + dx, 9] });
    const jaw: Pt[] = [[10, 6], [6, 10], [2, 6]];
    // la vista y3 ha gli occhi piu' vicini (girata): ruotando non deve cambiare la scala della testa
    const detect = (paths: string[]) => ({ [paths[0]!]: paths[0]!.includes("y3_p0") ? { ...face(0), eye_r: [6, 4] as Pt, jaw } : { ...face(0), jaw }, [paths[1]!]: face(1) });
    const on = model3dFor(PHOTO, version, { align: true, detect, pose });
    expect(on).toMatchObject({ kind: "image-grid", grid: { gridView: { yaw: 0, pitch: 0 }, limits: { yaw: [-3, 3] } }, transform: { a: 1, b: 0, tx: 1, ty: 0 } });
    if (!on.available || !on.grid) throw new Error("griglia assente");
    expect(on.grid.photoPose.yaw).toBeCloseTo(0, 6);
    expect(on.grid.photoPose.pitch).toBeCloseTo(1.6, 6);
    // la linea della mascella della vista arriva al client: sotto, l'overlay si spegne
    expect(on.grid.jaw).toEqual(jaw);
    expect(on.grid.atPhoto).toBe(true);
    // ruotando oltre il limite il giro si ferma a -3 e prende la vista misurata piu' vicina
    const turned = model3dFor(PHOTO, version, { align: true, detect, pose, offset: { yaw: -30, pitch: 0 } });
    // su un'altra vista: atPhoto falso, il client la mostra intera come nel visore
    expect(turned).toMatchObject({ grid: { target: { yaw: -3 }, gridView: { yaw: 3, pitch: 0 }, viewPose: { yaw: -4.8, pitch: 1.5 }, atPhoto: false }, transform: { a: 1, b: 0, tx: 1, ty: 0 } });
    rmSync(join(dirs().DATA_DIR, "model3d", "_frames", "visore-prova"), { recursive: true, force: true });
    rmSync(join(refsDir(), "3d-visore-grid"), { recursive: true, force: true });
  });

  test("la posa di una foto si calcola una volta e poi viene dalla cache", () => {
    setup();
    const optics: Optics = { ok: true, reason: null, f35: 24, f_px: 1200, R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0.4], rms_px: 3, w: 1080, h: 1920 };
    let calls = 0;
    const pose = () => (calls++, optics);
    expect(frameOptics("visore-prova", SCAN, "01-frontale.jpg", pose)).toEqual({ optics });
    expect(frameOptics("visore-prova", SCAN, "01-frontale.jpg", pose)).toEqual({ optics });
    expect(calls).toBe(1);
    expect(frameOptics("../x", SCAN, "01-frontale.jpg", pose).error).toBe("modello non valido");
    expect(frameOptics("visore-prova", SCAN, "manca.jpg", pose).error).toBe("fotogramma non trovato");
  });
});
