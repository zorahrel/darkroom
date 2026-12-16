// «Mi riprende un amico»: lui sta fermo, l'amico gli gira intorno con la
// fotocamera posteriore e la pagina lo guida dal vivo finche' la cupola di
// copertura e' piena, scattando da sola. E' la cattura migliore per la
// ricostruzione 3D: soggetto fermo, sfondo coerente, ottica posteriore che
// deforma meno della frontale a un braccio di distanza.
//
// Come le app di cattura 3D (Object Capture di Apple, che usano anche Polycam e
// KIRI): tre giri a tre altezze, un quadrante che si riempie a spicchi, scatto
// automatico solo quando il telefono e' fermo e il fotogramma e' nitido.
import { useCallback, useEffect, useRef, useState } from "react";
import { FaceLandmarker, FilesetResolver } from "@mediapipe/tasks-vision";
import { faceBox, laplacianVariance, type Landmark } from "../lib/faceScan";
import {
  BANDS,
  BAND_RADIUS,
  CELLS,
  YAW_STEP,
  frameName,
  guide,
  mapPoint,
  orbitPoseFromMatrix,
  pitchRadius,
  type Cell,
  type Guide,
  type OrbitPose,
} from "../lib/orbitScan";
import { uploadOrbit, type OrbitFile } from "../lib/orbitUpload";
import { MEDIAPIPE_VERSION } from "./FaceScan";

// Calcolato all'uso: FaceScan importa questa pagina e questa la sua versione,
// e un valore letto al caricamento del modulo cadrebbe nel ciclo d'import.
const wasmBase = () => `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm`;
const FACE_MODEL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

/** Fotogrammi fermi e frontali per prendere lo zero all'inizio. */
const CALIB_FRAMES = 12;
/** Il video si ferma qui: un giro completo lento sta in due o tre minuti. */
const MAX_VIDEO_MS = 5 * 60_000;
/** Larghezza a cui gira il riconoscimento: il 4K intero a ogni fotogramma
 *  scalda il telefono senza dare punti migliori (MediaPipe lavora a 192 px). */
const DETECT_WIDTH = 640;

type Phase = "intro" | "loading" | "calibrate" | "capture" | "uploading" | "done" | "error";

type Shot = {
  index: number;
  cell: Cell;
  name: string;
  pose: OrbitPose;
  raw: OrbitPose;
  sharpness: number;
  brightness: number;
  width: number;
  height: number;
  landmarks: Landmark[];
  blob: Blob;
  url: string;
};

type View = { guide: Guide | null; pose: OrbitPose | null; box: { x0: number; y0: number; x1: number; y1: number } | null };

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
      outputFacialTransformationMatrixes: true,
    });
  try {
    return await make("GPU");
  } catch {
    return await make("CPU");
  }
}

/** Luminanza e nitidezza del viso sul fotogramma a piena risoluzione: un
 *  ritaglio di 256 px tiene ancora il mosso che a 128 sparirebbe. */
function faceStats(
  src: CanvasImageSource,
  vw: number,
  vh: number,
  box: View["box"] & object,
  ctx: CanvasRenderingContext2D,
): { brightness: number; sharpness: number } {
  const bx = Math.max(0, box.x0 * vw);
  const by = Math.max(0, box.y0 * vh);
  const bw = Math.max(8, (box.x1 - box.x0) * vw);
  const bh = Math.max(8, (box.y1 - box.y0) * vh);
  const cw = 256;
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

/** La fotocamera posteriore alla risoluzione piu' alta che Safari concede.
 *  Con `ideal` il browser scende da solo al massimo che ha; i gradini servono
 *  per i browser che rifiutano invece di scendere. */
async function openRearCamera(): Promise<MediaStream> {
  const steps = [
    { width: { ideal: 3840 }, height: { ideal: 2160 } },
    { width: { ideal: 2560 }, height: { ideal: 1440 } },
    { width: { ideal: 1920 }, height: { ideal: 1080 } },
    {},
  ];
  let last: unknown = null;
  for (const s of steps) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, ...s },
        audio: false,
      });
    } catch (e) {
      last = e;
      if ((e as Error).name === "NotAllowedError") break;
    }
  }
  throw last;
}

/** Le tre fasce dette all'amico: sulla mappa sono i tre anelli, dentro = piu' in alto. */
const BAND_WORDS: Record<string, string> = { occhi: "altezza occhi", sopra: "un po' più in alto", sotto: "un po' più in basso" };

const ARROW: Record<string, string> = { left: "←", right: "→", up: "↑", down: "↓" };

function arcPath(r: number, a0: number, a1: number, w: number): string {
  // yaw in gradi → punto sulla mappa (vedi mapPoint); spicchio di anello
  const p = (yaw: number, rr: number) => mapPoint(yaw, rr);
  const o0 = p(a0, r + w / 2), o1 = p(a1, r + w / 2), i1 = p(a1, r - w / 2), i0 = p(a0, r - w / 2);
  const ro = r + w / 2, ri = r - w / 2;
  // da a0 ad a1 il verso sulla mappa e' antiorario in coordinate SVG
  return `M${o0.x},${o0.y} A${ro},${ro} 0 0 0 ${o1.x},${o1.y} L${i1.x},${i1.y} A${ri},${ri} 0 0 1 ${i0.x},${i0.y}Z`;
}

/** La cupola vista dall'alto: lui al centro, l'amico davanti (in basso), tre
 *  anelli = tre altezze (dentro = sopra gli occhi). */
function DomeMap({
  filled,
  pose,
  target,
  compact = false,
}: {
  filled: ReadonlySet<string>;
  pose: OrbitPose | null;
  target: Cell | null;
  compact?: boolean;
}) {
  const here = pose ? mapPoint(Math.max(-100, Math.min(100, pose.yaw)), pitchRadius(pose.pitch)) : null;
  const tgt = target ? mapPoint(target.yaw, BAND_RADIUS[target.band]) : null;
  return (
    <svg viewBox="-100 -18 200 118" className={compact ? "w-44" : "w-full max-w-[230px]"} aria-label="Copertura">
      {CELLS.map((c) => {
        const on = filled.has(c.id);
        const isT = target?.id === c.id;
        return (
          <path
            key={c.id}
            d={arcPath(BAND_RADIUS[c.band], c.yaw - YAW_STEP / 2 + 1, c.yaw + YAW_STEP / 2 - 1, 16)}
            fill={on ? "#22c55e" : isT ? "rgba(250,204,21,0.35)" : "rgba(255,255,255,0.14)"}
            stroke={isT ? "#facc15" : "none"}
            strokeWidth={isT ? 1.6 : 0}
            className={isT ? "orbit-pulse" : undefined}
          />
        );
      })}
      {/* lui: la testa vista dall'alto, il naso verso l'amico */}
      <circle cx="0" cy="0" r="10" fill="#e5e5e5" />
      <circle cx="0" cy="10.5" r="2.2" fill="#e5e5e5" />
      <ellipse cx="-10" cy="0" rx="1.8" ry="3" fill="#e5e5e5" />
      <ellipse cx="10" cy="0" rx="1.8" ry="3" fill="#e5e5e5" />
      {here && tgt && (
        <line
          x1={here.x}
          y1={here.y}
          x2={tgt.x}
          y2={tgt.y}
          stroke="#facc15"
          strokeWidth="1.6"
          strokeDasharray="3 2.5"
          markerEnd="url(#orbit-arrow)"
        />
      )}
      <defs>
        <marker id="orbit-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="3.2" markerHeight="3.2" orient="auto">
          <path d="M0,0 L10,5 L0,10Z" fill="#facc15" />
        </marker>
      </defs>
      {here && <circle cx={here.x} cy={here.y} r="5.5" fill="#facc15" stroke="black" strokeWidth="1.5" />}
    </svg>
  );
}

export default function OrbitScan({
  token,
  pid,
  expires,
  demo,
  onBack,
}: {
  token: string;
  pid: string;
  expires: number | null;
  /** Prova senza fotocamera: legge questo video al posto della fotocamera. */
  demo: string | null;
  onBack: () => void;
}) {
  const [phase, setPhase] = useState<Phase>("intro");
  const [message, setMessage] = useState("");
  const [view, setView] = useState<View>({ guide: null, pose: null, box: null });
  const [filled, setFilled] = useState<Set<string>>(() => new Set());
  const [shots, setShots] = useState<Shot[]>([]);
  const [sent, setSent] = useState({ sent: 0, total: 0 });
  const [result, setResult] = useState<{ folder: string; frames: number; video: string | null; source: string } | null>(
    null,
  );
  const [camera, setCamera] = useState("");
  const [calib, setCalib] = useState(0);

  const videoRef = useRef<HTMLVideoElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const run = useRef({
    stream: null as MediaStream | null,
    landmarker: null as FaceLandmarker | null,
    fileset: null as Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>> | null,
    raf: 0,
    phase: "intro" as Phase,
    calib: [] as OrbitPose[],
    calibSharp: [] as number[],
    base: { yaw: 0, pitch: 0, roll: 0 },
    sharpRef: 0,
    filled: new Set<string>(),
    shots: [] as Shot[],
    lastPose: null as OrbitPose | null,
    lastT: 0,
    speed: 0,
    gyro: null as number | null,
    lastVideoTime: -1,
    lastUi: 0,
    lastShotAt: 0,
    busy: false,
    seq: 0,
    recorder: null as MediaRecorder | null,
    chunks: [] as Blob[],
    videoMime: null as string | null,
    stats: null as CanvasRenderingContext2D | null,
    small: null as HTMLCanvasElement | null,
    audio: null as AudioContext | null,
    wakeLock: null as { release: () => Promise<void> } | null,
    finishing: false,
    lastUpload: null as { files: OrbitFile[]; meta: Record<string, unknown>; source: string } | null,
  });

  const go = useCallback((p: Phase) => {
    run.current.phase = p;
    setPhase(p);
  }, []);

  const onMotion = useCallback((e: DeviceMotionEvent) => {
    const r = e.rotationRate;
    if (!r) return;
    const v = Math.hypot(r.alpha ?? 0, r.beta ?? 0, r.gamma ?? 0);
    const g = run.current.gyro;
    run.current.gyro = g === null ? v : g * 0.7 + v * 0.3;
  }, []);

  const stopCamera = useCallback(() => {
    const r = run.current;
    cancelAnimationFrame(r.raf);
    r.stream?.getTracks().forEach((t) => t.stop());
    r.stream = null;
    r.wakeLock?.release().catch(() => {});
    r.wakeLock = null;
    window.removeEventListener("devicemotion", onMotion);
    const v = videoRef.current;
    if (v && demo) v.pause();
  }, [demo, onMotion]);

  useEffect(() => () => stopCamera(), [stopCamera]);

  /** Bip breve e vibrazione dove c'e' (Safari su iPhone non vibra dal web). */
  const ping = useCallback(() => {
    const a = run.current.audio;
    if (a) {
      try {
        const o = a.createOscillator();
        const g = a.createGain();
        o.frequency.value = 1320;
        g.gain.setValueAtTime(0.18, a.currentTime);
        g.gain.exponentialRampToValueAtTime(0.001, a.currentTime + 0.09);
        o.connect(g).connect(a.destination);
        o.start();
        o.stop(a.currentTime + 0.1);
      } catch {
        // senza suono resta lo spicchio verde
      }
    }
    navigator.vibrate?.(30);
  }, []);

  const capture = useCallback(async (cell: Cell, pose: OrbitPose, sharpness: number, brightness: number) => {
    const r = run.current;
    const video = videoRef.current;
    if (!video || !r.landmarker || r.busy) return false;
    r.busy = true;
    try {
      const c = document.createElement("canvas");
      c.width = video.videoWidth;
      c.height = video.videoHeight;
      c.getContext("2d")!.drawImage(video, 0, 0);
      // Landmark riletti sul fotogramma salvato, a piena risoluzione: quelli
      // del ciclo sono del fotogramma prima e del ritaglio piccolo.
      const res = r.landmarker.detectForVideo(c, performance.now());
      const lm = res.faceLandmarks[0];
      const m = res.facialTransformationMatrixes?.[0]?.data;
      if (!lm) return false;
      const raw = m ? orbitPoseFromMatrix(m) : { yaw: pose.yaw + r.base.yaw, pitch: pose.pitch + r.base.pitch, roll: pose.roll + r.base.roll };
      const blob = await new Promise<Blob | null>((ok) => c.toBlob(ok, "image/jpeg", 0.95));
      // a giro chiuso (video finito, «Ho finito») lo scatto in volo non entra:
      // la lista da caricare e' gia' fatta
      if (!blob || r.finishing) return false;
      const index = r.seq++;
      r.shots.push({
        index,
        cell,
        name: `${frameName(pose.yaw, pose.pitch)}.jpg`,
        pose,
        raw,
        sharpness,
        brightness,
        width: c.width,
        height: c.height,
        landmarks: lm.map((p) => ({ x: p.x, y: p.y, z: p.z })),
        blob,
        url: URL.createObjectURL(blob),
      });
      return true;
    } finally {
      r.busy = false;
    }
  }, []);

  const upload = useCallback(
    async (files: OrbitFile[], meta: Record<string, unknown>, source: string) => {
      run.current.lastUpload = { files, meta, source };
      go("uploading");
      setSent({ sent: 0, total: files.reduce((s, f) => s + f.blob.size, 0) });
      setMessage("");
      try {
        const res = await uploadOrbit(files, { ...meta, source }, {
          token,
          project: pid,
          onProgress: (s, t) => setSent({ sent: s, total: t }),
        });
        setResult({ folder: res.folder, frames: res.frames, video: res.video, source });
        run.current.lastUpload = null;
        go("done");
      } catch (e) {
        setMessage(`Caricamento non riuscito: ${(e as Error).message}`);
        go("error");
      }
    },
    [go, pid, token],
  );

  const finish = useCallback(async () => {
    const r = run.current;
    if (r.finishing || (r.phase !== "capture" && r.phase !== "calibrate")) return;
    r.finishing = true;
    cancelAnimationFrame(r.raf);
    if (r.recorder && r.recorder.state !== "inactive") {
      await new Promise<void>((ok) => {
        r.recorder!.onstop = () => ok();
        r.recorder!.stop();
      });
    }
    stopCamera();
    setShots([...r.shots]);
    const files: OrbitFile[] = r.shots.map((s) => ({ kind: "photo", index: s.index, name: s.name, blob: s.blob }));
    // prima i fotogrammi, piu' piccoli e piu' preziosi; il video per ultimo
    if (r.chunks.length) {
      const blob = new Blob(r.chunks, { type: r.videoMime ?? "video/mp4" });
      files.push({ kind: "video", index: 0, name: /webm/.test(r.videoMime ?? "") ? "orbita.webm" : "orbita.mp4", blob });
    }
    if (!files.length) {
      setMessage("Nessuno scatto da caricare: rifai il giro.");
      go("error");
      return;
    }
    const v = videoRef.current;
    await upload(
      files,
      {
        user_agent: navigator.userAgent,
        video_mime: r.videoMime,
        demo: demo ? true : undefined,
        camera: { facing: "environment", width: v?.videoWidth ?? null, height: v?.videoHeight ?? null },
        calibration: { yaw: +r.base.yaw.toFixed(1), pitch: +r.base.pitch.toFixed(1), roll: +r.base.roll.toFixed(1), sharpness_ref: Math.round(r.sharpRef) },
        coverage: { filled: [...r.filled].sort(), total: CELLS.length },
        frames: r.shots.map((s) => ({
          index: s.index,
          cell: s.cell.id,
          band: s.cell.band,
          yaw: +s.pose.yaw.toFixed(1),
          pitch: +s.pose.pitch.toFixed(1),
          roll: +s.raw.roll.toFixed(1),
          yaw_raw: +s.raw.yaw.toFixed(1),
          pitch_raw: +s.raw.pitch.toFixed(1),
          sharpness: Math.round(s.sharpness),
          brightness: Math.round(s.brightness),
          width: s.width,
          height: s.height,
          landmarks: s.landmarks.map((p) => [+p.x.toFixed(5), +p.y.toFixed(5), +p.z.toFixed(5)]),
        })),
      },
      "guidata",
    );
  }, [demo, go, stopCamera, upload]);

  const startRecording = useCallback(() => {
    const r = run.current;
    const v = videoRef.current;
    const stream =
      r.stream ?? (demo && v ? ((v as unknown as { captureStream?: () => MediaStream }).captureStream?.() ?? null) : null);
    if (!stream || typeof MediaRecorder === "undefined") return;
    const mime = ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9", "video/webm"].find((m) =>
      MediaRecorder.isTypeSupported(m),
    );
    const px = (v?.videoWidth ?? 0) * (v?.videoHeight ?? 0);
    try {
      const rec = new MediaRecorder(stream, {
        ...(mime ? { mimeType: mime } : {}),
        // il video e' la materia prima del 3D: bitrate alto, la dimensione la
        // regge il caricamento a pezzi
        videoBitsPerSecond: px >= 8e6 ? 30_000_000 : px >= 3.5e6 ? 16_000_000 : 10_000_000,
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
      // senza video restano i fotogrammi: sono la parte guidata
      r.recorder = null;
    }
  }, [demo]);

  const loop = useCallback(() => {
    const r = run.current;
    const video = videoRef.current;
    r.raf = requestAnimationFrame(loop);
    if (!video || !r.landmarker || video.readyState < 2) return;
    if (r.phase !== "calibrate" && r.phase !== "capture") return;
    if (video.currentTime === r.lastVideoTime) return;
    r.lastVideoTime = video.currentTime;

    const now = performance.now();
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!r.small) r.small = document.createElement("canvas");
    const sw = Math.min(DETECT_WIDTH, vw);
    const sh = Math.round((sw * vh) / vw);
    if (r.small.width !== sw || r.small.height !== sh) {
      r.small.width = sw;
      r.small.height = sh;
    }
    r.small.getContext("2d")!.drawImage(video, 0, 0, sw, sh);
    const res = r.landmarker.detectForVideo(r.small, now);
    const lm = res.faceLandmarks[0];
    const m = res.facialTransformationMatrixes?.[0]?.data;
    const ui = now - r.lastUi > 80;
    const base = {
      faceSize: 0,
      faceCenter: { x: 0.5, y: 0.5 },
      brightness: 255,
      sharpness: 0,
      sharpRef: r.sharpRef,
      speed: r.speed,
      shake: r.gyro,
      filled: r.filled,
      checkDistance: !demo,
    };
    if (!lm || !m) {
      r.lastPose = null;
      if (ui) {
        r.lastUi = now;
        setView({ guide: guide({ ...base, pose: null }), pose: null, box: null });
      }
      return;
    }
    const raw = orbitPoseFromMatrix(m);
    const box = faceBox(lm);
    const short = Math.min(vw, vh);
    const faceSize = Math.hypot((lm[10]!.x - lm[152]!.x) * vw, (lm[10]!.y - lm[152]!.y) * vh) / short;
    if (!r.stats) r.stats = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const st = faceStats(video, vw, vh, box, r.stats!);
    if (r.lastPose) {
      const dt = Math.max(1, now - r.lastT) / 1000;
      const v = Math.hypot(raw.yaw - r.lastPose.yaw, raw.pitch - r.lastPose.pitch) / dt;
      r.speed = r.speed * 0.6 + v * 0.4;
    }
    r.lastPose = raw;
    r.lastT = now;
    const q = {
      ...base,
      speed: r.speed,
      faceSize,
      faceCenter: { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 },
      brightness: st.brightness,
      sharpness: st.sharpness,
    };

    if (r.phase === "calibrate") {
      // Lo zero: dove sta il suo sguardo rispetto al telefono tenuto davanti.
      // Senza, una testa appena inclinata sposterebbe tutte e tre le fasce.
      // Anche l'inclinazione: se tiene la testa un po' piegata non e' colpa
      // dell'amico. Qui si ferma solo un telefono molto storto (oltre 20°),
      // poi conta lo scarto da questa.
      let g = guide({
        ...q,
        pose: { yaw: 0, pitch: 0, roll: Math.abs(raw.roll) > 20 ? raw.roll : 0 },
        filled: new Set(CELLS.map((c) => c.id)),
      });
      if (g.kind === "done") {
        if (Math.abs(raw.yaw) > 20 || Math.abs(raw.pitch) > 20) {
          g = { ...g, kind: "move", text: "Mettiti davanti a lui, telefono all'altezza degli occhi" };
        } else if (r.speed > 15 || (r.gyro ?? 0) > 15) {
          g = { ...g, kind: "fix", text: "Fermo un attimo" };
        } else {
          r.calib.push(raw);
          r.calibSharp.push(st.sharpness);
          g = { ...g, kind: "hold", text: "Fermo così, prendo le misure…" };
          if (r.calib.length >= CALIB_FRAMES) {
            r.base = {
              yaw: median(r.calib.map((p) => p.yaw)),
              pitch: median(r.calib.map((p) => p.pitch)),
              roll: median(r.calib.map((p) => p.roll)),
            };
            r.sharpRef = median(r.calibSharp);
            go("capture");
          }
        }
      }
      if (ui) {
        r.lastUi = now;
        setCalib(r.calib.length);
        setView({ guide: g, pose: null, box });
      }
      return;
    }

    const pose = { yaw: raw.yaw - r.base.yaw, pitch: raw.pitch - r.base.pitch, roll: raw.roll - r.base.roll };
    const g = guide({ ...q, pose });
    if (g.capture && g.cell && !r.busy && now - r.lastShotAt > 350) {
      r.lastShotAt = now;
      const cell = g.cell;
      void capture(cell, pose, st.sharpness, st.brightness).then((ok) => {
        if (!ok || r.finishing) return;
        r.filled.add(cell.id);
        setFilled(new Set(r.filled));
        ping();
        if (r.filled.size >= CELLS.length) void finish();
      });
    }
    if (ui) {
      r.lastUi = now;
      setView({ guide: g, pose, box });
    }
  }, [capture, demo, finish, go, ping]);

  const start = useCallback(async () => {
    const r = run.current;
    // Audio e sensori di movimento vogliono il tocco dell'utente: si chiedono
    // qui, prima di qualunque attesa.
    try {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AC && !r.audio) r.audio = new AC();
      void r.audio?.resume();
    } catch {
      r.audio = null;
    }
    const DM = (window as unknown as { DeviceMotionEvent?: { requestPermission?: () => Promise<string> } }).DeviceMotionEvent;
    const motion = DM?.requestPermission ? DM.requestPermission().catch(() => "denied") : Promise.resolve("granted");
    go("loading");
    setMessage("Apro la fotocamera posteriore…");
    if ((await motion) === "granted") window.addEventListener("devicemotion", onMotion);
    const video = videoRef.current!;
    if (demo) {
      video.srcObject = null;
      video.src = demo;
      video.loop = false;
      video.onended = () => void finish();
    } else {
      try {
        r.stream = await openRearCamera();
      } catch (e) {
        setMessage(
          `La fotocamera non si apre (${(e as Error)?.name ?? "errore"}). Su iPhone: Impostazioni › Safari › Fotocamera › Consenti, poi ricarica.`,
        );
        go("error");
        return;
      }
      video.srcObject = r.stream;
    }
    await video.play().catch(() => {});
    try {
      r.wakeLock =
        (await (navigator as unknown as { wakeLock?: { request: (t: string) => Promise<{ release: () => Promise<void> }> } })
          .wakeLock?.request("screen")) ?? null;
    } catch {
      // lo schermo che si spegne e' un fastidio, non un blocco
    }
    setMessage("Carico il riconoscimento del viso…");
    try {
      if (!r.fileset) r.fileset = await FilesetResolver.forVisionTasks(wasmBase());
      if (!r.landmarker) r.landmarker = await createLandmarker(r.fileset);
    } catch (e) {
      setMessage(`Il riconoscimento del viso non si carica: ${(e as Error).message}`);
      go("error");
      return;
    }
    if (demo) {
      video.currentTime = 0;
      await video.play().catch(() => {});
    }
    setCamera(video.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : "");
    setMessage("");
    r.calib = [];
    r.calibSharp = [];
    r.filled = new Set();
    r.shots = [];
    r.seq = 0;
    r.sharpRef = 0;
    r.finishing = false;
    setFilled(new Set());
    setCalib(0);
    go("calibrate");
    startRecording();
    cancelAnimationFrame(r.raf);
    r.raf = requestAnimationFrame(loop);
  }, [demo, finish, go, loop, onMotion, startRecording]);

  /** Ripiego: un video o delle foto gia' fatte, dal rullino. Stessa route. */
  const fromRoll = useCallback(
    async (list: FileList | null) => {
      if (!list?.length) return;
      const files: OrbitFile[] = [];
      let v = 0;
      let p = 0;
      for (const f of [...list]) {
        if (f.type.startsWith("video/") || /\.(mov|mp4|m4v|webm)$/i.test(f.name)) {
          files.push({ kind: "video", index: v++, name: f.name, blob: f });
        } else {
          files.push({ kind: "photo", index: p++, name: f.name, blob: f });
        }
      }
      await upload(files, { user_agent: navigator.userAgent, originals: [...list].map((f) => f.name) }, "rullino");
    },
    [upload],
  );

  const restart = () => {
    run.current.shots.forEach((s) => URL.revokeObjectURL(s.url));
    setShots([]);
    setResult(null);
    go("intro");
  };

  const live = phase === "calibrate" || phase === "capture" || phase === "loading";
  const g = view.guide;
  const tone =
    g?.kind === "block"
      ? "bg-red-600/90"
      : g?.kind === "hold"
        ? "bg-green-600/90"
        : g?.kind === "fix"
          ? "bg-amber-500/95 text-black"
          : "bg-black/70";
  const mb = (n: number) => (n / 1e6 >= 100 ? Math.round(n / 1e6) : (n / 1e6).toFixed(1));

  return (
    <div className="fixed inset-0 bg-black text-white flex flex-col select-none" data-phase={phase} data-mode="orbit">
      <style>{`@keyframes orbitPulse{50%{opacity:.35}}.orbit-pulse{animation:orbitPulse 1s ease-in-out infinite}@media (prefers-reduced-motion:reduce){.orbit-pulse{animation:none}}`}</style>
      <div className="relative flex-1 overflow-hidden">
        <video
          ref={videoRef}
          playsInline
          muted
          autoPlay
          className={"absolute inset-0 w-full h-full object-cover " + (live ? "" : "opacity-0")}
        />

        {live && (
          <div className="absolute top-0 inset-x-0 px-3 pt-[max(0.75rem,env(safe-area-inset-top))] space-y-2">
            <div
              className={`rounded-2xl px-4 py-3 flex items-center gap-3 ${phase === "loading" ? "bg-black/70" : tone}`}
              data-testid="orbit-hint"
              data-kind={g?.kind}
              data-yaw={view.pose?.yaw.toFixed(1)}
              data-pitch={view.pose?.pitch.toFixed(1)}
            >
              {phase !== "loading" && g?.arrow && (
                <span className="text-5xl leading-none font-bold" aria-hidden>
                  {ARROW[g.arrow]}
                </span>
              )}
              <p className="text-[26px] leading-tight font-bold">{phase === "loading" ? message : g?.text ?? "…"}</p>
            </div>
            {phase === "calibrate" && (
              <p className="text-sm text-neutral-200 drop-shadow px-1">
                Parti davanti a lui, telefono all'altezza dei suoi occhi · {calib}/{CALIB_FRAMES}
              </p>
            )}
          </div>
        )}

        {(phase === "capture" || phase === "calibrate") && (
          <div className="absolute bottom-0 inset-x-0 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] space-y-2">
            <div className="rounded-3xl bg-black/60 backdrop-blur-md px-3 pt-3 pb-2 flex flex-col items-center">
              <DomeMap filled={filled} pose={view.pose} target={g?.target ?? null} />
              <p className="text-sm text-neutral-300 tabular-nums" data-testid="orbit-count">
                {filled.size}/{CELLS.length} scatti
                {g?.target && ` · giro ${BANDS.findIndex((b) => b.id === g.target!.band) + 1} di 3: ${BAND_WORDS[g.target.band]}`}
                {camera && ` · ${camera}`}
              </p>
            </div>
            <div className="flex gap-2">
              <button
                onClick={() => {
                  stopCamera();
                  restart();
                }}
                className="px-5 py-3.5 rounded-2xl bg-white/15 text-base"
              >
                Annulla
              </button>
              <button
                onClick={() => void finish()}
                className="flex-1 py-3.5 rounded-2xl bg-white text-black font-semibold text-base"
                data-testid="orbit-finish"
              >
                {filled.size >= CELLS.length ? "Fatto" : `Ho finito · mancano ${CELLS.length - filled.size}`}
              </button>
            </div>
          </div>
        )}

        {phase === "intro" && (
          <div className="absolute inset-0 overflow-auto px-6 pb-8 pt-[max(1rem,env(safe-area-inset-top))] flex flex-col">
            <button onClick={onBack} className="self-start -ml-2 px-2 py-2 text-neutral-400 text-sm">
              ‹ Scansione da solo
            </button>
            <h1 className="text-[28px] leading-tight font-semibold mt-2">Per chi tiene il telefono</h1>
            <ol className="mt-6 space-y-5" data-testid="orbit-intro">
              {[
                "Lui sta fermo, sguardo su un punto, viso rilassato.",
                "Tu giragli intorno a circa un metro seguendo le frecce.",
                "Luce morbida di giorno, niente occhiali, maglietta girocollo.",
              ].map((t, i) => (
                <li key={i} className="flex gap-4 items-baseline">
                  <span className="text-2xl font-semibold text-neutral-500 tabular-nums w-5 shrink-0">{i + 1}</span>
                  <span className="text-xl leading-snug">{t}</span>
                </li>
              ))}
            </ol>
            <div className="mt-8 flex justify-center opacity-90">
              <DomeMap filled={new Set()} pose={null} target={null} compact />
            </div>
            <div className="mt-auto pt-8 space-y-3">
              <button
                onClick={() => void start()}
                className="w-full py-4 rounded-2xl bg-white text-black font-semibold text-lg"
                data-testid="orbit-start"
              >
                Inizia
              </button>
              <button onClick={() => fileRef.current?.click()} className="w-full py-2 text-sm text-neutral-400 underline">
                Hai già il video? Caricalo dal rullino
              </button>
              <input
                ref={fileRef}
                type="file"
                accept="video/*,image/*"
                multiple
                className="hidden"
                onChange={(e) => void fromRoll(e.target.files)}
                data-testid="orbit-roll"
              />
              {expires && (
                <p className="text-xs text-neutral-500 text-center">
                  Il QR vale fino a {new Date(expires).toLocaleString("it-IT", { dateStyle: "short", timeStyle: "short" })}.
                </p>
              )}
            </div>
          </div>
        )}

        {(phase === "uploading" || phase === "done") && (
          <div className="absolute inset-0 overflow-auto p-5 pt-[max(1.25rem,env(safe-area-inset-top))] space-y-4">
            <h1 className="text-2xl font-semibold">{phase === "done" ? "Scansione archiviata" : "Carico su Darkroom"}</h1>
            {phase === "uploading" && (
              <div className="space-y-2" data-testid="orbit-uploading">
                <div className="h-3 bg-white/10 rounded-full overflow-hidden">
                  <div
                    className="h-3 bg-green-500 rounded-full transition-[width]"
                    style={{ width: `${sent.total ? Math.round((sent.sent / sent.total) * 100) : 0}%` }}
                  />
                </div>
                <p className="text-sm text-neutral-300 tabular-nums">
                  {mb(sent.sent)} di {mb(sent.total)} MB · tieni la pagina aperta: se la rete cade riprende da sola
                </p>
              </div>
            )}
            {phase === "done" && result && (
              <div className="space-y-1 text-sm text-neutral-300" data-testid="orbit-done">
                <p>
                  {result.frames} foto{result.video ? " e il video" : ""} in <code>refs/{result.folder}</code>.
                </p>
                {result.source === "guidata" && (
                  <p>
                    Copertura {filled.size}/{CELLS.length}
                    {filled.size < CELLS.length ? ": mancano alcuni angoli, il video li contiene comunque." : "."}
                  </p>
                )}
              </div>
            )}
            {shots.length > 0 && (
              <div className="grid grid-cols-4 gap-1.5">
                {shots.map((s) => (
                  <img key={s.index} src={s.url} alt={s.cell.id} className="w-full aspect-[3/4] object-cover rounded" />
                ))}
              </div>
            )}
            {phase === "done" && (
              <button onClick={restart} className="w-full py-3 rounded-2xl bg-white/15 text-sm">
                Rifai la scansione
              </button>
            )}
          </div>
        )}

        {phase === "error" && (
          <div className="p-6 pt-[max(1.5rem,env(safe-area-inset-top))] space-y-4">
            <h1 className="text-xl font-semibold">Mi riprende un amico</h1>
            <p className="text-amber-400" data-testid="orbit-error">
              {message}
            </p>
            {run.current.lastUpload ? (
              <button
                onClick={() => {
                  const u = run.current.lastUpload!;
                  void upload(u.files, u.meta, u.source);
                }}
                className="w-full py-3 rounded-2xl bg-white text-black font-semibold"
              >
                Riprova il caricamento
              </button>
            ) : (
              <button onClick={restart} className="px-4 py-2 rounded-xl bg-white/15 text-sm">
                Riprova
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
