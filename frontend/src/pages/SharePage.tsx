/** A public link's page (/s/<token>, backend api/shares.py): what someone shared, to listen to in the browser
 * without an account. It looks as the app's full-screen player (layout/Overlays.tsx): the big cover, its songs on
 * the back, and previous, play, next and lyrics. None of the app is around it: its own small player (one
 * <audio>), no plays counted, nothing to download. A song that can't be sought in (converted or rendered as it
 * plays) starts again at the time asked for (?t=), as the app's player does. */

import { useQuery } from "@tanstack/react-query";
import { ChevronDown, MicVocal, Pause, Play, SkipBack, SkipForward } from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, fmtTime, sized } from "../api";
import { useBackCloses } from "../backCloses";
import { ALBUM_HINT, FlipCover, useFlip } from "../components/FlipCover";
import { hasLyrics, LyricsLines, LyricsSource, tinted } from "../components/Lyrics";
import { Logo } from "../components/Logo";
import { Display, Loading } from "../components/ui";
import { ThemeApplier } from "../theme/ThemeApplier";
import type { Lyrics } from "../types";

type Kind = "track" | "album" | "playlist" | "artist" | "podcast" | "episode";
interface Song { id: number; title: string; artist: string; album: string; duration: number; disc: number; no: number; art: string | null }
interface Ep { id: number; title: string; published: string | null; duration: number; art: string | null }
interface Shared {
  kind: Kind; title: string; sub: string; art: string | null; by: string; expires_at: string | null; site: string;
  description?: string; tracks?: Song[]; albums?: { id: number; title: string; year: number; art: string | null; tracks: Song[] }[];
  episodes?: Ep[];
}

interface Item {
  key: string; title: string; sub: string; from: string; art: string | null; duration: number; src: string; restart: boolean;
  no?: number;         // on the back: its number,
  small?: string;      // the line under its title,
  head?: string;       // and what starts with it (a disc, an artist's album)
}

const KIND: Record<Kind, string> = { track: "Song", album: "Album", playlist: "Playlist", artist: "Artist", podcast: "Podcast", episode: "Podcast episode" };
const HINT: Record<Kind, string> = {
  track: ALBUM_HINT, album: ALBUM_HINT, playlist: "Click to see the songs on the playlist",
  artist: "Click to see all the songs", podcast: "Click to see the episodes", episode: "",
};

const longDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });

export default function SharePage({ token }: { token: string }) {
  const q = useQuery({ queryKey: ["share", token], queryFn: () => api.get<Shared>(`/api/s/${token}`), retry: false, staleTime: Infinity });
  const d = q.data;
  useEffect(() => {
    if (d) document.title = `${d.title} · ${d.site}`;
  }, [d]);
  if (q.isError) return <Gone message={(q.error as Error).message} />;
  if (!d) return <div className="auth"><ThemeApplier /><Loading /></div>;
  return <Listen token={token} d={d} />;
}

function Gone({ message }: { message: string }) {
  return (
    <div className="auth">
      <ThemeApplier />
      <div className="auth-card">
        <div className="logo" style={{ marginBottom: 26 }}><Logo name="Muzix" /></div>
        <div className="kicker">Shared link</div>
        <Display l1="Gone" l2="quiet" small />
        <p className="lede">{(message || "This link has run out or was taken away").replace(/\.?$/, ".")} Ask whoever sent it for a new one.</p>
      </div>
    </div>
  );
}

function songs(token: string, d: Shared): Item[] {
  const song = (x: Song, more: Partial<Item>): Item => ({
    key: `t${x.id}`, title: x.title, sub: x.artist, from: x.album, art: x.art ?? d.art, duration: x.duration,
    src: `/api/s/${token}/track/${x.id}`, restart: true, ...more,
  });
  if (d.albums) {
    return d.albums.flatMap((a) => a.tracks.map((x, i) => song(x, { no: x.no || i + 1, from: a.title, head: i ? undefined : [a.title, a.year || null].filter(Boolean).join(" · ") })));
  }
  if (d.tracks && d.kind === "playlist") return d.tracks.map((x, i) => song(x, { no: i + 1, from: d.title, small: x.artist }));
  if (d.tracks) {
    const by = d.sub.split(" · ")[0];      // the album's own artist isn't said on every row
    return d.tracks.map((x, i, all) => song(x, {
      no: x.no || i + 1, small: x.artist === by ? undefined : x.artist,
      head: i > 0 && x.disc > 0 && x.disc !== all[i - 1].disc ? `Disc ${x.disc}` : undefined,
    }));
  }
  return (d.episodes ?? []).map((e) => ({
    key: `e${e.id}`, title: e.title, sub: d.kind === "podcast" ? d.title : d.sub, from: e.published ? longDate(e.published) : "",
    art: e.art ?? d.art, duration: e.duration, src: `/api/s/${token}/episode/${e.id}`, restart: false,
    small: e.published ? longDate(e.published) : undefined,
  }));
}

function Listen({ token, d }: { token: string; d: Shared }) {
  const items = useMemo(() => songs(token, d), [d, token]);
  const p = usePlayer(items, d.title);
  const it = items[p.index];
  const flip = useFlip(token);
  const [words, setWords] = useState(false);
  const spoken = !!d.episodes;
  const lyrics = useQuery({ queryKey: ["share-lyrics", token, it?.key], queryFn: () => api.get<Lyrics>(`${it!.src}/lyrics`),
                            enabled: !!it && !spoken, retry: false, staleTime: Infinity });
  const sung = hasLyrics(lyrics.data);
  const first = p.index <= 0 && p.position < 3;
  const last = p.index >= items.length - 1;
  const play = { label: p.playing ? "Pause" : "Play", Icon: p.playing ? Pause : Play };
  const micTip = sung ? undefined : spoken ? "Lyrics are for songs" : lyrics.isFetching ? "Looking for lyrics…" : "No lyrics found for this song";
  const mic = (
    <button className="btn" disabled={!sung} title={micTip} onClick={() => setWords(true)}><MicVocal size={15} /> Lyrics</button>
  );
  return (
    <div className="nowplaying share-page">
      <ThemeApplier />
      <header className="share-top">
        <div className="logo"><Logo name={d.site} /></div>
        <div className="share-by">{KIND[d.kind]} shared by {d.by}</div>
      </header>
      <main className="nowplaying-body">
        <FlipCover flip={flip} art={it?.art ?? d.art} name={it?.from || d.title} can={!!it && d.kind !== "episode"} hint={HINT[d.kind]}
                   title={d.kind === "track" ? it?.from || d.title : d.title} sub={d.kind === "track" ? it?.sub : d.sub}>
          {items.map((x, i) => {
            const on = p.started && i === p.index;
            return (
              <Fragment key={`${x.key}-${i}`}>
                {x.head && <li className="np-back-part">{x.head}</li>}
                <li>
                  <button className={`np-back-row ${on ? "on" : ""}`} aria-current={on || undefined} onClick={() => (on ? p.toggle() : p.play(i))}>
                    <span className="n">{on && p.playing ? <span className="eq"><i /><i /><i /></span> : on ? <Play size={12} fill="currentColor" /> : x.no}</span>
                    <span className="np-back-song">
                      <span className="ellipsis">{x.title}</span>
                      {x.small && <span className="ellipsis np-back-artist">{x.small}</span>}
                    </span>
                    <span className="dur">{x.duration ? fmtTime(x.duration) : ""}</span>
                  </button>
                </li>
              </Fragment>
            );
          })}
        </FlipCover>
        <div className="share-now">
          {it ? (
            <>
              {it.from && <div className="kicker">{it.from}</div>}
              <h1 className="np-big-title">{it.title}</h1>
              <div className="lede">{p.error ? <span className="error-text" role="alert">{p.error}</span> : it.sub}</div>
              <div className="np-seek"><Seek p={p} /></div>
              <div className="np-phone">
                <div className="np-transport">
                  <button className="ctl" aria-label="Previous" disabled={first} onClick={p.prev}><SkipBack size={30} fill="currentColor" /></button>
                  <button className="ctl play" aria-label={play.label} onClick={p.toggle}>
                    <play.Icon size={30} fill="currentColor" style={p.playing ? undefined : { marginLeft: 3 }} />
                  </button>
                  <button className="ctl" aria-label="Next" disabled={last} onClick={p.next}><SkipForward size={30} fill="currentColor" /></button>
                </div>
                <div className="share-mic">{mic}</div>
              </div>
              <div className="row-actions np-desktop-actions">
                <button className="btn" disabled={first} onClick={p.prev}>Previous</button>
                <button className="btn accent share-play" onClick={p.toggle}><play.Icon size={15} fill="currentColor" /> {play.label}</button>
                <button className="btn" disabled={last} onClick={p.next}>Next</button>
                {mic}
              </div>
            </>
          ) : (
            <>
              <h1 className="np-big-title">{d.title}</h1>
              <div className="lede">There's nothing to play here any more.</div>
            </>
          )}
          {d.description && <p className="share-desc">{d.description}</p>}
        </div>
      </main>
      <footer className="share-foot">
        Shared from {d.site}. Listen only{d.expires_at ? `; the link works until ${longDate(d.expires_at)}` : ""}.
      </footer>
      {words && it && lyrics.data && sung && <Words p={p} it={it} lyrics={lyrics.data} close={setWords} />}
    </div>
  );
}

/** The time, as the app's bar looks (layout/PlayerBar.tsx), with a range over it to drag or move by the keys. */
function Seek({ p }: { p: Player }) {
  const length = p.duration;
  const at = `${length ? Math.min(1, p.position / length) * 100 : 0}%`;
  return (
    <div className="progress">
      <span className="time">{fmtTime(p.position)}</span>
      <div className="bar share-seek">
        <div className="track"><div className="fill" style={{ width: at }} /></div>
        <div className="knob" style={{ left: at }} />
        <input type="range" min={0} max={Math.max(1, length)} step={1} value={Math.min(p.position, length || p.position)} disabled={!length}
               aria-label="Position" aria-valuetext={`${fmtTime(p.position)} of ${fmtTime(length)}`}
               onChange={(e) => p.seek(Number(e.currentTarget.value))} />
      </div>
      <span className="time">{length ? fmtTime(length) : "–:––"}</span>
    </div>
  );
}

/** The song's words over the whole page, as the app's (LyricsSheet in layout/Overlays.tsx). */
function Words({ p, it, lyrics, close }: { p: Player; it: Item; lyrics: Lyrics; close: (open: boolean) => void }) {
  useBackCloses("muzixLyrics", true, close);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && close(false);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [close]);
  return (
    <div {...tinted(lyrics, "lyr-sheet")} role="dialog" aria-label={`Lyrics: ${it.title}`}>
      <div className="lyr-sheet-head">
        <button className="iconbtn" aria-label="Close the lyrics" onClick={() => close(false)}><ChevronDown size={20} /></button>
        <div className="lyr-sheet-title">
          <b className="ellipsis">{it.title}</b>
          <span className="ellipsis">{it.sub}</span>
        </div>
      </div>
      <LyricsLines lyrics={lyrics} className="lyr-big" at={p.position} goTo={p.seek} />
      <div className="lyr-sheet-foot">
        <LyricsSource lyrics={lyrics} />
        <Seek p={p} />
        <button className="ctl play" aria-label={p.playing ? "Pause" : "Play"} onClick={p.toggle}>
          {p.playing ? <Pause size={26} fill="currentColor" /> : <Play size={26} fill="currentColor" style={{ marginLeft: 3 }} />}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the player

interface Player {
  index: number;             // what shows: the first one, before anything has played
  started: boolean; playing: boolean; position: number; duration: number; error: string;
  play(i: number, at?: number): void; toggle(): void; next(): void; prev(): void; seek(to: number): void;
}

function usePlayer(items: Item[], collection: string): Player {
  const audio = useRef<HTMLAudioElement | null>(null);
  const offset = useRef(0);          // where the stream began, when it was started again at a time
  const [index, setIndex] = useState(0);
  const [started, setStarted] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [native, setNative] = useState(0);
  const [error, setError] = useState("");
  const now = useRef({ index, items, started });
  now.current = { index, items, started };

  const play = useCallback((i: number, at = 0) => {
    const a = audio.current;
    const it = now.current.items[i];
    if (!a || !it) return;
    setError("");
    setNative(0);
    setIndex(i);
    setStarted(true);
    setPosition(at);
    offset.current = it.restart ? at : 0;
    a.src = it.restart && at > 0 ? `${it.src}?t=${at.toFixed(1)}` : it.src;
    if (!it.restart && at > 0) a.addEventListener("loadedmetadata", () => { a.currentTime = at; }, { once: true });
    a.play().catch(() => setPlaying(false));
  }, []);
  const next = useCallback(() => {
    const { index: i, items: xs } = now.current;
    if (i < xs.length - 1) play(i + 1);
  }, [play]);
  const prev = useCallback(() => {
    const a = audio.current;
    const { index: i } = now.current;
    if (a && offset.current + a.currentTime > 3) play(i, 0);
    else if (i > 0) play(i - 1);
  }, [play]);
  const toggle = useCallback(() => {
    const a = audio.current;
    if (!a) return;
    if (!now.current.started) return play(now.current.index);
    if (a.paused) a.play().catch(() => setPlaying(false));
    else a.pause();
  }, [play]);
  const seek = useCallback((to: number) => {
    const a = audio.current;
    const { index: i, items: xs } = now.current;
    const it = xs[i];
    if (!a || !it) return;
    if (!now.current.started) return play(i, to);
    const local = to - offset.current;
    const s = a.seekable;
    const reach = s.length ? s.end(s.length - 1) : 0;
    if (local >= 0 && (local <= reach || !it.restart)) a.currentTime = local;
    else play(i, to);              // converted as it plays: from there
    setPosition(to);
  }, [play]);

  useEffect(() => {
    const a = new Audio();
    a.preload = "auto";
    audio.current = a;
    const time = () => setPosition(offset.current + a.currentTime);
    const on = () => setPlaying(true);
    const off = () => setPlaying(false);
    const length = () => setNative(Number.isFinite(a.duration) ? a.duration : 0);
    const ended = () => {
      const { index: i, items: xs } = now.current;
      if (i < xs.length - 1) play(i + 1);
      else setPlaying(false);
    };
    const failed = () => {
      setPlaying(false);
      setError("This one won't play right now");
    };
    a.addEventListener("timeupdate", time);
    a.addEventListener("playing", on);
    a.addEventListener("pause", off);
    a.addEventListener("durationchange", length);
    a.addEventListener("ended", ended);
    a.addEventListener("error", failed);
    return () => {
      a.pause();
      a.removeAttribute("src");
      a.load();
      audio.current = null;
    };
  }, [play]);

  // the lock screen, headphones and media keys
  useEffect(() => {
    const it = items[index];
    if (!it || !started || !("mediaSession" in navigator)) return;
    const art = it.art ? new URL(sized(it.art, 512), location.href).href : undefined;
    navigator.mediaSession.metadata = new MediaMetadata({ title: it.title, artist: it.sub, album: collection,
                                                          artwork: art ? [{ src: art, sizes: "512x512" }] : [] });
    const set = (a: MediaSessionAction, h: MediaSessionActionHandler | null) => {
      try { navigator.mediaSession.setActionHandler(a, h); } catch { /* not this browser */ }
    };
    set("play", () => toggle());
    set("pause", () => toggle());
    set("previoustrack", () => prev());
    set("nexttrack", index < items.length - 1 ? () => next() : null);
    set("seekto", (e) => e.seekTime !== undefined && seek(e.seekTime));
  }, [items, index, started, collection, toggle, prev, next, seek]);

  // Space plays and pauses, as in the app
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.target instanceof HTMLInputElement || e.target instanceof HTMLButtonElement) return;
      e.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [toggle]);

  const it = items[index];
  const duration = it?.duration || (native ? native + offset.current : 0);
  return { index, started, playing, position, duration, error, play, toggle, next, prev, seek };
}
