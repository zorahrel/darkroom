import { Link } from "react-router-dom";
import { currentProject } from "../../api/http";
import { Download, Globe, RotateCcw, Save, Stamp } from "lucide-react";
import { IngressiVersione } from "./IngressiVersione";
import { AnnotationLayer } from "../AnnotationLayer";
import { FullscreenView } from "./FullscreenView";
import { ZoomStage } from "./ZoomStage";
import { DefectList, DefectOverlay, useAgentMarks } from "./DefectMarks";
import { Model3dControls, Model3dOverlay, NO_ADJUST, NO_OFFSET, useModel3d, type GridOffset, type Model3dAdjust, type Model3dMode } from "./Model3dOverlay";
import { DESTINATIONS, IgAvatarPreview, IgProfilePreview, type Destination } from "./DestinationPreview";
import type { Ingresso } from "../../api/types";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  STEP_LABELS,
  STEP_ORDER,
  api,
  gradedPreviewUrl,
  genUrl,
  gradedUrl,
  newStep,
  thumbGenUrl,
  type ColorGrade,
  type GradeStepType,
  type Lut,
  type PromptConfig,
} from "../../api";
import { StepParams, groupLuts, isStepTouched, stepSummary } from "../StepEditor";
import {
  IconBookmark,
  IconChevronLeft,
  IconClose,
  IconDownload,
  IconInfo,
  IconShieldCheck,
  IconLayers,
  IconRedo,
  IconText,
  IconUndo,
  StepIcon,
} from "../mobile/icons";
import PresetsPanel from "../PresetsPanel";
import { useDebouncedImage } from "../../lib/useDebouncedImage";
import { useHistory } from "../../lib/useHistory";
import EditorRail, { type ToolGroup, type AddableStep } from "../mobile/EditorRail";
import { Bott } from "../../ui";
import Spinner from "./Spinner";
import { ExtraInstructionsCard } from "./ExtraInstructionsCard";
import { FinalPromptView } from "./FinalPromptView";
import { PhotoConfigCard } from "./PhotoConfigCard";
import { QualityCheck } from "./QualityCheck";

export function PhotoPipeline({
  photoId,
  versionNumber,
  versionLabel,
  versionId,
  favoriteVersionId,
  effectiveConfig,
  hasConfigOverride,
  prompt,
  extraInitial,
  effectiveGrade,
  hasGradeOverride,
  luts,
  onSaved,
  navigating,
  onExit,
  mobileExtras,
  ingressi,
  infoPanel,
  photoNav,
  openStepId,
  versionStrip,
}: {
  photoId: string;
  versionNumber: number | null;
  /** Come si chiama la versione a schermo («v364 · r1» per un ritocco); di default «vN». */
  versionLabel?: string | null;
  /** Row id of the render on screen — the quality panel checks this one. */
  versionId?: number | null;
  favoriteVersionId?: number | null;
  effectiveConfig: PromptConfig;
  hasConfigOverride: boolean;
  prompt: string;
  extraInitial: string;
  effectiveGrade: ColorGrade;
  hasGradeOverride: boolean;
  luts: Lut[];
  onSaved: () => Promise<unknown> | void;
  navigating?: boolean;
  onExit: () => void;
  mobileExtras?: ReactNode;
  /** Foto di partenza, riferimenti e prompt della versione mostrata. */
  ingressi?: { voci: Ingresso[]; prompt: string } | null;
  infoPanel?: ReactNode;
  photoNav?: {
    prev: string | null;
    next: string | null;
    index: number;
    total: number;
    onPrev: () => void;
    onNext: () => void;
  };
  /** Deep-link (`?step=<id>`): expand and scroll to this step on mount. */
  openStepId?: string | null;
  /** Pellicola delle versioni, fissata sotto l'anteprima a ogni larghezza. */
  versionStrip?: ReactNode;
}) {
  // Colour state with undo/redo: `setDraft` records the history, slider drags
  // collapse into a single step (coalescing in the hook).
  const {
    state: draft,
    set: setDraft,
    undo,
    redo,
    canUndo,
    canRedo,
    reset: resetHistory,
  } = useHistory<ColorGrade>(effectiveGrade);
  const [saving, setSaving] = useState(false);
  const [compare, setCompare] = useState(false);
  // Dove andra' la foto (per ora: avatar Instagram). Resta acceso mentre si
  // sfogliano le versioni e fra una visita e l'altra, cosi' si confrontano li'.
  const [dest, setDest] = useState<Destination | null>(
    () => (localStorage.getItem("darkroom.detail.dest") as Destination | null) || null,
  );
  useEffect(() => {
    if (dest) localStorage.setItem("darkroom.detail.dest", dest);
    else localStorage.removeItem("darkroom.detail.dest");
  }, [dest]);
  const [baking, setBaking] = useState(false);
  const [savingGlobal, setSavingGlobal] = useState(false);
  // Feedback for the two non-per-photo-save actions (bake, save-as-global) —
  // shown in the master row, whichever fired last.
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const hasAiStep = draft.steps.some((s) => s.enabled && s.type === "ai");
  const effSig = JSON.stringify(effectiveGrade);
  // Re-sync (and clear history) when the upstream effective grade changes,
  // e.g. after a save/reset/refresh — that becomes the new undo baseline.
  useEffect(() => resetHistory(effectiveGrade), [effSig, resetHistory]);

  // Undo/redo keyboard shortcuts (⌘Z / ⌘⇧Z), ignored while typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z") return;
      const t = e.target;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo]);

  // Full-screen mobile editor (<lg): as soon as there is a version the shell is
  // already there under the photo (no entry button). The generations live in a
  // "Versions" panel inside the shell, so the overlay hides nothing.
  const lutGroups = useMemo(() => groupLuts(luts), [luts]);

  const hasVersion = versionNumber != null;
  const W = 720;
  const previewSrc = hasVersion
    ? gradedPreviewUrl(photoId, versionNumber, draft, W)
    : "";
  // Debounce + preload the graded preview so dragging a slider fires a few
  // renders (not one per pixel) and never flashes blank between frames.
  const { shown: previewShown, loading: previewLoading } = useDebouncedImage(previewSrc || null, 150);
  const displaySrc = previewShown ?? previewSrc;
  // Via thumbGenUrl, not hand-built: the URL has to carry `?project=`, which
  // images can't send as a header. Without it the request lands on the
  // server's default project, where this photo doesn't exist — the base layer
  // of the compare slider was a broken image on every project but the default.
  const baseSrc = hasVersion ? thumbGenUrl(photoId, versionNumber, W) : "";
  // Da zoomata serve il file intero: senza grade e' il PNG generato com'e', con il grade il
  // server lo rende alla larghezza massima che accetta (3200).
  const gradeOn = draft.enabled && draft.steps.some((s) => s.enabled && s.type !== "ai");
  const hiSrc = hasVersion
    ? gradeOn
      ? gradedPreviewUrl(photoId, versionNumber, draft, 3200)
      : genUrl(photoId, versionNumber)
    : "";
  const dirty = JSON.stringify(draft) !== effSig;
  // While loading the graded render (or switching photo) show the ungraded base
  // underneath + a spinner, so it's clear something is happening.
  const busy = !!navigating || previewLoading;
  const showBase = compare || !draft.enabled || busy;

  // Salva/bake/reset condivisi fra la action row desktop e la toolbar mobile.
  async function doSave() {
    setSaving(true);
    try {
      await api.setPhotoGrade(photoId, draft);
      await onSaved();
    } finally {
      setSaving(false);
    }
  }
  async function doReset() {
    setSaving(true);
    try {
      await api.setPhotoGrade(photoId, null);
      await onSaved();
    } finally {
      setSaving(false);
    }
  }
  async function doBake() {
    setBaking(true);
    setActionMsg(hasAiStep ? "Bake in corso (step AI, può richiedere minuti)…" : "Bake…");
    try {
      const res = await api.bake(photoId);
      setActionMsg(res.ok ? "Bake completato ✓" : `Bake fallito: ${res.error ?? "?"}`);
      if (res.ok) await onSaved();
    } catch (e) {
      setActionMsg(`Bake fallito: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBaking(false);
    }
  }
  // Promotes THIS photo's grade to the default for the whole set (overwrites
  // settings.color_grade) — the only way from the detail view to touch the
  // global one, distinct from the "Save" below which only writes the photo's
  // override.
  async function doSaveGlobal() {
    if (
      !confirm(
        "Salvare questo grade come default per TUTTO il set?\n\nSovrascrive il grade globale — ogni foto senza un override proprio lo erediterà.",
      )
    )
      return;
    setSavingGlobal(true);
    setActionMsg("Salvo come default del set…");
    try {
      await api.setColorGrade(draft);
      setActionMsg("Impostato come default del set ✓");
      await onSaved();
    } catch (e) {
      setActionMsg(`Salvataggio globale fallito: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSavingGlobal(false);
    }
  }
  // Exports the current version's full-res graded image (download).
  function doExport() {
    if (versionNumber == null) return;
    const a = document.createElement("a");
    a.href = gradedUrl(photoId, versionNumber, undefined, Date.now());
    a.download = `${photoId}-v${String(versionNumber).padStart(2, "0")}-graded.jpg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  function patchStepAt(idx: number, patch: Partial<ColorGrade["steps"][number]>) {
    setDraft({ ...draft, steps: draft.steps.map((s, j) => (j === idx ? { ...s, ...patch } : s)) });
  }
  function patchParamsAt(idx: number, p: Record<string, unknown>) {
    setDraft({
      ...draft,
      steps: draft.steps.map((s, j) => (j === idx ? { ...s, params: { ...s.params, ...p } } : s)),
    });
  }
  function moveStepAt(idx: number, dir: -1 | 1) {
    const j = idx + dir;
    if (j < 0 || j >= draft.steps.length) return;
    const next = draft.steps.slice();
    const a = next[idx];
    const b = next[j];
    if (!a || !b) return;
    next[idx] = b;
    next[j] = a;
    setDraft({ ...draft, steps: next });
  }
  function reorderStepAt(from: number, to: number) {
    if (from === to) return;
    const next = draft.steps.slice();
    const [moved] = next.splice(from, 1);
    if (!moved) return;
    next.splice(to, 0, moved);
    setDraft({ ...draft, steps: next });
  }
  function removeStepAt(idx: number) {
    setDraft({ ...draft, steps: draft.steps.filter((_, j) => j !== idx) });
  }
  function addStep(type: GradeStepType) {
    setDraft({ ...draft, steps: [...draft.steps, newStep(type)] });
  }
  // Applies a preset as this photo's override (then saved with the Save button).
  function applyGrade(g: ColorGrade) {
    setDraft({ enabled: g.enabled, steps: g.steps });
  }

  // Mobile toolbar: "Generate" (the ChatGPT generation, not a step of the
  // chain) + every deterministic step as a reorderable chip. Each step's panel
  // shows ONLY the parameters; enable/reorder/remove live in its header (step).
  const mobileGroups: ToolGroup[] = useMemo(() => {
    const groups: ToolGroup[] = [
      ...(mobileExtras
        ? [
            {
              id: "versioni",
              label: "Versioni",
              icon: <IconLayers />,
              render: () => <>{mobileExtras}</>,
            } satisfies ToolGroup,
          ]
        : []),
      {
        id: "preset",
        label: "Preset",
        icon: <IconBookmark />,
        render: () => (
          <PresetsPanel grade={draft} onApply={applyGrade} applyLabel="Applica alla foto" />
        ),
      },
      {
        id: "generate",
        label: "Genera",
        icon: <StepIcon type="ai" />,
        render: () => (
          <div className="space-y-4">
            <PhotoConfigCard
              photoId={photoId}
              config={effectiveConfig}
              hasOverride={hasConfigOverride}
              prompt={prompt}
              onSaved={onSaved}
            />
            <ExtraInstructionsCard photoId={photoId} initial={extraInitial} onSaved={onSaved} />
          </div>
        ),
      },
      {
        id: "prompt",
        label: "Prompt",
        icon: <IconText />,
        render: () => <FinalPromptView prompt={prompt} />,
      },
      ...(versionId
        ? [
            {
              id: "quality",
              label: "Qualità",
              icon: <IconShieldCheck />,
              render: () => (
                <QualityCheck
                  photoId={photoId}
                  versionId={versionId}
                  currentFavoriteId={favoriteVersionId ?? null}
                  onFavoriteChanged={onSaved}
                />
              ),
            } satisfies ToolGroup,
          ]
        : []),
      ...(infoPanel
        ? [
            {
              id: "info",
              label: "Info",
              icon: <IconInfo />,
              render: () => <>{infoPanel}</>,
            } satisfies ToolGroup,
          ]
        : []),
    ];
    let order = 0;
    draft.steps.forEach((s, idx) => {
      if (s.type === "ai") return;
      order += 1;
      groups.push({
        id: s.id,
        label: STEP_LABELS[s.type],
        icon: <StepIcon type={s.type} />,
        step: {
          order,
          index: idx,
          enabled: s.enabled,
          onToggle: (v) => patchStepAt(idx, { enabled: v }),
          canUp: idx > 0,
          canDown: idx < draft.steps.length - 1,
          onMove: (dir) => moveStepAt(idx, dir),
          onRemove: () => removeStepAt(idx),
          onReset: isStepTouched(s)
            ? () => patchStepAt(idx, { params: newStep(s.type).params })
            : undefined,
          summary: stepSummary(s),
        },
        render: () =>
          s.enabled ? (
            <StepParams step={s} lutGroups={lutGroups} onParams={(p) => patchParamsAt(idx, p)} />
          ) : (
            <p className="text-sm text-neutral-400">
              Step disattivo. Attivalo dall'interruttore qui sopra per modificarne i parametri.
            </p>
          ),
      });
    });
    // OUTPUT — last chip on the bar: exports the full-res graded version.
    groups.push({
      id: "export",
      label: "Esporta",
      icon: <IconDownload />,
      render: () => (
        <div className="space-y-3">
          <p className="text-sm text-neutral-400">
            Scarica questa versione con il grade applicato, a piena risoluzione
            (render al volo, come il deliverable finale).
          </p>
          <Bott weight="normal" size="m"
            onClick={doExport}
          >
            <IconDownload /> <Download  aria-hidden />
                Scarica full-res
          </Bott>
          <div className="pt-2 mt-2 border-t border-neutral-800 space-y-2">
            <p className="text-sm text-neutral-400">
              <b className="text-neutral-200">Bake</b>: crea una nuova versione con
              questo grade già bruciato nei pixel (non più calcolato al volo).
              Serve per congelare il risultato — es. prima di cambiare il grade
              globale, o per costruirci sopra un altro step AI — non per il
              lavoro quotidiano: fino a qui il grade si vede già live nell'anteprima
              e nell'export.
            </p>
            <Bott weight="normal" size="m"
              disabled={baking || dirty}
              onClick={doBake}
              title={dirty ? "Salva prima le modifiche per poter fare il bake" : undefined}
            >
              <Stamp  aria-hidden />
                {baking ? "Bake in corso…" : "Bake — nuova versione"}
            </Bott>
            {dirty && (
              <p className="text-[11px] text-amber-400">
                Ci sono modifiche non salvate: salva prima di fare il bake.
              </p>
            )}
          </div>
        </div>
      ),
    });
    return groups;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, lutGroups, photoId, versionNumber, versionId, favoriteVersionId, effectiveConfig, hasConfigOverride, prompt, extraInitial, onSaved, mobileExtras, infoPanel]);

  const addableSteps: AddableStep[] = STEP_ORDER.filter((t) => t !== "ai").map((t) => ({
    type: t,
    label: STEP_LABELS[t],
    icon: <StepIcon type={t} className="w-4 h-4" />,
  }));

  // `?annota=1` apre gia' il livello di disegno: e' il link che l'agente manda
  // quando chiede «segnami il punto».
  const [annotating, setAnnotating] = useState(
    () => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("annota") === "1",
  );
  // `?full=1` apre subito la versione a tutto schermo.
  const [fullscreen, setFullscreen] = useState(
    () => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("full") === "1",
  );
  const [annotationCount, setAnnotationCount] = useState(0);
  useEffect(() => {
    if (versionNumber == null) return;
    let alive = true;
    api
      .annotations({ photo_id: photoId, version_number: versionNumber })
      .then((r) => alive && setAnnotationCount(r.annotations.filter((a) => a.url).length))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [photoId, versionNumber, annotating]);

  // Difetti segnati da un agente sulla versione aperta: accesi di default, si spengono dal bottone.
  const agentMarks = useAgentMarks(photoId, versionNumber ?? null, versionNumber != null ? genUrl(photoId, versionNumber) : null);
  const [showDefects, setShowDefects] = useState(true);
  const [activeDefect, setActiveDefect] = useState<number | null>(null);
  const defectsOn = !!agentMarks && showDefects && !dest && !annotating && !fullscreen;

  // Modello 3D di Attilio in trasparenza sopra la versione (`?modello=1` lo apre gia' acceso).
  const [model3dOn, setModel3dOn] = useState(
    () => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("modello") === "1",
  );
  const [modelOpacity, setModelOpacity] = useState(0.5);
  const [modelAdjust, setModelAdjust] = useState<Model3dAdjust>(NO_ADJUST);
  const [modelMode, setModelMode] = useState<Model3dMode>("none");
  const [modelReset, setModelReset] = useState(0);
  const [splatFailed, setSplatFailed] = useState<string | null>(null);
  const [gridOffset, setGridOffset] = useState<GridOffset>(NO_OFFSET);
  const model3d = useModel3d(photoId, versionNumber ?? null, model3dOn, gridOffset);
  useEffect(() => {
    setModelAdjust(NO_ADJUST);
    setModelMode("none");
    setGridOffset(NO_OFFSET);
  }, [photoId, versionNumber]);
  const modelInfo = model3d.info;
  const modelReady =
    model3dOn && !dest && !annotating && !fullscreen && modelInfo?.available && modelInfo.transform && modelInfo.version && modelInfo.model
      ? { ...modelInfo, transform: modelInfo.transform, version: modelInfo.version, model: modelInfo.model }
      : null;
  const modelStatus = model3d.loading ? "stimo l'ottica e allineo il modello…" : modelInfo?.error ?? null;
  const optics = modelInfo?.available ? modelInfo.optics : undefined;
  const splatOn = !!(modelInfo?.available && modelInfo.splatUrl && optics?.ok && !splatFailed);
  const deg = (v: number) => `${v > 0 ? "+" : ""}${Math.round(v)}°`;
  const gridInfo = modelInfo?.available ? modelInfo.grid : undefined;
  const opticsLabel = !modelInfo?.available || (model3d.loading && !gridInfo)
    ? null
    : gridInfo
      ? {
          text: `giro PanoHead · vista ${deg(gridInfo.viewPose.yaw)} ${deg(gridInfo.viewPose.pitch)} · foto ${deg(gridInfo.photoPose.yaw)} ${deg(gridInfo.photoPose.pitch)}`,
          title: "Posa della foto stimata e portata sulle pose misurate della griglia; allineato sui due occhi; ruota entro i limiti del giro",
        }
    : optics?.ok
      ? {
          text: `${optics.f35.toFixed(1).replace(".", ",")} mm eq. · errore ${optics.rms_px.toFixed(1).replace(".", ",")} px${splatOn ? "" : " · disegno piatto"}`,
          title: splatFailed ? `modello 3D non disegnabile: ${splatFailed}` : "Focale equivalente 35 mm stimata dalla foto, errore medio di riproiezione dei 478 punti",
        }
      : { text: "ottica non stimata · allineato su occhi e mento", title: optics?.reason ?? "manca il modello 3D con i punti" };

  if (!hasVersion) {
    return (
      <div className="text-sm text-neutral-400">
        Genera una versione per attivare il grade colore.
      </div>
    );
  }

  // The live preview fills the main area of the rail at every width — hold to
  // see the ungraded original, spinner while a fresh render decodes.
  // La striscia delle versioni sta sotto, fuori dal riquadro che reagisce al
  // "tieni premuto": scegliere una versione non deve far lampeggiare la base.
  const previewNode = (
    <div className="absolute inset-0 flex flex-col">
      <ZoomStage
        src={displaySrc}
        hiSrc={hiSrc}
        base={{ src: baseSrc, hiSrc: genUrl(photoId, versionNumber!), visible: showBase }}
        disabled={!!dest || fullscreen || annotating}
        resetKey={photoId}
        onHold={setCompare}
        title="Tieni premuto per l'originale (senza grade) · doppio clic, Ctrl+rotella o pizzico per zoomare"
        overlay={
          modelReady || (defectsOn && agentMarks.size)
            ? (box) => (
                <>
                  {modelReady && (
                    <Model3dOverlay
                      info={modelReady}
                      box={box}
                      opacity={modelOpacity}
                      adjust={modelAdjust}
                      mode={modelMode}
                      resetKey={modelReset}
                      onAdjust={setModelAdjust}
                      onSplatFail={setSplatFailed}
                      splatFailed={!!splatFailed}
                      gridOffset={gridOffset}
                      onGridOffset={setGridOffset}
                    />
                  )}
                  {defectsOn && agentMarks.size && (
                    <DefectOverlay marks={agentMarks.marks} size={agentMarks.size} box={box} active={activeDefect} />
                  )}
                </>
              )
            : undefined
        }
      >
        {!dest && <span className="absolute bottom-2 left-2 text-[10px] px-1.5 py-0.5 rounded bg-black/60 text-neutral-200 pointer-events-none">
          {busy ? "carico…" : showBase ? "originale ChatGPT (no grade)" : "grade completo"}
        </span>}
        {busy && <Spinner />}
        {ingressi && (
          <IngressiVersione photoId={photoId} voci={ingressi.voci} prompt={ingressi.prompt} />
        )}
        {dest === "ig-avatar" && hasVersion && versionNumber != null && (
          <IgAvatarPreview src={displaySrc} photoId={photoId} versionNumber={versionNumber} />
        )}
        {dest === "ig-profilo" && hasVersion && <IgProfilePreview src={displaySrc} />}
        {hasVersion && (
          <div
            className="absolute bottom-2 right-2 z-20 flex gap-2"
            // In basso a destra: in alto coprivano le miniature degli ingressi, che a pannello stretto vanno a capo.
            // Il riquadro sotto mostra l'originale finche' e' premuto: senza
            // fermare l'evento, toccare un bottone farebbe anche lampeggiare la base.
            onMouseDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
          >
            {DESTINATIONS.map((d) => (
              <button
                key={d.id}
                type="button"
                aria-pressed={dest === d.id}
                data-testid={`dest-${d.id}-toggle`}
                title="Mostra questa versione dove andrà, alle misure vere"
                onClick={() => setDest((cur) => (cur === d.id ? null : d.id))}
                className={
                  "h-8 px-2.5 sm:px-3 rounded border text-xs whitespace-nowrap " +
                  (dest === d.id
                    ? "border-sky-400 bg-sky-500/20 text-sky-100"
                    : "border-neutral-500 bg-neutral-950/85 text-neutral-100 hover:border-neutral-200")
                }
              >
                {dest === d.id ? `✓ ${d.label}` : d.label}
              </button>
            ))}
            {modelInfo?.available && (
              <button
                type="button"
                aria-pressed={model3dOn}
                data-testid="model3d-toggle"
                title="Il tuo modello 3D scannerizzato sopra la versione, in trasparenza"
                onClick={() => setModel3dOn((v) => !v)}
                className={
                  "h-8 px-2.5 sm:px-3 rounded border text-xs whitespace-nowrap " +
                  (model3dOn
                    ? "border-sky-400 bg-sky-500/20 text-sky-100"
                    : "border-neutral-500 bg-neutral-950/85 text-neutral-100 hover:border-neutral-200")
                }
              >
                {model3dOn ? "✓ " : ""}Modello 3D
              </button>
            )}
            {modelInfo?.available && (
              <Link
                to={`/p/${encodeURIComponent(currentProject())}/model3d`}
                data-testid="model3d-open"
                title="Il modello 3D a schermo intero: giralo a mano e confrontalo con le foto vere della scansione"
                className="inline-flex h-8 items-center rounded border border-neutral-500 bg-neutral-950/85 px-2.5 text-xs whitespace-nowrap text-neutral-100 hover:border-neutral-200 sm:px-3"
              >
                Apri in 3D
              </Link>
            )}
            {agentMarks && (
              <button
                type="button"
                aria-pressed={showDefects}
                data-testid="defects-toggle"
                title="Mostra i difetti segnati dall'agente su questa versione"
                onClick={() => setShowDefects((v) => !v)}
                className={
                  "h-8 px-2.5 sm:px-3 rounded border text-xs whitespace-nowrap " +
                  (showDefects
                    ? "border-red-400 bg-red-500/20 text-red-100"
                    : "border-neutral-500 bg-neutral-950/85 text-neutral-100 hover:border-neutral-200")
                }
              >
                {showDefects ? "✓ " : ""}Difetti ({agentMarks.marks.length})
              </button>
            )}
            <button
              type="button"
              onClick={() => setFullscreen(true)}
              className="h-8 px-2.5 sm:px-3 whitespace-nowrap rounded border border-neutral-500 bg-neutral-950/85 text-xs text-neutral-100 hover:border-neutral-200"
            >
              schermo intero
            </button>
            <button
              type="button"
              onClick={() => setAnnotating(true)}
              className="h-8 px-2.5 sm:px-3 whitespace-nowrap rounded border border-neutral-500 bg-neutral-950/85 text-xs text-neutral-100 hover:border-neutral-200"
            >
              annota{annotationCount > 0 ? ` · ${annotationCount}` : ""}
            </button>
          </div>
        )}
        {model3dOn && modelInfo?.available && !dest && !annotating && !fullscreen && (
          <Model3dControls
            opacity={modelOpacity}
            onOpacity={setModelOpacity}
            mode={modelMode}
            onMode={setModelMode}
            canRotate={splatOn || !!gridInfo}
            adjust={modelAdjust}
            onAdjust={setModelAdjust}
            onReset={() => {
              setModelAdjust(NO_ADJUST);
              setGridOffset(NO_OFFSET);
              setModelReset((n) => n + 1);
            }}
            status={modelStatus}
            optics={opticsLabel}
          />
        )}
        {fullscreen && versionNumber != null && (
          <FullscreenView
            src={genUrl(photoId, versionNumber)}
            alt={`${photoId} v${versionNumber}`}
            onClose={() => setFullscreen(false)}
          />
        )}
        {annotating && versionNumber != null && (
          <AnnotationLayer
            src={genUrl(photoId, versionNumber)}
            target={{ photo_id: photoId, version_number: versionNumber }}
            title={`${photoId} v${versionNumber}`}
            onClose={() => setAnnotating(false)}
          />
        )}
      </ZoomStage>
      {defectsOn && (
        <DefectList placement="below" marks={agentMarks.marks} note={agentMarks.note} onHover={setActiveDefect} />
      )}
      {versionStrip}
    </div>
  );

  return (
      <EditorRail
          storageKey="darkroom.rail.detail"
          openStepId={openStepId}
          preview={previewNode}
          onReorderStep={reorderStepAt}
          aside={defectsOn ? <DefectList placement="rail" marks={agentMarks.marks} note={agentMarks.note} onHover={setActiveDefect} /> : undefined}
          // La VERSIONE nel titolo, non solo la foto. Il titolo diceva
          // "1 · 1/7": id della foto e sua posizione nella cartella — cioe'
          // due numeri che non cambiano mai mentre si sfogliano le versioni.
          // Quale versione si sta guardando era scritto solo dentro il
          // carosello, che sotto i 1024 px sta in una scheda dell'editor: due
          // tocchi per sapere cosa hai davanti, e nel frattempo si giudica
          // un'immagine senza sapere se e' la v113 o la v128.
          title={
            // La versione PRIMA dell'id: su un telefono il titolo si tronca da
            // destra, e «kaumat-n…» senza numero non dice cosa stai guardando.
            [
              versionLabel ?? (versionNumber != null ? `v${versionNumber}` : null),
              photoId,
              photoNav && photoNav.index >= 0 ? `${photoNav.index + 1}/${photoNav.total}` : null,
            ]
              .filter(Boolean)
              .join(" · ")
          }
          leftAction={
            <div className="flex items-center gap-0.5">
              <Bott weight="quiet" size="s"
                onClick={onExit}
                aria-label="torna alla libreria"
              >
                <IconClose />
              </Bott>
              {photoNav && (
                <>
                  <Bott weight="quiet" size="s"
                    onClick={photoNav.onPrev}
                    disabled={!photoNav.prev}
                    aria-label="foto precedente"
                  >
                    <IconChevronLeft />
                  </Bott>
                  <Bott weight="quiet" size="s"
                    onClick={photoNav.onNext}
                    disabled={!photoNav.next}
                    aria-label="foto successiva"
                  >
                    <IconChevronLeft className="rotate-180" />
                  </Bott>
                </>
              )}
            </div>
          }
          rightAction={
            <div className="flex items-center gap-1.5">
              <Bott weight="quiet" size="s"
                disabled={!canUndo}
                onClick={undo}
                aria-label="annulla"
              >
                <IconUndo />
              </Bott>
              <Bott weight="quiet" size="s"
                disabled={!canRedo}
                onClick={redo}
                aria-label="ripristina"
              >
                <IconRedo />
              </Bott>
              {dirty && <span className="text-[10px] text-amber-400">•</span>}
              {hasGradeOverride && (
                <Bott weight="normal" size="m"
                  disabled={saving}
                  onClick={doReset}
                  aria-label="reset override"
                  title="Reset override"
                >
                  <RotateCcw  aria-hidden />
                  Reset
                </Bott>
              )}
              <Bott weight="normal" size="m"
                disabled={savingGlobal}
                onClick={doSaveGlobal}
                aria-label="salva come grade globale"
                title="Salva questo grade come default per tutto il set (sovrascrive il grade globale — le foto senza override lo erediteranno)"
              >
                <Globe  aria-hidden />
                {savingGlobal ? "…" : "Globale"}
              </Bott>
              <Bott weight="primary" size="m"
                disabled={saving || !dirty}
                onClick={doSave}
              >
                <Save  aria-hidden />
                {saving ? "…" : "Salva"}
              </Bott>
            </div>
          }
          master={{
            enabled: draft.enabled,
            onToggle: (val) => setDraft({ ...draft, enabled: val }),
            info: actionMsg ?? (hasGradeOverride ? "override locale" : "eredita il grade globale"),
          }}
          addable={addableSteps}
          onAdd={(t) => addStep(t as GradeStepType)}
          onClose={onExit}
          groups={mobileGroups}
        />
  );
}
