// Scansione del volto dal telefono, come la registrazione di Face ID.
//
// Una pagina web NON legge la profondita' TrueDepth: Safari espone la
// fotocamera frontale (getUserMedia, solo in HTTPS) ma non il sensore a punti.
// La «scansione» e' quindi una cattura guidata da piu' angoli: MediaPipe Face
// Landmarker gira nel browser, stima la posa a ogni fotogramma e scatta da solo
// quando la testa e' sull'angolo giusto e il fotogramma e' buono. I 478 punti
// 3D di ogni scatto vanno al server, che ne ricava le proporzioni.
import { useCallback, useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { FaceLandmarker, FilesetResolver, ImageSegmenter } from "@mediapipe/tasks-vision";
import {
  FRONTAL_FRAMES,
  TARGETS,
  faceBox,
  frameProblem,
  laplacianVariance,
  matchTarget,
  nextHint,
  poseFromLandmarks,
  ringTick,
  screenDirection,
  targetTick,
  type FaceBox,
  type Landmark,
  type Pose,
} from "../lib/faceScan";
import { MEASURES, PAIRS } from "../../../server/faceMeasures";
import OrbitScan from "./OrbitScan";

// Stessa versione del pacchetto npm: JS e WASM di versioni diverse non si
// parlano (lo controlla tests/faceScan.test.ts).
export const MEDIAPIPE_VERSION = "1.3.0";
const WASM_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm`;
const FACE_MODEL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const SEGMENT_MODEL =
  "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite";

const TICKS = 72;
/** Il pitch grezzo di un viso che guarda dritto in camera non e' zero: la
 *  fronte (landmark 10) sta piu' indietro del mento (152), quindi la normale
 *  calcolata pende in giu'. Misurato su una frontale vera di Attilio: -28,6°
 *  con il telefono appena sotto il viso. Lo zero vero lo fa la centratura;
 *  questo serve solo a non scambiare il pendio per un telefono tenuto male. */
const PITCH_BIAS = -15;
/** Il video della rotazione si ferma qui: basta per un giro lento. */
const MAX_VIDEO_MS = 60_000;

type Phase = "check" | "intro" | "loading" | "center" | "rotate" | "review" | "uploading" | "done" | "error";

type Shot = {
  field: string;
  target: string;
  label: string;
  pose: Pose;
  /** Posa senza la centratura: dice quanto il «frontale» era davvero frontale. */
  raw: Pose;
  sharpness: number;
  brightness: number;
  width: number;
  height: number;
  frontal: boolean;
  landmarks: Landmark[];
  blob: Blob;
  url: string;
};

type UploadResult = {
  folder: string;
  frames: number;
  video: string | null;
  references: string[];
  proportions: {
    ok: boolean;
    error?: string;
    misure?: Record<string, { valore: number }>;
    simmetria?: { indice_asimmetria_pct: number };
  };
};

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : 0;
}

async function createLandmarker(fileset: Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>) {
  const make = (delegate: "GPU" | "CPU") =>
    FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: FACE_MODEL, delegate },
      runningMode: "VIDEO",
      numFaces: 1,
      outputFaceBlendshapes: false,
      outputFacialTransformationMatrixes: false,
    });
  // La GPU e' piu' veloce ma non c'e' ovunque (WebGL2 assente o bloccato):
  // la CPU e' il ripiego che funziona sempre, solo piu' lento.
  try {
    return await make("GPU");
  } catch {
    return await make("CPU");
  }
}

/** Luminanza media e nitidezza del viso, su un ritaglio piccolo: basta per
 *  giudicare e costa poco a ogni fotogramma. */
function faceStats(
  src: CanvasImageSource,
  vw: number,
  vh: number,
  box: FaceBox,
  ctx: CanvasRenderingContext2D,
): { brightness: number; sharpness: number } {
  const bx = Math.max(0, box.x0 * vw);
  const by = Math.max(0, box.y0 * vh);
  const bw = Math.max(8, (box.x1 - box.x0) * vw);
  const bh = Math.max(8, (box.y1 - box.y0) * vh);
  const cw = 128;
  const ch = Math.max(8, Math.round((cw * bh) / bw));
  ctx.canvas.width = cw;
  ctx.canvas.height = ch;
  ctx.drawImage(src, bx, by, bw, bh, 0, 0, cw, ch);
  const d = ctx.getImageData(0, 0, cw, ch).data;
  const gray = new Uint8ClampedArray(cw * ch);
  let sum = 0;
  for (let i = 0, j = 0; i < d.length; i += 4, j++) {
    const g = 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!;
    gray[j] = g;
    sum += g;
  }
  return { brightness: sum / gray.length, sharpness: laplacianVariance(gray, cw, ch) };
}

/** Larghezza del collo in pixel del fotogramma, dalla maschera del
 *  segmentatore (classe 2 = pelle del corpo). Si misurano le righe sotto il
 *  mento e si tiene la mediana: la barba e il colletto tagliano qualche riga,
 *  non tutte. `rows` dice su quante righe si e' misurato davvero. */
function neckWidth(
  mask: Uint8Array,
  mw: number,
  mh: number,
  shot: Shot,
): { width_px: number; rows: number } {
  const sx = mw / shot.width;
  const chin = shot.landmarks[152]!;
  const ir = shot.landmarks[468]!;
  const il = shot.landmarks[473]!;
  const ipd = Math.hypot((il.x - ir.x) * mw, (il.y - ir.y) * mh);
  const cx = Math.round(chin.x * mw);
  const cy = chin.y * mh;
  const widths: number[] = [];
  for (let y = Math.round(cy + 0.2 * ipd); y < Math.min(mh, cy + 1.2 * ipd); y++) {
    let x = -1;
    for (let dx = 0; dx < 0.3 * ipd && x < 0; dx++) {
      if (mask[y * mw + cx + dx] === 2) x = cx + dx;
      else if (mask[y * mw + cx - dx] === 2) x = cx - dx;
    }
    if (x < 0) continue;
    let l = x;
    let r = x;
    while (l > 0 && mask[y * mw + l - 1] === 2) l--;
    while (r < mw - 1 && mask[y * mw + r + 1] === 2) r++;
    const w = r - l + 1;
    if (w >= 0.5 * ipd) widths.push(w);
  }
  return { width_px: widths.length ? median(widths) / sx : 0, rows: widths.length };
}

/** Il frontale migliore con le misure disegnate sopra: serve a vedere SU QUALI
 *  punti sono state prese, non solo a leggerne il numero. */
async function drawOverlay(shot: Shot): Promise<Blob | null> {
  const img = await createImageBitmap(shot.blob);
  const scale = Math.min(1, 1600 / img.width);
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * scale);
  c.height = Math.round(img.height * scale);
  const ctx = c.getContext("2d")!;
  ctx.drawImage(img, 0, 0, c.width, c.height);
  const p = (i: number) => [shot.landmarks[i]!.x * c.width, shot.landmarks[i]!.y * c.height] as const;
  const mid = (() => {
    const a = p(468);
    const b = p(473);
    return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as const;
  })();
  ctx.lineWidth = Math.max(1.5, c.width / 700);
  ctx.font = `${Math.round(c.width / 70)}px sans-serif`;
  MEASURES.forEach((m, i) => {
    const a = m.a < 0 ? mid : p(m.a);
    const b = p(m.b);
    ctx.strokeStyle = `hsl(${(i * 47) % 360} 90% 60%)`;
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(m.axis === "y" ? a[0] : b[0], b[1]);
    ctx.stroke();
  });
  ctx.fillStyle = "#facc15";
  for (const pr of PAIRS) {
    for (const i of [pr.l, pr.r]) {
      const [x, y] = p(i);
      ctx.beginPath();
      ctx.arc(x, y, ctx.lineWidth * 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  return new Promise((res) => c.toBlob((b) => res(b), "image/jpeg", 0.9));
}

export default function FaceScanPage() {
  const { pid = "" } = useParams<{ pid: string }>();
  const [params] = useSearchParams();
  const token = params.get("t") ?? "";

  const [phase, setPhase] = useState<Phase>("check");
  const [message, setMessage] = useState("");
  const [hint, setHint] = useState("");
  const [lit, setLit] = useState<boolean[]>(() => Array(TICKS).fill(false));
  const [dot, setDot] = useState<{ x: number; y: number } | null>(null);
  const [live, setLivePose] = useState<Pose | null>(null);
  const [progress, setProgress] = useState({ done: 0, frontal: 0 });
  const [shots, setShots] = useState<Shot[]>([]);
  const [uploadPct, setUploadPct] = useState(0);
  const [result, setResult] = useState<UploadResult | null>(null);
  const [expires, setExpires] = useState<number | null>(null);
  // «Mi riprende un amico»: un'altra pagina con la fotocamera posteriore.
  // `?mode=orbit` ci apre direttamente; `?demo=<video>` la prova senza fotocamera.
  const [orbit, setOrbit] = useState(params.get("mode") === "orbit");

  const videoRef = useRef<HTMLVideoElement>(null);
  const run = useRef({
    stream: null as MediaStream | null,
    landmarker: null as FaceLandmarker | null,
    fileset: null as Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>> | null,
    raf: 0,
    phase: "check" as Phase,
    baseline: [] as Pose[],
    base: { yaw: 0, pitch: 0 },
    shots: [] as Shot[],
    done: new Set<string>(),
    lit: Array(TICKS).fill(false) as boolean[],
    lastPose: null as Pose | null,
    lastT: 0,
    speed: 0,
    lastVideoTime: -1,
    lastUi: 0,
    lastFrontalAt: 0,
    sharpRef: 0,
    busy: false,
    recorder: null as MediaRecorder | null,
    chunks: [] as Blob[],
    videoMime: null as string | null,
    stats: null as CanvasRenderingContext2D | null,
    wakeLock: null as { release: () => Promise<void> } | null,
    seq: 0,
  });

  const go = useCallback((p: Phase) => {
    run.current.phase = p;
    setPhase(p);
  }, []);

  // Il token si controlla prima di chiedere la fotocamera: un QR scaduto deve
  // dirlo subito, non dopo un giro di testa intero.
  useEffect(() => {
    if (!token) {
      setMessage("Apri questa pagina dal QR in Darkroom: manca il codice di accesso.");
      go("error");
      return;
    }
    fetch(`/api/scan/session/${encodeURIComponent(token)}?project=${encodeURIComponent(pid)}`)
      .then((r) => r.json())
      .then((s: { valid: boolean; problem: string | null; expires_at: number | null }) => {
        if (!s.valid) {
          setMessage(s.problem ?? "QR non valido");
          go("error");
        } else {
          setExpires(s.expires_at);
          go("intro");
        }
      })
      .catch(() => {
        setMessage("Darkroom non risponde: il Mac e' acceso e nella stessa tailnet?");
        go("error");
      });
  }, [token, pid, go]);

  const stopCamera = useCallback(() => {
    const r = run.current;
    cancelAnimationFrame(r.raf);
    r.stream?.getTracks().forEach((t) => t.stop());
    r.stream = null;
    r.wakeLock?.release().catch(() => {});
    r.wakeLock = null;
  }, []);

  useEffect(() => () => stopCamera(), [stopCamera]);

  const capture = useCallback(
    async (
      target: string,
      label: string,
      pose: Pose,
      raw: Pose,
      sharpness: number,
      brightness: number,
      frontal: boolean,
    ) => {
      const r = run.current;
      const video = videoRef.current;
      if (!video || !r.landmarker || r.busy) return false;
      r.busy = true;
      try {
        const c = document.createElement("canvas");
        c.width = video.videoWidth;
        c.height = video.videoHeight;
        c.getContext("2d")!.drawImage(video, 0, 0);
        // I landmark si rileggono sul fotogramma SALVATO: quelli del ciclo
        // appartengono al fotogramma precedente, e per le proporzioni anche un
        // pixel di scarto conta.
        const res = r.landmarker.detectForVideo(c, performance.now());
        const lm = res.faceLandmarks[0];
        if (!lm) return false;
        const blob = await new Promise<Blob | null>((ok) => c.toBlob(ok, "image/jpeg", 0.92));
        if (!blob) return false;
        const field = `frame_${String(r.seq++).padStart(2, "0")}`;
        const shot: Shot = {
          field,
          target,
          label,
          pose,
          raw,
          sharpness,
          brightness,
          width: c.width,
          height: c.height,
          frontal,
          landmarks: lm.map((p) => ({ x: p.x, y: p.y, z: p.z })),
          blob,
          url: URL.createObjectURL(blob),
        };
        r.shots.push(shot);
        return true;
      } finally {
        r.busy = false;
      }
    },
    [],
  );

  const finish = useCallback(async () => {
    const r = run.current;
    if (r.phase !== "rotate" && r.phase !== "center") return;
    go("review");
    if (r.recorder && r.recorder.state !== "inactive") {
      await new Promise<void>((ok) => {
        r.recorder!.onstop = () => ok();
        r.recorder!.stop();
      });
    }
    stopCamera();
    setShots([...r.shots]);
  }, [go, stopCamera]);

  const startRotation = useCallback(() => {
    const r = run.current;
    go("rotate");
    if (r.stream && typeof MediaRecorder !== "undefined") {
      const mime = ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9", "video/webm"].find((m) =>
        MediaRecorder.isTypeSupported(m),
      );
      try {
        const rec = new MediaRecorder(r.stream, {
          ...(mime ? { mimeType: mime } : {}),
          videoBitsPerSecond: 4_000_000,
        });
        r.chunks = [];
        r.videoMime = rec.mimeType || mime || null;
        rec.ondataavailable = (e) => {
          if (e.data.size) r.chunks.push(e.data);
        };
        rec.start(1000);
        r.recorder = rec;
        setTimeout(() => {
          if (rec.state === "recording") rec.stop();
        }, MAX_VIDEO_MS);
      } catch {
        // Senza video la scansione vale lo stesso: i fotogrammi sono la parte
        // che serve, il video e' un archivio in piu'.
        r.recorder = null;
      }
    }
  }, [go]);

  const loop = useCallback(() => {
    const r = run.current;
    const video = videoRef.current;
    r.raf = requestAnimationFrame(loop);
    if (!video || !r.landmarker || video.readyState < 2) return;
    if (r.phase !== "center" && r.phase !== "rotate") return;
    if (video.currentTime === r.lastVideoTime) return;
    r.lastVideoTime = video.currentTime;

    const now = performance.now();
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const res = r.landmarker.detectForVideo(video, now);
    const lm = res.faceLandmarks[0];
    const ui = now - r.lastUi > 80;
    if (!lm) {
      if (ui) {
        r.lastUi = now;
        setHint("Non vedo il viso: mettilo dentro il cerchio");
        setDot(null);
      }
      return;
    }
    const raw = poseFromLandmarks(lm, vw, vh);
    const box = faceBox(lm);
    if (!r.stats) r.stats = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const st = faceStats(video, vw, vh, box, r.stats!);
    if (r.lastPose) {
      const dt = Math.max(1, now - r.lastT) / 1000;
      const v = Math.hypot(raw.yaw - r.lastPose.yaw, raw.pitch - r.lastPose.pitch) / dt;
      r.speed = r.speed * 0.6 + v * 0.4;
    }
    r.lastPose = raw;
    r.lastT = now;
    const problem = frameProblem({ box, ...st, sharpnessRef: r.sharpRef, speed: r.speed });

    if (r.phase === "center") {
      // Prima lo zero: la posa «dritta» di questa persona con questo telefono.
      // Senza, un telefono tenuto un po' in basso fa sembrare ogni scatto
      // guardato in su, e i bersagli verticali diventano irraggiungibili.
      let text = problem ?? "Guarda dritto nel telefono, fermo";
      if (!problem && r.speed < 25) {
        if (Math.abs(raw.yaw) > 15 || Math.abs(raw.pitch - PITCH_BIAS) > 20) {
          text = "Tieni il telefono davanti al viso, all'altezza degli occhi";
        } else if (r.baseline.length < 15) {
          r.baseline.push(raw);
        } else {
          if (r.baseline.length === 15) {
            r.base = {
              yaw: median(r.baseline.map((p) => p.yaw)),
              pitch: median(r.baseline.map((p) => p.pitch)),
            };
            r.baseline.push(raw);
          }
          const pose = { yaw: raw.yaw - r.base.yaw, pitch: raw.pitch - r.base.pitch };
          const frontals = r.shots.filter((s) => s.frontal).length;
          // Il frontale deve esserlo anche senza la centratura, almeno di lato:
          // su una frontale vera girata di 4° la simmetria degli zigomi usciva
          // al 30%. Il pitch grezzo invece ha la sua pendenza (PITCH_BIAS).
          const straight = Math.abs(raw.yaw) < 5;
          if (!straight) text = raw.yaw > 0 ? "Gira appena la testa a destra" : "Gira appena la testa a sinistra";
          if (straight && Math.abs(pose.yaw) < 4 && Math.abs(pose.pitch) < 4 && now - r.lastFrontalAt > 250 && !r.busy) {
            r.lastFrontalAt = now;
            void capture("frontale", "frontale", pose, raw, st.sharpness, st.brightness, true).then((ok) => {
              if (!ok) return;
              const fr = r.shots.filter((s) => s.frontal);
              setProgress({ done: 0, frontal: fr.length });
              if (fr.length >= FRONTAL_FRAMES) {
                r.sharpRef = median(fr.map((s) => s.sharpness));
                startRotation();
              }
            });
          }
          if (straight) text = `Fermo così… ${frontals}/${FRONTAL_FRAMES}`;
        }
      }
      if (ui) {
        r.lastUi = now;
        setHint(text);
        setLivePose(raw);
      }
      return;
    }

    // Giro.
    const pose = { yaw: raw.yaw - r.base.yaw, pitch: raw.pitch - r.base.pitch };
    const dir = screenDirection(pose);
    if (!problem && dir.amount >= 0.35) {
      const k = ringTick(dir.angle, TICKS);
      for (const d of [-1, 0, 1]) r.lit[(k + d + TICKS) % TICKS] = true;
    }
    if (!problem && r.speed < 45) {
      const t = matchTarget(pose, r.done);
      if (t && !r.busy) {
        r.done.add(t.id);
        void capture(t.id, t.label, pose, raw, st.sharpness, st.brightness, false).then((ok) => {
          if (!ok) {
            r.done.delete(t.id);
            return;
          }
          const k = targetTick(t, TICKS);
          for (const d of [-2, -1, 0, 1, 2]) r.lit[(k + d + TICKS) % TICKS] = true;
          setProgress((p) => ({ ...p, done: r.done.size }));
          if (r.done.size >= TARGETS.length) void finish();
        });
      }
    }
    if (ui) {
      r.lastUi = now;
      setHint(problem ?? nextHint(pose, r.done));
      setLit([...r.lit]);
      const a = Math.min(1, dir.amount);
      setDot({ x: Math.cos(dir.angle) * a, y: Math.sin(dir.angle) * a });
      setLivePose(pose);
    }
  }, [capture, finish, startRotation]);

  const start = useCallback(async () => {
    const r = run.current;
    go("loading");
    setMessage("Apro la fotocamera…");
    try {
      r.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      });
    } catch (e) {
      setMessage(
        `La fotocamera non si apre (${(e as Error).name}). Su iPhone: Impostazioni › Safari › Fotocamera › Consenti, poi ricarica.`,
      );
      go("error");
      return;
    }
    const video = videoRef.current!;
    video.srcObject = r.stream;
    await video.play().catch(() => {});
    try {
      r.wakeLock = await (navigator as unknown as { wakeLock?: { request: (t: string) => Promise<{ release: () => Promise<void> }> } }).wakeLock?.request("screen") ?? null;
    } catch {
      // lo schermo che si spegne e' un fastidio, non un blocco
    }
    setMessage("Carico il riconoscimento del viso…");
    try {
      if (!r.fileset) r.fileset = await FilesetResolver.forVisionTasks(WASM_BASE);
      if (!r.landmarker) r.landmarker = await createLandmarker(r.fileset);
    } catch (e) {
      setMessage(`Il riconoscimento del viso non si carica: ${(e as Error).message}`);
      go("error");
      return;
    }
    setMessage("");
    r.baseline = [];
    r.shots = [];
    r.done = new Set();
    r.lit = Array(TICKS).fill(false);
    r.seq = 0;
    r.sharpRef = 0;
    setLit([...r.lit]);
    setProgress({ done: 0, frontal: 0 });
    go("center");
    cancelAnimationFrame(r.raf);
    r.raf = requestAnimationFrame(loop);
  }, [go, loop]);

  const upload = useCallback(async () => {
    const r = run.current;
    go("uploading");
    setUploadPct(0);
    setMessage("Misuro il collo…");
    const frontals = r.shots.filter((s) => s.frontal).sort((a, b) => b.sharpness - a.sharpness);
    const neck: { field: string; width_px: number; rows: number }[] = [];
    try {
      const seg = await Promise.race([
        ImageSegmenter.createFromOptions(r.fileset ?? (await FilesetResolver.forVisionTasks(WASM_BASE)), {
          baseOptions: { modelAssetPath: SEGMENT_MODEL },
          runningMode: "IMAGE",
          outputCategoryMask: true,
          outputConfidenceMasks: false,
        }),
        new Promise<never>((_, no) => setTimeout(() => no(new Error("timeout")), 25_000)),
      ]);
      for (const s of frontals.slice(0, 3)) {
        const img = await createImageBitmap(s.blob);
        const out = seg.segment(img);
        const m = out.categoryMask;
        if (m) neck.push({ field: s.field, ...neckWidth(m.getAsUint8Array(), m.width, m.height, s) });
        out.close();
      }
      seg.close();
    } catch {
      // Il collo e' «se visibile»: senza il segmentatore le altre misure restano.
    }
    setMessage("Disegno le misure…");
    const overlay = frontals[0] ? await drawOverlay(frontals[0]).catch(() => null) : null;

    const form = new FormData();
    form.append(
      "meta",
      JSON.stringify({
        version: 1,
        started_at: Date.now(),
        user_agent: navigator.userAgent,
        video_mime: r.videoMime,
        neck,
        frames: r.shots.map((s) => ({
          field: s.field,
          target: s.target,
          label: s.label,
          yaw: Math.round(s.pose.yaw * 10) / 10,
          pitch: Math.round(s.pose.pitch * 10) / 10,
          yaw_raw: Math.round(s.raw.yaw * 10) / 10,
          pitch_raw: Math.round(s.raw.pitch * 10) / 10,
          sharpness: Math.round(s.sharpness),
          brightness: Math.round(s.brightness),
          width: s.width,
          height: s.height,
          frontal: s.frontal,
          landmarks: s.landmarks.map((p) => [+p.x.toFixed(5), +p.y.toFixed(5), +p.z.toFixed(5)]),
        })),
      }),
    );
    for (const s of r.shots) form.append(s.field, s.blob, `${s.field}.jpg`);
    if (r.chunks.length) form.append("video", new Blob(r.chunks, { type: r.videoMime ?? "video/mp4" }), "rotazione");
    if (overlay) form.append("overlay", overlay, "misure.jpg");

    setMessage("Carico su Darkroom…");
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/scan/upload/${encodeURIComponent(token)}?project=${encodeURIComponent(pid)}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) setUploadPct(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      try {
        const body = JSON.parse(xhr.responseText);
        if (xhr.status !== 200) throw new Error(body.error ?? `errore ${xhr.status}`);
        setResult(body as UploadResult);
        setMessage("");
        go("done");
      } catch (e) {
        setMessage(`Caricamento non riuscito: ${(e as Error).message}. Riprova: i fotogrammi sono ancora qui.`);
        go("review");
      }
    };
    xhr.onerror = () => {
      setMessage("Caricamento interrotto (rete). Riprova: i fotogrammi sono ancora qui.");
      go("review");
    };
    xhr.send(form);
  }, [go, pid, token]);

  // Appena finito il giro si carica da solo: l'utente ha il telefono in mano
  // davanti alla faccia, un pulsante in piu' e' un passo che si dimentica.
  const autoUploaded = useRef(false);
  useEffect(() => {
    if (phase === "review" && shots.length && !autoUploaded.current) {
      autoUploaded.current = true;
      void upload();
    }
  }, [phase, shots, upload]);

  const restart = () => {
    autoUploaded.current = false;
    run.current.shots.forEach((s) => URL.revokeObjectURL(s.url));
    setShots([]);
    setResult(null);
    void start();
  };

  const showCamera = phase === "center" || phase === "rotate" || phase === "loading";
  const total = TARGETS.length;

  if (orbit && phase === "intro") {
    return <OrbitScan token={token} pid={pid} expires={expires} demo={params.get("demo")} onBack={() => setOrbit(false)} />;
  }

  return (
    <div className="fixed inset-0 bg-black text-white flex flex-col select-none" data-phase={phase}>
      <div className="relative flex-1 overflow-hidden">
        <video
          ref={videoRef}
          playsInline
          muted
          autoPlay
          className={"absolute inset-0 w-full h-full object-cover " + (showCamera ? "" : "opacity-0")}
          style={{ transform: "scaleX(-1)" }}
        />
        {showCamera && (
          <svg className="absolute inset-0 w-full h-full" viewBox="-100 -100 200 200" preserveAspectRatio="xMidYMid slice">
            <defs>
              <mask id="hole">
                <rect x="-300" y="-300" width="600" height="600" fill="white" />
                <circle r="62" fill="black" />
              </mask>
            </defs>
            <rect x="-300" y="-300" width="600" height="600" fill="black" opacity="0.65" mask="url(#hole)" />
            {lit.map((on, i) => {
              const a = (i / TICKS) * Math.PI * 2;
              const r0 = 66;
              const r1 = on ? 76 : 72;
              return (
                <line
                  key={i}
                  x1={Math.cos(a) * r0}
                  y1={Math.sin(a) * r0}
                  x2={Math.cos(a) * r1}
                  y2={Math.sin(a) * r1}
                  stroke={on ? "#22c55e" : "#737373"}
                  strokeWidth={on ? 2.4 : 1.6}
                  strokeLinecap="round"
                />
              );
            })}
            {phase === "rotate" && dot && <circle cx={dot.x * 56} cy={dot.y * 56} r="3.5" fill="#facc15" />}
          </svg>
        )}
        {showCamera && (
          <div className="absolute top-0 inset-x-0 p-4 pt-[max(1rem,env(safe-area-inset-top))] text-center">
            <p
              className="text-lg font-semibold drop-shadow"
              data-testid="scan-hint"
              data-yaw={live ? live.yaw.toFixed(1) : undefined}
              data-pitch={live ? live.pitch.toFixed(1) : undefined}
            >
              {phase === "loading" ? message : hint}
            </p>
            {phase === "rotate" && (
              <p className="text-sm text-neutral-300 mt-1">
                Angoli presi {progress.done}/{total} · gira piano la testa in cerchio
              </p>
            )}
          </div>
        )}
        {phase === "rotate" && (
          <div className="absolute bottom-0 inset-x-0 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] flex justify-center">
            {/* Sempre attivo: le proporzioni vengono dai frontali, gia' presi.
                Gli angoli mancanti si dicono, non si impongono — un profilo a
                60° che non viene non deve buttare via tutto il resto. */}
            <button
              onClick={() => void finish()}
              className="px-5 py-3 rounded-full bg-white/15 text-sm"
              data-testid="scan-finish"
            >
              {progress.done >= total ? "Fatto" : `Ho finito (mancano ${total - progress.done} angoli)`}
            </button>
          </div>
        )}

        {phase === "check" && <p className="p-6 text-neutral-400">Controllo il QR…</p>}

        {phase === "intro" && (
          <div className="absolute inset-0 overflow-auto p-6 pt-[max(1.5rem,env(safe-area-inset-top))] space-y-5">
            <h1 className="text-2xl font-semibold">Scansione del volto</h1>
            <p className="text-neutral-300 text-sm">
              Come la registrazione di Face ID: tieni il telefono davanti al viso e gira piano la testa in cerchio
              finché l'anello è tutto verde. Gli scatti partono da soli.
            </p>
            <ul className="space-y-2 text-sm">
              <li>· Togli gli occhiali</li>
              <li>· Luce davanti a te, non alle spalle</li>
              <li>· Capelli via da fronte e orecchie, espressione neutra, bocca chiusa</li>
              <li>· Telefono all'altezza degli occhi, a un braccio di distanza</li>
            </ul>
            <button
              onClick={() => void start()}
              className="w-full py-4 rounded-2xl bg-white text-black font-semibold text-lg"
              data-testid="scan-start"
            >
              Inizia
            </button>
            <button
              onClick={() => setOrbit(true)}
              className="w-full py-4 px-4 rounded-2xl bg-white/10 text-left"
              data-testid="scan-orbit"
            >
              <span className="block font-semibold text-lg">Mi riprende un amico</span>
              <span className="block text-sm text-neutral-400">
                Fotocamera posteriore: tu stai fermo, lui ti gira intorno. Meglio per il 3D.
              </span>
            </button>
            {expires && (
              <p className="text-xs text-neutral-500">
                Il QR vale fino a {new Date(expires).toLocaleString("it-IT", { dateStyle: "short", timeStyle: "short" })}.
              </p>
            )}
          </div>
        )}

        {(phase === "review" || phase === "uploading" || phase === "done") && (
          <div className="absolute inset-0 overflow-auto p-5 pt-[max(1.25rem,env(safe-area-inset-top))] space-y-4">
            <h1 className="text-xl font-semibold">
              {phase === "done" ? "Scansione archiviata" : `${shots.length} scatti`}
            </h1>
            {phase === "uploading" && (
              <div className="space-y-2" data-testid="scan-uploading">
                <p className="text-sm text-neutral-300">{message}</p>
                <div className="h-2 bg-white/10 rounded">
                  <div className="h-2 bg-green-500 rounded" style={{ width: `${uploadPct}%` }} />
                </div>
              </div>
            )}
            {phase === "review" && message && <p className="text-sm text-amber-400">{message}</p>}
            {phase === "review" && (
              <button onClick={() => void upload()} className="w-full py-3 rounded-2xl bg-white text-black font-semibold">
                Carica su Darkroom
              </button>
            )}
            {phase === "done" && result && (
              <div className="space-y-2 text-sm" data-testid="scan-done">
                <p className="text-neutral-300">
                  {result.frames} fotogrammi{result.video ? " e il video" : ""} in <code>refs/{result.folder}</code>,{" "}
                  {result.references.length} reference aggiunte al progetto.
                </p>
                {result.proportions.ok && result.proportions.misure ? (
                  <ul className="text-neutral-400 space-y-0.5">
                    <li>Zigomi: {result.proportions.misure.larghezza_zigomi?.valore} × distanza fra le pupille</li>
                    <li>Mandibola: {result.proportions.misure.larghezza_mandibola?.valore}</li>
                    <li>Pupille → mento: {result.proportions.misure.occhi_mento?.valore}</li>
                    <li>Asimmetria media: {result.proportions.simmetria?.indice_asimmetria_pct}%</li>
                  </ul>
                ) : (
                  <p className="text-amber-400">{result.proportions.error}</p>
                )}
              </div>
            )}
            <div className="grid grid-cols-4 gap-1.5">
              {shots.map((s) => (
                <img
                  key={s.field}
                  src={s.url}
                  alt={s.label}
                  className="w-full aspect-[3/4] object-cover rounded"
                  style={{ transform: "scaleX(-1)" }}
                />
              ))}
            </div>
            {phase !== "uploading" && (
              <button onClick={restart} className="w-full py-3 rounded-2xl bg-white/15 text-sm">
                Rifai la scansione
              </button>
            )}
          </div>
        )}

        {phase === "error" && (
          <div className="p-6 pt-[max(1.5rem,env(safe-area-inset-top))] space-y-4">
            <h1 className="text-xl font-semibold">Scansione del volto</h1>
            <p className="text-amber-400" data-testid="scan-error">{message}</p>
            {token && (
              <button onClick={() => location.reload()} className="px-4 py-2 rounded-xl bg-white/15 text-sm">
                Riprova
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
