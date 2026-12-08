// Scansione del volto dal telefono: sessioni con token, proporzioni del viso dai
// landmark, nomi dei file. Niente HTTP qui (sta in routes/scan.ts), cosi' le
// misure si provano su landmark fissi.
//
// Le proporzioni sono in unita' di DISTANZA INTERPUPILLARE (centri delle iridi,
// landmark 468 e 473): e' l'unica lunghezza del viso che non cambia con
// l'espressione e che il modello trova con precisione sub-pixel. Tutto il resto
// diventa un rapporto, confrontabile fra una foto e l'altra a qualunque
// distanza dalla fotocamera.
//
// Convenzione dei lati, la stessa di scripts/misura_proporzioni.py: «_sx_foto» e
// «_dx_foto» sono il lato SINISTRO e DESTRO NELL'IMMAGINE NON SPECCHIATA (il
// sinistro nella foto e' l'occhio destro della persona). I fotogrammi della
// fotocamera frontale arrivano non specchiati: lo specchio e' solo nell'anteprima.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { db } from "./db.ts";
import { IRIS_L, IRIS_R, MEASURES, MIDLINE, PAIRS } from "./faceMeasures.ts";

export type Point = [number, number, number];

export type ScanFrame = {
  /** Nome del file nel multipart (es. «frame_03»). */
  field: string;
  /** Angolo raccolto (`frontale` o l'id del bersaglio). */
  target: string;
  label: string;
  yaw: number;
  pitch: number;
  /** Posa senza la centratura (la pagina la sottrae per guidare il giro). */
  yaw_raw?: number;
  pitch_raw?: number;
  sharpness: number;
  brightness: number;
  width: number;
  height: number;
  frontal: boolean;
  /** 478 punti normalizzati [x, y, z] della Face Mesh. */
  landmarks: Point[];
};

export type ScanMeta = {
  version: 1;
  started_at: number;
  user_agent?: string;
  video_mime?: string | null;
  frames: ScanFrame[];
  /** Larghezza del collo in pixel per fotogramma frontale, dal segmentatore. */
  neck?: { field: string; width_px: number; rows: number }[];
};

// ---- Sessioni ---------------------------------------------------------------

/** Durata massima di un QR: la pagina di caricamento resta raggiungibile solo
 *  per questo tempo, poi il token non vale piu'. */
export const MAX_TTL_HOURS = 24;

export type ScanSession = {
  token: string;
  created_at: number;
  expires_at: number;
  uploads: number;
  last_folder: string | null;
};

export function createSession(ttlHours = MAX_TTL_HOURS, now = Date.now()): ScanSession {
  const hours = Math.min(Math.max(ttlHours, 0.1), MAX_TTL_HOURS);
  const s: ScanSession = {
    // 128 bit: si indovina solo per caso, e un tentativo costa una richiesta.
    token: randomBytes(16).toString("base64url"),
    created_at: now,
    expires_at: now + Math.round(hours * 3600_000),
    uploads: 0,
    last_folder: null,
  };
  db().run(
    "INSERT INTO scan_sessions (token, created_at, expires_at, uploads, last_folder) VALUES (?, ?, ?, 0, NULL)",
    [s.token, s.created_at, s.expires_at],
  );
  return s;
}

export function getSession(token: string): ScanSession | null {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  return (
    db()
      .query<ScanSession, [string]>(
        "SELECT token, created_at, expires_at, uploads, last_folder FROM scan_sessions WHERE token = ?",
      )
      .get(token) ?? null
  );
}

/** Il token vale? Ritorna il motivo se no, per dirlo sul telefono. */
export function sessionProblem(s: ScanSession | null, now = Date.now()): string | null {
  if (!s) return "QR non valido: generane uno nuovo da Darkroom";
  if (now > s.expires_at) return "QR scaduto: generane uno nuovo da Darkroom";
  return null;
}

export function recordUpload(token: string, folder: string): void {
  db().run("UPDATE scan_sessions SET uploads = uploads + 1, last_folder = ? WHERE token = ?", [folder, token]);
}

// ---- Indirizzo pubblico ------------------------------------------------------

function tailscaleBin(): string | null {
  const candidates = [
    process.env.TAILSCALE_BIN,
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    join(homedir(), "bin", "tailscale"),
    "/usr/local/bin/tailscale",
    "/opt/homebrew/bin/tailscale",
  ].filter(Boolean) as string[];
  return candidates.find((c) => existsSync(c)) ?? null;
}

let cachedBase: { url: string | null; at: number } | null = null;

/** L'indirizzo HTTPS da cui il telefono raggiunge Darkroom.
 *
 *  La fotocamera in una pagina web si apre solo in un contesto sicuro: un
 *  `http://192.168…` sul telefono non arriva nemmeno a chiedere il permesso.
 *  Quindi: `DARKROOM_PUBLIC_URL` se e' impostato, altrimenti il nome della
 *  macchina nella tailnet con la porta di `tailscale serve`
 *  (`DARKROOM_TAILNET_PORT`, 8443), che ha un certificato valido e resta
 *  dentro la tailnet. `null` = nessuna via nota: lo dice l'interfaccia. */
export function publicBaseUrl(now = Date.now()): string | null {
  if (process.env.DARKROOM_PUBLIC_URL) return process.env.DARKROOM_PUBLIC_URL.replace(/\/$/, "");
  if (cachedBase && now - cachedBase.at < 5 * 60_000) return cachedBase.url;
  let url: string | null = null;
  const bin = tailscaleBin();
  if (bin) {
    try {
      // Il binario dell'app per Mac fa da CLI solo se lo capisce dall'ambiente:
      // sotto launchd (ambiente minimo) prova ad aprire l'interfaccia grafica e
      // fallisce. TAILSCALE_BE_CLI=1 lo costringe a rispondere da CLI.
      const p = Bun.spawnSync([bin, "status", "--json"], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, TAILSCALE_BE_CLI: "1" },
      });
      if (p.exitCode === 0) {
        const dns = String(JSON.parse(new TextDecoder().decode(p.stdout))?.Self?.DNSName ?? "").replace(/\.$/, "");
        if (dns) url = `https://${dns}:${process.env.DARKROOM_TAILNET_PORT ?? "8443"}`;
      }
    } catch {
      // tailscale assente o spento: si ricade su «nessuna via nota»
    }
  }
  cachedBase = { url, at: now };
  return url;
}

export function scanUrl(base: string, projectId: string, token: string): string {
  return `${base}/p/${encodeURIComponent(projectId)}/scan?t=${token}`;
}

// ---- Nomi ------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, "0");

/** `scan-YYYYMMDD-HHMM` nell'ora locale del server. */
export function scanFolderName(d: Date): string {
  return `scan-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** Prefisso delle reference: «io-» come le altre foto vere della persona, cosi'
 *  stanno nel gruppo «Io» e gli strumenti di misura le riconoscono. */
export function refPrefix(d: Date): string {
  return `io-scansione-volto-${pad(d.getDate())}${pad(d.getMonth() + 1)}`;
}

// ---- Proporzioni -------------------------------------------------------------

/** Distanza interpupillare media di un adulto, per la stima in millimetri. */
export const ASSUMED_IPD_MM = 63;

type P2 = [number, number];
type P3 = [number, number, number];

const sub3 = (a: P3, b: P3): P3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a: P3, b: P3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit3 = (a: P3): P3 => {
  const n = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / n, a[1] / n, a[2] / n];
};

/** I landmark nel sistema DEL VISO: u lungo la linea delle pupille (verso
 *  destra nella foto), v dalla fronte al mento, origine fra le pupille, in
 *  unita' di distanza interpupillare.
 *
 *  Perche' in 3D e non sui pixel: con la profondita' della mesh (z, stessa
 *  scala di x) le misure si prendono sul piano del viso, e rollio, pitch e yaw
 *  non accorciano piu' larghezze e altezze. NON toglie tutto: lo zigomo e la
 *  mandibola sono punti del contorno, e il contorno scorre con la rotazione.
 *  Su una frontale vera girata di 4° la simmetria degli zigomi esce al 30% sia
 *  sui pixel sia in 3D — per questo i frontali si scattano solo con la testa
 *  dritta e la simmetria porta un avviso quando non lo era. */
export function facePoints(f: Pick<ScanFrame, "landmarks" | "width" | "height">): { pts: P2[]; ipd: number } {
  const p = f.landmarks.map(([x, y, z]) => [x * f.width, y * f.height, z * f.width] as P3);
  const r = p[IRIS_R]!;
  const l = p[IRIS_L]!;
  const o: P3 = [(r[0] + l[0]) / 2, (r[1] + l[1]) / 2, (r[2] + l[2]) / 2];
  const ipd = Math.hypot(l[0] - r[0], l[1] - r[1], l[2] - r[2]);
  const ex = unit3(sub3(l, r));
  // v: dalla fronte al mento, tolta la parte lungo ex (Gram-Schmidt).
  const down = sub3(p[152]!, p[10]!);
  const k = dot3(down, ex);
  const ey = unit3([down[0] - k * ex[0], down[1] - k * ex[1], down[2] - k * ex[2]]);
  const pts = p.map((q) => {
    const d = sub3(q, o);
    return [dot3(d, ex) / ipd, dot3(d, ey) / ipd] as P2;
  });
  return { pts, ipd };
}

/** Distanza interpupillare in pixel dell'immagine (per le misure che vengono
 *  dai pixel, come il collo). */
export function ipdPixels(f: Pick<ScanFrame, "landmarks" | "width" | "height">): number {
  const r = f.landmarks[IRIS_R]!;
  const l = f.landmarks[IRIS_L]!;
  return Math.hypot((l[0] - r[0]) * f.width, (l[1] - r[1]) * f.height);
}

function measureFrame(f: ScanFrame): Record<string, number> {
  const { pts } = facePoints(f);
  const out: Record<string, number> = {};
  for (const m of MEASURES) {
    const a: P2 = m.a < 0 ? [0, 0] : pts[m.a]!;
    const b = pts[m.b]!;
    out[m.key] = m.axis === "y" ? Math.abs(b[1] - a[1]) : Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return out;
}

function symmetryFrame(f: ScanFrame): Record<string, { sx_foto: number; dx_foto: number; dislivello: number }> {
  const { pts } = facePoints(f);
  // La mediana: nel sistema del viso e' verticale, basta la sua u.
  const u0 = median(MIDLINE.map((i) => pts[i]![0]));
  const out: Record<string, { sx_foto: number; dx_foto: number; dislivello: number }> = {};
  for (const p of PAIRS) {
    const L = pts[p.l]!;
    const R = pts[p.r]!;
    out[p.key] = {
      sx_foto: Math.abs(L[0] - u0),
      dx_foto: Math.abs(R[0] - u0),
      // Positivo = il punto a destra nella foto sta piu' in basso.
      dislivello: R[1] - L[1],
    };
  }
  return out;
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (!n) return NaN;
  return n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
}

/** Deviazione assoluta mediana: quanto ballano le misure fra un frontale e l'altro. */
function mad(xs: number[]): number {
  const m = median(xs);
  return median(xs.map((x) => Math.abs(x - m)));
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** I fotogrammi buoni per le proporzioni: frontali veri. Un viso girato di 10°
 *  accorcia la larghezza di un lato e la misura non e' piu' quella del viso. */
export function frontalFrames(frames: ScanFrame[]): ScanFrame[] {
  return frames.filter(
    (f) => f.landmarks?.length >= 478 && Math.abs(f.yaw) <= 6 && Math.abs(f.pitch) <= 6,
  );
}

export function computeProportions(meta: ScanMeta, folderName: string) {
  const fr = frontalFrames(meta.frames);
  if (fr.length === 0) {
    return { ok: false as const, error: "nessun fotogramma frontale con i landmark: proporzioni non misurabili" };
  }
  const per = fr.map(measureFrame);
  const misure: Record<string, { valore: number; dispersione: number; descrizione: string }> = {};
  for (const m of MEASURES) {
    const xs = per.map((p) => p[m.key]!).filter(Number.isFinite);
    misure[m.key] = { valore: r3(median(xs)), dispersione: r3(mad(xs)), descrizione: m.what };
  }

  // Collo: viene dal segmentatore sul telefono, solo se si vedeva.
  const neckRows = (meta.neck ?? []).filter((n) => n.width_px > 0 && n.rows >= 8);
  if (neckRows.length) {
    const byField = new Map(fr.map((f) => [f.field, f]));
    const xs = neckRows
      .map((n) => {
        const f = byField.get(n.field);
        return f ? n.width_px / ipdPixels(f) : NaN;
      })
      .filter(Number.isFinite);
    if (xs.length) {
      misure.larghezza_collo = {
        valore: r3(median(xs)),
        dispersione: r3(mad(xs)),
        descrizione: "larghezza del collo sotto la mandibola (pelle del corpo nel segmentatore)",
      };
    }
  }

  const sym = fr.map(symmetryFrame);
  const simmetria: Record<string, { sx_foto: number; dx_foto: number; differenza_pct: number; dislivello: number }> = {};
  const diffs: number[] = [];
  for (const p of PAIRS) {
    const L = median(sym.map((s) => s[p.key]!.sx_foto));
    const R = median(sym.map((s) => s[p.key]!.dx_foto));
    const diff = (R - L) / ((R + L) / 2);
    diffs.push(Math.abs(diff));
    simmetria[p.key] = {
      sx_foto: r3(L),
      dx_foto: r3(R),
      differenza_pct: Math.round(diff * 1000) / 10,
      dislivello: r3(median(sym.map((s) => s[p.key]!.dislivello))),
    };
  }

  const ipdPx = median(fr.map(ipdPixels));
  const raws = fr.map((f) => f.yaw_raw).filter((x): x is number => typeof x === "number");
  const yawRaw = raws.length ? median(raws) : null;
  const mm: Record<string, number> = {};
  for (const [k, v] of Object.entries(misure)) mm[k] = Math.round(v.valore * ASSUMED_IPD_MM * 10) / 10;

  return {
    ok: true as const,
    scansione: folderName,
    unita: "distanza interpupillare (centri delle iridi) = 1, misure sul piano del viso (landmark 3D)",
    lati: "sx_foto / dx_foto = lato sinistro / destro nell'immagine NON specchiata (sx_foto = occhio destro della persona)",
    fotogrammi_frontali: fr.map((f) => f.field),
    distanza_interpupillare_px: Math.round(ipdPx * 10) / 10,
    misure,
    yaw_frontali_gradi: yawRaw,
    simmetria: {
      // La simmetria e' la misura piu' sensibile a una testa appena girata:
      // si dice quando i frontali non lo erano del tutto.
      avviso:
        yawRaw !== null && Math.abs(yawRaw) > 2
          ? `frontali girati di ${yawRaw.toFixed(1)}°: la simmetria e' poco affidabile, le altre misure no`
          : null,
      // 0 = perfettamente simmetrico; e' la mediana degli scarti fra i due lati.
      indice_asimmetria_pct: Math.round(median(diffs) * 1000) / 10,
      coppie: simmetria,
    },
    rapporti: {
      larghezza_zigomi_su_altezza_occhi_mento: r3(misure.larghezza_zigomi!.valore / misure.occhi_mento!.valore),
      mandibola_su_zigomi: r3(misure.larghezza_mandibola!.valore / misure.larghezza_zigomi!.valore),
      bocca_su_naso: r3(misure.larghezza_bocca!.valore / misure.larghezza_naso!.valore),
    },
    millimetri_stimati: {
      ipotesi: `distanza interpupillare ${ASSUMED_IPD_MM} mm (media adulta): e' una stima, non una misura`,
      valori: mm,
    },
  };
}
