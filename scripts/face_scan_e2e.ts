// Prova da capo a fondo della scansione del volto, senza telefono: WebKit che
// finge un iPhone, e una fotocamera finta che mostra foto vere di un volto
// (prima una frontale, poi le girate). Prova che MediaPipe trova il viso, che
// gli scatti partono, che il caricamento arriva e crea la cartella con
// proportions.json. NON prova la fotocamera vera dell'iPhone ne' il giro di una
// testa vera: quello lo dice solo una scansione di una persona.
//
//   bun run scripts/face_scan_e2e.ts <progetto> <cartella-immagini> [out-dir]
//
// La cartella contiene 960x1280 JPEG: `*p00*` e' la frontale, le altre le girate.
import { webkit, devices } from "playwright";
import { existsSync, readFileSync, readdirSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const [project = "test", imgDir = "/tmp/facescan", outDir = "/tmp/facescan-out"] = process.argv.slice(2);
const BASE = process.env.DARKROOM_URL ?? "http://127.0.0.1:3535";
mkdirSync(outDir, { recursive: true });

const files = readdirSync(imgDir).filter((f) => f.endsWith(".jpg")).sort();
const frontal = files.find((f) => f.includes("p00"));
if (!frontal) throw new Error("manca la frontale (*p00*)");
const others = files.filter((f) => f !== frontal);
// La frontale resta finche' la pagina non entra nel giro (la prova lo segnala
// con __fakeGo), poi le girate due volte e di nuovo la frontale.
const seq = [{ f: frontal, ms: 0 }, ...[...others, ...others].map((f) => ({ f, ms: 2200 })), { f: frontal, ms: 600000 }];

const s = (await (
  await fetch(`${BASE}/api/scan/session?project=${project}`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } })
).json()) as { token: string };
if (!s.token) throw new Error(`sessione non creata: ${JSON.stringify(s)}`);

const browser = await webkit.launch();
const ctx = await browser.newContext({ ...devices["iPhone 13"], recordVideo: { dir: outDir, size: { width: 390, height: 844 } } });
await ctx.route("**/__fake/**", (route) => {
  const name = decodeURIComponent(route.request().url().split("/__fake/")[1]!);
  route.fulfill({ body: readFileSync(join(imgDir, name)), contentType: "image/jpeg" });
});
await ctx.addInitScript((seqArg: { f: string; ms: number }[]) => {
  const w = window as unknown as Record<string, unknown>;
  const fake = async () => {
    const c = document.createElement("canvas");
    c.width = 960;
    c.height = 1280;
    const g = c.getContext("2d")!;
    const imgs = await Promise.all(
      seqArg.map(
        (x) =>
          new Promise<HTMLImageElement>((ok) => {
            const i = new Image();
            i.onload = () => ok(i);
            i.src = `/__fake/${encodeURIComponent(x.f)}`;
          }),
      ),
    );
    const draw = () => {
      const go = w.__fakeGo as number | undefined;
      let t = go ? performance.now() - go : -1;
      let k = 0;
      if (t >= 0) k = 1;
      while (k < seqArg.length - 1 && t > seqArg[k]!.ms) t -= seqArg[k++]!.ms;
      w.__fakeCurrent = seqArg[k]!.f;
      g.drawImage(imgs[k]!, 0, 0);
      // un pixel che cambia: senza, il video non avanza e il ciclo non rianalizza
      g.fillStyle = `rgb(${Math.floor(performance.now()) % 255},0,0)`;
      g.fillRect(0, 0, 1, 1);
      requestAnimationFrame(draw);
    };
    draw();
    return c.captureStream(30);
  };
  // Sul prototipo: WebKit rifiuta con NotAllowedError prima di guardare un
  // metodo assegnato all'istanza.
  Object.defineProperty(MediaDevices.prototype, "getUserMedia", { value: fake, configurable: true, writable: true });
  w.__fakeInstalled = true;
}, seq);

const page = await ctx.newPage();
const logs: string[] = [];
page.on("console", (m) => logs.push(`[console] ${m.text()}`));
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
await page.goto(`${BASE}/p/${project}/scan?t=${s.token}`);
await page.getByTestId("scan-start").click();
await page.locator('[data-phase="center"], [data-phase="error"]').waitFor({ timeout: 90_000 });
if (await page.locator('[data-phase="error"]').count()) {
  console.log("ERRORE:", await page.getByTestId("scan-error").textContent(), logs.join("\n"));
  process.exit(1);
}
await page.screenshot({ path: join(outDir, "1-centratura.png") });
await page.locator('[data-phase="rotate"]').waitFor({ timeout: 60_000 }).catch(async (e) => {
  const h = page.getByTestId("scan-hint");
  console.log("ferma in centratura:", await h.textContent(), "posa grezza", await h.getAttribute("data-yaw"), await h.getAttribute("data-pitch"));
  throw e;
});
await page.evaluate(() => ((window as unknown as Record<string, unknown>).__fakeGo = performance.now()));
await page.screenshot({ path: join(outDir, "2-giro.png") });

// Pose lette sulle foto girate: e' anche la taratura del segno e dell'ampiezza.
const seen = new Map<string, string[]>();
const tEnd = Date.now() + 2200 * others.length * 2 + 1500;
while (Date.now() < tEnd) {
  const cur = (await page.evaluate(() => (window as unknown as { __fakeCurrent?: string }).__fakeCurrent)) ?? "?";
  const h = page.getByTestId("scan-hint");
  const y = await h.getAttribute("data-yaw").catch(() => null);
  const p = await h.getAttribute("data-pitch").catch(() => null);
  const txt = await h.textContent().catch(() => "");
  if (y) seen.set(cur, [...(seen.get(cur) ?? []), `${y}/${p} «${txt}»`]);
  await page.waitForTimeout(400);
}
await page.screenshot({ path: join(outDir, "3-fine-giro.png") });
await page.getByTestId("scan-finish").click();
await page.locator('[data-phase="done"], [data-phase="review"]').first().waitFor({ timeout: 30_000 });
await page.locator('[data-phase="done"]').waitFor({ timeout: 180_000 }).catch(() => {});
await page.screenshot({ path: join(outDir, "4-archiviata.png"), fullPage: true });
const phase = await page.locator("[data-phase]").getAttribute("data-phase");
const done = phase === "done" ? await page.getByTestId("scan-done").textContent() : null;

const st = (await (await fetch(`${BASE}/api/scan/session/${s.token}?project=${project}`)).json()) as {
  last_folder: string | null;
  proportions: { ok: boolean } | null;
};
await ctx.close();
await browser.close();

for (const [f, v] of seen) console.log(`posa su ${f}: ${v.slice(-2).join(" | ")}`);
console.log("fase finale:", phase, "|", done);
console.log("cartella:", st.last_folder, "proportions.ok:", st.proportions?.ok);
if (logs.some((l) => l.startsWith("[pageerror]"))) console.log(logs.filter((l) => l.startsWith("[pageerror]")).join("\n"));
const ok = phase === "done" && !!st.last_folder && st.proportions?.ok === true;
console.log("video della prova:", readdirSync(outDir).filter((f) => f.endsWith(".webm")).map((f) => join(outDir, f)).join(", "));
process.exit(ok && existsSync(outDir) ? 0 : 1);
