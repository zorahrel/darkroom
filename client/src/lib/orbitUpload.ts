// Caricamento a pezzi della scansione a orbita. Il telefono sta su una rete
// che cade (Wi-Fi che passa al 5G, schermo che si spegne): ogni pezzo si
// riprova, e dopo un errore si chiede al server quanto ha gia' ricevuto e si
// riparte da li', invece di ricominciare un video da un giga.

export type OrbitFile = { kind: "video" | "photo"; index: number; name: string; blob: Blob };

export type UploadOptions = {
  token: string;
  project: string;
  /** Per i test: la stessa firma di fetch. */
  fetchImpl?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  chunkSize?: number;
  /** Tentativi per pezzo prima di arrendersi. */
  retries?: number;
  /** Attesa base fra un tentativo e l'altro, raddoppia a ogni errore. */
  backoffMs?: number;
  onProgress?: (sent: number, total: number) => void;
};

export const CHUNK_SIZE = 8 * 1024 * 1024;

export class UploadError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

/** Carica i file in una cartella nuova e chiude la scansione con `meta`.
 *  Restituisce la risposta di /finish. Un 403 (QR scaduto) non si riprova. */
export async function uploadOrbit(files: OrbitFile[], meta: Record<string, unknown>, o: UploadOptions) {
  const f = o.fetchImpl ?? ((u: string, i?: RequestInit) => fetch(u, i));
  const chunk = o.chunkSize ?? CHUNK_SIZE;
  const retries = o.retries ?? 6;
  const backoff = o.backoffMs ?? 800;
  const tok = encodeURIComponent(o.token);
  const proj = `project=${encodeURIComponent(o.project)}`;
  const total = files.reduce((s, x) => s + x.blob.size, 0);
  let doneBytes = 0;

  const start = await f(`/api/scan/orbit/${tok}/start?${proj}`, { method: "POST" });
  const sb = await json(start);
  if (!start.ok) throw new UploadError(String(sb.error ?? `errore ${start.status}`), start.status);
  const folder = String(sb.folder);
  const base = `/api/scan/orbit/${tok}/${encodeURIComponent(folder)}`;

  for (const file of files) {
    const id = `kind=${file.kind}&index=${file.index}&name=${encodeURIComponent(file.name)}`;
    let offset = 0;
    let fails = 0;
    for (;;) {
      const end = Math.min(file.blob.size, offset + chunk);
      const last = end >= file.blob.size;
      try {
        const res = await f(
          `${base}/chunk?${proj}&${id}&offset=${offset}&total=${file.blob.size}${last ? "&last=1" : ""}`,
          { method: "PUT", body: file.blob.slice(offset, end), headers: { "Content-Type": "application/octet-stream" } },
        );
        const b = await json(res);
        if (res.status === 403) throw new UploadError(String(b.error ?? "QR scaduto"), 403);
        if (!res.ok) throw new UploadError(String(b.error ?? `errore ${res.status}`), res.status);
        offset = end;
        fails = 0;
        o.onProgress?.(doneBytes + offset, total);
        if (last) break;
      } catch (e) {
        if (e instanceof UploadError && e.status === 403) throw e;
        if (++fails > retries) throw e instanceof Error ? e : new Error(String(e));
        await sleep(backoff * 2 ** (fails - 1));
        // Da dove ripartire lo dice il server: il pezzo puo' essere arrivato
        // anche se la risposta si e' persa.
        try {
          const st = await f(`${base}/status?${proj}&${id}`);
          const sj = await json(st);
          if (st.status === 403) throw new UploadError(String(sj.error ?? "QR scaduto"), 403);
          if (st.ok) {
            if (sj.done === true && Number(sj.have) === file.blob.size) break;
            offset = Math.min(Number(sj.have) || 0, file.blob.size);
          }
        } catch (e2) {
          if (e2 instanceof UploadError && e2.status === 403) throw e2;
          // rete ancora giu': si riprova dallo stesso punto al giro dopo
        }
      }
    }
    doneBytes += file.blob.size;
    o.onProgress?.(doneBytes, total);
  }

  const fin = await f(`${base}/finish?${proj}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(meta),
  });
  const fb = await json(fin);
  if (!fin.ok) throw new UploadError(String(fb.error ?? `errore ${fin.status}`), fin.status);
  return fb as { folder: string; files: string[]; video: string | null; frames: number };
}
