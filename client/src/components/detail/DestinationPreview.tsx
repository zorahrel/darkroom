import { useEffect, useState } from "react";
import { assoluto, currentProject, jsonFetch } from "../../api/http";
import { ProfileView, TabBar, type Planned, type Profile } from "../../pages/Instagram";

/**
 * Anteprima «a destinazione»: la versione aperta mostrata dove andra' a finire,
 * alle misure vere, invece che a tutto schermo.
 *
 * Una foto profilo si sceglie a 32 punti nel feed e a 28 nella barra in basso,
 * non a 1254 px: un viso che regge grande puo' diventare una macchia scura in
 * piccolo, ed e' li' che lo vede chi scorre. Cosi' si sfogliano le versioni con
 * la striscia sotto e si giudica direttamente nel posto giusto.
 *
 * Misure in punti iOS (1 px CSS = 1 punto), le stesse di `pages/Instagram.tsx`:
 * profilo 88, storie 64, messaggi 56, feed 32, barra 28. Nome, numeri e bio sono
 * quelli della copia del profilo vero (`/api/instagram`), non testo inventato.
 */

export type Destination = "ig-avatar" | "ig-profilo";

export const DESTINATIONS: { id: Destination; label: string }[] = [
  { id: "ig-avatar", label: "avatar IG" },
  { id: "ig-profilo", label: "profilo IG" },
];

type IgPayload = {
  settings: { avatar: { project: string; photo: string; version: number; focus_y?: number } | null };
  profile: Profile | null;
  planned: Planned[];
};

// Il profilo cambia di rado: una lettura per sessione, condivisa fra le versioni.
let cache: Promise<IgPayload> | null = null;
const loadIg = () => (cache ??= jsonFetch<IgPayload>("/api/instagram"));

const RING = "linear-gradient(45deg,#feda75,#fa7e1e,#d62976,#962fbf,#4f5bd5)";

export function IgAvatarPreview({
  src,
  photoId,
  versionNumber,
}: {
  src: string;
  photoId: string;
  versionNumber: number;
}) {
  const [ig, setIg] = useState<IgPayload | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const dark = localStorage.getItem("darkroom.ig.tema") !== "chiaro";
  useEffect(() => {
    loadIg().then(setIg, (e) => setErr(String((e as Error).message ?? e)));
  }, []);

  const p = ig?.profile ?? null;
  const set = ig?.settings.avatar ?? null;
  const project = currentProject();
  const isCurrent = !!set && set.project === project && set.photo === photoId && set.version === versionNumber;
  // Il ritaglio quadrato tiene il viso: nei ritratti di questo progetto sta nel terzo alto.
  const focusY = set?.focus_y ?? 0.32;
  const username = p?.username ?? "—";
  const bg = dark ? "#000" : "#fff";
  const fg = dark ? "#f5f5f5" : "#000";
  const sub = dark ? "#a8a8a8" : "#737373";
  const muted = dark ? "#262626" : "#efefef";

  const circle = (size: number, img: string | null, ring?: "storia" | "barra") => {
    const inner = (
      <span className="block rounded-full overflow-hidden" style={{ width: size, height: size, background: muted }}>
        {img && (
          <img
            src={img}
            alt=""
            draggable={false}
            className="w-full h-full object-cover"
            style={{ objectPosition: `50% ${Math.round(focusY * 100)}%` }}
          />
        )}
      </span>
    );
    if (ring === "storia")
      return (
        <span className="block rounded-full" style={{ padding: 2.5, background: RING }}>
          <span className="block rounded-full" style={{ padding: 2.5, background: bg }}>
            {inner}
          </span>
        </span>
      );
    if (ring === "barra")
      return (
        <span className="block rounded-full" style={{ border: `2px solid ${fg}` }}>
          {inner}
        </span>
      );
    return inner;
  };

  async function useAsAvatar() {
    setSaving(true);
    try {
      await jsonFetch("/api/instagram", {
        method: "PUT",
        body: JSON.stringify({ avatar: { project, photo: photoId, version: versionNumber, focus_y: focusY } }),
      });
      cache = null;
      setIg(await loadIg());
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    } finally {
      setSaving(false);
    }
  }

  const label = (t: string) => (
    <div style={{ color: sub, fontSize: 11, letterSpacing: 0.2, margin: "18px 16px 8px" }}>{t}</div>
  );

  return (
    <div
      data-testid="dest-ig-avatar"
      className="absolute inset-x-0 top-0 bottom-12 z-10 overflow-y-auto"
      style={{ background: bg, color: fg, fontSize: 14, fontFamily: "-apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif" }}
      // Il riquadro sotto mostra l'originale finche' e' premuto: qui non deve scattare.
      onMouseDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
    >
      <div className="mx-auto pb-16" style={{ width: 393, maxWidth: "100%" }}>
        <div
          className="flex items-center justify-between gap-2"
          style={{ padding: "10px 16px", borderBottom: `1px solid ${muted}` }}
        >
          <span style={{ fontSize: 12, color: sub }}>
            Anteprima · v{versionNumber} come foto profilo, misure vere
          </span>
          <button
            type="button"
            disabled={saving || isCurrent}
            onClick={useAsAvatar}
            className="shrink-0 rounded-lg px-3 py-1.5 text-xs font-semibold disabled:opacity-60"
            style={{ background: isCurrent ? muted : "#0095f6", color: isCurrent ? sub : "#fff" }}
          >
            {isCurrent ? "Già nel profilo di prova" : saving ? "Salvo…" : "Metti nel profilo di prova"}
          </button>
        </div>
        {err && <div style={{ padding: "8px 16px", color: "#f87171", fontSize: 12 }}>Profilo non letto: {err}</div>}
        {ig && !p && (
          <div style={{ padding: "8px 16px", color: sub, fontSize: 12 }}>
            Nessun account collegato a questo progetto: sceglilo nella pagina Instagram (Impostazioni) e qui compaiono nome, numeri e storie veri.
          </div>
        )}

        {label("Profilo · 88 pt")}
        <div className="flex items-center" style={{ gap: 22, padding: "0 16px" }}>
          {circle(88, src)}
          <div className="min-w-0">
            <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 6 }}>{p?.full_name || username}</div>
            {p && (
              <div className="flex" style={{ gap: 20 }}>
                {[
                  [p.counts.posts, "post"],
                  [p.counts.followers, "follower"],
                  [p.counts.following, "seguiti"],
                ].map(([n, l]) => (
                  <div key={l} style={{ lineHeight: "17px" }}>
                    <div style={{ fontWeight: 600 }}>{n ?? "—"}</div>
                    <div>{l}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
        {p?.bio?.[0] && <div style={{ padding: "10px 16px 0", lineHeight: "18px" }}>{p.bio[0]}</div>}

        {p?.avatar && (
          <>
            {label("Accanto a quella di adesso · 88 pt")}
            <div className="flex" style={{ gap: 28, padding: "0 16px" }}>
              {[
                ["ora su Instagram", assoluto(p.avatar)],
                [`v${versionNumber}`, src],
              ].map(([t, s]) => (
                <div key={t} className="flex flex-col items-center" style={{ gap: 6 }}>
                  {circle(88, s ?? null)}
                  <span style={{ fontSize: 12, color: sub }}>{t}</span>
                </div>
              ))}
            </div>
          </>
        )}

        {label("Storie in alto nella home · 64 pt")}
        <div className="flex overflow-hidden" style={{ gap: 14, padding: "0 16px" }}>
          <div className="flex flex-col items-center shrink-0" style={{ gap: 5, width: 74 }}>
            {circle(64, src, "storia")}
            <span style={{ fontSize: 12 }}>La tua storia</span>
          </div>
          {(p?.highlights ?? [])
            .filter((h) => h.image)
            .slice(0, 3)
            .map((h, i) => (
              <div key={i} className="flex flex-col items-center shrink-0" style={{ gap: 5, width: 74 }}>
                <span className="block rounded-full" style={{ padding: 2.5, background: RING }}>
                  <span className="block rounded-full" style={{ padding: 2.5, background: bg }}>
                    <img src={assoluto(h.image!)} alt="" className="rounded-full object-cover" style={{ width: 64, height: 64 }} />
                  </span>
                </span>
                <span className="truncate" style={{ fontSize: 12, color: sub, maxWidth: 74 }}>{h.title}</span>
              </div>
            ))}
        </div>

        {label("Lista dei messaggi · 56 pt")}
        <div className="flex items-center" style={{ gap: 12, padding: "0 16px" }}>
          {circle(56, src)}
          <div className="min-w-0">
            <div style={{ fontWeight: 600 }}>{p?.full_name || username}</div>
            <div style={{ color: sub, fontSize: 13 }}>{username}</div>
          </div>
        </div>

        {label("Intestazione di un post nel feed · 32 pt")}
        <div className="flex items-center" style={{ gap: 10, padding: "0 16px" }}>
          {circle(32, src)}
          <b style={{ fontSize: 14 }}>{username}</b>
          <span className="ml-auto" style={{ fontWeight: 700, letterSpacing: 1 }}>···</span>
        </div>

        {label("Barra in basso · 28 pt")}
        <div style={{ padding: "0 16px" }}>
          <div
            className="flex items-center justify-end"
            style={{ height: 50, borderRadius: 25, padding: "0 18px", background: dark ? "rgba(38,38,42,0.9)" : "rgba(0,0,0,0.06)" }}
          >
            {circle(28, src, "barra")}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * La pagina del profilo intera, come la vede chi la apre: la stessa di
 * `pages/Instagram.tsx` (intestazione, highlight, griglia dei post veri e di
 * quelli del progetto non ancora usciti), con la versione aperta come avatar.
 */
export function IgProfilePreview({ src: rel }: { src: string }) {
  // ProfileView e TabBar passano l'avatar da `assoluto`, che antepone la radice
  // dell'API a ogni percorso: l'URL gia' pronto dell'anteprima va reso assoluto.
  const src = new URL(rel, window.location.href).href;
  const [ig, setIg] = useState<IgPayload | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const dark = localStorage.getItem("darkroom.ig.tema") !== "chiaro";
  useEffect(() => {
    loadIg().then(setIg, (e) => setErr(String((e as Error).message ?? e)));
  }, []);
  const p = ig?.profile ?? null;
  const planned = (ig?.planned ?? []).filter((x) => x.cover);
  const real = Number((p?.counts.posts ?? "").replace(/[.,]/g, "")) || null;
  const postCount = real != null ? (real + planned.length).toLocaleString("it-IT") : (p?.counts.posts ?? null);
  const focusY = ig?.settings.avatar?.focus_y ?? 0.32;
  const bg = dark ? "#000" : "#fff";
  return (
    <div
      data-testid="dest-ig-profilo"
      className="absolute inset-x-0 top-0 bottom-12 z-10 overflow-y-auto"
      style={{ background: dark ? "#0a0a0a" : "#e5e5e5" }}
      onMouseDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
    >
      <div
        className="relative mx-auto min-h-full"
        style={{ width: 393, maxWidth: "100%", background: bg, color: dark ? "#f5f5f5" : "#000", fontSize: 14, fontFamily: "-apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif" }}
      >
        {err && <div style={{ padding: 16, color: "#f87171", fontSize: 12 }}>Profilo non letto: {err}</div>}
        {ig && !p && (
          <div style={{ padding: 16, fontSize: 13, opacity: 0.7 }}>
            Nessun account collegato a questo progetto: sceglilo nella pagina Instagram (Impostazioni).
          </div>
        )}
        {p && (
          <>
            <ProfileView p={p} dark={dark} avatar={src} focusY={focusY} postCount={postCount} planned={planned} />
            {/* La barra galleggia in fondo alla finestra visibile, come nell'app. */}
            <div className="sticky bottom-0" style={{ height: 0 }}>
              <div className="absolute inset-x-0 bottom-0" style={{ height: 104 }}>
                <TabBar dark={dark} avatar={src} focusY={focusY} />
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
