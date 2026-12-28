import { useMemo } from "react";
import { create } from "zustand";
import type { CastState } from "../player/cast";
import type { Book, Episode, Home as HomeData, OnlineTrack, Station, Track } from "../types";

export type ItemKind = "track" | "book" | "episode" | "radio" | "online";

export interface PlayItem {
  key: string;
  kind: ItemKind;
  id: number | string;
  title: string;
  artist: string;
  album?: string;
  year?: number;              // the song's (its album's) year
  art?: string | null;
  duration: number;           // 0 = unknown / live
  src: string;
  genre?: string;
  tags?: string[];
  system?: string;
  trackKind?: "music" | "vgm";
  albumId?: number | null;
  artistId?: number | null;
  format?: string;
  detail?: string;            // bit depth, sample rate, bitrate
  castNative?: boolean;       // a Cast speaker can take the file as it is (and seek in it)
  liked?: boolean;
  resume?: number;            // start here (seconds)
  bookId?: number;
  feedId?: number;            // an episode's podcast
  partOffset?: number;        // a book part's start within the whole book
  auto?: boolean;             // added by autoplay
  from?: string;              // started together (an album, a playlist): what repeat goes round (player/order.ts)
  soon?: boolean;             // "Play next": plays after the song before it, repeat or not, once
  round?: "own" | "more";     // artist repeat goes round it: in the queue already, or lined up with it (player/lined.ts)
  peer?: string | null;       // the server in the Library Network it's from
  foreign?: boolean;          // another device plays it from another library (player/connect.ts): only shown
}

export function fromTrack(t: Track): PlayItem {
  return {
    key: `track:${t.id}`, kind: "track", id: t.id, title: t.title,
    artist: t.artist || t.albumartist, album: t.album, year: t.year || undefined, art: t.art, duration: t.duration,
    src: t.stream, genre: t.genre, tags: t.tags, system: t.system, trackKind: t.kind,
    albumId: t.album_id, artistId: t.artist_id, format: t.format, castNative: t.cast_native, liked: t.liked, peer: t.peer,
    detail: t.kind === "music" ? [t.bit_depth && `${t.bit_depth}-bit`, t.sample_rate && `${+(t.sample_rate / 1000).toFixed(1)} kHz`,
                                  t.bitrate && `${Math.round(t.bitrate / 1000)} kbps`].filter(Boolean).join(" · ") : "",
  };
}

/** A tune from an online archive: plays like a library track, but nothing is kept about it. */
export function fromOnline(t: OnlineTrack): PlayItem {
  return {
    key: t.key, kind: "online", id: t.key, title: t.title, artist: t.artist, album: t.album, year: t.year || undefined,
    duration: t.duration,
    src: t.stream, system: t.system, trackKind: t.kind, format: t.format, castNative: t.cast_native,
  };
}

export function fromBook(b: Book, from = b.position): PlayItem[] {
  const parts = b.parts || [];
  const start = Math.max(0, parts.findIndex((p, i) => from < p.offset + p.duration || i === parts.length - 1));
  return parts.slice(start).map((p, i) => ({
    key: `book:${b.id}:${p.position}`, kind: "book" as const, id: b.id, title: parts.length > 1 ? p.title : b.title,
    artist: b.author, album: b.title, art: b.art, duration: p.duration, src: p.stream,
    bookId: b.id, partOffset: p.offset, resume: i === 0 ? Math.max(0, from - p.offset) : 0, peer: b.peer,
  }));
}

export function fromEpisode(e: Episode, feedTitle?: string, feedImage?: string): PlayItem {
  return {
    key: `episode:${e.id}`, kind: "episode", id: e.id, title: e.title,
    artist: feedTitle || e.feed_title || "", art: e.image || feedImage || null, duration: e.duration,
    src: e.stream, resume: e.finished ? 0 : e.position, feedId: e.feed_id,
  };
}

/** The episodes started here (the queue up to what plays): their blue dots go at once, not on the next fetch. */
export function useStartedEpisodes(): Set<number> {
  const ids = usePlayer((s) => s.queue.slice(0, s.index + 1).filter((q) => q.kind === "episode").map((q) => q.id).join(" "));
  return useMemo(() => new Set(ids.split(" ").filter(Boolean).map(Number)), [ids]);
}

/** Home's podcasts with something new (the first four, latest first), each with its dot while it has
 * episodes not started here, as on Spotify. */
export function freshPodcasts(d: HomeData, started: Set<number>) {
  return d.new_podcasts.slice(0, 4).map((p) => ({
    ...p, dot: p.new > d.new_episodes.filter((e) => e.feed_id === p.id && started.has(e.id)).length,
  }));
}

export function fromStation(s: Station): PlayItem {
  const q = new URLSearchParams({ url: s.url });
  if (s.uuid) q.set("uuid", s.uuid);
  return {
    key: `radio:${s.uuid || s.url}`, kind: "radio", id: s.uuid || s.url, title: s.name,
    artist: [s.country, s.codec && `${s.codec} ${s.bitrate ? s.bitrate + "k" : ""}`].filter(Boolean).join(" · "),
    art: s.favicon || null, duration: 0, src: `/api/radio/play?${q}`,
    tags: (s.tags || "").split(",").map((t) => t.trim()).filter(Boolean), album: s.url,
  };
}

/** "all": what was started (an album, a playlist); "artist": everything by the artist playing (player/order.ts) */
export type Repeat = "off" | "all" | "artist" | "one";

interface PlayerState {
  queue: PlayItem[];
  index: number;
  playing: boolean;
  buffering: boolean;
  position: number;
  duration: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  /** the queue's order, by key, before shuffle mixed it (player/cast.ts shuffleUpcoming), to go back to when it's off */
  ordered: string[] | null;
  repeat: Repeat;
  speed: number;
  liveTitle: string;          // radio "now playing"
  error: string;
  castState: CastState;       // Google Cast speakers nearby / connected
  castDevice: string;         // the connected speaker's name
  deviceVolume: { volume: number; muted: boolean } | null;   // another device plays: its volume (player/connect.ts)
  castSupport: "loading" | "ready" | "unsupported";   // can this browser cast at all
  castWhy: string;            // why not, when it can't
  current: () => PlayItem | null;
  set: (p: Partial<PlayerState>) => void;
}

const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem("muzix.player") || "{}");
  } catch {
    return {};
  }
})();

export const usePlayer = create<PlayerState>((set, get) => ({
  queue: [],
  index: -1,
  playing: false,
  buffering: false,
  position: 0,
  duration: 0,
  volume: saved.volume ?? 0.8,
  muted: false,
  shuffle: saved.shuffle ?? false,
  ordered: null,
  repeat: saved.repeat ?? "off",
  speed: 1,
  liveTitle: "",
  error: "",
  castState: "unavailable",
  castDevice: "",
  deviceVolume: null,
  castSupport: "loading",
  castWhy: "",
  current: () => {
    const { queue, index } = get();
    return index >= 0 && index < queue.length ? queue[index] : null;
  },
  set: (p) => {
    set(p);
    if ("volume" in p || "shuffle" in p || "repeat" in p) {
      const s = get();
      try {
        localStorage.setItem("muzix.player", JSON.stringify({ volume: s.volume, shuffle: s.shuffle, repeat: s.repeat }));
      } catch {
        /* ignore */
      }
    }
  },
}));
