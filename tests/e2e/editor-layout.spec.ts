/**
 * E2E of the montage editor's layout on "drago" (9:16, data-layout="side") at three window
 * sizes: the inspector has a ceiling, the curve panel fits without scrolling, the monitor's
 * tab bar is as tall as the header, the picture starts right under it, and no colour pair
 * in the editor falls under the contrast bar.
 *
 * Per size, three viewport screenshots in ~/.topics/media/drago-editor/impaginazione/:
 *   <W>x<H>-1-niente.png      nothing selected
 *   <W>x<H>-2-curva.png       piece selected, Curva, shapes menu closed, a graph point picked
 *   <W>x<H>-3-cronologia.png  history open
 * and every measure in misure.json (and on stdout as JSON).
 *
 * Nothing is saved: every PUT/POST to /api/edit is answered here without reaching the
 * server (and counted: there must be none), so ~/Darkroom/projects/drago/edit.json is never
 * written. The last test records a video on a throw-away project (isolated.ts).
 *
 * axe-core: node_modules/axe-core if present, else AXE_JS, else `npm pack axe-core` into /tmp
 * (no dependency added to package.json).
 *   E2E_LAYOUT_PORT (3549) backend, E2E_LAYOUT_WEB (4529) client of the video test.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "playwright/test";
import { BASE } from "./drago";
import { openIsolated } from "./isolatedPage";

const OUT = join(homedir(), ".topics/media/drago-editor/impaginazione");
const KEYS = /^darkroom\.edit\./;
const SIZES = [{ width: 1280, height: 800 }, { width: 1440, height: 900 }, { width: 1728, height: 1000 }];
const INSPECTOR_MAX = 480;
const CURVE_IDS = ["curve-panel-plot", "curve-toolbar", "curve-add", "curve-remove", "curve-magnet", "curve-length",
  "curve-point-fields", "curve-point-time", "curve-point-speed", "curve-length-note", "speed-preset-menu"] as const;

/** A dot that follows the mouse: the recorded video does not draw the pointer. */
const SHOW_POINTER = () => {
  addEventListener("DOMContentLoaded", () => {
    const dot = document.createElement("div");
    dot.style.cssText = "position:fixed;z-index:99999;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;"
      + "background:rgba(255,170,40,.85);box-shadow:0 0 0 2px #000;pointer-events:none;left:-50px;top:-50px";
    document.body.appendChild(dot);
    addEventListener("pointermove", (e: PointerEvent) => { dot.style.left = `${e.clientX}px`; dot.style.top = `${e.clientY}px`; }, true);
    addEventListener("pointerdown", () => { dot.style.transform = "scale(.7)"; }, true);
    addEventListener("pointerup", () => { dot.style.transform = ""; }, true);
  });
};

// ---- axe-core ----------------------------------------------------------------------
function axePath(): string {
  const cands = [process.env.AXE_JS, join(process.cwd(), "node_modules/axe-core/axe.min.js"),
    join(process.cwd(), "../../node_modules/axe-core/axe.min.js"), "/tmp/axe/package/axe.min.js"];
  for (const c of cands) if (c && existsSync(c)) return c;
  const dir = "/tmp/axe";
  mkdirSync(dir, { recursive: true });
  const pack = spawnSync("npm", ["pack", "axe-core"], { cwd: dir, encoding: "utf8" });
  expect(pack.status, `npm pack axe-core: ${pack.stderr}`).toBe(0);
  const tgz = readdirSync(dir).find((f) => /^axe-core-.*\.tgz$/.test(f))!;
  expect(spawnSync("tar", ["xzf", tgz], { cwd: dir }).status).toBe(0);
  return join(dir, "package/axe.min.js");
}

type AxeNode = { selector: string; text: string; fg?: string; bg?: string; ratio?: number; expected?: number; font?: string; summary: string; why?: string };
type AxeViolation = { rule: string; impact: string | null; help: string; nodes: AxeNode[] };

/** violations, plus the colour pairs axe could not decide ("incomplete": overlapping layers, images). */
async function axeScan(page: Page): Promise<{ violations: AxeViolation[]; undecided: AxeNode[] }> {
  if (!(await page.evaluate(() => "axe" in window))) await page.addScriptTag({ path: axePath() });
  return page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (ctx: unknown, o: unknown) => Promise<{ violations: any[]; incomplete: any[] }> } }).axe;
    const res = await axe.run({ include: [['[data-testid="edit-editor"]']] }, { resultTypes: ["violations", "incomplete"] });
    const nodes = (v: any) => v.nodes.map((n: any) => {
        const cc = (n.any ?? []).concat(n.all ?? [], n.none ?? []).find((c: any) => c.id === "color-contrast")?.data ?? {};
        const el = document.querySelector(n.target[0]) as HTMLElement | null;
        return {
          selector: n.target.join(" "), text: (el?.textContent ?? "").trim().slice(0, 60),
          fg: cc.fgColor, bg: cc.bgColor, ratio: cc.contrastRatio, expected: cc.expectedContrastRatio,
          font: cc.fontSize ? `${cc.fontSize} ${cc.fontWeight}` : undefined, why: cc.messageKey,
          summary: String(n.failureSummary ?? "").split("\n").slice(0, 2).join(" ").slice(0, 160),
        };
    });
    const undecided = res.incomplete.filter((v) => v.id === "color-contrast").flatMap(nodes);
    return { undecided, violations: res.violations.map((v) => ({
      rule: v.id, impact: v.impact, help: v.help, nodes: nodes(v),
    })) };
  });
}

// ---- measures ------------------------------------------------------------------------
type Box = { x: number; y: number; w: number; h: number };
type ElemMeasure = { box: Box | null; fullyVisible: boolean; why?: string };

/** Everything the brief asks for, read in one go; the aside is at scrollTop 0 when it is called. */
const measure = (page: Page) => page.evaluate((ids) => {
  const q = (t: string) => document.querySelector<HTMLElement>(`[data-testid="${t}"]`);
  const box = (e: Element | null): Box | null => {
    if (!e) return null;
    const r = e.getBoundingClientRect();
    return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) };
  };
  const aside = q("edit-inspector-panel")!;
  const ar = aside.getBoundingClientRect();
  const vw = innerWidth, vh = innerHeight;
  const visible = (e: Element | null): ElemMeasure => {
    if (!e) return { box: null, fullyVisible: false, why: "assente" };
    const r = e.getBoundingClientRect();
    const b = box(e);
    const inVp = r.left >= 0 && r.top >= 0 && r.right <= vw && r.bottom <= vh;
    const inAside = r.left >= ar.left - 0.5 && r.top >= ar.top - 0.5 && r.right <= ar.right + 0.5 && r.bottom <= ar.bottom + 0.5;
    const why = !inVp ? "fuori dal viewport" : !inAside ? "fuori dall'aside scrollabile" : undefined;
    return { box: b, fullyVisible: inVp && inAside && r.width > 0 && r.height > 0, why };
  };
  const curve: Record<string, ElemMeasure> = {};
  for (const id of ids) curve[id] = visible(q(id));
  curve["nome-pezzo"] = visible(q("edit-inspector")?.querySelector("input") ?? null);
  // The help line under the curve: reported (misure.json), not one of the elements that fail the spec.
  const hint = q("curve-help");
  const hintLine = { ...visible(hint), text: hint?.textContent ?? null, textCut: hint ? hint.scrollWidth > hint.clientWidth + 0.5 : null };
  const header = document.querySelector('[data-testid="edit-editor"] header') as HTMLElement | null;
  const tabs = q("monitor-tabs-bar");
  const canvas = q("edit-preview-canvas") as HTMLCanvasElement | null;
  let image: { w: number; h: number } | null = null;
  if (canvas) {
    const r = canvas.getBoundingClientRect();
    const a = canvas.width / canvas.height;
    const w = Math.min(r.width, r.height * a);
    image = { w: +w.toFixed(1), h: +(w / a).toFixed(1) };
  }
  const hb = header?.getBoundingClientRect(), tb = tabs?.getBoundingClientRect(), cb = canvas?.getBoundingClientRect();
  return {
    hintLine,
    inspectorWidth: +ar.width.toFixed(1),
    asideScrollTop: aside.scrollTop, asideScrollHeight: aside.scrollHeight, asideClientHeight: aside.clientHeight,
    canvas: box(canvas), image,
    curve,
    headerBottom: hb ? +hb.bottom.toFixed(1) : null,
    tabsBottom: tb ? +tb.bottom.toFixed(1) : null,
    tabsMinusHeader: hb && tb ? +(tb.bottom - hb.bottom).toFixed(1) : null,
    bandAboveCanvas: tb && cb ? +(cb.top - tb.bottom).toFixed(1) : null,
  };
}, [...CURVE_IDS]);

type Measures = Awaited<ReturnType<typeof measure>>;
const all: Record<string, { state: Record<string, unknown>; axe: Record<string, AxeViolation[]>; undecided: Record<string, AxeNode[]> }> = {};
// A failed test restarts the worker and `all` starts over: merge with what is already on disk.
const flush = () => {
  mkdirSync(OUT, { recursive: true });
  const file = join(OUT, "misure.json");
  let onDisk: typeof all = {};
  try { onDisk = JSON.parse(readFileSync(file, "utf8")); } catch { /* first run */ }
  writeFileSync(file, JSON.stringify({ ...onDisk, ...all }, null, 2));
};

/** Share of non-black pixels of the program canvas (what the monitor shows). */
const lit = (page: Page) => page.evaluate(() => {
  const c = document.querySelector<HTMLCanvasElement>('[data-testid="edit-preview-canvas"]')!;
  const s = Object.assign(document.createElement("canvas"), { width: 54, height: 96 });
  const x = s.getContext("2d")!;
  x.drawImage(c, 0, 0, 54, 96);
  const d = x.getImageData(0, 0, 54, 96).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]! > 16) n++;
  return n / (54 * 96);
});
/** The monitor shows the video's picture, not the black it starts as. A plan whose first piece
 *  does not begin at 0 shows black there, so the playhead is moved (a click on the ruler: it
 *  writes nothing) inside the first piece. Shots taken on a black monitor prove nothing. */
async function monitorLit(page: Page) {
  const ok = async () => (await lit(page)) > 0.2;
  const wait = async (ms: number) => { for (let t = 0; t < ms && !(await ok()); t += 100) await page.waitForTimeout(100); };
  await wait(4000);
  // The decoder sometimes does not hand over the first frame: each round moves the playhead
  // to another place inside the piece, then waits for a picture.
  for (let round = 0; round < 4 && !(await ok()); round++) {
    const p = (await page.locator('[data-testid^="piece-"]').first().boundingBox())!;
    const ruler = (await page.locator(".timeline-editor-time-area").first().boundingBox())!;
    await page.mouse.click(p.x + Math.min(120 + round * 90, p.width / 2), ruler.y + ruler.height / 2);
    await wait(8000);
  }
  await expect.poll(() => lit(page), { message: "il monitor mostra l'immagine del video", timeout: 15_000 }).toBeGreaterThan(0.2);
}

async function open(browser: Browser, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ baseURL: BASE, viewport });
  let writes = 0;
  const stray: string[] = [];
  await context.route((u) => u.pathname === "/api/edit", async (route) => {
    const req = route.request();
    if (req.method() !== "GET") {
      writes++;
      return route.fulfill({ json: { ok: true, plan: JSON.parse(req.postData() ?? "{}"), duration: 0 } });
    }
    return route.continue();
  });
  // The "build del client e' VECCHIO" banner (33 px at the top of the page) comes from the live
  // backend comparing the MAIN checkout's file dates with its dist: it appears and goes with
  // other people's work, and it pushes the whole editor down. It is not the layout under test,
  // so the status answer is served without it (the real height of the banner is not in the measures).
  await context.route((u) => u.pathname === "/api/pipeline/status", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    return route.fulfill({ response: res, json: { ...body, stale_dist: null } });
  });
  const page = await context.newPage();
  // Any other write under /api/edit (history, render) is not answered here: it is seen and fails the test.
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (r.method() !== "GET" && u.pathname.startsWith("/api/edit") && u.pathname !== "/api/edit") stray.push(`${r.method()} ${u.pathname}`);
  });
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  await page.goto("/p/drago/video");
  await page.evaluate((re) => {
    for (const k of Object.keys(localStorage)) if (new RegExp(re).test(k)) localStorage.removeItem(k);
  }, KEYS.source);
  await page.reload();
  await expect(page.getByTestId("edit-editor")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("edit-preview-canvas")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-testid^="piece-"]').first()).toBeVisible({ timeout: 30_000 });
  await monitorLit(page);
  await page.waitForTimeout(600);
  return { context, page, writes: () => writes + stray.length, stray: () => stray };
}

for (const vp of SIZES) {
  const tag = `${vp.width}x${vp.height}`;
  test(`impaginazione ${tag}: ispettore con tetto, curva senza scorrere, tab alla testata, contrasto`, async ({ browser }) => {
    test.setTimeout(240_000);
    const o = await open(browser, vp);
    const { page } = o;
    mkdirSync(OUT, { recursive: true });
    const problems: string[] = [];
    const rec: (typeof all)[string] = { state: {}, axe: {}, undecided: {} };
    all[tag] = rec;
    const shot = (name: string) => page.screenshot({ path: join(OUT, `${tag}-${name}.png`) });
    const checkAxe = async (label: string) => {
      const { violations: v, undecided } = await axeScan(page);
      rec.axe[label] = v;
      rec.undecided[label] = undecided;
      const cc = v.find((x) => x.rule === "color-contrast");
      if (cc) problems.push(`axe ${label}: color-contrast su ${cc.nodes.length} nodi (${cc.nodes.map((n) => `${n.selector} ${n.ratio}`).slice(0, 3).join("; ")})`);
    };
    await expect(page.getByTestId("edit-editor")).toHaveAttribute("data-layout", "side");

    // ---- 1. nothing selected
    const m1 = await measure(page);
    rec.state["1-niente"] = m1;
    if (m1.inspectorWidth > INSPECTOR_MAX) problems.push(`1-niente: ispettore ${m1.inspectorWidth} px > ${INSPECTOR_MAX}`);
    await shot("1-niente");
    await checkAxe("1-niente");

    // ---- 2. piece selected, Curva, shapes menu, point picked
    const piece = page.getByTestId("piece-drago");
    await ((await piece.count()) ? piece : page.locator('[data-testid^="piece-"]').first()).click({ position: { x: 80, y: 40 } });
    await page.getByTestId("speed-mode-curve").click();
    // A piece without a curve opens the shapes menu with "Curva"; one that already has it just shows it.
    if (!(await page.getByTestId("speed-preset-list").isVisible())) await page.getByTestId("speed-preset-menu").click();
    await expect(page.getByTestId("speed-preset-list")).toBeVisible();
    await expect(page.getByTestId("curve-panel-plot")).toBeVisible();
    await page.waitForTimeout(300);
    const menuOpen = await measure(page);
    const list = await page.getByTestId("speed-preset-list").boundingBox();
    const asideBox = (await page.getByTestId("edit-inspector-panel").boundingBox())!;
    rec.state["2-curva-menu-aperto"] = { ...menuOpen, presetList: list, asideBox };
    // The shapes menu is absolutely placed inside the scrollable aside: what sticks out of it is clipped.
    if (list && (list.x < asideBox.x - 0.5 || list.x + list.width > asideBox.x + asideBox.width + 0.5)) {
      problems.push(`2-curva-menu-aperto: la lista delle forme (x ${list.x.toFixed(0)}–${(list.x + list.width).toFixed(0)}) esce dall'ispettore (x ${asideBox.x.toFixed(0)}–${(asideBox.x + asideBox.width).toFixed(0)}): tagliata`);
    }
    await shot("2b-menu-forme-aperto"); // proof for the clipped list, not one of the three per size
    await checkAxe("2-curva-menu-aperto");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("speed-preset-list")).toHaveCount(0);
    // A click on a point without moving: it picks it and must not write.
    const writesBefore = o.writes();
    await page.getByTestId("curve-panel-point-2").click();
    await expect(page.getByTestId("curve-point-time")).not.toHaveValue("");
    await page.waitForTimeout(400);
    expect(o.writes() - writesBefore, "un clic su un punto, senza trascinare, non scrive").toBe(0);
    await page.mouse.move(vp.width - 5, 5); // pointer away from hover states
    await page.getByTestId("edit-inspector-panel").evaluate((a) => { a.scrollTop = 0; });
    const m2 = await measure(page);
    rec.state["2-curva"] = { ...m2, pointFields: { time: await page.getByTestId("curve-point-time").inputValue(), speed: await page.getByTestId("curve-point-speed").inputValue() } };
    if (m2.inspectorWidth > INSPECTOR_MAX) problems.push(`2-curva: ispettore ${m2.inspectorWidth} px > ${INSPECTOR_MAX}`);
    for (const id of [...CURVE_IDS, "nome-pezzo"]) {
      const e = m2.curve[id]!;
      if (!e.fullyVisible) problems.push(`2-curva: ${id} non interamente visibile a scrollTop 0 (${e.why}, box ${JSON.stringify(e.box)})`);
    }
    await shot("2-curva");
    await checkAxe("2-curva-menu-chiuso");

    // ---- 3. history open
    await page.getByTestId("history-toggle").click();
    await expect(page.getByTestId("history-panel")).toBeVisible();
    await page.waitForTimeout(300);
    await page.mouse.move(vp.width - 5, 5);
    const m3 = await measure(page);
    rec.state["3-cronologia"] = m3;
    if (m3.inspectorWidth > INSPECTOR_MAX) problems.push(`3-cronologia: ispettore ${m3.inspectorWidth} px > ${INSPECTOR_MAX}`);
    await shot("3-cronologia");
    await checkAxe("3-cronologia");

    // ---- summary
    const summary = {
      size: tag,
      inspectorPx: [m1.inspectorWidth, m2.inspectorWidth, m3.inspectorWidth],
      canvas: m2.canvas, image: m2.image,
      monitorLit: +(await lit(page)).toFixed(2),
      hintLineVisible: m2.hintLine.fullyVisible ? "sì" : `no (${m2.hintLine.why})`, hintText: m2.hintLine.text, hintTextCut: m2.hintLine.textCut,
      menuEdges: list ? { left: +list.x.toFixed(1), right: +(list.x + list.width).toFixed(1), asideLeft: +asideBox.x.toFixed(1), asideRight: +(asideBox.x + asideBox.width).toFixed(1) } : null,
      curveNotVisible: Object.entries(m2.curve).filter(([, e]) => !e.fullyVisible).map(([k, e]) => `${k}: ${e.why}`),
      tabsMinusHeader: [m1.tabsMinusHeader, m2.tabsMinusHeader, m3.tabsMinusHeader],
      bandAboveCanvas: [m1.bandAboveCanvas, m2.bandAboveCanvas, m3.bandAboveCanvas],
      asideScroll: { scrollHeight: m2.asideScrollHeight, clientHeight: m2.asideClientHeight },
      axe: Object.fromEntries(Object.entries(rec.axe).map(([k, v]) => [k, v.map((x) => `${x.rule}×${x.nodes.length}`)])),
      writes: o.writes(),
    };
    console.log(`MISURE ${JSON.stringify(summary)}`);
    for (const [label, vs] of Object.entries(rec.axe)) {
      for (const v of vs) for (const n of v.nodes) {
        console.log(`AXE ${tag} ${label} ${v.rule}: ${n.selector} «${n.text}» fg ${n.fg ?? "-"} bg ${n.bg ?? "-"} rapporto ${n.ratio ?? "-"} (serve ${n.expected ?? "-"}) ${n.font ?? ""}`);
      }
    }
    for (const [label, ns] of Object.entries(rec.undecided)) {
      if (ns.length) console.log(`AXE-INDECISI ${tag} ${label} color-contrast: ${ns.length} nodi senza verdetto (${[...new Set(ns.map((n) => n.why))].join(", ")}): ${ns.slice(0, 4).map((n) => `${n.selector} «${n.text.slice(0, 20)}»`).join(" | ")}`);
    }
    flush();
    if (o.writes() !== 0) problems.push(`scritture: ${o.writes()} (${o.stray().join(", ")})`);
    await o.context.close();
    expect(problems, problems.join("\n")).toEqual([]);
  });
}

// ---- the header keeps its height while a long status message is on screen ------------------
test("testata: altezza fissa e nota di stato non troncata (cronologia aperta)", async ({ browser }) => {
  test.setTimeout(120_000);
  const app = await openIsolated(browser, {
    project: "testata-e2e", name: "Testata", plan: { ...plan3(), revision: 0 },
    apiPort: Number(process.env.E2E_LAYOUT_PORT ?? 3549) + 1,
    webPort: Number(process.env.E2E_LAYOUT_WEB ?? 4529) + 1,
  });
  try {
    const { page } = app;
    await page.goto("/p/testata-e2e/video");
    await expect(page.getByTestId("piece-a")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("history-toggle").click();
    await expect(page.getByTestId("history-panel")).toBeVisible();
    // An agent writes the plan, then ⌘Z takes that step away: the header says «annullato: …».
    const put = await fetch(`${app.api}/api/edit?project=testata-e2e`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...plan3(), markers: [{ t: 1, label: "nota dell'agente", kind: "note" }] }),
    });
    expect(put.ok).toBe(true);
    await expect(page.getByTestId("history-panel").getByTestId("history-label").last()).toHaveText("piano cambiato da un agente", { timeout: 10_000 });
    const header = page.locator('[data-testid="edit-editor"] header').first();
    const status = page.getByTestId("edit-status");
    // With a status note on screen the header keeps its height and the note is not cut: read
    // 10 times in 3 s, first with the "piano aggiornato da fuori" note, then with «annullato…».
    const sample = async (label: string) => {
      const heights: number[] = [], widths: number[] = [], cut: boolean[] = [], notes: string[] = [], canvas: number[] = [];
      for (let i = 0; i < 10; i++) {
        const b = (await header.boundingBox())!;
        heights.push(b.height);
        widths.push(b.width);
        canvas.push((await page.getByTestId("edit-preview-canvas").boundingBox())!.height);
        cut.push(await status.evaluate((e) => e.scrollWidth > e.clientWidth + 1));
        notes.push((await status.textContent()) ?? "");
        await page.waitForTimeout(300);
      }
      const lo = Math.min(...heights), hi = Math.max(...heights);
      const box = (await status.boundingBox())!;
      console.log(`TESTATA ${label}: altezza min ${lo} max ${hi} (10 campioni in 3 s); larghezza ${Math.min(...widths)}–${Math.max(...widths)}; canvas h ${Math.min(...canvas)}–${Math.max(...canvas)}; nota ${box.width.toFixed(0)}×${box.height.toFixed(0)} troncata=${cut.some(Boolean)}: ${notes[0]}`);
      return { label, heights, widths, canvas, cut, note: notes[0], noteBox: box };
    };
    const states = [];
    await expect(status).toBeVisible({ timeout: 10_000 });
    await expect(status).toContainText("piano aggiornato da fuori");
    states.push(await sample("piano aggiornato da fuori"));
    await page.locator("h1, h2").filter({ hasText: "Montaggio" }).first().click();
    await page.keyboard.press("Meta+z");
    await expect(status).toContainText("annullato", { timeout: 10_000 });
    states.push(await sample("annullato"));
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, "testata.json"), JSON.stringify(states, null, 2));
    for (const st of states) {
      const lo = Math.min(...st.heights), hi = Math.max(...st.heights);
      expect(hi - lo, `la testata cambia altezza con «${st.label}» (${lo}–${hi} px)`).toBeLessThanOrEqual(0.5);
      expect(st.cut.some(Boolean), `la nota «${st.label}» è troncata`).toBe(false);
      expect(Math.max(...st.canvas) - Math.min(...st.canvas), `il monitor si muove con «${st.label}»`).toBeLessThanOrEqual(0.5);
    }
  } finally { await app.stop(); }
});

// ---- the music selected: the audio inspector on the curve's column -----------------------
// The live drago backend can be older than this build (no music migration: the song would not be a
// clip), so this runs on a throw-away project of THIS checkout, with the real clip and the real song.
const SONG = "audio/Virtual Riot - Shit's On Fire.wav";
const musicPlan = {
  version: 1, revision: 0, fps: 24, width: 1080, height: 1920,
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "drago", label: "volo → attacco → combattimento", source: "media/drago.mp4", in: 0, out: 15.49535, start: 0, speed: 0.95356,
        speedCurve: [{ t: 0, speed: 0.25 }, { t: 0.424391, speed: 1 }, { t: 0.625187, speed: 2.733 }, { t: 0.627751, speed: 1 }, { t: 1, speed: 1 }],
        effects: { pushIn: { from: 1, to: 1.06 } } },
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
  music: { source: SONG, offset: 156, gain: 1, fadeIn: 0.15, fadeOut: 0.01 },
  markers: [{ t: 10.417, label: "drop", kind: "drop" }],
  beats: { bpm: 150, firstBeat: 0.02 },
};

test("1440x900 con la musica selezionata: le righe dell'ispettore audio stanno sulla colonna della curva", async ({ browser }) => {
  test.setTimeout(240_000);
  mkdirSync(OUT, { recursive: true });
  const app = await openIsolated(browser, {
    project: "musica-layout-e2e", name: "Musica layout", plan: musicPlan,
    links: { [SONG]: join(homedir(), "Darkroom/projects/drago", SONG) },
    apiPort: Number(process.env.E2E_LAYOUT_PORT ?? 3549) + 2,
    webPort: Number(process.env.E2E_LAYOUT_WEB ?? 4529) + 2,
  });
  try {
    const { page } = app;
    // A copy, but nothing here writes: a selection is not an edit.
    let writes = 0;
    await page.route("**/api/edit", (r) => { if (r.request().method() === "GET") return r.continue(); writes++; return r.fulfill({ json: { ok: true, plan: {}, duration: 0 } }); });
    await page.goto("/p/musica-layout-e2e/video");
    await page.evaluate((re) => { for (const k of Object.keys(localStorage)) if (new RegExp(re).test(k)) localStorage.removeItem(k); }, KEYS.source);
    await page.reload();
    await expect(page.getByTestId("edit-editor")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("edit-editor")).toHaveAttribute("data-layout", "side");
    const video = page.getByTestId("piece-drago");
    await expect(video).toBeVisible({ timeout: 30_000 });
    await monitorLit(page);
    const left = (id: string, inner = "") => page.evaluate(([i, sub]) => document.querySelector(`[data-testid="${i}"] ${sub}`)?.getBoundingClientRect().left ?? null, [id, inner]);
    // the curve's column: the video piece, Curva (it already has one: no menu), the point fields
    await video.click({ position: { x: 80, y: 40 } });
    await expect(page.getByTestId("curve-panel-plot")).toBeVisible();
    const curve = {
      plot: await left("curve-panel-plot"), toolbar: await left("curve-toolbar"),
      pointTime: await left("curve-point-time"), pointFields: await left("curve-point-fields"),
    };
    // the music
    const music = page.locator('[data-testid^="piece-"][data-music="1"]').first();
    await expect(music, "la traccia musica ha un pezzo").toBeVisible({ timeout: 30_000 });
    await music.click({ position: { x: 120, y: 20 } });
    await expect(page.getByTestId("audio-inspector")).toBeVisible();
    await page.mouse.move(1435, 5);
    await page.getByTestId("edit-inspector-panel").evaluate((el) => { el.scrollTop = 0; });
    await page.waitForTimeout(400);
    const m = await measure(page);
    const rows = await page.evaluate(() => {
      const aside = document.querySelector('[data-testid="edit-inspector-panel"]')!.getBoundingClientRect();
      const rowOf = (t: string) => [...document.querySelectorAll('[data-testid="audio-inspector"] > div')]
        .find((r) => (r.textContent ?? "").trim().startsWith(t)) as HTMLElement | undefined;
      const lab = (t: string) => rowOf(t)?.firstElementChild?.getBoundingClientRect().left ?? null;
      const field = (t: string) => rowOf(t)?.querySelector("input")?.getBoundingClientRect().left ?? null;
      const rowBox = (t: string) => { const r = rowOf(t)?.getBoundingClientRect(); return r ? { y: r.y, h: r.height, right: r.right } : null; };
      const inside = [...document.querySelectorAll('[data-testid="audio-inspector"] *')].filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && (r.right > aside.right + 0.5 || r.left < aside.left - 0.5);
      }).length;
      const song = document.querySelector('[data-testid="audio-song-window"]')?.getBoundingClientRect().left ?? null;
      return {
        labels: { volume: lab("volume"), fadeIn: lab("dissolvenza in"), fadeOut: lab("dissolvenza out"), song: lab("canzone") },
        fields: { volume: field("volume"), fadeIn: field("dissolvenza in"), fadeOut: field("dissolvenza out"), songWindow: song },
        rows: { volume: rowBox("volume"), fadeIn: rowBox("dissolvenza in"), fadeOut: rowBox("dissolvenza out") },
        aside: { left: aside.left, right: aside.right }, outside: inside,
      };
    });
    all["1440x900-musica"] = { state: { musica: m, curveColumn: curve, audioRows: rows }, axe: {}, undecided: {} };
    console.log(`MUSICA colonna curva ${JSON.stringify(curve)}\nMUSICA righe audio ${JSON.stringify(rows)}`);
    await page.screenshot({ path: join(OUT, "1440x900-4-musica.png") });
    const problems: string[] = [];
    if (m.inspectorWidth > INSPECTOR_MAX) problems.push(`ispettore ${m.inspectorWidth} px > ${INSPECTOR_MAX}`);
    if (rows.outside) problems.push(`${rows.outside} elementi dell'ispettore audio escono dall'aside`);
    // same label column as the curve's rows (the label cell of a Row), and the fields on one column
    const sameLabel = [rows.labels.volume, rows.labels.fadeIn, rows.labels.fadeOut].every((x) => x !== null && Math.abs(x - rows.labels.volume!) <= 1);
    const sameField = [rows.fields.volume, rows.fields.fadeIn, rows.fields.fadeOut].every((x) => x !== null && Math.abs(x - rows.fields.volume!) <= 1);
    if (!sameLabel) problems.push(`etichette su colonne diverse: ${JSON.stringify(rows.labels)}`);
    if (!sameField) problems.push(`campi su colonne diverse: ${JSON.stringify(rows.fields)}`);
    const { violations, undecided } = await axeScan(page);
    all["1440x900-musica"]!.axe["4-musica"] = violations;
    all["1440x900-musica"]!.undecided["4-musica"] = undecided;
    const cc = violations.find((x) => x.rule === "color-contrast");
    if (cc) problems.push(`axe 4-musica: color-contrast su ${cc.nodes.length} nodi (${cc.nodes.map((n) => `${n.selector} ${n.ratio}`).slice(0, 3).join("; ")})`);
    for (const v of violations) for (const n of v.nodes) console.log(`AXE 1440x900 4-musica ${v.rule}: ${n.selector} «${n.text}» fg ${n.fg ?? "-"} bg ${n.bg ?? "-"} rapporto ${n.ratio ?? "-"}`);
    flush();
    if (writes !== 0) problems.push(`scritture: ${writes}`);
    expect(problems, problems.join("\n")).toEqual([]);
  } finally { await app.stop(); }
});

// ---- the video, on a throw-away project -------------------------------------------------
const PROJECT = "impaginazione-e2e";
const FPS = 24;
/** Two pieces and a marker-free plan, for the header test. */
const plan3 = () => ({
  version: 1, revision: 0, fps: FPS, width: 1080, height: 1920,
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "a", label: "a", source: "media/drago.mp4", in: 0, out: 3, start: 0, speed: 1, effects: {} },
      { id: "b", label: "b", source: "media/drago.mp4", in: 3, out: 6, start: 3, speed: 1, effects: {} },
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
  markers: [],
});
const plan = {
  version: 1, revision: 0, fps: FPS, width: 1080, height: 1920,
  tracks: [
    { id: "v1", kind: "video", items: [{ id: "volo", label: "volo", source: "media/drago.mp4", in: 0, out: 16.25, start: 0, speed: 1, effects: {} }] },
    { id: "a1", kind: "audio", items: [] },
  ],
  markers: [],
};

test("video 1440×900: pezzo, Curva, forma scelta (il menu si chiude), punto trascinato, campi con i numeri", async ({ browser }) => {
  test.setTimeout(240_000);
  mkdirSync(OUT, { recursive: true });
  const raw = join(mkdtempSync(join(tmpdir(), "editor-layout-")), "raw.webm");
  const app = await openIsolated(browser, {
    project: PROJECT, name: "Impaginazione", plan,
    apiPort: Number(process.env.E2E_LAYOUT_PORT ?? 3549),
    webPort: Number(process.env.E2E_LAYOUT_WEB ?? 4529),
    video: raw,
  });
  const t0 = Date.now(); // the page was created a moment ago: the recording starts here
  const { page } = app;
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await app.stop(); } };
  try {
    await app.context.addInitScript(SHOW_POINTER);
    await page.goto(`/p/${PROJECT}/video`);
    const piece = page.getByTestId("piece-volo");
    await expect(piece).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });
    await monitorLit(page);
    await page.waitForTimeout(1500);
    const gesture = (Date.now() - t0) / 1000;
    const move = async (x: number, y: number, steps = 18) => { await page.mouse.move(x, y, { steps }); };
    const centre = async (id: string) => { const b = (await page.getByTestId(id).boundingBox())!; return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };

    await piece.click({ position: { x: 80, y: 40 } });
    await page.waitForTimeout(900);
    await page.getByTestId("speed-mode-curve").click();
    await expect(page.getByTestId("speed-preset-list")).toBeVisible();
    await page.waitForTimeout(1800); // the menu stays open long enough to read it
    // "Personalizzata" (five points at 1x): the fast shapes need more source than this piece has.
    const hero = await centre("speed-preset-custom");
    await move(hero.x, hero.y);
    await page.waitForTimeout(500);
    await page.mouse.click(hero.x, hero.y);
    await expect(page.getByTestId("speed-preset-list")).toHaveCount(0);
    await expect(page.getByTestId("curve-panel-point-2")).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(1200);

    // Drag an inner point of the graph: down (slower) and to the right, slowly.
    const p = await centre("curve-panel-point-2");
    await move(p.x, p.y);
    await page.mouse.down();
    for (let i = 1; i <= 30; i++) {
      await page.mouse.move(p.x + i * 1.5, p.y + i * 2);
      await page.waitForTimeout(40);
    }
    await page.waitForTimeout(500);
    await page.mouse.up();
    await page.waitForTimeout(600);
    const time = await page.getByTestId("curve-point-time").inputValue();
    const speed = await page.getByTestId("curve-point-speed").inputValue();
    console.log(`CAMPI punto 2: tempo ${time} s, velocità ${speed}×`);
    expect(time).not.toBe("");
    expect(speed).not.toBe("");
    await page.waitForTimeout(2200);
    await stop();
    expect(statSync(raw).size, "il video registrato non è vuoto").toBeGreaterThan(10_000);
    const out = join(homedir(), ".topics/media/drago-editor/impaginazione.webm");
    // From just before the gesture, at most 20 s; re-encoded so the cut starts on the exact frame.
    const cut = spawnSync("ffmpeg", ["-v", "error", "-y", "-ss", Math.max(0, gesture - 1).toFixed(2), "-i", raw, "-t", "20",
      "-c:v", "libvpx-vp9", "-b:v", "2M", "-deadline", "realtime", "-cpu-used", "8", "-an", out]);
    expect(cut.status, String(cut.stderr)).toBe(0);
    console.log("VIDEO", out, `da ${gesture.toFixed(1)} s`);
  } finally {
    await stop().catch(() => {});
  }
});
