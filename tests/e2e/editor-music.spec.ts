/**
 * The music as a track of clips, driven in a real browser on a throw-away project: an old
 * plan with `music: {...}` is read as one clip «musica» of the track "music"; a click picks
 * it (audio inspector), ⌘B cuts it at the playhead, a drag moves the second piece and the
 * song's drop and beat grid follow it, the right edge trims it, the fade-in handle drags
 * the fade, the speaker mutes the track; ⌘Z walks every step back to the migrated plan.
 * Every step is checked on the plan the server SAVED, not on the screen.
 *
 *   bun run build:client && bunx playwright test -c tests/e2e/playwright.config.ts editor-music
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Locator, type Page } from "playwright/test";
import { startIsolated, type Isolated } from "./isolated";

const PROJECT = "musica-e2e";
const SONG = join(homedir(), "Darkroom/projects/drago/audio/Virtual Riot - Shit's On Fire.wav");
const MEDIA = join(homedir(), ".topics/media/drago-editor");
const VIDEO_OUT = join(MEDIA, "traccia-audio.webm");
const SHOT = join(MEDIA, "traccia-audio.png");
const FPS = 24;
/** The timeline's left margin before second 0 (client/src/pages/edit/logic.ts START_LEFT). */
const START_LEFT = 16;

type Item = { id: string; source: string; in: number; out: number; start: number; gain?: number; effects: Record<string, number> };
type Track = { id: string; kind: string; muted?: boolean; items: Item[] };
type Plan = {
  revision?: number; music?: unknown; tracks: Track[];
  markers: { t: number; label: string; kind: string }[]; beats?: { bpm: number; firstBeat: number };
};

/** The OLD format on purpose: the migration to a music track is part of what is tested. */
const startPlan = {
  version: 1, revision: 0, fps: FPS, width: 1080, height: 1920,
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "drago", label: "drago", source: "media/drago.mp4", in: 0, out: 12, start: 0, speed: 1, effects: {} },
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
  music: { source: "audio/song.wav", offset: 156, gain: 1, fadeIn: 0.15, fadeOut: 0.01 },
  markers: [{ t: 10.417, label: "drop", kind: "drop" }],
  beats: { bpm: 150, firstBeat: 0.02 },
};

let iso: Isolated;
let context: BrowserContext;
let page: Page;

const readPlan = async (): Promise<Plan> => {
  const res = await fetch(`${iso.api}/api/edit?project=${PROJECT}`);
  expect(res.ok).toBe(true);
  return (await res.json()).plan as Plan;
};
/** The plan's content: the revision grows on every save and says nothing about it. */
const strip = (p: Plan) => JSON.stringify({ ...p, revision: undefined });
const waitSaved = async () => {
  await expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 10_000 });
};
/** A gesture landed: the saved plan moved away from `prev`. */
async function landed(prev: Plan, what: string): Promise<Plan> {
  await expect.poll(async () => strip(await readPlan()), { timeout: 10_000, message: what }).not.toBe(strip(prev));
  await waitSaved();
  return readPlan();
}
const music = (p: Plan) => p.tracks.find((t) => t.id === "music");
const clip = (p: Plan, id: string) => music(p)!.items.find((i) => i.id === id)!;
const drop = (p: Plan) => p.markers.find((m) => m.label === "drop")!.t;
/** Pixels per second of the timeline right now (the fit zoom follows the plan's length). */
const pps = async () => Number(await page.getByTestId("edit-timeline").locator(".edit-tl").getAttribute("data-pps"));
/** A drag with the real mouse, in small steps (the timeline's drag library wants moves). */
async function drag(from: Locator | { x: number; y: number }, dx: number) {
  let x: number, y: number;
  if ("boundingBox" in from) {
    const b = (await from.boundingBox())!;
    x = b.x + b.width / 2;
    y = b.y + b.height / 2;
  } else ({ x, y } = from);
  await page.mouse.move(x, y);
  await page.mouse.down();
  const n = Math.max(6, Math.ceil(Math.abs(dx) / 6));
  for (let i = 1; i <= n; i++) { await page.mouse.move(x + (dx * i) / n, y); await page.waitForTimeout(16); }
  await page.mouse.up();
}

/** The fade-in handle and the name of a music piece, measured in the DOM: they must not overlap. */
async function knobClearOfLabel(id: string, what: string) {
  const r = await page.evaluate((id) => {
    const box = (el: Element | null | undefined) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { left: b.left, right: b.right, top: b.top, bottom: b.bottom };
    };
    const piece = document.querySelector(`[data-testid="piece-${id}"]`);
    return { knob: box(piece?.querySelector(`[data-testid="fade-in-${id}"]`)), label: box(piece?.querySelector('[data-testid="audio-label"]')) };
  }, id);
  expect(r.knob, `${what}: maniglia presente`).not.toBeNull();
  expect(r.label, `${what}: nome presente`).not.toBeNull();
  const k = r.knob!, l = r.label!;
  const hit = k.left < l.right && l.left < k.right && k.top < l.bottom && l.top < k.bottom;
  expect(hit, `${what}: maniglia ${JSON.stringify(k)} sul nome ${JSON.stringify(l)}`).toBe(false);
}

test.describe.serial("la musica è una traccia di clip", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    iso = await startIsolated({
      project: PROJECT, name: "Musica e2e", plan: startPlan,
      apiPort: Number(process.env.E2E_MUSIC_PORT ?? 3561), webPort: Number(process.env.E2E_MUSIC_WEB ?? 4541),
      files: { "audio/song.wav": SONG },
    });
    context = await browser.newContext({
      baseURL: iso.base,
      viewport: { width: 1440, height: 900 },
      recordVideo: { dir: join(iso.root, "video"), size: { width: 1440, height: 900 } },
    });
    page = await context.newPage();
    page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  });

  test.afterAll(async () => {
    const video = page?.video();
    await page?.close();
    await context?.close();
    if (video) {
      mkdirSync(MEDIA, { recursive: true });
      const p = await video.path().catch(() => null);
      if (p && existsSync(p)) copyFileSync(p, VIDEO_OUT);
      else await video.saveAs(VIDEO_OUT).catch(() => {});
      console.log("VIDEO", VIDEO_OUT);
    }
    iso?.stop();
  });

  test("taglio, spostamento, rifilo, dissolvenza e silenzio sulla musica; ⌘Z torna al piano migrato", async () => {
    test.setTimeout(90_000);
    await page.goto(`/p/${PROJECT}/video`);
    await expect(page.getByTestId("edit-editor")).toBeVisible({ timeout: 30_000 });
    const whole = page.getByTestId("piece-musica");
    await expect(whole).toBeVisible({ timeout: 30_000 });
    await waitSaved();

    // (a) The old `music` is one clip of the music track: song from 156 s at 0, to the plan's end.
    const a = await readPlan();
    expect(a.music, "nessun campo music nel piano letto").toBeUndefined();
    expect(music(a)?.kind).toBe("audio");
    expect(music(a)!.items).toHaveLength(1);
    expect(clip(a, "musica")).toMatchObject({ source: "audio/song.wav", in: 156, out: 168, start: 0, gain: 1 });
    expect(clip(a, "musica").effects).toEqual({ fadeIn: 0.15, fadeOut: 0.01 });
    await expect(page.getByTestId("track-head-music")).toContainText("Musica");
    await expect(whole.getByTestId("audio-wave")).toHaveAttribute("data-ready", "1", { timeout: 15_000 });
    await expect(whole.getByTestId("audio-wave-loading")).toHaveCount(0);
    await knobClearOfLabel("musica", "dissolvenza a 0,15 s");

    // (b) A click picks it: selected, and the inspector shows the audio controls.
    await whole.click({ position: { x: 200, y: 30 } });
    await expect(whole).toHaveAttribute("data-selected", "1");
    const insp = page.getByTestId("audio-inspector");
    await expect(insp).toBeVisible();
    await expect(insp.getByTestId("audio-song-window")).toHaveText("2:36.00 → 2:48.00");
    await expect(insp.getByTestId("audio-gain-db").locator("input")).toHaveValue(/^0([,.]0)?$/);

    // (c) Playhead to 5,000 s with a click on the ruler (a frame off is fixed with ← →),
    // then ⌘B cuts the picked music there.
    const area = (await page.locator(".edit-tl").boundingBox())!;
    await page.mouse.click(area.x + START_LEFT + 5 * (await pps()), area.y + 16);
    const at = page.getByTestId("program-time");
    await expect(at).not.toHaveText("00:00:00:00");
    for (let i = 0; i < 3; i++) {
      const f = Number((await at.textContent())!.split(":")[3]);
      const s = Number((await at.textContent())!.split(":")[2]);
      if (s === 5 && f === 0) break;
      await page.keyboard.press(s * FPS + f > 5 * FPS ? "ArrowLeft" : "ArrowRight");
      await page.waitForTimeout(50);
    }
    await expect(at).toHaveText("00:00:05:00");
    await page.keyboard.press("Meta+b");
    const c = await landed(a, "⌘B taglia la musica alla testina");
    expect(music(c)!.items.map((i) => i.id)).toEqual(["musica", "musica-2"]);
    expect(clip(c, "musica")).toMatchObject({ in: 156, out: 161, start: 0 });
    expect(clip(c, "musica-2")).toMatchObject({ in: 161, out: 168, start: 5 });
    expect(clip(c, "musica").effects, "la dissolvenza in entrata resta al primo pezzo").toEqual({ fadeIn: 0.15 });
    expect(clip(c, "musica-2").effects, "quella in uscita passa al secondo").toEqual({ fadeOut: 0.01 });
    expect(drop(c), "un taglio non sposta il drop").toBe(10.417);

    // (d) Snap off, drag the second piece ~0,25 s to the right: drop and beat grid follow the song.
    await page.keyboard.press("n");
    await expect(page.getByTestId("edit-timeline")).toContainText("libero");
    const second = page.getByTestId("piece-musica-2");
    await drag(second, 0.25 * (await pps()));
    const d = await landed(c, "il trascinamento sposta il secondo pezzo");
    const shift = clip(d, "musica-2").start - 5;
    expect(Math.abs(shift - 0.25), `spostato di ${shift} s, voluto ≈ 0,25`).toBeLessThanOrEqual(2 / FPS + 1e-9);
    expect(clip(d, "musica-2").in, "lo spostamento non cambia il tratto di canzone").toBe(161);
    expect(drop(d) - 10.417, "il drop segue la canzone").toBeCloseTo(shift, 5);
    expect(d.beats!.firstBeat, "la griglia dei beat segue la canzone").toBeCloseTo(((0.02 + shift) % 0.4 + 0.4) % 0.4, 5);
    expect(clip(d, "musica"), "il primo pezzo resta dov'è").toEqual(clip(c, "musica"));

    // (e) Trim the second piece's right edge ~1 s to the left: it ends earlier.
    const act2 = page.locator(".timeline-editor-action", { has: page.getByTestId("piece-musica-2") });
    const edge = (await act2.locator(".timeline-editor-action-right-stretch").boundingBox())!;
    await drag({ x: edge.x + edge.width / 2, y: edge.y + edge.height / 2 }, -1 * (await pps()));
    const e = await landed(d, "il bordo destro rifila il secondo pezzo");
    const cut = clip(d, "musica-2").out - clip(e, "musica-2").out;
    expect(cut, `rifilati ${cut} s, voluto ≈ 1`).toBeGreaterThan(0.75);
    expect(cut).toBeLessThan(1.25);
    expect(clip(e, "musica-2").start, "il rifilo a destra non sposta l'inizio").toBe(clip(d, "musica-2").start);

    // (f) The fade-in handle of the first piece, dragged right: a longer fade in.
    const knob = page.getByTestId("fade-in-musica");
    await expect(knob).toBeVisible();
    await drag(knob, 0.5 * (await pps()));
    const f = await landed(e, "la maniglia cambia la dissolvenza in entrata");
    expect(clip(f, "musica").effects.fadeIn).toBeGreaterThan(0.15);
    expect(clip(f, "musica").effects.fadeIn).toBeCloseTo(0.65, 0);
    await expect(page.getByTestId("fade-in-musica")).toHaveAttribute("data-seconds", String(clip(f, "musica").effects.fadeIn));
    await knobClearOfLabel("musica", `dissolvenza allungata a ${clip(f, "musica").effects.fadeIn} s`);
    await page.mouse.move(700, 120);
    await page.waitForTimeout(300);
    await page.getByTestId("edit-timeline").screenshot({ path: SHOT });
    console.log("SHOT", SHOT);

    // The speaker in the track head silences the whole track.
    await page.getByTestId("mute-music").click();
    const g = await landed(f, "l'altoparlante silenzia la musica");
    expect(music(g)!.muted).toBe(true);
    await expect(page.getByTestId("mute-music")).toHaveAttribute("aria-pressed", "true");

    // The history names the cut in words.
    await page.getByTestId("history-toggle").click();
    const labels = page.getByTestId("history-panel").getByTestId("history-label");
    await expect(labels.filter({ hasText: "tagliata la musica a 0:05.00" })).toHaveCount(1);
    await expect(labels.filter({ hasText: /^spostata la musica di \+0,2\d s$/ })).toHaveCount(1);
    await expect(labels.filter({ hasText: /^rifilata la musica: ora finisce a / })).toHaveCount(1);
    await expect(labels.filter({ hasText: /^dissolvenza in entrata della musica: 0,\d\d s$/ })).toHaveCount(1);
    await expect(labels.filter({ hasText: "silenziata la musica" })).toHaveCount(1);
    await page.getByTestId("history-toggle").click();

    // (g) ⌘Z five times: back to the migrated plan of (a), field for field.
    for (let i = 0; i < 5; i++) { await page.keyboard.press("Meta+z"); await page.waitForTimeout(200); }
    await expect.poll(async () => strip(await readPlan()), { timeout: 10_000, message: "⌘Z ×5 riporta il piano al passo (a)" }).toBe(strip(a));
    await waitSaved();
    // ⇧⌘Z puts the cut back.
    await page.keyboard.press("Meta+Shift+z");
    await expect.poll(async () => strip(await readPlan()), { timeout: 10_000, message: "⇧⌘Z rimette il taglio" }).toBe(strip(c));
    await waitSaved();
  });
});
