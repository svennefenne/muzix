/** Shared pieces for browsing pages: the view/display switchers, the sort menu
 * and albums, artists and genres shown as a list, a grid or a gallery. */

import { Grid3x3, LayoutGrid, List, Pause, Play } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { fmtLong, fmtNumber, sized } from "../api";
import { playAlbum, playRandom } from "../actions";
import { engine } from "../player/engine";
import { useUi } from "../store/ui";
import type { Album, Artist, DisplayMode, Genre } from "../types";
import { AdminCog } from "./AdminMode";
import { PickBox, usePick } from "./Selection";
import { AlbumCard, ArtistCard, GenreCard, useNow } from "./Cards";
import { releaseLabel } from "./Discography";
import { Art } from "./ui";

export interface Choice<T extends string> { value: T; label: string; icon?: ReactNode; title?: string }

export function Segmented<T extends string>({ value, options, onChange, label, iconsOnPhone }: {
  value: T; options: Choice<T>[]; onChange: (v: T) => void; label: string; iconsOnPhone?: boolean;
}) {
  return (
    <div className={`seg ${iconsOnPhone ? "icons-sm" : ""}`} role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} role="radio" aria-checked={o.value === value} data-tip={o.title || o.label}
                className={o.value === value ? "on" : ""} onClick={() => onChange(o.value)}>
          {o.icon}<span>{o.label}</span>
        </button>
      ))}
    </div>
  );
}

export const DISPLAY_MODES: Choice<DisplayMode>[] = [
  { value: "list", label: "List", icon: <List size={14} />, title: "List: one row per item, with details" },
  { value: "grid", label: "Grid", icon: <Grid3x3 size={14} />, title: "Grid: smaller covers, more on screen" },
  { value: "gallery", label: "Gallery", icon: <LayoutGrid size={14} />, title: "Gallery: large cover art" },
];

export function DisplaySwitch({ value, onChange }: { value: DisplayMode; onChange: (v: DisplayMode) => void }) {
  return <Segmented label="Display" value={value} options={DISPLAY_MODES} onChange={onChange} iconsOnPhone />;
}

export function SortMenu({ value, options, onChange }: { value: string; options: [string, string][]; onChange: (v: string) => void }) {
  return (
    <label className="sortmenu" data-tip="Sort order, remembered for this page">
      <span className="seg-label">Sort</span>
      <select className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );
}

/** Sort and display mode for one page, remembered per user. */
export function useBrowse(key: string, sorts: [string, string][], defaultSort = sorts[0][0], displayKey = key) {
  const browse = useUi((s) => s.browse);
  const setBrowse = useUi((s) => s.setBrowse);
  const saved = browse[key]?.sort;
  const sort = saved && sorts.some(([v]) => v === saved) ? saved : defaultSort;
  const chosen = browse[displayKey]?.display;
  const display: DisplayMode = chosen && chosen !== "albums" ? chosen : "gallery";
  return {
    sort, display,
    setSort: (v: string) => setBrowse(key, { sort: v }),
    setDisplay: (v: DisplayMode) => setBrowse(displayKey, { display: v }),
  };
}

export const ALBUM_SORTS: [string, string][] = [
  ["added", "Recently added"], ["name", "Title"], ["artist", "Artist"],
  ["year", "Newest first"], ["year_asc", "Oldest first"], ["played", "Most played"],
];
export const ARTIST_SORTS: [string, string][] = [
  ["name", "Name"], ["albums", "Most albums"], ["added", "Recently added"], ["played", "Most played"],
];
export const GENRE_SORTS: [string, string][] = [["albums", "Most albums"], ["artists", "Most artists"], ["name", "Name"]];

/** Whether the bars right after `edge` are stuck to the top of the frame (the edge scrolled past it). */
export function useStuck() {
  const edge = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState(false);
  useEffect(() => {
    const el = edge.current;
    const root = el?.closest(".frame-scroll");
    if (!el || !root) return;
    const io = new IntersectionObserver(([e]) => setOn(!e.isIntersecting && e.boundingClientRect.top < (e.rootBounds?.top ?? 0)),
                                        { root, threshold: 0 });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return { edge, on };
}

// ---------------------------------------------------------------- list rows

/** A list with a header row; `cols` and `colsSm` are grid-template-columns. */
export function Rows({ head, cols, colsSm, children }: { head: ReactNode[]; cols: string; colsSm: string; children: ReactNode }) {
  const style = { "--cols": cols, "--cols-sm": colsSm } as CSSProperties;
  return (
    <div className="lrows" style={style}>
      <div className="lrow head" aria-hidden>{head}</div>
      {children}
    </div>
  );
}

/** A row's cover with its play button; the album or artist playing now (`what`) keeps it showing, as pause while it
 * plays (Cards.tsx's useNow). */
function PlayThumb({ art, name, round, onPlay, peer, what }: {
  art: string | null; name: string; round?: boolean; onPlay?: () => void; peer?: string | null;
  what?: { kind: "album" | "artist"; id: number };
}) {
  const now = useNow(what?.kind ?? "album", what?.id ?? -1, peer);
  return (
    <div className="l-thumb">
      <Art src={art} name={name} size={96} round={round} peer={peer} />
      {onPlay && (
        <button className={`l-play ${round ? "round" : ""} ${now ? "now" : ""}`} aria-label={now === "playing" ? `Pause ${name}` : `Play ${name}`}
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); if (now) engine.toggle(); else onPlay(); }}>
          {now === "playing" ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />}
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- albums, artists, genres

/** `byArtist`: the albums of one artist (its page), so no artist column but how often each was played here. */
export function AlbumItems({ items, display, vgm, byArtist }: { items: Album[]; display: DisplayMode; vgm?: boolean; byArtist?: boolean }) {
  if (display !== "list")
    return <div className={`grid ${display === "grid" ? "compact" : ""}`}>{items.map((a) => <AlbumCard key={a.id} a={a} />)}</div>;
  if (byArtist)
    return (
      <Rows cols="48px minmax(0, 2fr) 64px minmax(0, 1fr) 64px 80px 92px" colsSm="44px minmax(0, 1fr) 60px"
            head={["", "Album", "Year", "Genre", "Songs", "Plays", "Length"]
              .map((h, i) => <span key={i} className={i === 4 ? "l-num" : i >= 5 ? "l-num l-opt" : i >= 2 ? "l-opt" : ""}>{h}</span>)}>
        {items.map((a) => (
          <AlbumRow key={a.id} a={a}>
            <PlayThumb art={a.art} name={a.title} onPlay={() => playAlbum(a.id)} peer={a.peer} what={{ kind: "album", id: a.id }} />
            <div className="l-main">
              <div className="l-title ellipsis">{a.title}{releaseLabel(a) && <span className="badge l-type">{releaseLabel(a)}</span>}</div>
              <div className="l-sub ellipsis l-sm">{[a.year || null, a.plays ? `${fmtNumber(a.plays)} plays` : null].filter(Boolean).join(" · ")}</div>
            </div>
            <span className="l-col l-opt">{a.year || ""}</span>
            <span className="l-col ellipsis l-opt">{a.genre}</span>
            <span className="l-num">{fmtNumber(a.track_count)}</span>
            <span className={`l-num l-opt ${a.plays ? "" : "faint"}`}>{fmtNumber(a.plays ?? 0)}</span>
            <span className="l-num l-opt">{a.duration >= 60 ? fmtLong(a.duration) : a.duration > 0 ? "< 1 min" : ""}</span>
            <AdminCog kind="album" id={a.id} title={a.title} peer={a.peer} />
          </AlbumRow>
        ))}
      </Rows>
    );
  return (
    <Rows cols="48px minmax(0, 2fr) minmax(0, 1.4fr) 64px minmax(0, 1fr) 64px 92px" colsSm="44px minmax(0, 1fr) 60px"
          head={["", vgm ? "Game" : "Album", vgm ? "Composer" : "Artist", "Year", vgm ? "Formats" : "Genre", vgm ? "Tunes" : "Songs", "Length"]
            .map((h, i) => <span key={i} className={i >= 2 && i !== 5 ? "l-opt" : i === 5 ? "l-num" : ""}>{h}</span>)}>
      {items.map((a) => (
        <AlbumRow key={a.id} a={a}>
          <PlayThumb art={a.art} name={a.title} onPlay={() => playAlbum(a.id)} peer={a.peer} what={{ kind: "album", id: a.id }} />
          <div className="l-main">
            <div className="l-title ellipsis">{a.title}{releaseLabel(a) && <span className="badge l-type">{releaseLabel(a)}</span>}</div>
            <div className="l-sub ellipsis l-sm">{[a.artist, a.year || null].filter(Boolean).join(" · ")}</div>
          </div>
          <span className="l-col ellipsis l-opt">{a.artist}</span>
          <span className="l-col l-opt">{a.year || ""}</span>
          <span className="l-col ellipsis l-opt">{vgm ? a.formats.map((f) => f.toUpperCase()).join(", ") : a.genre}</span>
          <span className="l-num">{fmtNumber(a.track_count)}</span>
          <span className="l-num l-opt">{a.duration >= 60 ? fmtLong(a.duration) : a.duration > 0 ? "< 1 min" : ""}</span>
          <AdminCog kind="album" id={a.id} title={a.title} peer={a.peer} />
        </AlbumRow>
      ))}
    </Rows>
  );
}

/** An album's row in a list: selected by the box on its cover in admin mode (Selection.tsx). */
function AlbumRow({ a, children }: { a: Album; children: ReactNode }) {
  const pk = usePick(a.id, a.title, a.peer);
  return (
    <Link to={`/album/${a.id}`} className={`lrow ${pk.picked ? "picked" : ""}`} {...pk.props}>
      <PickBox id={a.id} title={a.title} peer={a.peer} />
      {children}
    </Link>
  );
}

export function ArtistItems({ items, display, linkTo }: { items: Artist[]; display: DisplayMode; linkTo?: (a: Artist) => string }) {
  if (display !== "list")
    return (
      <div className={`grid ${display === "grid" ? "compact" : ""}`}>
        {items.map((a) => <ArtistCard key={a.id} a={a} to={linkTo?.(a)} />)}
      </div>
    );
  return (
    <Rows cols="48px minmax(0, 2fr) minmax(0, 1.5fr) 80px" colsSm="44px minmax(0, 1fr) 60px"
          head={["", "Artist", "Genre", "Albums"].map((h, i) => <span key={i} className={i === 2 ? "l-opt" : i === 3 ? "l-num" : ""}>{h}</span>)}>
      {items.map((a) => (
        <Link key={a.id} to={linkTo?.(a) || `/artist/${a.id}`} className="lrow">
          <PlayThumb art={a.art} name={a.name} round onPlay={() => playRandom({ artist_id: a.id, kind: "all" })} what={{ kind: "artist", id: a.id }} />
          <div className="l-main">
            <div className="l-title ellipsis">{a.name}</div>
            <div className="l-sub ellipsis l-sm">{a.tags.slice(0, 3).join(", ") || a.genre}</div>
            <div className="l-sub ellipsis l-lg">{a.tags.slice(0, 4).join(", ")}</div>
          </div>
          <span className="l-col ellipsis l-opt">{a.genre}</span>
          <span className="l-num">{a.album_count ?? ""}</span>
          <AdminCog kind="artist" id={a.id} title={a.name} />
        </Link>
      ))}
    </Rows>
  );
}

export function GenreItems({ items, display, linkTo }: { items: Genre[]; display: DisplayMode; linkTo?: (g: Genre) => string }) {
  if (display !== "list")
    return (
      <div className={`grid genres ${display === "grid" ? "compact" : ""}`}>
        {items.map((g) => <GenreCard key={g.name} g={g} to={linkTo?.(g)} />)}
      </div>
    );
  return (
    <Rows cols="48px minmax(0, 2fr) 90px 90px 90px" colsSm="44px minmax(0, 1fr) 70px"
          head={["", "Genre", "Artists", "Albums", "Songs"].map((h, i) => <span key={i} className={i === 2 || i === 4 ? "l-num l-opt" : i === 3 ? "l-num" : ""}>{h}</span>)}>
      {items.map((g) => (
        <Link key={g.name} to={linkTo?.(g) || `/genre/${encodeURIComponent(g.name)}`} className="lrow">
          <div className="l-thumb mosaic">{g.art.slice(0, 4).map((u) => <img key={u} src={sized(u, 96)} alt="" loading="lazy" />)}</div>
          <div className="l-main"><div className="l-title ellipsis">{g.name}</div></div>
          <span className="l-num l-opt">{g.artists != null ? fmtNumber(g.artists) : ""}</span>
          <span className="l-num">{fmtNumber(g.albums)}</span>
          <span className="l-num l-opt">{fmtNumber(g.tracks)}</span>
        </Link>
      ))}
    </Rows>
  );
}
