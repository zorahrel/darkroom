/**
 * Rigenerazione INTERA da una versione base con ChatGPT web (gratis), N candidati in fila.
 * Ogni candidato riuscito entra come versione figlia della base, con nota «non revisionato»:
 * da li' passa da `lab check`, `lab review` (altro agente) e `lab deliver` come ogni altra.
 * Le reference sono solo foto vere: una versione generata come reference si rifiuta (regola del progetto).
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { db } from "../../server/db.ts";
import { LabError, importVersion } from "../../server/lab.ts";
import { dirsFor, withProject } from "../../server/project.ts";
import { runWorker, runWorkerOpenBrowser } from "../../server/worker.ts";

type Worker = (i: { image: string; prompt: string; output: string; refs?: string[] }) => Promise<{ status: string; error?: string }>;
export type RegenOpts = { project: string; photo: string; from: number; prompt: string; refs: string[]; count: number; note?: string; worker?: Worker; pauseMs?: number; outDir?: string };
export type RegenResult = { candidate: number; version?: number; path?: string; error?: string };

export async function regen(o: RegenOpts): Promise<RegenResult[]> {
  const generated = o.refs.find((r) => /[\\/]generations[\\/]/.test(r));
  if (generated) throw new LabError(`reference generata rifiutata (solo foto vere): ${generated}`);
  const image = withProject(o.project, () =>
    (db().query("SELECT image_path FROM versions WHERE photo_id = ? AND version_number = ?").get(o.photo, o.from) as { image_path: string } | null)?.image_path,
  );
  if (!image) throw new LabError(`versione base sconosciuta: v${o.from}`);
  const outDir = o.outDir ?? join(dirsFor(o.project).DATA_DIR, "regen");
  mkdirSync(outDir, { recursive: true });
  // come il servizio (plist: WORKER_BACKEND=openbrowser -> Chrome for Testing headless): Chrome.app non c'e' piu',
  // e il backend cdp risponde «Connection refused». cdp solo se chiesto esplicitamente.
  const worker = o.worker ?? ((process.env.WORKER_BACKEND ?? "openbrowser") === "cdp" ? runWorker : runWorkerOpenBrowser) as unknown as Worker;
  const out: RegenResult[] = [];
  for (let i = 1; i <= o.count; i++) {
    const output = join(outDir, `v${o.from}-${Date.now()}-c${i}.png`);
    const r = await withProject(o.project, () => worker({ image, prompt: o.prompt, output, refs: o.refs }));
    if (r.status !== "ok") {
      out.push({ candidate: i, error: String(r.error ?? r.status) });
      // limite d'uso: gli altri candidati fallirebbero uguale
      if (/chatgpt-throttled/i.test(String(r.error))) break;
    } else {
      const note = `${o.note ? `${o.note} · ` : ""}candidato ${i}/${o.count}, rigenerazione intera da v${o.from}, non revisionato`;
      const v = importVersion(o.project, o.photo, output, { parent: o.from, note, recipe: "lab regen" });
      out.push({ candidate: i, version: v.version, path: v.path });
    }
    if (i < o.count && (o.pauseMs ?? 20_000) > 0) await new Promise((res) => setTimeout(res, o.pauseMs ?? 20_000));
  }
  return out;
}

export async function regenCli(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { from: { type: "string" }, "prompt-file": { type: "string" }, ref: { type: "string", multiple: true }, count: { type: "string" }, note: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  const [project, photo] = positionals;
  if (values.help || !project || !photo || !values.from || !values["prompt-file"]) {
    console.log("uso: regen <project> <photo> --from N --prompt-file p.txt [--ref foto-vera ...] [--count 3] [--note T]");
    return values.help ? 0 : 1;
  }
  const count = Math.min(3, Math.max(1, Number(values.count ?? 3)));
  const r = await regen({ project, photo, from: Number(values.from.replace(/^v/, "")), prompt: readFileSync(resolve(values["prompt-file"]), "utf8"), refs: (values.ref ?? []).map((f) => resolve(f)), count, note: values.note });
  console.log(JSON.stringify(r));
  return r.some((x) => x.version) ? 0 : 1;
}
