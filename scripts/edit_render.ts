#!/usr/bin/env bun
/**
 * Render a project's `edit.json` and archive the file as one of its clips, from the shell:
 * the same path POST /api/edit/render takes, without needing the server.
 *
 *   bun run scripts/edit_render.ts <project-id>
 */
import { loadPlan, renderAndArchive } from "../server/edit.ts";
import { planFrames } from "../shared/editPlan.ts";
import { getProject, withProject } from "../server/project.ts";

const pid = process.argv[2];
if (!pid || pid === "--help") {
  console.log("uso: bun run scripts/edit_render.ts <progetto>  (renderizza edit.json e lo archivia fra le clip)");
  process.exit(pid ? 0 : 2);
}
if (!getProject(pid)) {
  console.error(`progetto "${pid}" non trovato nel registro`);
  process.exit(2);
}

await withProject(pid, async () => {
  const plan = loadPlan();
  if (!plan) throw new Error(`"${pid}" non ha un edit.json`);
  const total = planFrames(plan);
  const t0 = performance.now();
  let last = -1;
  const row = await renderAndArchive(plan, (f) => {
    const pct = Math.floor((f / total) * 10) * 10;
    if (pct !== last) {
      last = pct;
      console.log(`  ${f}/${total} fotogrammi`);
    }
  });
  const sec = ((performance.now() - t0) / 1000).toFixed(1);
  console.log(`render in ${sec} s, revisione ${plan.revision ?? 0}`);
  console.log(`clip ${row.id}: ${row.file} (${row.width}x${row.height}, ${row.duration} s, audio ${row.has_audio ? "si" : "no"})`);
});
