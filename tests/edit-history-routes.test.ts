import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { app } from "../server/app.ts";
import { editPath } from "../server/edit.ts";
import { currentProjectId, dirs, updateProject } from "../server/project.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));

const req = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request(path, {
    method,
    headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

/** A plan without sources: what changes between steps is a marker, enough for the history. */
const plan = (note: string) => ({
  version: 1, fps: 24, width: 128, height: 224,
  tracks: [{ id: "v1", kind: "video", items: [] }, { id: "a1", kind: "audio", items: [] }],
  markers: [{ t: 0.5, label: note, kind: "note" }],
});
const notes = (h: { steps: { plan: { markers: { label: string }[] } }[] }) => h.steps.map((s) => s.plan.markers[0]?.label ?? "");
const history = async () => (await req("GET", "/api/edit/history")).json;

describe("plan history through the API", () => {
  beforeAll(() => {
    updateProject(currentProjectId(), { views: ["photo", "video"] });
  });

  test("a plan written on disk is the first step; a bare PUT is an agent's step, labelled", async () => {
    writeFileSync(editPath(), JSON.stringify(plan("zero")));
    let h = await history();
    expect(h.steps.map((s: any) => s.label)).toEqual(["piano di partenza"]);
    expect(h.head).toBe(h.steps[0].id);

    const r = await req("PUT", "/api/edit", plan("uno"), { "x-edit-label": encodeURIComponent("aggiunta una nota") });
    expect(r.status).toBe(200);
    h = await history();
    expect(h.steps.map((s: any) => [s.label, s.author])).toEqual([["piano di partenza", "agent"], ["aggiunta una nota", "agent"]]);
    expect(h.head).toBe(r.json.head);
    expect(h.steps[1].pieces).toBe(0);
  });

  test("the editor's save carries its steps, in order, each after its base", async () => {
    const h0 = await history();
    const base = h0.head;
    const r = await req("PUT", "/api/edit", {
      plan: plan("tre"),
      client: "finestra-1",
      history: {
        head: "step-3",
        steps: [
          { id: "step-2", label: "nota due", at: 1, base, plan: plan("due") },
          { id: "step-3", label: "nota tre", at: 2, base: "step-2", plan: plan("tre") },
        ],
      },
    });
    expect(r.status).toBe(200);
    const h = await history();
    expect(notes(h)).toEqual(["zero", "uno", "due", "tre"]);
    expect(h.steps.slice(2).map((s: any) => [s.id, s.author, s.client])).toEqual([["step-2", "person", "finestra-1"], ["step-3", "person", "finestra-1"]]);
    expect(h.head).toBe("step-3");
    // The head's plan is the one the server saved (normalised, with its revision).
    expect(h.steps[3].plan.revision).toBe(r.json.plan.revision);
  });

  test("an undo is a save that moves the mark: no new step, edit.json follows", async () => {
    const r = await req("PUT", "/api/edit", { plan: plan("due"), client: "finestra-1", history: { head: "step-2", steps: [] } });
    expect(r.status).toBe(200);
    const h = await history();
    expect(notes(h)).toEqual(["zero", "uno", "due", "tre"]);
    expect(h.head).toBe("step-2");
    expect((await req("GET", "/api/edit")).json.plan.markers[0].label).toBe("due");
    const rev = await req("GET", "/api/edit/revision");
    expect(rev.json.head).toBe("step-2");
  });

  test("restore: a step on the line moves the mark; nothing is added or lost", async () => {
    const h0 = await history();
    const first = h0.steps[0].id;
    const r = await req("POST", "/api/edit/history/restore", { id: first });
    expect(r.status).toBe(200);
    expect(r.json.plan.markers[0].label).toBe("zero");
    const h = await history();
    expect(h.head).toBe(first);
    expect(notes(h)).toEqual(["zero", "uno", "due", "tre"]);
    expect((await req("GET", "/api/edit")).json.plan.markers[0].label).toBe("zero");
    expect((await req("POST", "/api/edit/history/restore", { id: "non-esiste" })).status).toBe(404);
  });

  test("a new gesture from the past drops the later steps into a branch; restore brings one back as a new step", async () => {
    const h0 = await history();
    const r = await req("PUT", "/api/edit", {
      plan: plan("ramo"), client: "finestra-1",
      history: { head: "step-r", steps: [{ id: "step-r", label: "nota ramo", at: 3, base: h0.head, plan: plan("ramo") }] },
    });
    expect(r.status).toBe(200);
    let h = await history();
    expect(notes(h)).toEqual(["zero", "ramo"]);
    expect(h.dropped.map((d: any) => d.label)).toEqual(["aggiunta una nota", "nota due", "nota tre"]);
    expect(h.dropped.every((d: any) => d.after === h.steps[0].id)).toBe(true);
    expect((await req("GET", "/api/edit/history/step-3")).json.plan.markers[0].label).toBe("tre");

    const back = await req("POST", "/api/edit/history/restore", { id: "step-3" });
    expect(back.status).toBe(200);
    h = await history();
    expect(notes(h)).toEqual(["zero", "ramo", "tre"]);
    expect(h.steps[2].label).toBe("ripristinato: nota tre");
    expect(h.head).toBe(back.json.head);
  });

  test("a plan rewritten straight on disk becomes an agent's step before the next save", async () => {
    writeFileSync(editPath(), JSON.stringify({ ...plan("a mano"), revision: 999 }));
    const rev = await req("GET", "/api/edit/revision");
    const h = await history();
    expect(h.steps.at(-1).label).toBe("piano cambiato sul disco da un agente");
    expect(rev.json.head).toBe(h.head);
    expect(notes(h).at(-1)).toBe("a mano");
  });

  test("the history survives a restart: a fresh process reads the same line", () => {
    const before = readdirSync(join(dirs().ROOT, "edit-history")).length;
    expect(before).toBeGreaterThan(3);
    const r = spawnSync(process.execPath, ["-e", `
      const { readHistory } = await import("./server/editHistory.ts");
      const h = readHistory();
      console.log(JSON.stringify({ head: h.head, labels: h.steps.map((s) => s.label) }));
    `], { cwd: REPO, env: process.env, encoding: "utf8" });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
    expect(out.labels).toEqual(["piano di partenza", "nota ramo", "ripristinato: nota tre", "piano cambiato sul disco da un agente"]);
  });

  test("an id that is not a safe file name is refused", async () => {
    const r = await req("PUT", "/api/edit", { plan: plan("x"), history: { head: "../../evil", steps: [{ id: "../../evil", label: "x", plan: plan("x") }] } });
    expect(r.status).toBe(500);
    expect(existsSync(join(dirs().ROOT, "evil.json"))).toBe(false);
  });
});
