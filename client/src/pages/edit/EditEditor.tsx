import { Download, History as HistoryIcon, Keyboard, Redo2, Undo2 } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useOutletContext } from "react-router-dom";
import type { OutletCtx } from "../../App";
import { Bott, Title } from "../../ui";
import {
  findItem, followMusic, musicTrack, planDuration, rippleDelete, sourceKey,
  type EditPlan, type SourceInfo,
} from "../../../../shared/editPlan";
import { clipFileUrl, editApi, type Beats, type EditState, type HistoryView, type LibraryClip, type RenderJob } from "./api";
import { usePlanHistory, CLIENT_ID, type PlanLine } from "./usePlanHistory";
import { HISTORY_KEY_HELP, fieldGroup, markCommitted, useHistoryKeys } from "./historyKeys";
import HistoryPanel from "./HistoryPanel";
import EditTimeline, { type CurvePoint, type TimelineApi } from "./EditTimeline";
import EditLibrary, { clipName, clipPayload, type Marks } from "./EditLibrary";
import EditInspector from "./EditInspector";
import { useCurveEditing } from "./curve/useCurveEditing";
import EffectsPanel from "./effects/EffectsPanel";
import { findEffect, removeEffect, type EffectRef } from "../../../../shared/editEffects";
import {
  addClipMark, addMusicMark, durationsOf, listMarks, neighbourMark, removeMark, sameMark, type MarkRef,
} from "../../../../shared/editMarks";
import MarkBar from "./marks/MarkBar";
import AnchorPanel from "./marks/AnchorPanel";
import SourceMonitor, { type SourceApi } from "./SourceMonitor";
import { EditPreview } from "./preview/EditPreview";
import Handle from "../video/Handle";
import { timecode } from "../video/time";
import {
  clampSize, monitorPlacement, sideMonitorMax, sidePicture, sideRow, INSPECTOR_DEFAULT, INSPECTOR_MAX, INSPECTOR_MIN, MIN_MONITOR,
} from "../video/layout";
import {
  KEY_HELP, addFromLibrary, applyCommand, clock, fitPps, keyCommand, shuttle, stepVerb, transportTime, trackEnd,
  type Command, type DragPayload,
} from "./logic";

/**
 * The montage editor for projects with an `edit.json` (the drago): library, source and
 * program monitors, inspector and a timeline in seconds. The plan lives in an undo
 * history; every change is saved with a 400 ms debounce, and "Esporta" renders it on the
 * server (ffmpeg) into a new clip of the project.
 *
 * The program time belongs to this component: the preview (track C) only advances it
 * while playing, through `onTime`.
 */

const KEY_LEFT = "darkroom.edit.libraryWidth";
const KEY_RIGHT = "darkroom.edit.inspectorWidth";
const KEY_MONITOR = "darkroom.edit.side.monitorWidth";
const KEY_SIDE_INSPECTOR = "darkroom.edit.side.inspectorWidth";
const KEY_HEIGHT = "darkroom.edit.timelineHeight";
const DEFAULT_LEFT = 230;
const DEFAULT_RIGHT = 320;
// 220 + the 30 px mark bar on top = the 250 the timeline block had before the bar: the rows
// above (inspector with the curve at 1280x800) keep the height they were laid out for.
const DEFAULT_TIMELINE = 220;
/** The timeline is never shorter than this: ruler and the video track stay readable. */
const MIN_TIMELINE = 150;
/** Height of the transport bar under the picture in the side column (the tabs sit in the
 *  header row, so they are counted by the measured header height). */
const SIDE_TRANSPORT = 34;
/** The mark bar on top of the timeline (marks/MarkBar): always on view. */
const MARK_BAR = 30;
const SAVE_DEBOUNCE = 400;
/** How often the open editor checks whether the plan changed elsewhere. */
const LIVE_POLL = 1000;

function read(key: string, fallback: number, min: number): number {
  const v = Number(localStorage.getItem(key));
  return Number.isFinite(v) && v >= min ? v : fallback;
}

/** The plan without the server-owned revision: what "changed" is measured on. */
const body = (p: EditPlan) => JSON.stringify({ ...p, revision: undefined });

type SaveState = { kind: "saved" | "pending" | "saving" | "error"; error?: string };

export default function EditEditor({ initial }: { initial: EditState }) {
  const ctx = useOutletContext<OutletCtx | undefined>();
  useEffect(() => {
    ctx?.setFlush?.(true);
    return () => ctx?.setFlush?.(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const history = usePlanHistory(initial.plan);
  /** The plan while a curve point is being dragged: what the screen shows, not yet history. */
  const [draft, setDraft] = useState<EditPlan | null>(null);
  const plan = history.plan;
  /** What the timeline, the preview and the inspector draw: the draft during a drag. */
  const view = draft ?? plan;
  const [sources, setSources] = useState<Record<string, SourceInfo | null>>(initial.sources);
  const [library, setLibrary] = useState(initial.library);
  const [beats, setBeats] = useState<Beats | null>(null);
  const [time, setTime] = useState(0);
  const [rate, setRate] = useState(0);
  const playing = rate !== 0;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [curvePoint, setCurvePoint] = useState<CurvePoint | null>(null);
  /** The effect picked on the timeline or in the inspector: Canc removes it. */
  const [effect, setEffect] = useState<EffectRef | null>(null);
  const pickEffect = (ref: EffectRef | null) => {
    setEffect(ref);
    if (ref) { setSelectedId(ref.itemId); setCurvePoint(null); setMark(null); }
  };
  /** The mark picked on the timeline or the bar: Canc removes it, the bar shows its card. */
  const [mark, setMark] = useState<MarkRef | null>(null);
  const pickMark = (ref: MarkRef | null) => {
    setMark(ref);
    if (ref) { setEffect(null); setCurvePoint(null); if (ref.kind === "clip") setSelectedId(ref.itemId); }
  };
  const [snap, setSnap] = useState(true);
  const [pps, setPps] = useState<number | null>(null);
  const [help, setHelp] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null);
  const [monitor, setMonitor] = useState<"program" | "source">("program");
  const [sourceClip, setSourceClip] = useState<LibraryClip | null>(null);
  const [marks, setMarks] = useState<Marks>({});
  const sourceApi = useRef<SourceApi>(null);
  const [save, setSave] = useState<SaveState>({ kind: "saved" });
  /** What the server holds: the plan's content and the history step it is. */
  const saved = useRef({ body: body(initial.plan), head: history.head });
  /** Bumped when a save lands: the save effect looks again (the plan may have moved meanwhile). */
  const [saveTick, setSaveTick] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [job, setJob] = useState<RenderJob | null>(null);
  const [jobError, setJobError] = useState<string | null>(null);

  const fps = plan.fps;
  const duration = planDuration(view);
  const sourceDuration = useMemo(() => durationsOf(sources), [sources]);
  const say = (text: string, error = false) => setStatus({ text, error });

  // ---- data that comes after the plan -----------------------------------------------
  // The analysis is measured on the music clips: any cut, move or trim of them asks again.
  const musicClips = musicTrack(plan)?.items ?? [];
  const musicKey = musicClips.length
    ? `${JSON.stringify(musicClips.map((i) => [i.source, i.in, i.out, i.start, i.speed]))}@${Math.round(duration * fps)}`
    : "";
  useEffect(() => {
    if (!musicKey) { setBeats(null); return; }
    let gone = false;
    // The analysis reads the SAVED plan: wait for the save that carries this offset.
    const t = setTimeout(() => { editApi.beats().then((b) => { if (!gone) setBeats(b); }).catch(() => {}); }, 700);
    return () => { gone = true; clearTimeout(t); };
  }, [musicKey]);

  /** Sources a new piece brought in are measured by the server: ask for them again. */
  const refreshSources = useCallback(async () => {
    try {
      const s = await editApi.get();
      setSources(s.sources);
      setLibrary(s.library);
    } catch { /* the next save will try again */ }
  }, []);

  // ---- saving ------------------------------------------------------------------------
  const inFlight = useRef<Promise<void> | null>(null);
  const doSave = useCallback(async () => {
    const h = live.current.history;
    const p = h.plan;
    const sent = h.pending();
    setSave({ kind: "saving" });
    const run = (async () => {
      try {
        const r = await editApi.save(p, { head: sent.head, steps: sent.steps }, CLIENT_ID);
        saved.current = { body: body(p), head: sent.head };
        h.ack(sent);
        if (typeof r.plan?.revision === "number") revision.current = r.plan.revision;
        setSave((s) => (s.kind === "saving" ? { kind: "saved" } : s));
        const known = (r: string | number) => sourceKey(r) in sourcesRef.current;
        if (p.tracks.some((t) => t.items.some((i) => !known(i.source)))) {
          void refreshSources();
        }
      } catch (e) {
        setSave({ kind: "error", error: e instanceof Error ? e.message : String(e) });
      }
    })();
    inFlight.current = run;
    await run;
    inFlight.current = null;
    // An undo pressed while this save was on the way left the plan elsewhere: look again.
    setSaveTick((t) => t + 1);
  }, [refreshSources]);
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;

  // ---- following a plan changed elsewhere ---------------------------------------------
  // An agent (or another window) that writes the plan must show up here live, as one
  // undoable step. Local edits not yet saved win: we only adopt while in sync.
  // Every change of the plan, wherever it comes from, is a step of the history the server
  // keeps (`server/editHistory.ts`): here it is read at opening and re-read when it moved.
  const revision = useRef(initial.plan.revision ?? 0);
  const live = useRef({ plan, draft, history });
  live.current = { plan, draft, history };
  /** In step with the server: same plan, same step, nothing made here still to send. */
  const inSync = () => {
    const h = live.current.history;
    return body(h.plan) === saved.current.body && h.head === saved.current.head && !h.hasDirty();
  };
  const takeServerLine = useCallback((v: HistoryView) => {
    if (!v.steps.length) return;
    const line: PlanLine = { steps: v.steps, head: v.head ?? v.steps.at(-1)!.id, dropped: v.dropped.map((d) => ({ ...d, plan: undefined as unknown as EditPlan })) };
    const headPlan = line.steps.find((s) => s.id === line.head)!.plan;
    saved.current = { body: body(headPlan), head: line.head! };
    live.current.history.adopt(line);
    setDroppedMeta(v.dropped);
  }, []);
  const [droppedMeta, setDroppedMeta] = useState<HistoryView["dropped"]>([]);
  // Opening: the history the server kept (survives a reload, holds the agents' steps).
  useEffect(() => {
    let gone = false;
    editApi.history().then((v) => { if (!gone) takeServerLine(v); }).catch(() => {
      // A server without the history: undo still works in this window, saving goes on.
      live.current.history.opening.current = false;
      setSaveTick((t) => t + 1);
    });
    return () => { gone = true; };
  }, [takeServerLine]);
  useEffect(() => {
    let busy = false;
    const t = setInterval(async () => {
      if (busy || inFlight.current || live.current.history.opening.current) return;
      if (live.current.draft || !inSync()) return;
      busy = true;
      try {
        const remote = await editApi.revision();
        if (remote.revision === revision.current && remote.head === saved.current.head) return;
        const [s, v] = await Promise.all([editApi.get(), editApi.history()]);
        // Re-check: the person may have edited while we were asking.
        if (live.current.draft || !inSync() || inFlight.current) return;
        revision.current = s.plan.revision ?? remote.revision;
        if (v.head === saved.current.head) return;
        setSources(s.sources);
        setLibrary(s.library);
        takeServerLine(v);
        setStatus({ text: "piano aggiornato da fuori (un agente o un'altra finestra): ⌘Z per tornare indietro" });
      } catch { /* next tick */ } finally {
        busy = false;
      }
    }, LIVE_POLL);
    return () => clearInterval(t);
  }, [takeServerLine]);

  useEffect(() => {
    if (history.opening.current) return;
    if (inSync()) {
      setSave((s) => (s.kind === "pending" ? { kind: "saved" } : s));
      return;
    }
    if (inFlight.current) return; // its end bumps saveTick and brings us back here
    setSave({ kind: "pending" });
    const t = setTimeout(() => void doSave(), SAVE_DEBOUNCE);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan, history.head, saveTick, doSave]);

  /** Save now (before an export, on "Riprova"). */
  const flush = useCallback(async () => {
    if (inFlight.current) await inFlight.current;
    if (!inSync()) await doSave();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doSave]);

  // Leaving with unsaved edits: the browser asks.
  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => { if (!inSync()) e.preventDefault(); };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- export --------------------------------------------------------------------------
  useEffect(() => {
    if (!job || job.status === "done" || job.status === "error") return;
    const t = setInterval(async () => {
      try {
        const r = await editApi.renderStatus();
        const j = r.jobs.find((x) => x.id === job.id);
        if (j) {
          setJob(j);
          if (j.status === "done") void refreshSources();
        }
      } catch { /* keep polling */ }
    }, 700);
    return () => clearInterval(t);
  }, [job, refreshSources]);

  const exportPlan = async () => {
    setJobError(null);
    try {
      await flush();
      if (!inSync()) throw new Error("il piano non è salvato: correggi l'errore e riprova");
      const r = await editApi.render();
      setJob(r.job);
    } catch (e) {
      setJobError(e instanceof Error ? e.message : String(e));
    }
  };

  // ---- edits ----------------------------------------------------------------------------
  /**
   * Every gesture is one named step: a drag, a key, a drop, a click. What belongs to the
   * song (its marks, the beat grid) follows the music clips the gesture moved (`followMusic`).
   */
  const apply = useCallback((next: EditPlan, what: string) => {
    history.set(followMusic(history.plan, next), { label: what });
    say(what);
  }, [history]);
  /** A whole plan put back as it was (a restored step): nothing follows. */
  const applyAsIs = useCallback((next: EditPlan, what: string) => {
    history.set(next, { label: what });
    say(what);
  }, [history]);
  /** The inspector: a number typed digit by digit in one field is ONE step, closed when
   *  the field loses the focus; a checkbox or a button is a step per click. */
  const applyMerged = useCallback((next: EditPlan, what: string) => {
    const el = document.activeElement;
    const it = selectedRef.current ? findItem(next, selectedRef.current) : null;
    const label = it && !what.includes("«") ? `${what} su «${it.label ?? it.id}»` : what;
    history.set(followMusic(history.plan, next), { label, group: fieldGroup(el) });
    markCommitted(el);
    say(label);
  }, [history]);
  const selectedRef = useRef<string | null>(null);
  /** The speed curve: one editor for the inspector's graph and the timeline piece. */
  const curveEdit = useCurveEditing({
    plan, sources, commit: apply, onDraft: setDraft, onError: (m) => say(m, true),
    setPoint: (cp) => { setCurvePoint(cp); if (cp) setEffect(null); },
  });

  const onDropPayload = (payload: DragPayload, t: number, trackId: string | null) => {
    const r = addFromLibrary(plan, payload, t, trackId ?? undefined);
    if (!r.ok) { say(r.error, true); return; }
    apply(r.plan, `aggiunto «${findItem(r.plan, r.selectedId!)?.label}» a ${timecode(t, fps)}`);
    setSelectedId(r.selectedId ?? null);
  };

  const insertFromSource = () => {
    if (!sourceClip) return;
    const payload = clipPayload(sourceClip, marks);
    const v = plan.tracks.find((x) => x.kind === "video");
    let r = addFromLibrary(plan, payload, time, v?.id);
    // No room at the playhead: at the end of the track instead of nowhere.
    if (!r.ok && v) r = addFromLibrary(plan, payload, trackEnd(plan, v.id), v.id);
    if (!r.ok) { say(r.error, true); return; }
    const it = findItem(r.plan, r.selectedId!)!;
    apply(r.plan, `aggiunto «${it.label}» a ${timecode(it.start, fps)}`);
    setSelectedId(r.selectedId ?? null);
  };

  const run = (cmd: Command) => {
    const r = applyCommand(plan, cmd, {
      time, selectedId, sourceDuration: (ref) => sources[sourceKey(ref)]?.duration,
    });
    if (!r.ok) { say(r.error, true); return; }
    // Named after the piece it acted on: «tagliata la musica a 0:05.20».
    const id = r.selectedId ?? selectedId;
    const on = (verb: string) => (id && findItem(plan, id) ? stepVerb(plan, id, verb) : verb);
    const label: Record<string, string> = {
      split: `${on("tagliato")} a ${clock(time)}`, rippleTrimStart: `${on("rifilato")}: tolto l'inizio fino a ${clock(time)}`,
      rippleTrimEnd: `${on("rifilato")}: tolta la fine da ${clock(time)}`,
      rippleDelete: selectedId && findItem(plan, selectedId) ? `${stepVerb(plan, selectedId, "eliminato")}, buco chiuso` : "chiuso il buco",
      markIn: `${on("rifilato")}: inizio a ${clock(time)}`, markOut: `${on("rifilato")}: fine a ${clock(time)}`,
    };
    apply(r.plan, label[cmd.kind] ?? cmd.kind);
    if (r.time !== undefined) setTime(r.time);
    if (r.selectedId !== undefined) setSelectedId(r.selectedId);
  };

  /** M / ⇧M: a mark at the playhead, picked so it can be named right away. */
  const addMark = (clip: boolean) => {
    try {
      const r = clip ? addClipMark(plan, time) : addMusicMark(plan, time);
      const made = listMarks(r.plan).find((m) => sameMark(m.ref, r.ref))!;
      apply(r.plan, `${clip ? "mark di clip" : "mark"} «${made.label}» a ${timecode(time, fps)}`);
      pickMark(r.ref);
    } catch (e) {
      say(e instanceof Error ? e.message : String(e), true);
    }
  };

  // ---- layout ----------------------------------------------------------------------------
  const shell = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLElement>(null);
  const [shellH, setShellH] = useState(700);
  const [shellW, setShellW] = useState(1200);
  const [headerH, setHeaderH] = useState(44);
  /** The status line under the header: its own height, kept out of the monitor's sizing. */
  const statusBox = useRef<HTMLDivElement>(null);
  const [statusH, setStatusH] = useState(0);
  /** Bottom padding of the page this editor takes for itself (see measure). */
  const [claim, setClaim] = useState(0);
  useLayoutEffect(() => {
    const measure = () => {
      const el = shell.current;
      if (!el) return;
      const parent = el.parentElement;
      const pad = parent ? parseFloat(getComputedStyle(parent).paddingBottom) || 0 : 0;
      // The page keeps 4.5rem at the bottom for the phone's tab bar, which is hidden from
      // md up: on a desktop that band was empty, height the vertical player could use.
      const below = window.matchMedia("(min-width: 768px)").matches ? Math.min(pad, 8) : pad;
      setClaim(pad - below);
      setShellH(Math.max(360, window.innerHeight - el.getBoundingClientRect().top - below));
      setShellW(el.getBoundingClientRect().width);
      if (header.current) setHeaderH(Math.ceil(header.current.getBoundingClientRect().height));
      setStatusH(statusBox.current ? Math.ceil(statusBox.current.getBoundingClientRect().height) : 0);
    };
    measure();
    window.addEventListener("resize", measure);
    const ro = new ResizeObserver(measure);
    if (shell.current?.parentElement) ro.observe(shell.current.parentElement);
    if (header.current) ro.observe(header.current);
    if (statusBox.current) ro.observe(statusBox.current);
    return () => { window.removeEventListener("resize", measure); ro.disconnect(); };
  }, []);

  const narrow = shellW < 760;
  const side = !narrow && monitorPlacement(plan.width, plan.height) === "side";
  const aspect = plan.width / plan.height;
  const [hTimeline, setHTimeline] = useState(() => read(KEY_HEIGHT, DEFAULT_TIMELINE, MIN_TIMELINE));
  const [wLeft, setWLeft] = useState(() => read(KEY_LEFT, DEFAULT_LEFT, 160));
  const [wRight, setWRight] = useState(() => read(KEY_RIGHT, DEFAULT_RIGHT, 240));
  const [wSideInspector, setWSideInspector] = useState(() => read(KEY_SIDE_INSPECTOR, INSPECTOR_DEFAULT, INSPECTOR_MIN));
  const [wMonitor, setWMonitor] = useState<number | null>(() => {
    const v = Number(localStorage.getItem(KEY_MONITOR));
    return Number.isFinite(v) && v >= MIN_MONITOR ? v : null;
  });
  const H_HANDLE = 6;
  const bodyH = shellH - headerH - statusH;
  const topH = Math.max(170, bodyH - H_HANDLE - hTimeline - MARK_BAR);
  const timelineLimit = (v: number) => Math.max(MIN_TIMELINE, Math.min(bodyH - H_HANDLE - MARK_BAR - 170, v));
  // The side column runs the whole height of the editor; its tabs sit in the header row, on
  // the same line, and the picture starts right under them. A vertical picture is bound by
  // the height, so the column opens where the picture fills it: the width the inspector's
  // ceiling frees is worth something only to a taller player. The handle makes it narrower
  // (for a wider library), the size is remembered and a double click comes back here.
  const sideControls = headerH + SIDE_TRANSPORT;
  const monitorMax = sideMonitorMax(shellH, shellW, aspect, sideControls);
  const monitorW = clampSize(wMonitor ?? monitorMax, MIN_MONITOR, monitorMax);
  const picture = sidePicture(monitorW, shellH, aspect, sideControls);
  const store = (k: string) => (v: number) => localStorage.setItem(k, String(Math.round(v)));
  const reset = (k: string, set: () => void) => () => { localStorage.removeItem(k); set(); };

  // Timeline width (for "fit"): everything left of the side monitor.
  const timelineW = narrow ? shellW : side ? shellW - monitorW - 5 : shellW;
  // Side layout: the inspector at its own width (with a ceiling), the library the rest.
  const row = sideRow(timelineW, wSideInspector);
  // "Fit" follows the committed plan, not the draft: the zoom must not breathe under the
  // hand while a curve point is dragged and the piece stretches.
  const fit = fitPps(planDuration(plan), timelineW - 58);
  // Never wider than "the whole plan": a plan that got shorter pulls an old zoom along.
  const zoomPps = Math.max(fit, pps ?? fit);
  const timelineApi = useRef<TimelineApi | null>(null);

  // ---- keys -----------------------------------------------------------------------------
  const keyState = useRef({ run, plan, time, monitor, rate, curvePoint, selectedId, curveEdit, effect, mark, addMark });
  keyState.current = { run, plan, time, monitor, rate, curvePoint, selectedId, curveEdit, effect, mark, addMark };
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      const cmd = keyCommand(e);
      if (!cmd) return;
      e.preventDefault();
      const s = keyState.current;
      const src = s.monitor === "source" ? sourceApi.current : null;
      switch (cmd.kind) {
        case "playPause":
          if (src) src.togglePlay();
          else setRate((r) => (r === 0 ? 1 : 0));
          return;
        case "shuttle":
          if (src) src.shuttle(cmd.key);
          else setRate((r) => shuttle(r, cmd.key));
          return;
        case "step": case "cut": case "home": case "end": {
          if (src) {
            if (cmd.kind === "step") src.step(cmd.frames);
            else if (cmd.kind === "home") src.home();
            else if (cmd.kind === "end") src.end();
            return;
          }
          setRate(0);
          const t = transportTime(s.plan, cmd, s.time);
          if (t !== null) setTime(t);
          return;
        }
        case "markIn": case "markOut":
          if (src) { cmd.kind === "markIn" ? src.markIn() : src.markOut(); return; }
          s.run(cmd);
          return;
        case "addMark": s.addMark(cmd.clip); return;
        case "markNav": {
          setRate(0);
          const t = neighbourMark(s.plan, s.time, cmd.dir);
          if (t === null) say(cmd.dir > 0 ? "nessun mark dopo la testina" : "nessun mark prima della testina");
          else {
            setTime(t);
            const at = listMarks(s.plan).find((m) => m.frame === Math.round(t * s.plan.fps));
            if (at) setMark(at.ref);
          }
          return;
        }
        case "rippleDelete": {
          // A picked mark: ⌫ takes the mark away (and its anchors), never the piece.
          if (s.mark) {
            try {
              const m = listMarks(s.plan).find((x) => sameMark(x.ref, s.mark));
              const label = `eliminato il mark «${m?.label ?? ""}»`;
              history.set(removeMark(s.plan, s.mark), { label });
              say(label);
              setMark(null);
            } catch (err) {
              say(err instanceof Error ? err.message : String(err), true);
            }
            return;
          }
          // A picked effect: ⌫ takes the effect away, never the piece.
          if (s.effect) {
            try {
              const found = findEffect(s.plan, s.effect);
              const label = found ? `eliminato ${found.mark.name} da «${found.item.label ?? found.item.id}»` : "eliminato l'effetto";
              history.set(removeEffect(s.plan, s.effect), { label });
              say(label);
              setEffect(null);
            } catch (err) {
              say(err instanceof Error ? err.message : String(err), true);
            }
            return;
          }
          // A picked point of the curve: ⌫ takes the point away, never the piece.
          const cp = s.curvePoint;
          if (cp && cp.id === s.selectedId) {
            s.curveEdit.remove(cp.id, cp.index);
            return;
          }
          s.run(cmd);
          return;
        }
        case "split": case "rippleTrimStart": case "rippleTrimEnd":
          s.run(cmd);
          return;
        case "zoom": timelineApi.current?.zoomStep(cmd.dir); return;
        case "fit": setPps(null); return;
        case "toggleSnap": setSnap((v) => { say(v ? "aggancio spento" : "aggancio acceso"); return !v; }); return;
        // Taken earlier by useHistoryKeys (capture phase); kept so the map stays whole.
        case "undo": undoRef.current(); return;
        case "redo": redoRef.current(); return;
        case "help": setHelp((h) => !h); return;
        case "escape":
          setHelp(false);
          // First Esc lets go of the mark, the effect or the curve point, the second of the piece.
          if (s.mark) setMark(null);
          else if (s.effect) setEffect(null);
          else if (s.curvePoint) setCurvePoint(null);
          else setSelectedId(null);
          return;
        case "toggleMonitor": setMonitor((m) => (m === "source" || !sourceClip ? "program" : "source")); return;
      }
    };
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, [history, sourceClip]);

  // ---- undo, redo, history ----------------------------------------------------------------
  /** A curve point being dragged is not a step yet: undo waits for the release. */
  const undo = () => {
    if (live.current.draft) return;
    const off = history.undo();
    say(off ? `annullato: ${off.label}` : "niente da annullare");
  };
  const redo = () => {
    if (live.current.draft) return;
    const on = history.redo();
    say(on ? `rifatto: ${on.label}` : "niente da rifare");
  };
  const jump = (id: string) => {
    if (live.current.draft || id === history.head) return;
    const to = history.line.steps.find((s) => s.id === id);
    history.jump(id);
    if (to) say(`tornato a: ${to.label}`);
  };
  /** A dropped step comes back as a new step on top of the one on screen. */
  const restore = async (id: string, label: string) => {
    try {
      const local = history.line.dropped.find((d) => d.id === id)?.plan;
      const p = local ?? (await editApi.step(id)).plan;
      applyAsIs({ ...p, revision: plan.revision }, `ripristinato: ${label}`);
    } catch (e) {
      say(e instanceof Error ? e.message : String(e), true);
    }
  };
  const undoRef = useRef(undo);
  undoRef.current = undo;
  const redoRef = useRef(redo);
  redoRef.current = redo;
  useHistoryKeys({
    undo: () => undoRef.current(),
    redo: () => redoRef.current(),
    panel: () => setHistoryOpen((o) => !o),
    leaveField: () => history.closeGroup(),
  });
  const undoTitle = history.undoLabel ? `Annulla: ${history.undoLabel}  ⌘Z` : "niente da annullare";
  const redoTitle = history.redoLabel ? `Rifai: ${history.redoLabel}  ⇧⌘Z` : "niente da rifare";
  const historyButtons = (
    <>
      <Bott size="s" weight="quiet" disabled={!history.canUndo} onClick={undo} title={undoTitle} aria-label="annulla" data-testid="undo">
        <Undo2 aria-hidden />
      </Bott>
      <Bott size="s" weight="quiet" disabled={!history.canRedo} onClick={redo} title={redoTitle} aria-label="rifai" data-testid="redo">
        <Redo2 aria-hidden />
      </Bott>
      <Bott size="s" weight="quiet" active={historyOpen} onClick={() => setHistoryOpen((o) => !o)}
            title="tutti i passi dalla nascita del piano: clic su uno per tornarci  H" data-testid="history-toggle">
        <HistoryIcon aria-hidden />cronologia
      </Bott>
    </>
  );
  const droppedList = history.line.dropped.map((d) => {
    const meta = droppedMeta.find((m) => m.id === d.id);
    return { ...d, duration: d.plan ? planDuration(d.plan) : meta?.duration ?? 0, pieces: meta?.pieces ?? 0 };
  });
  // The panel sits exactly on the library's slot: while it is open the slot widens to
  // the panel, so nothing else (inspector, monitor) is covered or cut.
  const libraryW = side ? row.library : wLeft;
  const leftW = historyOpen && !narrow ? Math.max(libraryW, 320) : libraryW;
  const historyPanel = historyOpen && (
    <HistoryPanel line={history.line} dropped={droppedList} top={headerH} onJump={jump}
                  height={narrow ? undefined : topH} width={narrow ? Math.min(360, shellW) : leftW}
                  onRestore={(id, label) => void restore(id, label)} onClose={() => setHistoryOpen(false)} />
  );

  // A selection that the plan no longer has (undo, delete) is dropped.
  useEffect(() => { if (selectedId && !findItem(plan, selectedId)) setSelectedId(null); }, [plan, selectedId]);
  // The curve point belongs to the selected piece, and must still exist (undo, preset).
  useEffect(() => {
    if (!curvePoint) return;
    const it = curvePoint.id === selectedId ? findItem(plan, curvePoint.id) : null;
    const n = it ? (it.speedCurve?.length ?? 2) : 0;
    if (curvePoint.index >= n) setCurvePoint(null);
  }, [plan, selectedId, curvePoint]);

  // The picked mark must still exist (undo, delete).
  useEffect(() => {
    if (mark && !listMarks(plan).some((m) => sameMark(m.ref, mark))) setMark(null);
  }, [plan, mark]);

  // The picked effect belongs to the selected piece, and must still exist (undo, delete).
  useEffect(() => {
    if (effect && (effect.itemId !== selectedId || !findEffect(plan, effect))) setEffect(null);
  }, [plan, selectedId, effect]);

  const selected = selectedId ? findItem(view, selectedId) : null;
  selectedRef.current = selectedId;
  const knownSources = useMemo(() => {
    const out: Record<string, SourceInfo> = {};
    for (const [k, v] of Object.entries(sources)) if (v) out[k] = v;
    return out;
  }, [sources]);

  // ---- pieces of the layout ---------------------------------------------------------
  const libraryPanel = (
    <aside className="shrink-0 min-w-0 border-r border-neutral-900" style={narrow ? { height: 320 } : { width: leftW }}>
      <EditLibrary library={library} plan={plan} marks={marks} sourceId={monitor === "source" ? sourceClip?.id ?? null : null}
                   openClip={(c) => { setSourceClip(c); setMonitor("source"); say(`${clipName(c)} nel monitor sorgente: I e O per ingresso e uscita`); }} />
    </aside>
  );
  const inspectorPanel = (
    <aside className={`${narrow ? "flex-1" : "shrink-0"} min-w-0 overflow-y-auto`}
           style={narrow ? undefined : { width: side ? row.inspector : wRight }} data-testid="edit-inspector-panel">
      <EditInspector plan={view} item={selected} sources={sources} apply={applyMerged} onError={(m) => say(m, true)}
                     curve={{ edit: curveEdit, time, onSeek: (t) => { setRate(0); setTime(t); }, point: curvePoint, setPoint: setCurvePoint }}
                     onDelete={() => { if (selected) { apply(rippleDelete(plan, selected.id), `${stepVerb(plan, selected.id, "eliminato")}, buco chiuso`); setSelectedId(null); } }} />
      {selected && view.tracks.some((t) => t.kind === "video" && t.items.some((i) => i.id === selected.id)) && (
        <AnchorPanel plan={view} item={selected} sourceDuration={sourceDuration} apply={apply} onError={(m) => say(m, true)}
                     onPick={(ref) => { pickMark(ref); const m = listMarks(plan).find((x) => sameMark(x.ref, ref)); if (m?.frame != null) { setRate(0); setTime(m.frame / fps); } }} />
      )}
      {/* Flash, zoom and dissolve are picture effects: an audio piece has its fades in the inspector. */}
      {selected && view.tracks.find((t) => t.items.some((i) => i.id === selected.id))?.kind === "video" && (
        <EffectsPanel plan={view} item={selected} time={time} selected={effect} onSelect={pickEffect}
                      onSeek={(t) => { setRate(0); setTime(t); }} apply={apply} applyField={applyMerged} onError={(m) => say(m, true)} />
      )}
    </aside>
  );

  const B = "px-1.5 py-0.5 rounded-sm border border-neutral-800 text-neutral-400 hover:text-neutral-100 hover:border-neutral-600";
  const seekTo = (t: number) => { setRate(0); setTime(Math.max(0, Math.min(duration, t))); };
  const transport = (
    <div className="mt-1.5 flex items-center gap-1 text-[10.5px] justify-center flex-wrap" data-testid="program-transport">
      <button className={B} title="taglio prima  ⇧←" onClick={() => seekTo(transportTime(plan, { kind: "cut", dir: -1 }, time) ?? 0)}>⏮</button>
      <button className={B} title="un fotogramma indietro  ←" onClick={() => seekTo(time - 1 / fps)}>◀|</button>
      <button className={`${B} w-8`} title="spazio" onClick={() => setRate((r) => (r === 0 ? 1 : 0))}>{playing ? "❚❚" : "▶"}</button>
      <button className={B} title="un fotogramma avanti  →" onClick={() => seekTo(time + 1 / fps)}>|▶</button>
      <button className={B} title="taglio dopo  ⇧→" onClick={() => seekTo(transportTime(plan, { kind: "cut", dir: 1 }, time) ?? duration)}>⏭</button>
      <span className="ml-1.5 tabular-nums text-neutral-100 text-[11.5px] tracking-tight" data-testid="program-time">{timecode(time, fps)}</span>
      <span className="tabular-nums text-neutral-400">/ {timecode(duration, fps)}</span>
      {rate !== 0 && rate !== 1 && <span className="text-sky-300 tabular-nums">{rate > 0 ? "▶▶" : "◀◀"} {Math.abs(rate)}x</span>}
    </div>
  );

  const monitorSwitch = (
    <div className={`w-full flex items-center gap-1 text-[10.5px] ${side ? "" : "mb-1.5"}`} role="tablist" aria-label="monitor">
      <button role="tab" aria-selected={monitor === "program"} onClick={() => setMonitor("program")}
              className={`px-2 py-0.5 rounded-sm border ${monitor === "program" ? "border-orange-500/70 text-orange-200 bg-orange-950/30" : "border-neutral-800 text-neutral-400 hover:text-neutral-100"}`}>
        ● programma
      </button>
      <button role="tab" aria-selected={monitor === "source"} disabled={!sourceClip}
              onClick={() => sourceClip && setMonitor("source")}
              title={sourceClip ? "la clip aperta dalla libreria" : "doppio clic su una clip della libreria per aprirla qui"}
              className={`px-2 py-0.5 rounded-sm border truncate ${monitor === "source" ? "border-sky-500/70 text-sky-200 bg-sky-950/40" : "border-neutral-800 text-neutral-400 hover:text-neutral-100 disabled:opacity-50"}`}>
        ● sorgente{sourceClip ? `: ${clipName(sourceClip)}` : ""}
      </button>
    </div>
  );

  const monitorBody = (
    <>
      {monitor === "source" && sourceClip ? (
        <SourceMonitor clip={sourceClip} fps={fps} marks={marks} setMarks={setMarks} onInsert={insertFromSource} api={sourceApi}
                       aspect={sourceClip.width && sourceClip.height ? `${sourceClip.width} / ${sourceClip.height}` : "9 / 16"} />
      ) : (
        <>
          <div className={`${side ? "shrink" : "flex-1"} min-h-0 w-full flex items-center justify-center`}
               style={side ? { height: picture.height } : undefined}>
            <EditPreview
              plan={view} sources={knownSources} time={time} playing={playing} rate={rate || 1}
              onTime={setTime} onEnded={() => setRate(0)}
              className="max-h-full max-w-full border border-neutral-800 rounded-sm h-full"
            />
          </div>
          {transport}
        </>
      )}
    </>
  );
  // Side: the tabs in a bar exactly as tall as the header, so its bottom line runs on
  // across the column; the picture starts right under it, no empty band above.
  const monitorPanel = side ? (
    <main className="shrink-0 flex flex-col min-h-0" style={{ width: monitorW }} data-testid="edit-monitor" data-monitor={monitor}>
      <div className="shrink-0 flex items-center px-2 border-b border-neutral-800" style={{ height: headerH }}
           data-testid="monitor-tabs-bar">
        {monitorSwitch}
      </div>
      <div className="flex-1 min-h-0 flex flex-col items-center px-2 py-1.5">{monitorBody}</div>
    </main>
  ) : (
    <main className={`${narrow ? "shrink-0" : "flex-1 min-w-0"} flex flex-col items-center justify-center px-2 py-1.5 min-h-0`}
          style={narrow ? { height: Math.min(560, shellW / aspect + 110) } : undefined}
          data-testid="edit-monitor" data-monitor={monitor}>
      {monitorSwitch}
      {monitorBody}
    </main>
  );

  const timelinePanel = (
    <div className="shrink-0 min-h-0 flex flex-col" style={{ height: (narrow ? 280 : hTimeline) + MARK_BAR }}>
      <MarkBar plan={view} time={time} selected={mark} sourceDuration={sourceDuration} onSelect={pickMark}
               onSeek={(t) => { setRate(0); setTime(t); }} onAdd={addMark} apply={apply} onError={(m) => say(m, true)} />
      <div className="flex-1 min-h-0">
      <EditTimeline
        plan={view} sources={sources} beats={beats} time={time} playing={playing} pps={zoomPps} snap={snap}
        selectedId={selectedId} onSelect={(id) => { setSelectedId(id); setCurvePoint(null); setEffect(null); setMark(null); }}
        curvePoint={curvePoint} curveEdit={curveEdit} scalePlan={draft ? plan : undefined}
        effect={effect} onEffect={pickEffect} onDraft={setDraft}
        onSeek={(t) => { setRate(0); setTime(t); }}
        onChange={apply} onError={(m) => say(m, true)} onDropPayload={onDropPayload}
        fitPps={fit} onPps={setPps} api={timelineApi}
        mark={mark} onMark={pickMark} sourceDuration={sourceDuration}
      />
      </div>
    </div>
  );

  const saveBadge = save.kind === "error" ? (
    <span className="flex items-center gap-1.5 text-[11px] text-rose-300" data-testid="save-state" data-state="error" title={save.error}>
      <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
      non salvato: <span className="max-w-[260px] truncate">{save.error}</span>
      <Bott size="s" onClick={() => void flush()}>riprova</Bott>
    </span>
  ) : (
    <span className="flex items-center gap-1.5 text-[11px] text-neutral-400" data-testid="save-state" data-state={save.kind}>
      <span className={`w-1.5 h-1.5 rounded-full ${save.kind === "saved" ? "bg-emerald-500" : "bg-amber-400 animate-pulse"}`} />
      {save.kind === "saved" ? "salvato" : "salvataggio…"}
    </span>
  );

  const exportBox = job && (
    <span className="flex items-center gap-1.5 text-[11px] tabular-nums" data-testid="export-state" data-state={job.status}>
      {job.status === "done" && job.clipId !== null ? (
        <a href={clipFileUrl(job.clipId)} target="_blank" rel="noreferrer" className="text-emerald-300 hover:text-emerald-200 underline-offset-2 hover:underline">
          esportato: clip {job.clipId} ↗
        </a>
      ) : job.status === "error" ? (
        <span className="text-rose-300" title={job.error ?? ""}>export fallito: {job.error}</span>
      ) : (
        <>
          <span className="w-24 h-1.5 bg-neutral-800 rounded-full overflow-hidden">
            <span className="block h-full bg-orange-400" style={{ width: `${job.frames ? (job.framesDone / job.frames) * 100 : 0}%` }} />
          </span>
          <span className="text-neutral-300">{job.status === "queued" ? "in coda" : `${job.framesDone}/${job.frames}`}</span>
        </>
      )}
    </span>
  );

  if (narrow) {
    return (
      <div ref={shell} className="relative flex flex-col text-neutral-200 overflow-y-auto *:shrink-0" style={{ height: shellH }} data-testid="edit-editor">
        <header ref={header} className="shrink-0 flex flex-wrap items-center gap-2 px-3 py-2 border-b border-neutral-800">
          <Title>Montaggio</Title>
          {saveBadge}
          <div className="ml-auto flex items-center gap-1.5">
            {historyButtons}
            <Bott size="s" weight="primary" onClick={() => void exportPlan()} data-testid="export"
                  disabled={!!job && (job.status === "queued" || job.status === "running")}>
              <Download aria-hidden />esporta
            </Bott>
          </div>
          {exportBox}
        </header>
        {monitorPanel}
        {timelinePanel}
        {status && <div className={`px-3 py-1 text-[11px] ${status.error ? "text-rose-300" : "text-neutral-400"}`} data-testid="edit-status">{status.text}</div>}
        <div className="border-t border-neutral-900">{inspectorPanel}</div>
        {libraryPanel}
        {historyPanel}
      </div>
    );
  }

  const headerBar = (
    // One line, never wrapped: the side monitor's size is computed from this header's height,
    // and a status that wrapped it made the monitor narrower, the header wider, the line
    // unwrap, and round again (45/70 px flicker every half second on 19/12).
    <header ref={header} className="shrink-0 flex flex-nowrap items-center gap-x-3 px-3 py-2 border-b border-neutral-800 min-w-0">
      <span className="shrink-0"><Title>Montaggio</Title></span>
      <span className="text-[12px] text-neutral-400 tabular-nums truncate min-w-0 shrink">
        {view.tracks.reduce((n, t) => n + t.items.length, 0)} pezzi · {timecode(duration, fps)} · {plan.width}×{plan.height} · {fps} fps
        {plan.beats ? ` · ${plan.beats.bpm} BPM` : ""}
      </span>
      {saveBadge}
      <div className="ml-auto shrink-0 flex items-center gap-1.5">
        <Bott size="s" weight="quiet" active={snap} onClick={() => setSnap((v) => !v)} title="aggancio a beat, marker, bordi e testina  n">
          aggancio {snap ? "sì" : "no"}
        </Bott>
        {historyButtons}
        <Bott size="s" weight="quiet" onClick={() => setHelp((h) => !h)}>
          <Keyboard aria-hidden />tasti
        </Bott>
        {exportBox}
        {jobError && <span className="text-[11px] text-rose-300 max-w-[260px] truncate" title={jobError}>{jobError}</span>}
        <Bott size="m" weight="primary" onClick={() => void exportPlan()} data-testid="export"
              disabled={!!job && (job.status === "queued" || job.status === "running")}
              title="rende il piano con ffmpeg sul server: il video finisce fra le clip del progetto">
          <Download aria-hidden />
          {job && (job.status === "queued" || job.status === "running") ? "esporto…" : "esporta"}
        </Bott>
      </div>
    </header>
  );

  // The status gets a line of its own under the header and wraps there: in the header it was
  // cut to a third of its length. Its height counts for the body only, never for the side
  // monitor, so a wrap cannot move the monitor and loop back into the header.
  const statusStrip = (
    <div ref={statusBox} className="shrink-0">
      {status && (
        <div className={`px-3 py-1 text-[11px] leading-snug border-b border-neutral-800 ${status.error ? "text-rose-300" : "text-neutral-300"}`}
             data-testid="edit-status" role="status">
          {status.error ? "⚠ " : ""}{status.text}
        </div>
      )}
    </div>
  );

  const helpPanel = help && (
    <div className="fixed inset-0 z-50 bg-black/70 grid place-items-center" onClick={() => setHelp(false)}>
      <div className="bg-neutral-950 border border-neutral-800 rounded-sm p-4 max-w-[760px]" onClick={(e) => e.stopPropagation()}
           data-testid="keys-panel">
        <div className="text-[12px] text-neutral-300 mb-2">tasti</div>
        <div className="grid grid-cols-2 gap-x-8 gap-y-1 text-[11.5px]">
          {[...KEY_HELP, ...HISTORY_KEY_HELP].map(([k, v]) => (
            <div key={k} className="flex gap-3">
              <span className="w-32 shrink-0 text-neutral-200">{k}</span>
              <span className="text-neutral-400">{v}</span>
            </div>
          ))}
        </div>
        <div className="mt-3 text-[10.5px] text-neutral-400">
          Ogni modifica si salva da sola in edit.json; «esporta» lo rende in un video nuovo fra le clip del progetto.
          Tutto cade sul fotogramma ({fps} fps).
        </div>
      </div>
    </div>
  );

  const rowHandle = (
    <Handle toward="row" value={hTimeline} title="quanto spazio prende la timeline" testId="handle-timeline"
            compute={(v0, d) => timelineLimit(v0 - d)} onChange={setHTimeline} onEnd={store(KEY_HEIGHT)}
            onReset={reset(KEY_HEIGHT, () => setHTimeline(timelineLimit(DEFAULT_TIMELINE)))} />
  );
  const libraryHandle = (
    <Handle toward="col" value={wLeft} title="larghezza della libreria" testId="handle-library"
            compute={(v0, d) => Math.max(160, Math.min(460, v0 + d))} onChange={setWLeft} onEnd={store(KEY_LEFT)}
            onReset={reset(KEY_LEFT, () => setWLeft(DEFAULT_LEFT))} />
  );

  if (side) {
    // Vertical video: the program monitor is a column on the right edge as tall as the
    // whole editor; the header, library, inspector and timeline share the rest.
    return (
      <div ref={shell} className="relative flex text-neutral-200 overflow-hidden" style={{ height: shellH, marginBottom: -claim }}
           data-testid="edit-editor" data-layout="side">
        <div className="flex-1 min-w-0 flex flex-col">
          {headerBar}
          {statusStrip}
          <div className="flex min-h-0" style={{ height: topH }}>
            {libraryPanel}
            <Handle toward="col" value={row.inspector} title="larghezza dell'ispettore (la libreria prende il resto)" testId="handle-inspector"
                    compute={(v0, d) => clampSize(v0 - d, INSPECTOR_MIN, INSPECTOR_MAX)} onChange={setWSideInspector}
                    onEnd={store(KEY_SIDE_INSPECTOR)} onReset={reset(KEY_SIDE_INSPECTOR, () => setWSideInspector(INSPECTOR_DEFAULT))} />
            {inspectorPanel}
          </div>
          {rowHandle}
          {timelinePanel}
        </div>
        <Handle toward="col" value={monitorW} title="larghezza del monitor: più larga, video più grande" testId="handle-monitor"
                compute={(v0, d) => clampSize(v0 - d, MIN_MONITOR, monitorMax)} onChange={setWMonitor} onEnd={store(KEY_MONITOR)}
                onReset={reset(KEY_MONITOR, () => setWMonitor(null))} />
        {monitorPanel}
        {historyPanel}
        {helpPanel}
      </div>
    );
  }

  return (
    <div ref={shell} className="relative flex flex-col text-neutral-200 overflow-hidden" style={{ height: shellH, marginBottom: -claim }}
         data-testid="edit-editor" data-layout="top">
      {headerBar}
      {statusStrip}
      <div className="flex min-h-0" style={{ height: topH }}>
        {libraryPanel}
        {libraryHandle}
        {monitorPanel}
        <Handle toward="col" value={wRight} title="larghezza dell'ispettore" testId="handle-inspector"
                compute={(v0, d) => Math.max(240, Math.min(720, v0 - d))} onChange={setWRight} onEnd={store(KEY_RIGHT)}
                onReset={reset(KEY_RIGHT, () => setWRight(DEFAULT_RIGHT))} />
        {inspectorPanel}
      </div>
      {rowHandle}
      {timelinePanel}
      {historyPanel}
      {helpPanel}
    </div>
  );
}
