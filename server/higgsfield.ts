import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./db.ts";

const TOKEN_FILE = join(DATA_DIR, "higgsfield.json");
const MCP_URL = "https://mcp.higgsfield.ai/mcp";
const TOKEN_URL = "https://mcp.higgsfield.ai/oauth2/token";
const RESOURCE = "https://mcp.higgsfield.ai/";
// Cloudflare blocks non-browser UAs on the higgsfield endpoints.
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

type TokenStore = {
  access_token: string;
  refresh_token?: string;
  client_id: string;
  expires_in?: number;
  obtained_at?: number;
  scope?: string;
};

export function higgsfieldConfigured(): boolean {
  return existsSync(TOKEN_FILE);
}

function loadTokens(): TokenStore {
  if (!existsSync(TOKEN_FILE)) {
    throw new Error(
      "Higgsfield non collegato: manca data/higgsfield.json (rifai il flusso OAuth).",
    );
  }
  return JSON.parse(readFileSync(TOKEN_FILE, "utf8")) as TokenStore;
}

function saveTokens(t: TokenStore): void {
  writeFileSync(TOKEN_FILE, JSON.stringify(t, null, 2), { mode: 0o600 });
}

function isExpired(t: TokenStore): boolean {
  if (!t.obtained_at || !t.expires_in) return false;
  // refresh 2 min before actual expiry
  return Date.now() > (t.obtained_at + t.expires_in - 120) * 1000;
}

async function refreshTokens(t: TokenStore): Promise<TokenStore> {
  if (!t.refresh_token) throw new Error("Nessun refresh_token disponibile.");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: t.refresh_token,
    client_id: t.client_id,
    resource: RESOURCE,
  });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": UA,
      accept: "application/json",
    },
    body,
  });
  if (!res.ok) {
    throw new Error(`refresh fallito: ${res.status} ${await res.text()}`);
  }
  const fresh = (await res.json()) as TokenStore;
  const next: TokenStore = {
    ...t,
    ...fresh,
    refresh_token: fresh.refresh_token ?? t.refresh_token,
    client_id: t.client_id,
    obtained_at: Math.floor(Date.now() / 1000),
  };
  saveTokens(next);
  return next;
}

async function accessToken(): Promise<string> {
  let t = loadTokens();
  if (isExpired(t)) t = await refreshTokens(t);
  return t.access_token;
}

function parseRpc(raw: string): any {
  // streamable HTTP returns either plain JSON or SSE framing (data: {...})
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  for (const line of raw.split("\n")) {
    if (line.startsWith("data:")) return JSON.parse(line.slice(5).trim());
  }
  throw new Error(`risposta MCP non parsabile: ${raw.slice(0, 200)}`);
}

/**
 * Un errore di rete passeggero, non una risposta di rifiuto.
 *
 * Serve a distinguere «la connessione e' caduta» da «il servizio ha detto di no»:
 * il primo si puo' ritentare, il secondo no. Misurato durante una serie di ventuno
 * generazioni: due su tre sono morte con «The socket connection was closed
 * unexpectedly» mentre chiedevano lo stato di un lavoro GIA' PAGATO, e con esse i
 * crediti spesi.
 */
export function erroreDiRete(e: unknown): boolean {
  const testo = e instanceof Error ? `${e.name} ${e.message}` : String(e);
  return /socket|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|network|fetch failed|terminated|Connection closed/i.test(testo);
}

let rpcId = 100;

/** Stateless JSON-RPC tools/call against the Higgsfield MCP. Auto-refreshes on 401. */
export async function mcpCall<T = any>(
  name: string,
  args: Record<string, unknown>,
  retry = true,
): Promise<T> {
  const token = await accessToken();
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "user-agent": UA,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcId,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });

  if (res.status === 401 && retry) {
    await refreshTokens(loadTokens());
    return mcpCall<T>(name, args, false);
  }
  const raw = await res.text();
  if (!res.ok) throw new Error(`MCP ${name} ${res.status}: ${raw.slice(0, 300)}`);

  const rpc = parseRpc(raw);
  if (rpc.error) {
    throw new Error(`MCP ${name}: ${JSON.stringify(rpc.error).slice(0, 300)}`);
  }
  const result = rpc.result ?? {};
  return (result.structuredContent ?? result) as T;
}

// ---- High-level helpers ----------------------------------------------------

export type HiggsfieldModel = {
  id: string;
  name: string;
  provider_name: string;
  description: string;
  parameters: { name: string; options?: string[]; default?: string }[];
  aspect_ratios: string[];
  tags: string[];
};

let modelCache: { at: number; models: HiggsfieldModel[] } | null = null;

export async function balance(): Promise<{
  credits: number;
  subscription_plan_type: string;
}> {
  return mcpCall("balance", {});
}

type HfTransaction = { display_name: string; action: string; credits: number; created_at: string };

export type Renewal = { last: number; next: number; credits: number };

/**
 * Prossimo accredito del piano, STIMATO: Higgsfield non espone la data. Negli accrediti veri
 * (26/08, 25/09, 25/10, 24/11) il passo e' di 30 giorni esatti, e un azzeramento anticipato
 * (29/11) fa ripartire il conto: si parte quindi sempre dall'ultimo accredito del piano.
 */
export function estimateRenewal(items: HfTransaction[]): Renewal | null {
  const g = items
    .filter((t) => t.action === "grant" && t.display_name === "Subscription Credits")
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  if (!g) return null;
  const last = Date.parse(g.created_at);
  return { last, next: last + 30 * 86_400_000, credits: g.credits };
}

let renewalCache: { at: number; value: Renewal | null } | null = null;

/** Lo storico e' a pagine da 10: si tiene 6 ore, 10 minuti se la data e' gia' passata o manca. */
export async function renewal(): Promise<Renewal | null> {
  const c = renewalCache;
  const ttl = c?.value && c.value.next > Date.now() ? 6 * 3_600_000 : 600_000;
  if (c && Date.now() - c.at < ttl) return c.value;
  let value: Renewal | null = null;
  let cursor: number | string | null = null;
  for (let i = 0; i < 100 && !value; i++) {
    const r: { items?: HfTransaction[]; next_cursor?: number | string | null } = await mcpCall(
      "transactions",
      cursor == null ? { limit: 50 } : { limit: 50, cursor },
    );
    value = estimateRenewal(r.items ?? []);
    if (r.next_cursor == null || r.next_cursor === cursor) break;
    cursor = r.next_cursor;
  }
  renewalCache = { at: Date.now(), value };
  return value;
}

export async function listImageModels(): Promise<HiggsfieldModel[]> {
  if (modelCache && Date.now() - modelCache.at < 10 * 60 * 1000) {
    return modelCache.models;
  }
  const out = await mcpCall<{ items: HiggsfieldModel[] }>("models_explore", {
    action: "list",
    type: "image",
    input: "image",
    limit: 40,
  });
  const models = (out.items ?? []).filter((m) => m.id !== "ms_image"); // skip brand-kit-required
  modelCache = { at: Date.now(), models };
  return models;
}

export async function getCost(
  model: string,
  prompt: string,
  params: Record<string, unknown>,
): Promise<{ credits: number; credits_exact: number } | null> {
  try {
    const out = await mcpCall<{ cost?: { credits: number; credits_exact: number } }>(
      "generate_image",
      { params: { model, prompt, get_cost: true, ...params } },
    );
    return out.cost ?? null;
  } catch {
    // some models (marketing studio) don't support get_cost
    return null;
  }
}

type UploadResult = {
  uploads: { upload_url: string; media_id: string; url: string }[];
};

/** Bake EXIF orientation into pixels (Higgsfield reads raw pixels, ignoring the
 *  EXIF flag, so a phone photo with orientation 6/8 would come out rotated).
 *  Returns a temp JPEG path, or the original path if normalization fails. */
async function normalizeOrientation(srcPath: string): Promise<{
  path: string;
  cleanup: boolean;
}> {
  const out = join(DATA_DIR, "uploads", `hf_oriented_${Date.now()}.jpg`);
  mkdirSync(join(DATA_DIR, "uploads"), { recursive: true });
  const py =
    "from PIL import Image, ImageOps; import sys; " +
    "im = ImageOps.exif_transpose(Image.open(sys.argv[1])); " +
    "im.convert('RGB').save(sys.argv[2], 'JPEG', quality=95)";
  try {
    const proc = Bun.spawn({
      cmd: ["python3", "-c", py, srcPath, out],
      stdout: "ignore",
      stderr: "pipe",
    });
    const code = await proc.exited;
    if (code === 0 && existsSync(out)) return { path: out, cleanup: true };
  } catch {
    // fall through to original
  }
  return { path: srcPath, cleanup: false };
}

export async function uploadImage(localPath: string): Promise<string> {
  const oriented = await normalizeOrientation(localPath);
  try {
    const filename = (oriented.path.split("/").pop() ?? "image.jpg").replace(
      /\.[^.]+$/,
      ".jpg",
    );
    const contentType = "image/jpeg";

    const up = await mcpCall<UploadResult>("media_upload", {
      filename,
      content_type: contentType,
    });
    const slot = up.uploads?.[0];
    if (!slot?.upload_url || !slot?.media_id) {
      throw new Error("media_upload: nessuna upload_url restituita");
    }
    const bytes = readFileSync(oriented.path);
    const put = await fetch(slot.upload_url, {
      method: "PUT",
      headers: { "content-type": contentType },
      body: bytes,
    });
    if (!put.ok) throw new Error(`upload PUT fallito: ${put.status}`);

    await mcpCall("media_confirm", { media_id: slot.media_id, type: "image" });
    return slot.media_id;
  } finally {
    if (oriented.cleanup) {
      try {
        unlinkSync(oriented.path);
      } catch {}
    }
  }
}

/** Full edit pipeline: upload reference → generate → poll → download to outputPath. */
/**
 * Un'immagine dal solo testo.
 *
 * `generateEdit` parte sempre da una fotografia: e' cio' che serve a rifinire uno
 * scatto, ma non a fare un'illustrazione che non esiste ancora. La differenza sta
 * tutta in `medias`, che qui non c'e'; il resto — preventivo, attesa, scaricamento —
 * e' lo stesso lavoro, quindi e' lo stesso codice.
 */
export async function generaDaTesto(opts: {
  prompt: string;
  model: string;
  params?: Record<string, unknown>;
  outputPath: string;
  onLog?: (msg: string) => void;
}): Promise<{ credits: number | null }> {
  return eseguiGenerazione({ ...opts, mediaId: null });
}

export async function generateEdit(opts: {
  imagePath: string;
  prompt: string;
  model: string;
  params?: Record<string, unknown>;
  outputPath: string;
  onLog?: (msg: string) => void;
  /** Ruolo dell'immagine: "image" per i piu', "image_references" per GPT Image 2.5. */
  mediaRole?: string;
  /** Immagini in piu' (es. un fotogramma di riferimento per ottica e luce), dopo la principale. */
  extraImagePaths?: string[];
}): Promise<{ credits: number | null }> {
  const { imagePath, prompt, model, params = {}, outputPath, onLog, mediaRole } = opts;
  const log = onLog ?? (() => {});

  log(`upload ${imagePath.split("/").pop()}`);
  const mediaId = await uploadImage(imagePath);
  const extraIds: string[] = [];
  for (const p of opts.extraImagePaths ?? []) {
    log(`upload ${p.split("/").pop()}`);
    extraIds.push(await uploadImage(p));
  }
  return eseguiGenerazione({ prompt, model, params, outputPath, onLog, mediaId, mediaRole, extraIds });
}

async function eseguiGenerazione(opts: {
  prompt: string;
  model: string;
  params?: Record<string, unknown>;
  outputPath: string;
  onLog?: (msg: string) => void;
  mediaId: string | null;
  mediaRole?: string;
  extraIds?: string[];
}): Promise<{ credits: number | null }> {
  const { prompt, model, params = {}, outputPath, mediaId } = opts;
  const log = opts.onLog ?? (() => {});

  // Preflight cost — the generation payload doesn't reliably expose credits,
  // but get_cost.credits_exact matches the actual balance delta.
  let preflightCost: number | null = null;
  try {
    const c = await getCost(model, prompt, params);
    preflightCost = c?.credits_exact ?? null;
  } catch {
    preflightCost = null;
  }

  log(`generate model=${model}`);
  const gen = await mcpCall<{ results?: { id: string }[] }>("generate_image", {
    params: {
      model,
      prompt,
      ...(mediaId
        ? {
            medias: [mediaId, ...(opts.extraIds ?? [])].map((value) => ({
              role: opts.mediaRole ?? "image",
              value,
            })),
          }
        : {}),
      ...params,
    },
  });
  const jobId = gen.results?.[0]?.id;
  if (!jobId) throw new Error(`generate_image: nessun job id (${JSON.stringify(gen).slice(0, 200)})`);

  log(`poll job ${jobId}`);
  const deadline = Date.now() + 5 * 60 * 1000;
  let creditsSpent: number | null = null;
  while (Date.now() < deadline) {
    type Stato = {
      generation?: {
        status: string;
        results?: { rawUrl?: string; raw_url?: string; url?: string };
        credits?: number;
      };
    };
    let st: Stato;
    try {
      st = await mcpCall<Stato>("job_status", { jobId, sync: true });
    } catch (e) {
      // La generazione e' gia' partita e gia' pagata: una connessione caduta mentre
      // ne chiediamo lo stato non e' un motivo per buttarla via. Si riprova finche'
      // c'e' tempo. Cio' che NON si ripete e' `generate_image`, che rifarlo
      // vorrebbe dire pagarlo due volte.
      if (!erroreDiRete(e)) throw e;
      log(`sondaggio caduto, riprovo: ${e instanceof Error ? e.message.slice(0, 60) : e}`);
      await sleep(4000);
      continue;
    }
    const g = st.generation;
    const status = g?.status;
    if (status === "completed") {
      const url = g?.results?.rawUrl ?? g?.results?.raw_url ?? g?.results?.url;
      if (!url) throw new Error("job completed ma nessun rawUrl");
      creditsSpent = g?.credits ?? preflightCost;
      log(`download ${url.slice(0, 60)}`);
      // Stesso ragionamento: l'immagine esiste ed e' pagata, scaricarla e' una
      // lettura e ripeterla non costa niente.
      let buf: Buffer | null = null;
      for (let tentativo = 1; tentativo <= 3 && !buf; tentativo++) {
        try {
          const img = await fetch(url, { headers: { "user-agent": UA } });
          if (!img.ok) throw new Error(`download risultato fallito: ${img.status}`);
          buf = Buffer.from(await img.arrayBuffer());
        } catch (e) {
          if (tentativo === 3 || !erroreDiRete(e)) throw e;
          await sleep(2000 * tentativo);
        }
      }
      writeFileSync(outputPath, buf!);
      return { credits: creditsSpent };
    }
    if (status === "failed" || status === "nsfw") {
      throw new Error(`generazione ${status}`);
    }
    if (status === "ip_detected") {
      throw new Error("generazione bloccata (ip_detected): contenuto coperto da copyright");
    }
    await sleep(4000);
  }
  throw new Error("timeout: generazione Higgsfield non completata in 5 min");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
