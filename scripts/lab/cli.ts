#!/usr/bin/env bun
/**
 * `bun run lab <comando>`: porta unica degli strumenti del laboratorio di ritocco.
 * I comandi d'immagine sono in Python (python3 -m scripts.lab); quelli che toccano il database
 * (import-version, review, deliver) sono qui, sopra server/lab.ts.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { LabError, annotateVersion, deliver, importVersion, parseMarkArg, recordReview } from "../../server/lab.ts";

const REPO = resolve(import.meta.dir, "../..");
// `bun run` parte dalla radice del repo: i percorsi relativi valgono da dove l'agente l'ha lanciato
const CWD = process.env.INIT_CWD ?? process.cwd();
const PY_CMDS = ["board", "check", "measure", "matte", "lightwrap", "backdrop", "edit-region", "liquify", "heal", "head3d", "head3d-surface"];

// Homebrew sposta python3 alla versione nuova senza i pacchetti (18/12: python3 = 3.15 senza numpy, lab rotto):
// si prende il primo python che ha numpy, cosi' un aggiornamento non spegne gli strumenti
function labPython(): string {
  for (const py of ["python3", "python3.14", "python3.13", "python3.12"]) {
    if (spawnSync(py, ["-c", "import numpy"], { stdio: "ignore" }).status === 0) return py;
  }
  return "python3";
}

const HELP = `bun run lab <comando> [--help]

Immagini (Python, scripts/lab/):
  board       tavola di revisione di una zona: 1x/2x/3x, schiarita, passa-alto, accanto alle reference
  check       barra di un ritocco locale: fuori zona, giuntura, grana, linee sottili. JSON, exit 1 se salta una soglia
  measure     come check, solo misura
  matte       alpha BiRefNet (HF Space) + primo piano decontaminato (pymatting)
  lightwrap   light wrap 2D dal fondo nuovo + composito
  backdrop    composito soggetto su fondo
  edit-region rifà una zona con Qwen-Image-Edit su ComfyUI (PC di casa): box, maschera, prompt, reference
  liquify     fluidifica un bordo dal contorno attuale al target: warp orizzontale puro; --outer-mode carry: la maglia viaggia col bordo, mai stirata; --inner-target: anche il lato pelle della luce va dove deve
  head3d      modello 3D della testa da una scansione refs/scan-* del telefono: maschere, pose dai punti del viso, gaussian splat sul PC, installato nei refs
  head3d-surface  testa solida da un lavoro head3d sul PC: 2DGS, mesh TSDF con i colori delle foto, taglio di collo e vestiti, installata nei refs
  heal        pennello correttivo su piccole zone: basse frequenze rifatte (armonica, ~ verticale, # sfoca), grana vera del posto o presa accanto (@dx,dy)

Database (versioni e cancello):
  import-version <project> <photo> <file.png> [--parent N] [--note T] [--recipe R]
  regen <project> <photo> --from N --prompt-file p.txt [--ref foto-vera ...] [--count 3] [--note T]
         rigenerazione INTERA da vN con ChatGPT web (gratis), max 3 candidati, ognuno versione figlia «non revisionato»
  review <project> <photo> <version> --reviewer X --author Y --verdict pass|fail --checklist file.json
         checklist: [{"item": 1, "feedback": "...", "status": "ok", "evidence": "..."}], una voce per feedback numerato
  annotate <project> <photo> <version> --mark "x0,y0,x1,y1:etichetta" [--mark ...] [--note T]
         difetti come riquadri numerati sopra la versione (pixel della versione), visibili nella pagina della foto
  deliver <project> <photo> <version>   exit 1 se l'ultima revisione non e' pass; altrimenti segna consegnata e stampa il link

Ad Attilio si mostra solo una versione uscita da deliver (scripts/lab/deliver_guard.py lo controlla).`;

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

function num(v: string | undefined, what: string): number {
  const n = Number(String(v ?? "").replace(/^v/, ""));
  if (!Number.isInteger(n) || n <= 0) fail(`${what} non valido: ${v}`);
  return n;
}

export function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(HELP);
    return 0;
  }
  if (PY_CMDS.includes(cmd)) {
    // DARKROOM_LAB_PY: il python con numpy/scipy, se non e' il python3 del PATH
    const r = spawnSync(process.env.DARKROOM_LAB_PY ?? labPython(), ["-m", "scripts.lab", cmd, ...rest], {
      cwd: CWD,
      stdio: "inherit",
      env: { ...process.env, PYTHONPATH: [REPO, process.env.PYTHONPATH].filter(Boolean).join(":") },
    });
    return r.status ?? 1;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      parent: { type: "string" },
      note: { type: "string" },
      recipe: { type: "string" },
      reviewer: { type: "string" },
      author: { type: "string" },
      verdict: { type: "string" },
      checklist: { type: "string" },
      mark: { type: "string", multiple: true },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  try {
    if (cmd === "import-version") {
      const [project, photo, file] = positionals;
      if (!project || !photo || !file) fail("uso: import-version <project> <photo> <file.png> [--parent N] [--note T]");
      const r = importVersion(project, photo, resolve(CWD, file), {
        parent: values.parent ? num(values.parent, "--parent") : undefined,
        note: values.note,
        recipe: values.recipe,
      });
      console.log(JSON.stringify(r));
      return 0;
    }
    if (cmd === "review") {
      const [project, photo, v] = positionals;
      if (!project || !photo || !v || !values.checklist) {
        fail("uso: review <project> <photo> <version> --reviewer X --author Y --verdict pass|fail --checklist file.json");
      }
      let checklist: unknown;
      try {
        checklist = JSON.parse(readFileSync(resolve(CWD, values.checklist), "utf8"));
      } catch (e) {
        fail(`checklist illeggibile: ${(e as Error).message}`);
      }
      const r = recordReview(project, photo, num(v, "versione"), {
        reviewer: values.reviewer ?? "",
        author: values.author ?? "",
        verdict: values.verdict ?? "",
        checklist,
      });
      console.log(JSON.stringify({ review: r.id, verdict: values.verdict }));
      return 0;
    }
    if (cmd === "annotate") {
      const [project, photo, v] = positionals;
      const marks = values.mark ?? [];
      if (!project || !photo || !v || !marks.length) {
        fail('uso: annotate <project> <photo> <version> --mark "x0,y0,x1,y1:etichetta" [--mark ...] [--note T]');
      }
      const r = annotateVersion(project, photo, num(v, "versione"), marks.map((m, i) => parseMarkArg(m, i + 1)), values.note ?? "");
      console.log(JSON.stringify(r));
      return 0;
    }
    if (cmd === "deliver") {
      const [project, photo, v] = positionals;
      if (!project || !photo || !v) fail("uso: deliver <project> <photo> <version>");
      const r = deliver(project, photo, num(v, "versione"));
      console.log(r.link);
      return 0;
    }
  } catch (e) {
    if (e instanceof LabError) fail(`rifiutato: ${e.message}`);
    throw e;
  }
  fail(`comando sconosciuto: ${cmd}\n\n${HELP}`);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  // regen e' asincrono (aspetta ChatGPT): non passa da main, che e' sincrono
  if (argv[0] === "regen") process.exit(await (await import("./regen.ts")).regenCli(argv.slice(1)));
  process.exit(main(argv));
}
