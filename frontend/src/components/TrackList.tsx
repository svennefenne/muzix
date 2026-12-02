import { Clock, Disc3, Heart, ListEnd, ListPlus, ListStart, MoreHorizontal, MoreVertical, Pause, Play, Trash2, User } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { fmtNumber, fmtTime } from "../api";
import { playTracks, toggleLike, usePlaylistPicker } from "../actions";
import { linkData, useChatOn } from "../chat/store";
import { engine } from "../player/engine";
import { fromTrack, usePlayer } from "../store/player";
import type { Track } from "../types";
import { AdminCog } from "./AdminMode";
import { shareItems } from "./Share";
import { likeTip } from "../layout/PlayerBar";
import { Art, useMenu, type MenuItem } from "./ui";

const FAMILY: Record<string, string> = {
  module: "a tracker module", gme: "console chip music", sid: "Commodore 64 music", midi: "MIDI, played with a General MIDI sound set",
  ym: "Atari ST chip music", furnace: "a FamiTracker or Furnace song", zxtune: "a tracker song (ZX Spectrum, Amiga or PC)",
  uade: "Amiga music, played by its own replay code",
};

/** What a file format other than the everyday ones is. */
function formatTip(t: Track) {
  const f = t.format.toUpperCase();
  const what = FAMILY[t.family || ""];
  if (what) return `${f}${t.system ? ` · ${t.system}` : ""}: ${what}, rendered the way the original hardware played it`;
  const detail = [t.bit_depth && `${t.bit_depth}-bit`, t.sample_rate && `${+(t.sample_rate / 1000).toFixed(1)} kHz`].filter(Boolean).join(" ");
  return `${f} file${detail ? `, ${detail}` : ""}${t.family === "decode" ? ": the server converts it, as browsers can't play it" : ""}`;
}

/** As in Spotify: on a touch screen a tap on a row plays it; with a mouse it takes a
 * double-click. Taps on the row's own links and buttons do their own thing. */
export function rowTap(play: () => void) {
  return (e: React.MouseEvent) => {
    if (!window.matchMedia("(hover: none)").matches) return;
    if ((e.target as HTMLElement).closest("a, button")) return;
    play();
  };
}

interface Props {
  tracks: Track[];
  showArt?: boolean;
  showAlbum?: boolean;
  numbered?: "track" | "index";
  onRemove?: (t: Track) => void;
  onPlay?: (t: Track) => void;        // a row was started
  plain?: boolean;                    // no numbers, lengths or heading: the titles from the left edge (the album in the Android app)
  plays?: boolean;                    // how often each was played on this server (Track.plays), before the length
}

export function TrackList({ tracks, showArt, showAlbum = true, numbered = "index", onRemove, onPlay, plain, plays }: Props) {
  const current = usePlayer((s) => (s.index >= 0 ? s.queue[s.index]?.key : null));
  const playing = usePlayer((s) => s.playing);
  const showMenu = useMenu((s) => s.show);
  const pick = usePlaylistPicker((s) => s.open);
  const nav = useNavigate();
  const chat = useChatOn();
  const [liked, setLiked] = useState<Record<number, boolean>>({});
  const multiDisc = new Set(tracks.map((t) => t.disc_no)).size > 1;
  const isLiked = (t: Track) => liked[t.id] ?? t.liked;
  const like = async (t: Track) => {
    const now = await toggleLike("track", t.id, isLiked(t));
    setLiked((l) => ({ ...l, [t.id]: now }));
  };

  // phones have no room for the heart, so liking lives in the menu too
  const menuFor = (t: Track): MenuItem[] => [
    { label: "Play next", icon: <ListStart size={16} />, onClick: () => engine.enqueue([fromTrack(t)], true) },
    { label: "Add to queue", icon: <ListEnd size={16} />, onClick: () => engine.enqueue([fromTrack(t)]) },
    { label: "Add to playlist…", icon: <ListPlus size={16} />, onClick: () => pick([t.id]) },
    { label: isLiked(t) ? "Remove from liked songs" : "Add to liked songs", icon: <Heart size={16} />, onClick: () => like(t) },
    ...shareItems({ kind: "track", id: t.id, title: t.title, sub: t.artist, art: t.art, peer: t.peer,
                    path: t.album_id ? `/album/${t.album_id}` : "/", chat: { kind: "track", id: t.id, title: t.title, sub: t.artist, art: t.art } }, chat),
    { sep: true },
    ...(t.album_id ? [{ label: "Go to album", icon: <Disc3 size={16} />, onClick: () => nav(`/album/${t.album_id}`) }] : []),
    ...(t.artist_id ? [{ label: "Go to artist", icon: <User size={16} />, onClick: () => nav(`/artist/${t.artist_id}`) }] : []),
    ...(onRemove ? [{ sep: true }, { label: "Remove from playlist", icon: <Trash2 size={16} />, onClick: () => onRemove(t) }] : []),
  ];

  let lastDisc = -1;
  return (
    <div className={`tracks ${plain ? "plain" : ""}`} role="table">
      {!plain && <div className={`trow head ${showAlbum ? "" : "no-album"} ${plays ? "with-plays" : ""}`} role="row">
        <div style={{ textAlign: "right" }}>#</div>
        <div className="t-main">Title</div>
        {showAlbum && <div className="t-album">Album</div>}
        {plays && <div className="t-plays" data-tip="How often it was played on this server, by everyone">Plays</div>}
        <div className="t-dur" data-tip="Length"><Clock size={13} aria-label="Length" /></div>
        <div className="t-eq" />
        <div className="t-actions" />
      </div>}
      {tracks.map((t, i) => {
        const isCur = current === `track:${t.id}`;
        const on = isLiked(t);
        const discHead = multiDisc && numbered === "track" && t.disc_no !== lastDisc;
        lastDisc = t.disc_no;
        return (
          <div key={`${t.id}-${t.item_id ?? i}`}>
            {discHead && <div className="kicker" style={{ margin: "16px 10px 6px" }}>Disc {t.disc_no || 1}</div>}
            <div className={`trow ${showAlbum ? "" : "no-album"} ${plays ? "with-plays" : ""} ${isCur ? "playing" : ""} ${isCur && !playing ? "paused" : ""}`}
                 role="row" data-link={linkData("track", t.id, t.title, t.artist, t.art)} onDoubleClick={() => { onPlay?.(t); playTracks(tracks, i); }}
                 onClick={rowTap(() => { onPlay?.(t); if (isCur) { if (!playing) engine.toggle(); } else playTracks(tracks, i); })}
                 onContextMenu={(e) => { e.preventDefault(); showMenu(e, menuFor(t)); }}>
              {!plain && <div className="t-num">
                {isCur && <span className="eq n"><i /><i /><i /></span>}
                <span className="n t-n">{numbered === "track" && t.track_no ? t.track_no : i + 1}</span>
                {/* the playing song's pauses and goes on where it was, another starts; a double-click here isn't
                    the row's, which starts the song over */}
                <button className="p" aria-label={isCur && playing ? `Pause ${t.title}` : `Play ${t.title}`}
                        data-tip={isCur ? (playing ? "Pause" : "Play on") : `Play ${t.title}`}
                        onClick={() => { if (isCur) engine.toggle(); else { onPlay?.(t); playTracks(tracks, i); } }}
                        onDoubleClick={(e) => e.stopPropagation()}>
                  {isCur && playing ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />}
                </button>
              </div>}
              <div className="t-main">
                {showArt && <Art src={t.art} name={t.album || t.title} size={64} peer={t.peer} />}
                <div style={{ minWidth: 0 }}>
                  <div className="t-title ellipsis">{t.title}</div>
                  <div className="t-artist ellipsis">
                    {on && <Heart className="t-liked-mark" size={12} fill="currentColor" aria-label="Liked" />}
                    {t.artist_id ? <Link to={`/artist/${t.artist_id}`}>{t.artist}</Link> : t.artist}
                    {t.system && <span className="faint"> · {t.system}</span>}
                    {t.format && !["mp3", "flac", "m4a", "ogg", "opus"].includes(t.format) &&
                      <span className="badge" style={{ marginLeft: 8 }} data-tip={formatTip(t)}>{t.format}</span>}
                  </div>
                </div>
              </div>
              {showAlbum && <div className="t-album ellipsis">{t.album_id ? <Link to={`/album/${t.album_id}`}>{t.album}</Link> : t.album}</div>}
              {plays && <div className={`t-plays ${t.plays ? "" : "none"}`}>{fmtNumber(t.plays ?? 0)}</div>}
              {!plain && <div className="t-dur">{fmtTime(t.duration)}</div>}
              {/* phones show the playing bars here, right of the time; desktops in place of the number */}
              <div className="t-eq">{isCur && <span className="eq"><i /><i /><i /></span>}</div>
              <div className="t-actions">
                <AdminCog kind="track" id={t.id} title={t.title} className="inline" peer={t.peer} />
                <button className={`mini t-like ${on ? "liked" : ""}`} aria-label={on ? "Unlike" : "Like"} data-tip={likeTip(on)} onClick={() => like(t)}>
                  <Heart size={15} fill={on ? "currentColor" : "none"} />
                </button>
                <button className="mini t-more" aria-label={`More options for ${t.title}`} data-tip="More: queue, playlists, album, artist" onClick={(e) => showMenu(e, menuFor(t))}>
                  {plain ? <MoreVertical size={18} /> : <MoreHorizontal size={16} />}
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
