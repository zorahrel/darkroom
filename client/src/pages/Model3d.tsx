import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import { pq } from "../api/http";
import type { Model3dGridFrame, Model3dOptics, Model3dViewerData, ScanFrame } from "../api/types";

// three and the splat library only load on this page.
const SplatViewer = lazy(() => import("../components/model3d/SplatViewer"));
const ImageGridViewer = lazy(() => import("../components/model3d/ImageGridViewer"));

/** Frame that stands for "frontal view" when a model has no other reference. */
const FRONTAL_RE = /frontale/;

/** Camera used when no frontal pose can be estimated: half a metre in front of the head. */
function fallbackOptics(center: number[]): Model3dOptics {
  return { ok: false, reason: "posa frontale non stimata", f35: 35, f_px: 1400, R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [-center[0]!, -center[1]!, 0.5 - center[2]!], rms_px: 0, w: 1000, h: 1000 };
}

type Layout = "side" | "overlay";

/** Largest box with aspect `a` (w/h) inside w×h. */
function fit(w: number, h: number, a: number) {
  return w / h > a ? { w: Math.floor(h * a), h: Math.floor(h) } : { w: Math.floor(w), h: Math.floor(w / a) };
}

/**
 * Attilio's head model full screen: he turns it by hand and checks it against the real photos
 * of the scan. Clicking a photo puts the camera exactly in that photo's pose and focal (as
 * estimated against the selected model) and shows the photo next to it or over it.
 */
export default function Model3dPage() {
  const { pid = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState<Model3dViewerData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const modelName = params.get("model") ?? data?.models.find((m) => m.kind === "splat")?.name ?? "";
  const frameFile = params.get("frame");
  const scan = data?.scans.find((s) => s.name === params.get("scan")) ?? data?.scans[0] ?? null;
  const model = data?.models.find((m) => m.name === modelName) ?? null;
  const frame = scan?.frames.find((f) => f.file === frameFile) ?? null;
  const frontalFrame = scan?.frames.find((f) => FRONTAL_RE.test(f.file)) ?? scan?.frames[0] ?? null;

  const [frontal, setFrontal] = useState<Model3dOptics | null>(null);
  const [photoPose, setPhotoPose] = useState<{ key: string; optics: Model3dOptics | null; error?: string } | null>(null);
  const [gridFrame, setGridFrame] = useState<{ key: string; data: Model3dGridFrame } | null>(null);
  const [ready, setReady] = useState(false);
  const [fail, setFail] = useState<string | null>(null);
  const [layout, setLayout] = useState<Layout | null>(null);
  const [opacity, setOpacity] = useState(50);
  const [resetTick, setResetTick] = useState(0);
  const [angles, setAngles] = useState<{ yaw: number; pitch: number } | null>(null);
  const [limitAt, setLimitAt] = useState(0);
  const [, setNow] = useState(0);
  // ?view=yaw,pitch turns the model to that view from the frontal camera (degrees, see viewAngles.ts).
  const viewParam = params.get("view");
  const view = useMemo(() => {
    const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(viewParam ?? "");
    return m ? { yaw: Number(m[1]), pitch: Number(m[2]) } : null;
  }, [viewParam]);
  const onLimit = useCallback((blocked: boolean) => {
    if (!blocked) return;
    setLimitAt(Date.now());
    window.setTimeout(() => setNow(Date.now()), 2600);
  }, []);
  const limitShown = Date.now() - limitAt < 2500;

  useEffect(() => {
    api.model3dViewer().then(setData, (e: Error) => setLoadError(e.message));
  }, []);

  // Frontal pose of the current model: the default view and what double click returns to.
  useEffect(() => {
    if (!model || model.kind !== "splat" || !scan || !frontalFrame || !model.poseable) return setFrontal(null);
    let alive = true;
    api.model3dFramePose(model.name, scan.name, frontalFrame.file).then(
      (r) => alive && setFrontal(r.optics),
      () => alive && setFrontal(null),
    );
    return () => void (alive = false);
  }, [model?.name, model?.kind, scan?.name, frontalFrame?.file]);

  const poseKeyWanted = frame && model && scan ? `${model.name}|${scan.name}|${frame.file}` : null;
  useEffect(() => {
    if (!poseKeyWanted || !model || model.kind !== "splat" || !scan || !frame) return setPhotoPose(null);
    let alive = true;
    setPhotoPose({ key: poseKeyWanted, optics: null, error: "calcolo" });
    api.model3dFramePose(model.name, scan.name, frame.file).then(
      (r) => alive && setPhotoPose({ key: poseKeyWanted, optics: r.optics, error: r.error }),
      (e: Error) => alive && setPhotoPose({ key: poseKeyWanted, optics: null, error: e.message }),
    );
    return () => void (alive = false);
  }, [poseKeyWanted]);

  useEffect(() => {
    if (!poseKeyWanted || !model || model.kind !== "image-grid" || !scan || !frame) return setGridFrame(null);
    let alive = true;
    setGridFrame({ key: poseKeyWanted, data: {} });
    api.model3dGridFrame(model.name, scan.name, frame.file).then(
      (data) => alive && setGridFrame({ key: poseKeyWanted, data }),
      (e: Error) => alive && setGridFrame({ key: poseKeyWanted, data: { error: e.message } }),
    );
    return () => void (alive = false);
  }, [poseKeyWanted]);

  useEffect(() => setReady(false), [model?.kind, model?.splatUrl, model?.meshUrl]);

  const center = useMemo(() => model?.center ?? [0, 0, 0], [model?.name]);
  const headCenter = useMemo(() => (model?.kind === "splat" ? model.headCenter ?? null : null), [model?.name]);
  const photoOptics = model?.kind === "splat" && photoPose?.key === poseKeyWanted ? photoPose.optics : null;
  const gridFrameData = model?.kind === "image-grid" && gridFrame?.key === poseKeyWanted ? gridFrame.data : null;
  const comparing = !!frame && (model?.kind === "image-grid" ? !!gridFrameData?.photoPose : !!photoOptics);
  const optics = photoOptics ?? frontal ?? fallbackOptics(center);
  const poseKey = `${photoOptics ? poseKeyWanted : "frontal"}|${optics.R.join(",")}|${resetTick}|${photoOptics ? "" : viewParam ?? ""}`;

  const update = useCallback(
    (patch: Record<string, string | null>) => {
      const next = new URLSearchParams(params);
      for (const [k, v] of Object.entries(patch)) v == null ? next.delete(k) : next.set(k, v);
      setParams(next, { replace: true });
    },
    [params, setParams],
  );
  const goFrontal = useCallback(() => {
    update({ frame: null, view: null });
    setResetTick((t) => t + 1);
  }, [update]);
  const pick = (f: ScanFrame) => {
    if (f.file === frameFile) setResetTick((t) => t + 1);
    else update({ frame: f.file });
  };

  // Keys: F or 0 frontal view, ← → previous/next photo.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.target as HTMLElement)?.closest("input,select,textarea")) return;
      if (ev.key === "f" || ev.key === "0") goFrontal();
      if ((ev.key === "ArrowRight" || ev.key === "ArrowLeft") && scan) {
        const i = frame ? scan.frames.indexOf(frame) : -1;
        const n = scan.frames.length;
        const j = ev.key === "ArrowRight" ? (i + 1) % n : (i - 1 + n) % n;
        update({ frame: scan.frames[j]!.file });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [goFrontal, scan, frame, update]);

  // Stage size: the viewer box takes the photo's aspect ratio when a photo drives the camera.
  const stageRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [data]);
  const effLayout: Layout = layout ?? (stage.w >= 640 ? "side" : "overlay");
  const fmt = (v: number) => `${v > 0 ? "+" : ""}${Math.round(v)}°`;
  const aspect = photoOptics ? photoOptics.w / photoOptics.h : (gridFrameData?.photo?.w && gridFrameData.photo.h ? gridFrameData.photo.w / gridFrameData.photo.h : stage.w / Math.max(1, stage.h));
  const gap = 8;
  const box = comparing
    ? effLayout === "side"
      ? fit((stage.w - gap) / 2, stage.h, aspect)
      : fit(stage.w, stage.h, aspect)
    : { w: stage.w, h: stage.h };

  if (loadError) return <Shell pid={pid}><p className="p-6 text-sm text-red-300">Non riesco a leggere i modelli: {loadError}</p></Shell>;
  if (!data) return <Shell pid={pid}><p className="p-6 text-sm text-neutral-400">Carico i modelli…</p></Shell>;
  if (!model) return <Shell pid={pid}><div className="flex items-center gap-2 border-b border-neutral-800 px-3 py-2 text-xs"><span className="text-neutral-400">Modello</span><select data-testid="model3d-select" value="" onChange={(e) => update({ model: e.target.value })} className="h-8 max-w-[14rem] rounded border border-neutral-600 bg-neutral-900 px-2 text-neutral-100"><option value="">Scegli un modello</option>{data.models.map((m) => <option key={m.name} value={m.name}>{m.name} · {m.kind === "splat" ? "splat" : "giro di immagini"}</option>)}</select><p className="text-neutral-400">Nessun modello predefinito. Scegline uno.</p></div></Shell>;

  const photoImg = frame && comparing && (
    <img src={pq(frame.url)} alt={frame.file} draggable={false} className="pointer-events-none absolute inset-0 h-full w-full select-none object-fill" />
  );
  const status = fail
    ? `Il modello non si carica: ${fail}`
    : !ready
      ? "Carico il modello…"
      : frame && model.kind === "image-grid"
        ? gridFrameData?.error ?? (gridFrameData?.photoPose && gridFrameData.viewPose ? `Posa foto ${fmt(gridFrameData.photoPose.yaw)}, ${fmt(gridFrameData.photoPose.pitch)} · vista ${fmt(gridFrameData.viewPose.yaw)}, ${fmt(gridFrameData.viewPose.pitch)}` : "Calcolo la posa della foto…")
      : frame
        ? photoPose?.error === "calcolo"
          ? "Calcolo la posa della foto…"
          : photoOptics
            ? `Posa della foto: focale ${photoOptics.f35.toFixed(1).replace(".", ",")} mm, scarto ${photoOptics.rms_px.toFixed(1).replace(".", ",")} px${photoOptics.ok ? "" : ` (${photoOptics.reason})`}`
            : `Posa non stimata: ${photoPose?.error ?? ""}`
        : "Vista frontale · trascina per girare, rotella o pizzico per lo zoom, doppio clic per tornare di fronte";
  const where = angles ? `imbardata ${fmt(angles.yaw)}, beccheggio ${fmt(angles.pitch)}` : "";
  const cov = model.coverage;
  const covText = cov ? ` · le foto coprono imbardata ${fmt(cov.yaw[0])}…${fmt(cov.yaw[1])}, beccheggio ${fmt(cov.pitch[0])}…${fmt(cov.pitch[1])}` : "";

  return (
    <Shell pid={pid}>
      <div className="flex flex-wrap items-center gap-2 border-b border-neutral-800 px-3 py-2 text-xs">
        <label className="flex items-center gap-1.5">
          <span className="text-neutral-400">Modello</span>
          <select
            data-testid="model3d-select"
            value={model.name}
            onChange={(e) => update({ model: e.target.value })}
            className="h-8 max-w-[14rem] rounded border border-neutral-600 bg-neutral-900 px-2 text-neutral-100"
          >
            {data.models.map((m, i) => (
              <option key={m.name} value={m.name}>
                {m.name}{m.kind === "image-grid" ? " · giro di immagini" : ""}
                {m.meshUrl ? " · superficie" : ""}
                {m.kind === "splat" && i === data.models.findIndex((entry) => entry.kind === "splat") ? " (predefinito)" : ""}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={goFrontal} title="Tasto F o doppio clic" className="h-8 rounded border border-neutral-600 px-3 text-neutral-100 hover:border-neutral-300">
          Vista frontale
        </button>
        {comparing && (
          <div className="flex items-center gap-2">
            <div className="flex overflow-hidden rounded border border-neutral-600">
              {(["side", "overlay"] as const).map((l) => (
                <button
                  key={l}
                  type="button"
                  aria-pressed={effLayout === l}
                  onClick={() => setLayout(l)}
                  className={"h-8 px-3 " + (effLayout === l ? "bg-sky-500/25 text-sky-100" : "text-neutral-300 hover:text-white")}
                >
                  {l === "side" ? "Accanto" : "Sovrapposta"}
                </button>
              ))}
            </div>
            {effLayout === "overlay" && (
              <label className="flex items-center gap-1.5 text-neutral-400">
                Foto
                <input type="range" min={0} max={100} value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} className="w-24 accent-sky-400" aria-label="Opacità della foto" />
                <span className="w-8 tabular-nums">{opacity}%</span>
              </label>
            )}
          </div>
        )}
      </div>

      <div ref={stageRef} className="relative min-h-0 flex-1 overflow-hidden">
        <div className="absolute inset-0 flex items-center justify-center" style={{ gap }}>
          <div className="relative overflow-hidden bg-neutral-900" style={{ width: box.w, height: box.h }}>
            {box.w > 0 && (
              <Suspense fallback={null}>
                {model.kind === "splat" ? <SplatViewer
                  key={model.meshUrl ?? model.splatUrl}
                  splatUrl={pq(model.splatUrl)}
                  meshUrl={model.meshUrl ? pq(model.meshUrl) : null}
                  center={center}
                  headCenter={headCenter}
                  optics={optics}
                  poseKey={poseKey}
                  coverage={model.coverage}
                  view={photoOptics ? null : view}
                  onReady={() => setReady(true)}
                  onFail={setFail}
                  onDoubleTap={goFrontal}
                  onAngles={setAngles}
                  onLimit={onLimit}
                /> : <ImageGridViewer
                  coverage={model.coverage}
                  onLimit={onLimit}
                  key={model.name}
                  model={model}
                  view={view}
                  forcedView={gridFrameData?.gridView ?? null}
                  overlay={effLayout === "overlay" && gridFrameData?.transform && gridFrameData.image && gridFrameData.photo && frame ? { photoUrl: frame.url, transform: gridFrameData.transform, image: gridFrameData.image, photo: gridFrameData.photo, opacity } : null}
                  onReady={() => setReady(true)}
                  onAngles={setAngles}
                  onDoubleTap={goFrontal}
                />}
              </Suspense>
            )}
            {model.kind === "splat" && effLayout === "overlay" && photoImg && <div className="pointer-events-none absolute inset-0" style={{ opacity: opacity / 100 }}>{photoImg}</div>}
            {limitShown && (
              <p data-testid="model3d-limit" role="status" className="pointer-events-none absolute inset-x-0 bottom-3 mx-auto w-fit max-w-[90%] rounded bg-amber-500/90 px-3 py-1.5 text-center text-xs font-medium text-neutral-950">
                {model.kind === "image-grid" ? "Qui finiscono le tue foto" : "Oltre qui le tue foto non arrivano: il modello inventa"}
              </p>
            )}
            {comparing && <span className="pointer-events-none absolute left-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-[11px] text-neutral-200">{effLayout === "overlay" ? "modello + foto" : "modello"}</span>}
          </div>
          {effLayout === "side" && photoImg && (
            <div className="relative overflow-hidden bg-neutral-900" style={{ width: box.w, height: box.h }}>
              {photoImg}
              <span className="absolute left-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-[11px] text-neutral-200">foto vera</span>
            </div>
          )}
        </div>
      </div>

      <p data-testid="model3d-status" data-ready={ready ? "1" : "0"} className="truncate px-3 py-1 text-[11px] text-neutral-400">
        {status}
        {ready && where ? ` · ${where}` : ""}
        {ready ? covText : ""}
      </p>
      {scan && (
        <div className="flex gap-1.5 overflow-x-auto border-t border-neutral-800 px-3 py-2" data-testid="model3d-frames">
          {scan.frames.map((f) => (
            <button
              key={f.file}
              type="button"
              onClick={() => pick(f)}
              aria-pressed={f.file === frameFile}
              title={f.file}
              className={"relative shrink-0 overflow-hidden rounded border-2 " + (f.file === frameFile ? "border-sky-400" : "border-transparent hover:border-neutral-500")}
            >
              <img src={pq(f.url)} alt={f.file} loading="lazy" className="h-20 w-[45px] object-cover" />
              <span className="absolute inset-x-0 bottom-0 bg-black/65 text-center text-[9px] leading-tight text-neutral-200 tabular-nums">
                {f.yaw ? `${f.yaw > 0 ? "sx" : "dx"} ${Math.abs(f.yaw)}°` : "fronte"}
                {f.pitch ? ` ${f.pitch > 0 ? "↑" : "↓"}${Math.abs(f.pitch)}°` : ""}
              </span>
            </button>
          ))}
        </div>
      )}
    </Shell>
  );
}

function Shell({ pid, children }: { pid: string; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 flex flex-col bg-neutral-950 text-neutral-100" data-testid="model3d-page">
      <header className="flex items-center gap-3 border-b border-neutral-800 px-3 py-2">
        <Link to={`/p/${encodeURIComponent(pid)}`} className="text-sm text-neutral-400 hover:text-white">
          ← Galleria
        </Link>
        <h1 className="text-sm font-medium">Modello 3D della testa</h1>
      </header>
      {children}
    </div>
  );
}
