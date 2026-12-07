import { useEffect, useMemo, useRef, useState } from "react";
import { thumbGenUrl, type Version } from "../../api";
import { Thumb } from "../Thumb";

/** Un ritocco sta sotto la sua principale (`parent_version_id`); il resto e' una generazione. */
export function isRetouch(v: Version): boolean {
  return v.parent_version_id != null;
}

/** «v364 · r1» per un ritocco, «v364» per una principale. */
export function versionLabel(v: Version, versions: Version[]): string {
  if (v.parent_version_id == null) return `v${v.version_number}`;
  const parent = versions.find((x) => x.id === v.parent_version_id);
  return parent ? `v${parent.version_number} · r${v.retouch_number ?? "?"}` : `v${v.version_number}`;
}

/** La stella: «questa e' uscita bene, la tengo». E' il verdetto `keep`, lo stesso dell'Albero. */
export function isStarred(v: Version): boolean {
  return v.verdict === "keep";
}

export const STARRED_ONLY_KEY = "darkroom.strip.starredOnly";
const NO_DISCARDS: number[] = [];

/**
 * Le versioni che restano nella striscia col filtro «solo stellate»: le stellate non messe da
 * parte, piu' sempre la preferita e quella aperta (anche se non stellate o scartate), cosi' il
 * punto in cui si e' non sparisce. Una principale resta anche se e' stellato solo un suo ritocco.
 * Torna gli id visibili, principali e ritocchi insieme.
 */
export function visibleWhenStarredOnly(
  versions: Version[],
  { favoriteVersionId, openId, discarded }: { favoriteVersionId: number | null; openId: number | null; discarded: number[] },
): Set<number> {
  const out = new Set<number>();
  const set = new Set(discarded);
  const keep = (v: Version) => {
    out.add(v.id);
    if (v.parent_version_id != null) out.add(v.parent_version_id);
  };
  for (const v of versions) {
    if (v.id === favoriteVersionId || v.id === openId) keep(v);
    else if (isStarred(v) && !set.has(v.version_number)) keep(v);
  }
  return out;
}

function readStarredOnly(): boolean {
  try {
    return localStorage.getItem(STARRED_ONLY_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Pellicola delle versioni sotto l'anteprima: solo le principali, la piu'
 * vecchia a sinistra. I ritocchi della selezionata stanno in una seconda riga
 * sotto (r1, r2…), con «originale» per tornare alla principale. I `?v=`
 * continuano a puntare al numero globale, quindi un ritocco si apre lo stesso.
 */
export function VersionStrip({
  photoId,
  versions,
  current,
  favoriteVersionId,
  discarded = NO_DISCARDS,
  onSelect,
  onToggleStar,
}: {
  photoId: string;
  versions: Version[];
  current: number;
  favoriteVersionId: number | null;
  /** Numeri delle versioni messe da parte nel Flusso: col filtro acceso non si vedono. */
  discarded?: number[];
  onSelect: (idx: number) => void;
  onToggleStar: (versionId: number) => void;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const selectedRef = useRef<HTMLDivElement>(null);
  const [starredOnly, setStarredOnly] = useState(readStarredOnly);
  const toggleStarredOnly = () =>
    setStarredOnly((on) => {
      try {
        localStorage.setItem(STARRED_ONLY_KEY, on ? "0" : "1");
      } catch {
        /* storage pieno o bloccato: il filtro vale lo stesso fino al ricaricamento */
      }
      return !on;
    });

  const shown = versions[current];
  // La principale della selezionata: e' lei che si accende nella prima riga anche
  // quando si guarda un suo ritocco.
  const rootId = shown ? (shown.parent_version_id ?? shown.id) : null;
  const retouchesOf = (id: number) =>
    versions
      .map((v, idx) => ({ v, idx }))
      .filter(({ v }) => v.parent_version_id === id)
      .sort((a, b) => (a.v.retouch_number ?? 0) - (b.v.retouch_number ?? 0));
  const visible = useMemo(
    () =>
      starredOnly
        ? visibleWhenStarredOnly(versions, { favoriteVersionId, openId: shown?.id ?? null, discarded })
        : null,
    [starredOnly, versions, favoriteVersionId, shown?.id, discarded],
  );
  const isVisible = (id: number) => !visible || visible.has(id);
  const starredCount = useMemo(() => versions.filter(isStarred).length, [versions]);
  const rootRetouches = rootId != null ? retouchesOf(rootId).filter(({ v }) => isVisible(v.id)) : [];

  // Tiene la selezionata dentro la striscia. Niente scrollIntoView: su WebKit
  // trascina anche i contenitori sopra, e l'editor e' a tutto schermo.
  useEffect(() => {
    const box = scrollerRef.current;
    const el = selectedRef.current;
    if (!box || !el) return;
    // La striscia e' `relative`: offsetLeft e' gia' misurato da lei.
    const left = el.offsetLeft;
    const right = left + el.offsetWidth;
    if (left < box.scrollLeft) box.scrollLeft = left - 8;
    else if (right > box.scrollLeft + box.clientWidth) box.scrollLeft = right - box.clientWidth + 8;
  }, [rootId, versions.length, starredOnly]);

  if (versions.length === 0) return null;

  const rootIdx = versions.findIndex((v) => v.id === rootId);
  const root = versions[rootIdx];

  return (
    <div className="shrink-0 bg-neutral-950 border-t border-neutral-800">
      <div className="flex items-stretch">
      <div className="shrink-0 flex items-center pl-2 py-1.5">
        <button
          type="button"
          data-testid="star-filter"
          aria-pressed={starredOnly}
          onClick={toggleStarredOnly}
          title={
            (starredOnly ? "Mostra tutte le versioni" : "Mostra solo le versioni con la stella") +
            " · restano sempre la preferita e quella aperta · S mette o toglie la stella a quella aperta"
          }
          className={
            "h-14 px-2.5 flex flex-col items-center justify-center gap-0.5 rounded border text-xs leading-tight tabular-nums whitespace-nowrap transition-colors " +
            (starredOnly
              ? "border-yellow-400/70 bg-yellow-400/10 text-yellow-200"
              : "border-neutral-700 bg-neutral-900 text-neutral-300 hover:border-neutral-500 hover:text-white")
          }
        >
          <span className="font-medium">
            <span className="text-yellow-300">★</span> {starredCount} di {versions.length}
          </span>
          <span className={"text-[10px] " + (starredOnly ? "text-yellow-200/80" : "text-neutral-500")}>
            solo stellate
          </span>
        </button>
      </div>
      <div
        ref={scrollerRef}
        data-testid="version-strip"
        className="relative flex-1 min-w-0 flex gap-1.5 overflow-x-auto px-2 py-1.5"
      >
        {versions.map((v, idx) => {
          if (isRetouch(v)) return null;
          if (!isVisible(v.id)) return null;
          const selected = v.id === rootId;
          const favorite = v.id === favoriteVersionId;
          const starred = isStarred(v);
          const kids = retouchesOf(v.id);
          const favoriteKid = kids.find(({ v: k }) => k.id === favoriteVersionId);
          return (
            <div key={v.id} ref={selected ? selectedRef : undefined} className="group relative shrink-0 flex">
            <button
              type="button"
              onClick={() => onSelect(idx)}
              data-version={v.version_number}
              data-selected={selected || undefined}
              aria-label={`versione ${v.version_number}`}
              aria-current={(selected && shown?.id === v.id) || undefined}
              title={
                `v${v.version_number}${favorite ? " · preferita" : ""}${starred ? " · stellata" : ""}` +
                (kids.length ? ` · ${kids.length} ritocchi` : "") +
                (favoriteKid ? ` · preferito r${favoriteKid.v.retouch_number}` : "")
              }
              className={
                "relative shrink-0 w-14 h-14 rounded overflow-hidden bg-black border-2 " +
                (selected ? "border-sky-400" : "border-transparent opacity-70 hover:opacity-100")
              }
            >
              <Thumb
                src={thumbGenUrl(photoId, v.version_number, 160)}
                alt=""
                loading="lazy"
                draggable={false}
                className="w-full h-full object-contain bg-black"
              />
              <span className="absolute bottom-0 left-0 px-1 text-[10px] leading-4 tabular-nums bg-black/70 text-neutral-100">
                v{v.version_number}
              </span>
              {favorite && (
                <span className="absolute top-0 right-0 px-0.5 text-[11px] leading-4 text-amber-300 bg-black/60" aria-label="preferita">
                  ★
                </span>
              )}
              {kids.length > 0 && (
                <span
                  data-testid="retouch-count"
                  className={
                    "absolute top-0 left-0 px-1 text-[9px] leading-3 tabular-nums " +
                    (favoriteKid ? "bg-amber-500 text-black" : "bg-fuchsia-700/90 text-white")
                  }
                >
                  +{kids.length}
                </span>
              )}
            </button>
            <StarToggle
              on={starred}
              label={`v${v.version_number}`}
              onToggle={() => onToggleStar(v.id)}
              className="bottom-0.5 right-0.5 w-5 h-5 text-[13px] [@media(pointer:coarse)]:w-6 [@media(pointer:coarse)]:h-6 [@media(pointer:coarse)]:text-[15px]"
            />
            </div>
          );
        })}
      </div>
      </div>
      {rootRetouches.length > 0 && root && (
        <div
          data-testid="retouch-strip"
          className="flex items-center gap-1.5 overflow-x-auto px-2 pb-1.5"
        >
          <span className="shrink-0 text-[10px] uppercase tracking-wide text-neutral-500 pr-1">
            ritocchi di v{root.version_number}
          </span>
          <RetouchChip
            label="originale"
            selected={shown?.id === rootId}
            favorite={rootId === favoriteVersionId}
            onClick={() => onSelect(rootIdx)}
            version={root.version_number}
          />
          {rootRetouches.map(({ v, idx }) => (
            <RetouchChip
              key={v.id}
              label={`r${v.retouch_number ?? "?"}`}
              selected={shown?.id === v.id}
              favorite={v.id === favoriteVersionId}
              onClick={() => onSelect(idx)}
              version={v.version_number}
              thumb={thumbGenUrl(photoId, v.version_number, 160)}
              starred={isStarred(v)}
              onToggleStar={() => onToggleStar(v.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * La stella di una miniatura. Sta accanto al bottone della miniatura, non dentro (un bottone in
 * un bottone non e' HTML valido): spenta si vede al passaggio del mouse, sempre sui touch.
 */
function StarToggle({
  on,
  label,
  onToggle,
  className,
}: {
  on: boolean;
  label: string;
  onToggle: () => void;
  className: string;
}) {
  return (
    <button
      type="button"
      data-testid="star-toggle"
      data-on={on || undefined}
      aria-pressed={on}
      aria-label={on ? `togli la stella a ${label}` : `metti la stella a ${label}`}
      title={(on ? "Togli la stella" : "Metti la stella") + " (S)"}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className={
        "absolute flex items-center justify-center rounded-full bg-black/75 leading-none transition-opacity " +
        (on
          ? "text-yellow-300 opacity-100"
          : "text-neutral-100 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100") +
        " " +
        className
      }
    >
      {on ? "★" : "☆"}
    </button>
  );
}

function RetouchChip({
  label,
  selected,
  favorite,
  onClick,
  version,
  thumb,
  starred,
  onToggleStar,
}: {
  label: string;
  selected: boolean;
  favorite: boolean;
  onClick: () => void;
  version: number;
  thumb?: string;
  starred?: boolean;
  onToggleStar?: () => void;
}) {
  const chip = (
    <button
      type="button"
      onClick={onClick}
      data-version={version}
      data-selected={selected || undefined}
      aria-current={selected || undefined}
      aria-label={`${label} (v${version})`}
      title={`${label} · file v${version}${favorite ? " · preferita" : ""}${starred ? " · stellata" : ""}`}
      className={
        "relative shrink-0 flex items-center gap-1 h-9 pr-2 rounded border-2 text-xs tabular-nums " +
        (thumb ? "pl-0" : "pl-2") +
        " " +
        (selected
          ? "border-sky-400 bg-neutral-800 text-white"
          : "border-neutral-700 bg-neutral-900 text-neutral-300 hover:border-neutral-500")
      }
    >
      {thumb && <Thumb src={thumb} alt="" loading="lazy" draggable={false} className="h-full aspect-square object-contain bg-black rounded-l-sm" />}
      {label}
      {favorite && <span className="text-amber-300" aria-label="preferita">★</span>}
    </button>
  );
  if (!onToggleStar) return chip;
  return (
    <div className="group relative shrink-0 flex">
      {chip}
      <StarToggle
        on={!!starred}
        label={`${label} (v${version})`}
        onToggle={onToggleStar}
        className="top-0.5 left-0.5 w-4 h-4 text-[11px] [@media(pointer:coarse)]:w-5 [@media(pointer:coarse)]:h-5 [@media(pointer:coarse)]:text-[13px]"
      />
    </div>
  );
}
