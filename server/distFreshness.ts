import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The stamp the build leaves next to `dist/index.html`: client source -> content hash. */
export const SOURCES_STAMP = "sources.json";

const sourceHash = (p: string) => createHash("sha1").update(readFileSync(p)).digest("hex");

/** Every client source the build reads, as a path relative to the repo. */
function clientSources(repoRoot: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true }) as unknown as import("node:fs").Dirent[];
    } catch {
      return;
    }
    for (const e of entries) {
      // node_modules and dist are not sources: watching them would keep the
      // alarm permanently on and therefore useless.
      if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      // Always "/" in the key: a build made on Windows (offload to the PC) writes the
      // stamp with "\\" and the Mac would then never find a single file in it.
      else if (/\.(tsx?|css|html)$/.test(e.name)) out.push(p.slice(repoRoot.length + 1).replaceAll("\\", "/"));
    }
  };
  walk(join(repoRoot, "client"));
  return out;
}

/**
 * Written by the build (vite plugin in client/vite.config.ts). Without it a
 * file merely touched after the build (a checkout, an edit undone, a session
 * that rewrote it identical) raised the alarm with nothing actually changed:
 * on 18/12 ZoomStage.tsx, identical to HEAD, flagged a dashboard that was current.
 */
export function writeSourcesStamp(repoRoot: string, distDir = join(repoRoot, "dist")): void {
  const stamp: Record<string, string> = {};
  for (const rel of clientSources(repoRoot)) stamp[rel] = sourceHash(join(repoRoot, rel));
  writeFileSync(join(distDir, SOURCES_STAMP), JSON.stringify(stamp));
}

function readStamp(repoRoot: string): Record<string, string> | null {
  try {
    const raw: Record<string, string> = JSON.parse(readFileSync(join(repoRoot, "dist", SOURCES_STAMP), "utf8"));
    // Stamps written on Windows before the keys were normalised.
    return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.replaceAll("\\", "/"), v]));
  } catch {
    return null;
  }
}

/**
 * Is the `dist` being served older than the client sources?
 *
 * The server serves `dist/` statically, but nothing rebuilds it when
 * `client/src` changes. The result is silent and poisonous: you look at the
 * dashboard, you see the UI from nine days ago and you conclude a change was
 * never made — while it is right there in the code. It really happened, for
 * nine days, and there was not a single signal anywhere.
 *
 * Here nothing is guessed: the most recent file under `client/` is compared
 * against `dist/index.html`. Returns null when all is well.
 */
export function staleDist(repoRoot: string): { newest: string; ageSeconds: number } | null {
  const distIndex = join(repoRoot, "dist", "index.html");
  if (!existsSync(distIndex)) {
    return { newest: "(dist assente)", ageSeconds: 0 };
  }
  const builtAt = statSync(distIndex).mtimeMs;

  // mtime is only the cheap filter: a file newer than the build counts only
  // if its content differs from what the build read (when the stamp exists).
  const stamp = readStamp(repoRoot);
  let newest = { path: "", mtime: 0 };
  for (const rel of clientSources(repoRoot)) {
    const p = join(repoRoot, rel);
    const m = statSync(p).mtimeMs;
    if (m <= builtAt || m <= newest.mtime) continue;
    if (stamp && stamp[rel] === sourceHash(p)) continue;
    newest = { path: p, mtime: m };
  }

  if (!newest.path || newest.mtime <= builtAt) return null;
  return {
    newest: newest.path.replace(repoRoot + "/", ""),
    ageSeconds: Math.round((newest.mtime - builtAt) / 1000),
  };
}

/** A warning line ready to print, or null if the build is up to date. */
export function staleDistWarning(repoRoot: string): string | null {
  const s = staleDist(repoRoot);
  if (!s) return null;
  if (s.newest === "(dist assente)") {
    return "[dist] MANCA il build del client: la dashboard non verra' servita. Esegui: bun run build:client";
  }
  const mins = Math.round(s.ageSeconds / 60);
  const when = mins >= 60 ? `${Math.round(mins / 60)}h` : `${mins}min`;
  return `[dist] Il build del client e' VECCHIO di ${when} rispetto a ${s.newest}: stai servendo una dashboard superata. Esegui: bun run build:client`;
}
