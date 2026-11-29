/** Admin → Upload → Watch folder (backend watch.py): albums put in a folder, on this server or on a computer whose
 * Muzix Desktop lets this server pick one there, are filed into the library by themselves. */

import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Folder, FolderOpen, Laptop, MoreHorizontal, Send, Server } from "lucide-react";
import { useState } from "react";
import { ago, api } from "../../api";
import { Segmented } from "../../components/Browse";
import { Modal, useMenu } from "../../components/ui";
import { useUi } from "../../store/ui";

/** One watch folder: where, how its albums are matched, how it stands, its albums set aside and why. */
interface Folder {
  key: string;                           // which one, for the calls about it
  folder: string;
  computer: string;                      // "" when the folder is on this server
  only: Only;                            // "bandcamp": its albums matched with Bandcamp alone
  reachable: boolean;
  state: { checked: number; error: string; waiting: string[] };
  held: { _Duplicates: string[]; _Failed: string[] };
  why: Record<string, Why>;              // each album in _Duplicates: why it was set aside
  trash: "trash" | "deleted";            // what throwing one away does: the computer's trash, or (on the server) deletes it
}

interface Watched {
  folders: Folder[];
  computers: { id: string; name: string; online: boolean }[];
  recent: {
    id: number; name: string; key: string; status: string; error: string; match: string; duplicate: boolean; removed: boolean;
    replaced: number; aside: number; albums: { artist: string; album: string; songs: number; match: string }[]; finished_at: string | null;
    kept?: Pick<Kept, "verdict" | "done">[];
  }[];
}

/** The usual watch folder, the one Bandcamp alone matches and tags, or the one for audiobooks (audiobook/pipeline.py). */
export type Only = "" | "bandcamp" | "audiobooks";
const LABEL: Record<Only, string> = { "": "Watch folder", bandcamp: "Watch folder · Bandcamp only", audiobooks: "Watch folder · Audiobooks" };

/** An album the library had already, judged by its files (organize/keep.py): what the two copies are, and what
 * became of the one that came ("aside": in _Duplicates for the admin) or of the library's ("replaced"). */
export interface Kept {
  verdict: "identical" | "worse" | "better" | "mixed";
  done: "deleted" | "duplicates" | "replaced" | "aside";
  artist: string; album: string;
  ours: string; theirs: string;           // "FLAC 16-bit/44.1 kHz", "MP3 320 kbps": the one that came, the library's
  more: string[]; lacks: string[];        // songs only the one that came has; the library's only
  where: string;                          // where the other copy went ("" deleted)
}

function lacking(k: Kept) {
  if (k.lacks.length && k.more.length) return "each has songs the other lacks";
  const some = (titles: string[]) => `${titles.slice(0, 3).join(", ")}${titles.length > 3 ? ", …" : ""}`;
  return k.lacks.length ? `this one lacks ${k.lacks.length} of the library's songs (${some(k.lacks)})`
    : `the library's lacks ${k.more.length} of its songs (${some(k.more)})`;
}

/** What became of an album the library had already, in a badge and words. */
export function keptText(k: Kept): { badge: string; text: string } {
  const vs = `${k.ours} against the library's ${k.theirs}`;
  if (k.done === "replaced") return { badge: "Better copy", text: `${vs}: filed in its place; the library's copy ${k.where ? `→ ${k.where}` : "deleted"}` };
  if (k.done === "deleted") return k.verdict === "identical" ? { badge: "The same", text: "the library has the very same: left out" }
    : { badge: "Worse copy", text: `${vs}: deleted` };
  if (k.done === "duplicates") return k.verdict === "mixed" ? { badge: "Both kept", text: `${vs}, ${lacking(k)}: → ${k.where || "Duplicates"}` }
    : { badge: "Worse copy", text: `${vs}: → ${k.where || "Duplicates"}` };
  return { badge: "Both kept", text: `${vs}, ${lacking(k)}` };
}

interface Why {
  kept?: Kept[];                          // judged by its files: the better copy lacks songs the other has
  songs: number;                          // of how many (0: set aside before this was kept)
  found: { song: string; why: string; title: string; artist: string; album: string; format: string; folder: string }[];
  replaces: string[];                     // the library's albums filing it in their place puts aside
}

type How = "album" | "replace" | "duplicates";

const MATCHED: Record<string, string> = { musicbrainz: "Matched on MusicBrainz", bandcamp: "Matched on Bandcamp",
                                          none: "No match: filed as its tags say, worth a look in admin mode",
                                          own: "An own compilation: filed as one album by Various Artists" };

/** "19 albums: 15 matched on MusicBrainz, 4 filed as their tags say", for a folder of albums. */
function matched(albums: Watched["recent"][number]["albums"], match: string) {
  if (albums.length < 2) return MATCHED[match] ?? "Filed";
  const n = (m: string) => albums.filter((a) => a.match === m).length;
  const parts = [n("musicbrainz") && `${n("musicbrainz")} matched on MusicBrainz`, n("bandcamp") && `${n("bandcamp")} on Bandcamp`,
                 n("none") && `${n("none")} filed as their tags say`, n("own") && `${n("own")} own compilations`].filter(Boolean);
  return `${albums.length} albums${parts.length ? `: ${parts.join(", ")}` : ""}`;
}

/** "in place of the library's worse copy", "left out: the library has the very same"... for each album judged. */
function keptSummary(kept: Pick<Kept, "verdict" | "done">[]) {
  const n = (done: Kept["done"], verdict?: Kept["verdict"]) =>
    kept.filter((k) => k.done === done && (!verdict || k.verdict === verdict)).length;
  const say = (count: number, one: string, many: string) => (count ? (count === 1 ? one : `${count} ${many}`) : "");
  return [
    say(n("replaced"), "in place of the library's worse copy", "in place of the library's worse copies"),
    say(n("deleted", "identical"), "left out: the library has the very same", "left out: the library has the very same"),
    say(n("deleted", "worse"), "worse than the library's: deleted", "worse than the library's: deleted"),
    say(n("duplicates", "worse"), "worse than the library's: into Duplicates", "worse than the library's: into Duplicates"),
  ].filter(Boolean);
}

/** The watch folders of these kinds (the music ones on the upload page's Music side, the audiobook one on its
 * Audiobooks side), and what lately came in through them. */
export function WatchFolder({ kinds = ["", "bandcamp"] }: { kinds?: Only[] }) {
  const notify = useUi((s) => s.notify);
  const q = useQuery({ queryKey: ["watch"], queryFn: () => api.get<Watched>("/api/admin/watch"), refetchInterval: 10_000 });
  const [picking, setPicking] = useState<{ only: Only; computer: string } | null>(null);
  const w = q.data;
  if (!w) return null;
  const set = async (only: Only, folder: string, computer: string) => {
    try {
      await api.put("/api/admin/watch", { folder, computer, only });
      setPicking(null);
      q.refetch();
    } catch (e) {
      notify((e as Error).message, "error");
    }
  };

  return (
    <>
      {kinds.map((only) => {
        const f = w.folders.find((x) => x.only === only) ?? null;
        return (
          <WatchCard key={only || "usual"} f={f} only={only} computers={w.computers} refetch={() => q.refetch()}
                     onPick={() => setPicking({ only, computer: f?.computer ?? w.folders[0]?.computer ?? "" })}
                     onOff={() => set(only, "", "")} />
        );
      })}
      {!kinds.includes("audiobooks") && w.recent.length > 0 && (
        <section className="panel watch">
          <details className="watch-recent" open>
            <summary className="dim">Lately from the watch folder{w.folders.length > 1 ? "s" : ""}</summary>
            <div className="list">
              {w.recent.map((r) => {
                const busy = r.status === "queued" || r.status === "running";
                const text = busy ? "Being filed…" : r.status === "failed" ? r.error || "Couldn't be filed"
                  : r.duplicate ? "Set aside as a duplicate"
                  : [r.albums.length > 0 && matched(r.albums, r.match), ...keptSummary(r.kept ?? []),
                     r.replaced && "the library's copy put aside in Duplicates",
                     r.aside && `${r.aside} the library has set aside in _Duplicates`,
                     r.removed && "deleted from the computer"].filter(Boolean).join(" · ");
                return (
                  <div key={r.id} className="list-row">
                    <span className={`status-dot ${busy ? "queued" : r.status === "failed" ? "bad" : r.match === "none" || r.match === "mixed" || r.duplicate ? "" : "ok"}`} />
                    <div className="grow">
                      <div className="ellipsis">{r.albums.length === 1 ? `${r.albums[0].artist} – ${r.albums[0].album}` : r.name}</div>
                      <div className={r.status === "failed" ? "error-text" : "dim"}>{text}{r.finished_at && !busy ? ` · ${ago(r.finished_at)}` : ""}</div>
                    </div>
                  </div>
                );
              })}
            </div>
          </details>
        </section>
      )}
      {picking && <WatchPicker computers={w.computers} start={picking.computer} only={picking.only}
                               onPick={(folder, computer) => set(picking.only, folder, computer)} onClose={() => setPicking(null)} />}
    </>
  );
}

/** The usual watch folder, or the one Bandcamp alone matches and tags (none yet: how to set it): where it is,
 * how it stands, and its albums set aside, with what can be done with them. */
function WatchCard({ f, only, computers, refetch, onPick, onOff }: {
  f: Folder | null; only: Only; computers: Watched["computers"]; refetch: () => void; onPick: () => void; onOff: () => void;
}) {
  const notify = useUi((s) => s.notify);
  const [sending, setSending] = useState(false);
  const computer = f ? computers.find((c) => c.id === f.computer) : undefined;
  const key = f?.key ?? "";
  const again = async (name: string, held: "_Duplicates" | "_Failed", how?: How) => {
    try {
      await api.post("/api/admin/watch/again", { name, held, key, ...(how ? { how } : {}) });
      notify(`${name}: being filed`);
      refetch();
    } catch (e) {
      notify((e as Error).message, "error");
    }
  };
  const throwAway = async (name: string) => {
    const where = computer ? `${computer.name}'s trash` : "";
    if (!confirm(where ? `Move "${name}" to ${where}?` : `Delete "${name}" from the watch folder? It can't be undone.`)) return;
    try {
      await api.post("/api/admin/watch/remove", { name, held: "_Duplicates", key });
      notify(where ? `${name}: in ${where}` : `${name}: deleted`);
      refetch();
    } catch (e) {
      notify((e as Error).message, "error");
    }
  };
  const transferNow = async () => {
    setSending(true);
    try {
      const got = await api.post<{ taken: string[]; waiting: string[] }>("/api/admin/watch/now", { key });
      const n = got.taken.length;
      notify(n ? `${n} album${n > 1 ? "s" : ""} being filed${got.waiting.length ? `; still coming in: ${got.waiting.join(", ")}` : ""}`
        : got.waiting.length ? `Still coming in: ${got.waiting.join(", ")}` : "Nothing waiting in the watch folder");
      refetch();
    } catch (e) {
      notify((e as Error).message, "error");
    } finally {
      setSending(false);
    }
  };
  const looked = !f ? "" : !f.reachable
    ? (computer ? `${computer.name} isn't connected (Muzix Desktop isn't running, or isn't sharing): the folder is looked at again when it is`
                : "The folder can't be reached")
    : f.state.error ? `Couldn't look in it: ${f.state.error}`
    : f.state.checked ? `Looked in ${ago(new Date(f.state.checked * 1000).toISOString())}` : "Looked in every minute";
  const bandcamp = only === "bandcamp";
  const books = only === "audiobooks";

  return (
    <section className="panel watch">
      <div className="panel-head">
        <div>
          <div className="kicker">{LABEL[only]}</div>
          <div className="h3">{books ? (f ? "Audiobooks put here are made and filed by themselves" : "Fill the audiobooks from a folder")
            : bandcamp ? "Albums put here are matched and tagged by Bandcamp alone"
            : f ? "Albums put here are filed by themselves" : "Fill the library from a folder"}</div>
        </div>
        <div className="row-actions">
          {f?.reachable && (
            <button className="btn accent" onClick={transferNow} disabled={sending}
                    data-tip="Take what's in the folder now, without waiting two minutes (an album still being copied in waits)">
              <Send size={15} /> {sending ? "Looking…" : "Transfer now"}
            </button>
          )}
          <button className="btn" onClick={onPick}><FolderOpen size={15} /> {f ? "Another folder" : "Choose a folder"}</button>
          {f && <button className="btn ghost" onClick={onOff}>Turn off</button>}
        </div>
      </div>
      {f && (
        <div className="watch-where">
          {computer ? <Laptop size={18} /> : <Server size={18} />}
          <div className="grow">
            <div className="mono watch-path">{f.folder}{computer && <span className="dim"> on {computer.name}</span>}</div>
            <div className={!f.reachable || f.state.error ? "error-text" : "dim"}>{looked}</div>
            {f.state.waiting.length > 0 && <div className="dim">Coming in: {f.state.waiting.join(", ")}</div>}
          </div>
        </div>
      )}
      {books ? (
        <p className="dim watch-about">
          Each book put here (a folder, or one file) is looked up on Audible (or Bonnier Audio, for a Swedish book Audible
          doesn't know, or BookBeat, for one neither knows), then Apple Books and, for Warhammer, the Warhammer 40k wiki; made one .m4b with its chapters, cover and tags (several files are joined, an .mp3 converted); and filed as
          Genre/Author/Series/Vol N - Year - Title in the audiobook upload folder, with its cover.jpg and metadata.json beside it.
          A book none of them was sure of is filed all the same and listed under Needs a look; one the library has already goes to
          Audiobooks/_Duplicates, and one that couldn't be made to _Failed here. A book is taken two minutes after its last file
          arrived, or at once with Transfer now.{computer
            ? ` On ${computer.name}, a book is deleted once it's in the library.` : " Its files are deleted once its .m4b is made."}
        </p>
      ) : bandcamp ? (
        <p className="dim watch-about">
          Each album is looked up on Bandcamp alone, where a release counts when its songs are as many and as long. Its names, cover
          and main genre are Bandcamp's: its genre and tags say the genre, not MusicBrainz, Last.fm or the files' own, and it stays so
          wherever the artist's other albums are. One Bandcamp doesn't have is filed as its tags say. Otherwise as the usual watch
          folder: taken two minutes after its last file arrived or with Transfer now, duplicates to _Duplicates.
        </p>
      ) : (
        <p className="dim watch-about">
          Each album is looked up on MusicBrainz, where a release counts when its songs are as many and as long; when none does, on
          Bandcamp. Its main genre goes by Bandcamp's genre and tags too (what Bandcamp tags psytrance is Psytrance), and the artist's
          genre tags are Bandcamp's when MusicBrainz has none. It gets cover art, and is filed as Genre/Artist/Artist -
          Year - Album, as uploads are. An album is taken two minutes after its last file arrived, or at once with Transfer now. An
          album at least half of whose songs the library seems to have already goes to _Duplicates (of a folder of albums, an
          artist's say, each album by itself: those the library has go to _Duplicates under the folder's name, the rest are filed),
          and one that couldn't be filed to _Failed. A folder put in _Compilations is an own compilation: songs from different albums
          filed together as one album by Various Artists, named after the folder ("Summer Mix", or "Summer Mix (2024)" with a
          year), even when the library has the songs already.{computer
            ? ` On ${computer.name}, an album is deleted once the library has every song of it; one that isn't all filed goes to _Done.`
            : " What's left of an album (covers, .cue, .log) goes to _Done."} A folder on a computer: in Muzix Desktop there,
          Settings → Servers → "May pick a folder here to watch" (0.4.24 and later for both on one computer, 0.4.33 for
          _Compilations).
        </p>
      )}
      {f && (f.held._Duplicates.length > 0 || f.held._Failed.length > 0) && (
        <div className="list watch-held">
          {f.held._Duplicates.map((name) => (
            <Duplicate key={`d-${name}`} name={name} why={f.why[name]} trash={f.trash} computer={computer?.name}
                       onFile={(how) => again(name, "_Duplicates", how)} onThrowAway={() => throwAway(name)} />
          ))}
          {f.held._Failed.map((name) => (
            <div key={`f-${name}`} className="list-row">
              <span className="status-dot bad" />
              <div className="grow"><div className="ellipsis">{name}</div><div className="dim">In _Failed: it couldn't be {books ? "made" : "filed"}</div></div>
              <button className="btn small" onClick={() => again(name, "_Failed")}>Try again</button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** An album in _Duplicates: why it was set aside (its songs the library seems to have, and where), filed anyway
 * as an album of its own, in place of the library's copy or beside it in the Duplicates folder, or thrown away. */
function Duplicate({ name, why, trash, computer, onFile, onThrowAway }: {
  name: string; why?: Why; trash: Folder["trash"]; computer?: string; onFile: (how: How) => void; onThrowAway: () => void;
}) {
  const show = useMenu((s) => s.show);
  const [open, setOpen] = useState(false);
  const found = why?.found ?? [];
  const kept = why?.kept?.[0];
  const summary = !why ? "In _Duplicates: the library seems to have it already"
    : kept ? `The library has it: ${keptText(kept).text}`
    : `${found.length}${why.songs ? ` of its ${why.songs}` : ""} song${(why.songs || found.length) === 1 ? "" : "s"} seem${found.length === 1 ? "s" : ""} to be in the library already`;
  const replaces = why?.replaces ?? [];
  const base = (f: string) => f.split("/").pop() || f;
  const menu = (e: { clientX: number; clientY: number }) => show(e, [
    { label: "File as an album of its own", note: "Into the library as any album", onClick: () => onFile("album") },
    replaces.length
      ? { label: "In place of the library's copy", note: `${replaces.map(base).join(", ")} to the library's Duplicates folder`,
          onClick: () => confirm(`Put ${replaces.map(base).join(", ")} aside in the library's Duplicates folder, and file "${name}" in its place?`) && onFile("replace") }
      : { label: "In place of the library's copy", disabled: true, note: why ? "No album in the library has most of its songs" : "Set aside before Muzix kept why" },
    { label: "Beside the library's copy", note: "Into the library's Duplicates folder, as (2)", onClick: () => onFile("duplicates") },
    { sep: true },
    { label: "Throw away", note: trash === "trash" ? `To ${computer ?? "the computer"}'s trash` : "Deleted from the watch folder", onClick: onThrowAway },
  ]);
  return (
    <div className="list-row watch-dup">
      <div className="watch-dup-head">
        <span className="status-dot queued" />
        <div className="grow">
          <div className="ellipsis">{name}</div>
          <button className="dim watch-why" onClick={() => setOpen(!open)} aria-expanded={open} disabled={!found.length}>
            {summary}{found.length > 0 && <ChevronDown size={14} className={open ? "flip" : ""} />}
          </button>
        </div>
        <button className="btn small" onClick={() => onFile("album")}>File as an album</button>
        <button className="btn small ghost" aria-label="More" onClick={menu}><MoreHorizontal size={16} /></button>
      </div>
      {open && (
        <ul className="watch-found">
          {found.map((f, i) => (
            <li key={i}>
              <span className="ellipsis">{f.song}</span>
              <span className="dim">
                {f.why === "library" ? "the very same file" : f.why === "uploaded" ? "uploaded before" : f.why === "waiting" ? "waiting in the upload area" : "like"}
                {f.title && ` "${f.title}"${f.artist ? ` by ${f.artist}` : ""}${f.album ? ` on ${f.album}` : ""}${f.format ? ` (${f.format.toUpperCase()})` : ""}`}
                {f.folder && <span className="mono"> · {f.folder}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The folder to watch: on this server, or on a computer that's on and lets this server pick one. */
function WatchPicker({ computers, start, only, onPick, onClose }: {
  computers: Watched["computers"]; start: string; only: Only;
  onPick: (folder: string, computer: string) => void; onClose: () => void;
}) {
  const [on, setOn] = useState(start);
  const [path, setPath] = useState("");
  const q = useQuery({
    queryKey: ["watch-browse", on, path], retry: false,
    queryFn: () => api.get<{ path: string; parent: string | null; folders: string[] }>("/api/admin/watch/browse", { computer: on, path }),
  });
  const places = [{ value: "", label: "This server" }, ...computers.map((c) => ({ value: c.id, label: c.online ? c.name : `${c.name} (off)` }))];
  const name = computers.find((c) => c.id === on)?.name;
  const here = q.data?.path ?? path;
  return (
    <Modal onClose={onClose}>
      <div className="kicker">{LABEL[only]}</div>
      {places.length > 1 && <Segmented label="Where" value={on} options={places} onChange={(v) => { setOn(v); setPath(""); }} />}
      <div className="h2" style={{ margin: "12px 0 10px", wordBreak: "break-all" }}>{here || "…"}</div>
      {q.isError ? (
        <p className="error-text" style={{ marginBottom: 14 }}>
          {(q.error as Error).message}
          {name && <span className="dim"> Muzix Desktop on {name} has to be running, sharing, and allow it.</span>}
        </p>
      ) : (
        <div className="list" style={{ maxHeight: 360, overflow: "auto", marginBottom: 14 }}>
          {q.data?.parent && <button className="list-row" onClick={() => setPath(q.data!.parent!)}><FolderOpen size={16} /> ..</button>}
          {q.data?.folders.map((f) => (
            <button key={f} className="list-row" style={{ textAlign: "left", cursor: "pointer" }}
                    onClick={() => setPath(`${here.replace(/[/\\]$/, "")}${here.includes("\\") ? "\\" : "/"}${f}`)}>
              <Folder size={16} /> <span className="grow">{f}</span>
            </button>
          ))}
        </div>
      )}
      <div className="row-actions" style={{ justifyContent: "flex-end" }}>
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn accent" disabled={!q.data} onClick={() => onPick(here, on)}>Watch this folder</button>
      </div>
    </Modal>
  );
}
