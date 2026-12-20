import { useEffect, useState } from "react";
import type { EditItem, SourceRef } from "../../../../shared/editPlan";
import { pq } from "../../api/http";
import { slotWidth, stripSlots, stripTiles, tileStyle, type StripMeta } from "./filmstripGrid";

/**
 * The thumbnails inside a video piece of the timeline. Every slot is a crop of one sprite
 * per source, loaded once (see server/filmstrip.ts): no per-thumbnail request, so zooming
 * and scrolling never open holes. Until the sprite has arrived the slots show a muted tint
 * of the piece, never black: black on the timeline means "no piece here".
 */

type Entry = { meta: StripMeta | null; img: string | null; listeners: Set<() => void>; tries: number };
const strips = new Map<string, Entry>();

function load(url: string, e: Entry) {
  const done = () => { for (const fn of e.listeners) fn(); };
  void (async () => {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(String(res.status));
      const meta = (await res.json()) as StripMeta;
      const img = pq(`/api/edit/filmstrip/image?key=${meta.key}`);
      // Decoded before it is used: a background that paints in bands would be a hole too.
      const pre = new Image();
      pre.src = img;
      await pre.decode();
      e.meta = meta;
      e.img = img;
      done();
    } catch {
      // A transient failure (server busy, cold ffmpeg): try again, a few times.
      if (++e.tries < 4) setTimeout(() => load(url, e), 1500 * e.tries);
    }
  })();
}

function useStrip(source: SourceRef): { meta: StripMeta; img: string } | null {
  // Keyed by the URL, which names the project too: two projects can share a relative path.
  const url = pq(`/api/edit/filmstrip?source=${encodeURIComponent(String(source))}`);
  let e = strips.get(url);
  if (!e) {
    e = { meta: null, img: null, listeners: new Set(), tries: 0 };
    strips.set(url, e);
    load(url, e);
  }
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = () => bump((n) => n + 1);
    e!.listeners.add(fn);
    return () => { e!.listeners.delete(fn); };
  }, [e]);
  return e.meta && e.img ? { meta: e.meta, img: e.img } : null;
}

export default function Filmstrip({ item, fps, pps, slipDt, w, h, dim }: {
  item: EditItem; fps: number; pps: number; slipDt: number; w: number; h: number; dim: boolean;
}) {
  const strip = useStrip(item.source);
  const tw = slotWidth(h);
  const slots = stripSlots(item, fps, pps, slipDt, w, tw);
  const tiles = strip ? stripTiles(slots, strip.meta) : null;
  return (
    <div data-testid="filmstrip" className={`absolute inset-0 flex ${dim ? "opacity-40" : "opacity-90"}`}>
      {slots.map((_, i) => strip && tiles
        ? <div key={i} data-thumb="ready" data-tile={tiles[i]} className="h-full shrink-0"
               style={{ width: tw, backgroundImage: `url("${strip.img}")`, backgroundRepeat: "no-repeat",
                        ...tileStyle(tiles[i]!, strip.meta, tw, h - 2) }} />
        : <div key={i} data-thumb="wait" className="h-full shrink-0 border-r border-[#4d7189]/50"
               style={{ width: tw, backgroundColor: "#35546a" }} />)}
    </div>
  );
}
