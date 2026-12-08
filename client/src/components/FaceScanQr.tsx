// Il QR da inquadrare col telefono per la scansione del volto. Il pannello
// crea una sessione (token che scade), mostra il QR e resta in ascolto: quando
// la scansione arriva lo dice qui, senza dover andare a cercare la cartella.
import { useEffect, useState } from "react";
import { jsonFetch, pq } from "../api";

type Session = { token: string; url: string; expires_at: number };
type Status = {
  valid: boolean;
  problem: string | null;
  uploads: number;
  last_folder: string | null;
  proportions: { ok?: boolean; simmetria?: { indice_asimmetria_pct: number } } | null;
};

export function FaceScanQr({ onScan }: { onScan?: () => void }) {
  const [open, setOpen] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || session) return;
    setError(null);
    jsonFetch<Session>("/api/scan/session", { method: "POST", body: "{}" })
      .then(setSession)
      .catch((e: Error) => setError(e.message));
  }, [open, session]);

  useEffect(() => {
    if (!open || !session) return;
    let seen = -1;
    const tick = () =>
      jsonFetch<Status>(`/api/scan/session/${session.token}`)
        .then((s) => {
          setStatus(s);
          if (seen >= 0 && s.uploads > seen) onScan?.();
          seen = s.uploads;
        })
        .catch(() => {});
    void tick();
    const t = setInterval(tick, 4000);
    return () => clearInterval(t);
  }, [open, session, onScan]);

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="text-[11px] px-2 py-1 border border-neutral-700 hover:border-amber-500 hover:text-amber-500"
        data-testid="face-scan-open"
      >
        Scansiona il volto dal telefono
      </button>
      {open && (
        <div
          className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
          onClick={() => setOpen(false)}
        >
          <div
            className="bg-neutral-950 border border-neutral-800 p-5 max-w-sm w-full space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-baseline">
              <h3 className="font-semibold">Scansione del volto</h3>
              <button onClick={() => setOpen(false)} className="ml-auto text-neutral-500 hover:text-white">
                ✕
              </button>
            </div>
            {error && <p className="text-sm text-amber-400">{error}</p>}
            {session && (
              <>
                <img
                  src={pq(`/api/scan/session/${session.token}/qr.svg`)}
                  alt="QR della scansione"
                  className="w-full bg-white p-2"
                  data-testid="face-scan-qr"
                />
                <p className="text-xs text-neutral-400">
                  Inquadralo con la fotocamera dell'iPhone (nella tailnet). Gira piano la testa in cerchio: gli scatti
                  partono da soli e finiscono nelle reference. Vale fino a{" "}
                  {new Date(session.expires_at).toLocaleString("it-IT", { dateStyle: "short", timeStyle: "short" })}.
                </p>
                <a href={session.url} className="block text-[11px] text-neutral-500 break-all hover:text-amber-500">
                  {session.url}
                </a>
                {status && status.uploads > 0 && (
                  <p className="text-sm text-green-400">
                    Arrivata: refs/{status.last_folder}
                    {status.proportions?.ok
                      ? ` · asimmetria ${status.proportions.simmetria?.indice_asimmetria_pct}%`
                      : ""}
                  </p>
                )}
                {status && !status.valid && <p className="text-sm text-amber-400">{status.problem}</p>}
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
