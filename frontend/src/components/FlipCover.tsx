/** The big cover that turns over, as a record sleeve in the hand: on its back the songs, over the cover seen
 * from behind (mirrored, faint). In the full-screen player (layout/Overlays.tsx) and on a public link's page
 * (pages/SharePage.tsx); each fills in the songs. The bar at the top of the back, a click anywhere outside or
 * the line under it turns it to the front again. */

import { Undo2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Art } from "./ui";

export interface Flip {
  flipped: boolean; set(on: boolean): void;
  cover: RefObject<HTMLDivElement | null>; hint: RefObject<HTMLButtonElement | null>;
}

/** `of`: what's on the back; when that changes, the front shows again. */
export function useFlip(of: unknown): Flip {
  const [flipped, set] = useState(false);
  const cover = useRef<HTMLDivElement>(null);
  const hint = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    set(false);
  }, [of]);
  useEffect(() => {
    if (!flipped) return;
    const away = (e: PointerEvent) => {
      const at = e.target as Node;
      if (!cover.current?.contains(at) && !hint.current?.contains(at)) set(false);     // the line turns it itself
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [flipped]);
  return { flipped, set, cover, hint };
}

export function FlipCover({ flip, art, name, peer, can, hint, title, sub, tapped, children }: {
  flip: Flip; art?: string | null; name?: string; peer?: string | null;
  can: boolean;                 // there are songs to show on its back
  hint: string;                 // the line under the front
  title?: string; sub?: string; // the back's bar
  tapped?: () => boolean;       // false: that click ended a swipe
  children: ReactNode;          // the songs: <li><button className="np-back-row">
}) {
  const { flipped, set } = flip;
  return (
    <div className="np-sleeve">
      <div ref={flip.cover} className={`np-flip ${flipped ? "flipped" : ""}`}>
        <div className="np-flip-inner">
          <button className="np-face np-front" disabled={!can} inert={flipped} aria-label={can ? hint : undefined}
                  onClick={() => (tapped?.() ?? true) && set(true)}>
            <Art src={art} name={name} size={1200} peer={peer} />
          </button>
          <div className="np-face np-back" inert={!flipped}>
            <Art src={art} name={name} size={1200} className="np-back-cover" />
            <button className="np-back-head" aria-label="Back to the cover" onClick={() => set(false)}>
              <span className="np-back-what">
                <b className="ellipsis">{title}</b>
                {sub && <span className="ellipsis">{sub}</span>}
              </span>
              <Undo2 size={26} aria-hidden="true" />
            </button>
            <ol className="np-back-list">{children}</ol>
          </div>
        </div>
      </div>
      {can && (
        <button ref={flip.hint} className="np-flip-hint" onClick={() => set(!flipped)}>
          {flipped ? "Click outside to return" : hint}
        </button>
      )}
    </div>
  );
}

export const ALBUM_HINT = "Click to see the back of the album";
