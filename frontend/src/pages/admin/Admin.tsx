import { useQuery } from "@tanstack/react-query";
import { Activity, Blocks, ChartColumn, CopyCheck, Disc3, EyeOff, FileQuestion, FolderOpen, Gamepad2, HardDrive, History, Image as ImageIcon, Library, ListMusic, Network, Plus, RefreshCw, Save, Settings2, Share2, Tags as TagsIcon, Trash2, Upload, Users, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, NavLink, Route, Routes, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { create } from "zustand";
import { ago, api, fmtBytes, fmtNumber } from "../../api";
import { queryClient } from "../../actions";
import { refreshAll, useAdminDialogs } from "../../components/AdminMode";
import { Segmented } from "../../components/Browse";
import { SharedLinks } from "../../components/Share";
import { Art, Display, Empty, Kicker, Loading, Modal, Switch } from "../../components/ui";
import { useUi } from "../../store/ui";
import type { Album, Job } from "../../types";
import { Data } from "./Data";
import { Edits } from "./Edits";
import { HiddenAndTrash } from "./HiddenTrash";
import { FolderBrowser, SettingField, type SettingSpec } from "./fields";
import { Modules } from "./Modules";
import { LibraryNetwork } from "./Network";
import { Tags } from "./Tags";
import { AdminUsers } from "./Users";
import { BookPanels } from "./BookUploads";
import { keptText, type Kept, WatchFolder } from "./Watch";

interface Root { id: number; path: string; kind: string; name: string; enabled: boolean; upload_target: boolean; excludes: string[]; items: number; exists: boolean; writable: boolean; last_scan: string | null }
interface Status {
  version: string; tools: Record<string, boolean>; counts: Record<string, number>; cache_bytes: number | null; art_bytes: number | null;
  data_dir: string; data_free_bytes: number;
  without_art: { albums: number; tracks: number };     // this server's music albums without a cover, and their songs
}

const TOOL_INFO: Record<string, string> = {
  ffmpeg: "Transcoding and FLAC encoding", ffprobe: "Chapters and lengths", libopenmpt: "Tracker modules (MOD/XM/IT/S3M/MT2)",
  libgme: "NES, Game Boy, SNES, Sega, PC Engine…", "libgme-sgc": "Master System and Game Gear (SGC)", sidplayfp: "Commodore 64 SID", fluidsynth: "MIDI", ymtool: "Atari ST YM",
  furnace: "FamiTracker / Furnace", beet: "Upload tagging (beets)",
};

function useJobs(limit = 50, interval = 3000) {
  return useQuery({ queryKey: ["jobs", limit], queryFn: () => api.get<Job[]>("/api/admin/jobs", { limit }), refetchInterval: interval });
}

function JobRow({ j }: { j: Job }) {
  const [open, setOpen] = useState(false);
  const detail = useQuery({ queryKey: ["job", j.id], queryFn: () => api.get<Job>(`/api/admin/jobs/${j.id}`), enabled: open, refetchInterval: open && j.status === "running" ? 2000 : false });
  return (
    <div className="list-row" style={{ display: "block" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <span className={`status-dot ${j.status}`} />
        <div className="grow" style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 700 }}>{j.title}</div>
          <div className="dim ellipsis" style={{ fontSize: 12.5 }}>{j.status} · {ago(j.started_at || j.created_at)}{j.message ? ` · ${j.message}` : ""}</div>
        </div>
        {j.status === "running" && <div style={{ width: 140 }}><div className="progressbar"><div style={{ width: `${j.progress * 100}%` }} /></div></div>}
        {(j.status === "running" || j.status === "queued") && <button className="btn small ghost" onClick={() => api.post(`/api/admin/jobs/${j.id}/cancel`)}>Cancel</button>}
        <button className="btn small" onClick={() => setOpen(!open)}>{open ? "Hide log" : "Log"}</button>
      </div>
      {open && <pre className="log">{detail.data?.log || "…"}</pre>}
    </div>
  );
}

// ---------------------------------------------------------------- overview

function Overview() {
  const st = useQuery({ queryKey: ["admin-status"], queryFn: () => api.get<Status>("/api/admin/status"), refetchInterval: 15000 });
  const jobs = useJobs(6);
  const notify = useUi((s) => s.notify);
  const run = async (path: string, body?: unknown, msg = "Started") => {
    await api.post(path, body);
    notify(msg);
    jobs.refetch();
  };
  if (!st.data) return <Loading />;
  const s = st.data;
  return (
    <>
      <div className="kv" style={{ marginBottom: 18 }}>
        {[["Tracks", s.counts.tracks], ["Chiptunes", s.counts.vgm], ["Albums", s.counts.albums], ["Artists", s.counts.artists],
          ["Audiobooks", s.counts.books], ["Podcasts", s.counts.feeds], ["Users", s.counts.users]].map(([k, v]) => (
          <div key={k as string} className="stat"><div className="v">{fmtNumber(v as number)}</div><div className="k">{k}</div></div>
        ))}
        <Link to="/admin/artwork" className={`stat stat-link ${s.without_art.albums ? "warn" : ""}`}
              data-tip="The albums without a cover, to give them one">
          <div className="v">{fmtNumber(s.without_art.albums)}</div>
          <div className="k">Albums without artwork</div>
          <div className="sub">{s.without_art.albums ? `${fmtNumber(s.without_art.tracks)} songs` : "every album has one"}</div>
        </Link>
      </div>
      <section className="panel">
        <div className="panel-head"><div className="h3">Quick actions</div></div>
        <div className="row-actions">
          <button className="btn accent" onClick={() => run("/api/admin/scan", {}, "Scanning for new and changed files")}><RefreshCw size={15} /> Scan library</button>
          <button className="btn" onClick={() => run("/api/admin/scan", { full: true }, "Full rescan started")}>Full rescan</button>
          <button className="btn" onClick={() => run("/api/admin/jobs/scan_books", undefined, "Scanning audiobooks")}>Scan audiobooks</button>
          <button className="btn" onClick={() => run("/api/admin/jobs/artist_tags", undefined, "Fetching artist genres")}>Fetch artist genres</button>
          <button className="btn" onClick={() => run("/api/admin/jobs/refresh_feeds", undefined, "Refreshing podcasts")}>Refresh podcasts</button>
          <Link className="btn" to="/admin/upload"><Upload size={15} /> Upload music</Link>
        </div>
      </section>
      <section className="panel">
        <div className="panel-head"><div className="h3">Players and tools</div><span className="faint mono" style={{ fontSize: 11 }}>v{s.version}</span></div>
        <div className="kv" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))" }}>
          {Object.entries(s.tools).map(([k, ok]) => (
            <div key={k} className="list-row"><span className={`status-dot ${ok ? "ok" : "bad"}`} />
              <div className="grow"><b>{k}</b><div className="dim" style={{ fontSize: 12 }}>{TOOL_INFO[k] || ""}</div></div>
              <span className="badge">{ok ? "ready" : "missing"}</span></div>
          ))}
        </div>
      </section>
      <section className="panel">
        <div className="panel-head"><div className="h3">Storage</div></div>
        <div className="list">
          <div className="list-row"><HardDrive size={16} /><div className="grow">Rendered chiptune cache</div><b>{s.cache_bytes == null ? "counting…" : fmtBytes(s.cache_bytes)}</b>
            <button className="btn small ghost" onClick={async () => { await api.post("/api/admin/cache/clear?what=render"); st.refetch(); }}>Clear</button></div>
          <div className="list-row"><HardDrive size={16} /><div className="grow">Cover art cache</div><b>{s.art_bytes == null ? "counting…" : fmtBytes(s.art_bytes)}</b>
            <button className="btn small ghost" onClick={async () => { await api.post("/api/admin/cache/clear?what=art"); st.refetch(); }}>Clear</button></div>
          <div className="list-row"><HardDrive size={16} /><div className="grow">Free space in {s.data_dir}</div><b>{fmtBytes(s.data_free_bytes)}</b></div>
        </div>
      </section>
      <section className="panel">
        <div className="panel-head"><div className="h3">Recent jobs</div></div>
        <div className="list">{(jobs.data || []).map((j) => <JobRow key={j.id} j={j} />)}</div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------- library folders

function RootRow({ r, reload }: { r: Root; reload: () => void }) {
  const [excl, setExcl] = useState(r.excludes.join(", "));
  const modules = useUi((s) => s.modules);
  const resting = (r.kind === "vgm" && !modules.vgm) || (r.kind === "audiobooks" && !modules.audiobooks);
  const save = async (patch: Partial<Root>) => {
    await api.put(`/api/admin/roots/${r.id}`, { ...r, ...patch });
    reload();
  };
  return (
    <div className="list-row" style={{ display: "block" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <span className={`status-dot ${r.exists ? "ok" : "bad"}`} data-tip={r.exists ? "Mounted" : "Not found in the container"} />
        <div className="grow" style={{ minWidth: 220 }}>
          <div style={{ fontWeight: 700, wordBreak: "break-all" }}>{r.path}</div>
          <div className="dim" style={{ fontSize: 12.5 }}>
            {fmtNumber(r.items)} {r.kind === "audiobooks" ? "books" : "tracks"} · scanned {r.last_scan ? ago(r.last_scan) : "never"}
            {resting && ` · not scanned while ${r.kind === "vgm" ? "VGM" : "Audiobooks"} is off`}
            {r.exists && !r.writable && " · read-only"}
          </div>
        </div>
        <select className="select" style={{ width: 140 }} value={r.kind} onChange={(e) => save({ kind: e.target.value })}>
          <option value="music">Music</option><option value="vgm">VGM</option><option value="audiobooks">Audiobooks</option>
        </select>
        <label className="row-actions dim" style={{ gap: 6 }} data-tip="New uploads of this kind go here">
          <input type="radio" checked={r.upload_target} onChange={() => save({ upload_target: true })} /> Upload target
        </label>
        <Switch checked={r.enabled} onChange={(v) => save({ enabled: v })} label="Enabled" />
        <button className="btn small" onClick={async () => { await api.post(r.kind === "audiobooks" ? "/api/admin/jobs/scan_books" : "/api/admin/scan", r.kind === "audiobooks" ? undefined : { root_id: r.id }); reload(); }}>Scan</button>
        <button className="mini" aria-label="Remove" onClick={async () => {
          if (!confirm(`Remove ${r.path} from the library? The files on disk are not touched.`)) return;
          await api.del(`/api/admin/roots/${r.id}`);
          reload();
        }}><Trash2 size={15} /></button>
      </div>
      <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 10 }}>
        <span className="dim" style={{ fontSize: 12.5, whiteSpace: "nowrap" }}>Skip subfolders</span>
        <input className="input" style={{ height: 32, fontSize: 13 }} value={excl} placeholder="e.g. Other formats, Duplicates"
               onChange={(e) => setExcl(e.target.value)}
               onBlur={() => save({ excludes: excl.split(",").map((x) => x.trim()).filter(Boolean) })} />
      </div>
    </div>
  );
}

function LibraryFolders() {
  const roots = useQuery({ queryKey: ["roots"], queryFn: () => api.get<Root[]>("/api/admin/roots") });
  const [browsing, setBrowsing] = useState(false);
  const [path, setPath] = useState("");
  const [kind, setKind] = useState("music");
  const modules = useUi((s) => s.modules);
  const [err, setErr] = useState("");
  const add = async () => {
    setErr("");
    try {
      await api.post("/api/admin/roots", { path, kind });
      setPath("");
      roots.refetch();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <>
      <section className="panel">
        <div className="panel-head"><div className="h3">Add a folder</div></div>
        <p className="dim" style={{ marginTop: 0 }}>Folders are paths inside the container: map your shares in the Unraid template (e.g. /mnt/user/media/musik → /music).</p>
        <div className="row-actions">
          <input className="input" style={{ flex: 1, minWidth: 220 }} placeholder="/music/mp3" value={path} onChange={(e) => setPath(e.target.value)} />
          <button className="btn" onClick={() => setBrowsing(true)}><FolderOpen size={15} /> Browse</button>
          <select className="select" style={{ width: 150 }} value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="music">Music</option>
            {modules.vgm && <option value="vgm">VGM / chiptunes</option>}
            {modules.audiobooks && <option value="audiobooks">Audiobooks</option>}
          </select>
          <button className="btn accent" disabled={!path} onClick={add}><Plus size={15} /> Add & scan</button>
        </div>
        {err && <p className="error-text">{err}</p>}
      </section>
      <section className="panel">
        <div className="panel-head"><div className="h3">Library folders</div></div>
        {roots.data ? (roots.data.length ? <div className="list">{roots.data.map((r) => <RootRow key={r.id} r={r} reload={() => roots.refetch()} />)}</div>
          : <Empty title="No folders yet" />) : <Loading />}
      </section>
      {browsing && <FolderBrowser onClose={() => setBrowsing(false)} onPick={(p) => { setPath(p); setBrowsing(false); }} />}
    </>
  );
}

// ---------------------------------------------------------------- upload

interface Pending { file: File; path: string }
interface Found {
  path: string; why: "library" | "similar" | "uploaded" | "waiting"; when?: string;
  match?: { title: string; artist: string; album: string; format: string; path: string };
}
interface Review { files: Pending[]; found: Found[]; skip: string[]; resolve: (send: Pending[] | null) => void }
/** An album in an upload, as its songs' tags say (by its folder, without an album tag), or a folder marked an own
 * compilation (`compilation`: its songs as one album by Various Artists, backend/muzix/organize/compilation.py). */
interface UploadAlbum {
  artist: string; album: string; year: number; songs: number; formats: string[]; size: number; folder: string; compilation?: boolean;
}
interface Batch {
  batch: string; files: { path: string; size: number; kind: string }[]; created: string; albums: UploadAlbum[];
  kind?: UploadKind;            // what it is (the server's word since audiobooks came in; music before)
  books?: { name: string; files: number; size: number; formats: string[] }[];   // an audiobook batch's, by top folder
  compilations?: string[];      // its folders marked own compilations
  job: { id: number; status: string; progress: number; message: string } | null;
}
/** An import, and where it filed each album (its page here, once the library has scanned it). */
interface ImportDone {
  id: number; batch: string; status: string; message: string; progress: number; started_at: string | null; finished_at: string | null;
  music: number | null; vgm: number | null; vgm_folder: string; left: string[];
  watched: string;          // from the watch folder: what was put there; "" for an upload
  duplicate: boolean;       // the watch folder set it aside, as the library seems to have it
  kept: (Kept & { folder: string })[];   // albums the library had already: what became of them (organize/keep.py)
  albums: { artist: string; album: string; year: number; songs: number; where: string; album_id: number | null;
            match: "musicbrainz" | "bandcamp" | "none" | "own" | "" }[];
}
const MUSIC_KINDS = ["native", "decode"];

/** What a batch's files are: its albums, its chiptunes and tracker modules, and anything else. A folder whose songs
 * are of several albums (a mix put together by hand) can be made an own compilation before it's imported:
 * filed as one album by Various Artists, named after the folder, rather than song by song. */
function BatchContents({ b, onChange }: { b: Batch; onChange?: () => void }) {
  const notify = useUi((s) => s.notify);
  const chips = b.files.filter((f) => !MUSIC_KINDS.includes(f.kind) && f.kind !== "other");
  const others = b.files.filter((f) => f.kind === "other");
  const name = (p: string) => p.split("/").pop();
  const editable = !b.job || b.job.status === "failed";
  const mark = async (folder: string, on: boolean) => {
    try {
      await api.put(`/api/upload/batch/${b.batch}/compilation`, { folder, on });
      onChange?.();
    } catch (e) {
      notify((e as Error).message, "error");
    }
  };
  // by folder, in the order they come: a folder of several albums under a line of its own
  const folders = new Map<string, UploadAlbum[]>();
  for (const a of b.albums) folders.set(a.folder, [...(folders.get(a.folder) || []), a]);
  const row = (a: UploadAlbum, inFolder = false) => (
    <li key={`${a.artist}|${a.album}|${a.folder}`} className={inFolder ? "in-folder" : ""}>
      <Disc3 size={15} aria-hidden />
      <span className="grow ellipsis"><b>{a.album}</b> <span className="dim">{a.artist || "artist unknown"}</span></span>
      {a.compilation && <span className="badge" data-tip="Its songs filed together as one album by Various Artists, named after its folder">Compilation</span>}
      <span className="faint">{[a.year || null, `${a.songs} ${a.songs === 1 ? "song" : "songs"}`, a.formats.join(", ").toUpperCase(),
        fmtBytes(a.size)].filter(Boolean).join(" · ")}</span>
      {a.compilation && editable && (
        <button className="mini" aria-label={`${a.album}: not a compilation`} data-tip="Not a compilation: its songs filed by their own albums"
                onClick={() => void mark(a.folder, false)}><X size={14} /></button>
      )}
    </li>
  );
  return (
    <ul className="upload-contents">
      {[...folders].map(([folder, albums]) => albums.length > 1 && !albums[0].compilation ? [
        <li key={`folder|${folder}`} className="upload-folder">
          <FolderOpen size={15} aria-hidden />
          <span className="grow ellipsis"><b>{folder ? name(folder) : "Loose songs"}</b>{" "}
            <span className="dim">songs from {albums.length} albums</span></span>
          {folder && editable && (
            <button className="btn small" data-tip="File its songs together as one album by Various Artists, named after the folder"
                    onClick={() => void mark(folder, true)}><ListMusic size={14} /> Make compilation</button>
          )}
        </li>,
        ...albums.map((a) => row(a, true)),
      ] : albums.map((a) => row(a)))}
      {chips.length > 0 && (
        <li>
          <Gamepad2 size={15} aria-hidden />
          <span className="grow"><b>{chips.length} chiptune and tracker {chips.length === 1 ? "file" : "files"}</b>{" "}
            <span className="dim">go to the VGM upload folder as they are</span></span>
        </li>
      )}
      {others.length > 0 && (
        <li>
          <FileQuestion size={15} aria-hidden />
          <span className="grow ellipsis"><b>{others.length} other {others.length === 1 ? "file" : "files"}</b>{" "}
            <span className="dim">{others.slice(0, 4).map((f) => name(f.path)).join(", ")}{others.length > 4 ? ", …" : ""}</span></span>
          <span className="faint">not imported</span>
        </li>
      )}
    </ul>
  );
}

/** Where a batch stands: waiting, being imported, failed, or imported with files left over. */
function batchState(b: Batch): { text: string; tone: "" | "busy" | "bad" | "done" } {
  const j = b.job;
  if (!j) return { text: "Not imported yet", tone: "" };
  if (j.status === "queued") return { text: "Import queued…", tone: "busy" };
  if (j.status === "running") return { text: `Importing${j.message ? `: ${j.message}` : "…"}`, tone: "busy" };
  if (j.status === "failed") return { text: `The import failed${j.message ? `: ${j.message}` : ""}. Import tries again.`, tone: "bad" };
  if (b.kind === "audiobooks")
    return { text: "Imported. These files were left over: books that couldn't be made (Jobs says why), or copies of one made. Try again, or discard them", tone: "done" };
  return { text: "Imported. These files were left over: the import didn't take them", tone: "done" };
}

/** The latest imports: what each filed where, and what it left. */
function RecentImports() {
  const q = useQuery({ queryKey: ["imports"], queryFn: () => api.get<ImportDone[]>("/api/upload/imports"), refetchInterval: 5000 });
  // what the watch folder set aside as duplicates is listed in its own panel (Watch.tsx), not here
  const done = (q.data || []).filter((i) => (i.status === "done" || i.status === "failed") && !i.duplicate);
  if (!done.length) return null;
  return (
    <section className="panel">
      <div className="panel-head"><div className="h3">Imported lately</div><span className="dim">where each album went</span></div>
      <div className="list">
        {done.map((i) => {
          // what went into the library's Duplicates folder (not read into the library) is told of by what was kept
          const kept = i.kept ?? [];
          const albums = i.albums.filter((a) => !(a.where.startsWith("Duplicates/") && kept.some((k) => k.where === a.where)));
          const songs = albums.reduce((n, a) => n + a.songs, 0);
          const counted = albums.length
            ? [`${albums.length} ${albums.length === 1 ? "album" : "albums"}`, `${songs} ${songs === 1 ? "song" : "songs"}`]
            : i.music && !kept.length ? [`${i.music} music ${i.music === 1 ? "file" : "files"}`] : [];
          if (kept.length) counted.push(`${kept.length} ${kept.length === 1 ? "album" : "albums"} the library had already`);
          if (i.vgm) counted.push(`${i.vgm} chiptune and tracker ${i.vgm === 1 ? "file" : "files"}`);
          return (
            <div key={i.id} className="list-row upload-batch">
              <div className="upload-head">
                <span className={`status-dot ${i.status === "failed" ? "bad" : "ok"}`} />
                <div className="grow">
                  <div className="upload-title">
                    {i.status === "failed" ? "Import failed" : "Imported"}{i.watched && <> from the watch folder <span className="dim">({i.watched})</span></>}{" "}
                    {i.finished_at ? ago(i.finished_at) : ""}
                  </div>
                  <div className={i.status === "failed" ? "error-text" : "dim"} style={{ fontSize: 12.5 }}>
                    {i.status === "failed" ? i.message || "See its log under Jobs" : counted.join(" · ") || "Nothing to import"}
                  </div>
                </div>
              </div>
              {(albums.length > 0 || kept.length > 0 || i.vgm || i.left.length > 0) && (
                <ul className="upload-contents">
                  {kept.map((k, n) => {
                    const t = keptText(k);
                    return (
                      <li key={`kept-${n}`}>
                        <CopyCheck size={15} aria-hidden />
                        <span className="grow"><span className="ellipsis upload-kept-name"><b>{k.album}</b> <span className="dim">{k.artist}</span></span>
                          <span className="faint upload-kept-why">{t.text}</span></span>
                        <span className="badge">{t.badge}</span>
                      </li>
                    );
                  })}
                  {albums.map((a) => (
                    <li key={a.where}>
                      <Disc3 size={15} aria-hidden />
                      <span className="grow ellipsis"><b>{a.album}</b> <span className="dim">{a.artist}</span>{" "}
                        <span className="faint mono-path" data-tip="Where it was filed in the music upload folder">→ {a.where}</span></span>
                      {a.match === "none" && <span className="badge" data-tip="Neither MusicBrainz nor Bandcamp had it: filed as its tags said, worth a look in admin mode">No match</span>}
                      {a.match === "bandcamp" && <span className="badge" data-tip="Named as Bandcamp has it (MusicBrainz didn't)">Bandcamp</span>}
                      {a.match === "own" && <span className="badge" data-tip="An own compilation: its songs as one album by Various Artists">Compilation</span>}
                      {a.album_id ? <Link className="btn small" to={`/album/${a.album_id}`}>Open</Link>
                        : <span className="faint" data-tip="It shows up once the library has read the folder">being added…</span>}
                    </li>
                  ))}
                  {i.vgm ? (
                    <li><Gamepad2 size={15} aria-hidden /><span className="grow ellipsis"><b>{i.vgm} chiptune and tracker {i.vgm === 1 ? "file" : "files"}</b>{" "}
                      <span className="faint mono-path">→ {i.vgm_folder || "the VGM upload folder"}</span></span></li>
                  ) : null}
                  {i.left.length > 0 && (
                    <li><FileQuestion size={15} aria-hidden /><span className="grow ellipsis"><b>{i.left.length} {i.left.length === 1 ? "file" : "files"} not imported</b>{" "}
                      <span className="dim">{i.left.slice(0, 4).map((p) => p.split("/").pop()).join(", ")}{i.left.length > 4 ? ", …" : ""}</span></span>
                      <span className="faint">still in the upload area</span></li>
                  )}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** The files of a drop: folders walked through their entries, anything without one taken as
 * a plain file. Both have to be picked up during the drop event itself. */
function droppedFiles(dt: DataTransfer): Promise<Pending[]> {
  const items = Array.from(dt.items).filter((i) => i.kind === "file");
  const entries = items.map((i) => i.webkitGetAsEntry?.() ?? null);
  const loose = items.map((i, n) => (entries[n] ? null : i.getAsFile())).filter((f): f is File => !!f);
  if (!items.length) loose.push(...Array.from(dt.files));
  return entriesToFiles(entries.filter((e): e is FileSystemEntry => !!e))
    .then((walked) => [...walked, ...loose.map((file) => ({ file, path: file.name }))]);
}

async function entriesToFiles(entries: FileSystemEntry[]): Promise<Pending[]> {
  const out: Pending[] = [];
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      out.push({ file, path: entry.fullPath.replace(/^\//, "") });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      let batch: FileSystemEntry[];
      do {
        batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        for (const e of batch) await walk(e);
      } while (batch.length);
    }
  };
  for (const e of entries) await walk(e);
  return out;
}

type UploadKind = "music" | "audiobooks";

/** An upload in progress, shared so a drop on any admin page can start one; `kind`: the upload page's side, what a
 * drop is uploaded as. */
const useUpload = create<{ progress: { done: number; total: number; files: number } | null; checking: boolean; review: Review | null;
                          kind: UploadKind; retrying: boolean }>(
  () => ({ progress: null, checking: false, review: null, kind: "music", retrying: false }));

/** Before anything goes up: files that look like duplicates (sent before, or songs the library
 * seems to have) are shown, and the uploader picks what to send. null: cancelled. */
async function checkDuplicates(files: Pending[]): Promise<Pending[] | null> {
  useUpload.setState({ checking: true });
  let res: { found: Found[]; skip: string[] };
  try {
    res = await api.post("/api/upload/check", { files: files.map((f) => ({ path: f.path, size: f.file.size })) });
  } catch {
    useUi.getState().notify("Couldn't check for duplicates: uploading everything", "error");
    return files;
  } finally {
    useUpload.setState({ checking: false });
  }
  if (!res.found.length) return files;
  return new Promise((resolve) => useUpload.setState({ review: { files, ...res, resolve } }));
}

async function startUpload(files: Pending[]) {
  const notify = useUi.getState().notify;
  const setProgress = (progress: { done: number; total: number; files: number } | null) => useUpload.setState({ progress });
  const picked = files.filter((f) => !f.path.split("/").some((p) => p.startsWith(".")));
  if (!picked.length) return;
  // audiobooks are looked for in the library as they're filed (their duplicates go to Audiobooks/_Duplicates)
  const kind = useUpload.getState().kind;
  const audioish = kind === "audiobooks" ? picked : await checkDuplicates(picked);
  if (!audioish) return;
  if (!audioish.length) return notify("Nothing to upload: every file was skipped");
  const { batch } = await api.post<{ batch: string }>("/api/upload/batch", { kind });
  const total = audioish.reduce((s, f) => s + f.file.size, 0);
  let done = 0;
  setProgress({ done: 0, total, files: audioish.length });
  try {
    for (let i = 0; i < audioish.length;) {
      const base = done;
      const report = (loaded: number) => setProgress({ done: base + loaded, total, files: audioish.length });
      if (audioish[i].file.size > MAX_REQUEST) {
        const big = audioish[i++];
        await sendParts(batch, big, report);
        done = base + big.file.size;
        continue;
      }
      const chunk: Pending[] = [];
      let size = 0;
      while (i < audioish.length && chunk.length < 25 && size + audioish[i].file.size <= MAX_REQUEST) {
        size += audioish[i].file.size;
        chunk.push(audioish[i++]);
      }
      await sendChunk(batch, chunk, report);
      done = base + size;
    }
    if (kind === "audiobooks") {        // made and filed at once: there's nothing to choose first
      await api.post(`/api/upload/batch/${batch}/import`);
      notify(`Uploaded ${audioish.length} files: the books are being made and filed`);
      queryClient.invalidateQueries({ queryKey: ["book-imports"] });
    } else notify(`Uploaded ${audioish.length} files. Press Import to tag and file them.`);
  } catch (e) {
    notify(`The upload stopped: ${(e as Error).message}. What went up is kept in the upload: send the rest again.`, "error");
  } finally {
    setProgress(null);
    queryClient.invalidateQueries({ queryKey: ["batches"] });
  }
}

// Cloudflare (and some other proxies) refuse request bodies over 100 MiB, so
// requests stay well below that and bigger files go up in pieces.
const MAX_REQUEST = 64e6;
const PART = 48 * 1024 * 1024;

class UploadError extends Error {
  constructor(message: string, readonly retry: boolean) { super(message); }
}

function postOnce(url: string, fd: FormData, onProgress: (loaded: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    // a proxy's 502/504 (Cloudflare's 52x) is the line, not the request: worth sending again
    xhr.onload = () => (xhr.status < 300 ? resolve()
      : reject(new UploadError(xhr.responseText || xhr.statusText, xhr.status >= 500)));
    xhr.onerror = () => reject(new UploadError("the connection to the server was lost", true));
    xhr.send(fd);
  });
}

// A dropped connection (the internet away for a moment) doesn't stop an upload of hours: the same request is sent
// again for about 8 minutes before it gives up.
const RETRY_WAITS = [2, 5, 10, 20, 30, 60, 60, 60, 60, 60, 60];

async function post(url: string, fd: FormData, onProgress: (loaded: number) => void): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await postOnce(url, fd, onProgress);
    } catch (e) {
      if (!(e instanceof UploadError) || !e.retry || attempt >= RETRY_WAITS.length) throw e;
      useUpload.setState({ retrying: true });
      await new Promise((r) => setTimeout(r, RETRY_WAITS[attempt] * 1000));
    } finally {
      useUpload.setState({ retrying: false });
    }
  }
}

function sendChunk(batch: string, chunk: Pending[], onProgress: (loaded: number) => void): Promise<void> {
  const fd = new FormData();
  for (const p of chunk) {
    fd.append("files", p.file, p.file.name);
    fd.append("paths", p.path);
  }
  return post(`/api/upload/batch/${batch}/files`, fd, onProgress);
}

async function sendParts(batch: string, p: Pending, onProgress: (loaded: number) => void): Promise<void> {
  for (let offset = 0; offset < p.file.size; offset += PART) {
    const fd = new FormData();
    fd.append("path", p.path);
    fd.append("offset", String(offset));
    fd.append("total", String(p.file.size));
    fd.append("data", p.file.slice(offset, offset + PART), p.file.name);
    await post(`/api/upload/batch/${batch}/part`, fd, (loaded) => onProgress(offset + loaded));
  }
}

const WHY: [Found["why"], string][] = [
  ["library", "Already in the library"], ["similar", "Similar name in the library"],
  ["uploaded", "Uploaded before"], ["waiting", "Waiting to be imported"],
];
const SHOWN = 100;

function DuplicatesDialog({ review }: { review: Review }) {
  const done = (send: Pending[] | null) => {
    useUpload.setState({ review: null });
    review.resolve(send);
  };
  const skip = new Set(review.skip);
  const rest = review.files.filter((f) => !skip.has(f.path));
  const along = review.skip.length - review.found.length;
  return (
    <Modal onClose={() => done(null)} className="dupes">
      <div className="kicker">Before uploading</div>
      <div className="h2">{review.found.length} of {review.files.length} files may be duplicates</div>
      {WHY.map(([why, heading]) => {
        const items = review.found.filter((f) => f.why === why);
        if (!items.length) return null;
        return (
          <section key={why} className="dupe-group">
            <div className="h3">{heading} <span className="faint">{items.length}</span></div>
            <ul className="dupe-list">
              {items.slice(0, SHOWN).map((f) => (
                <li key={f.path}>
                  <div>{f.path}</div>
                  {f.match ? (
                    <div className="dim" data-tip={f.match.path}>
                      {f.match.artist} – {f.match.title}{f.match.album && ` · ${f.match.album}`} · {f.match.format.toUpperCase()}
                    </div>
                  ) : <div className="dim">{why === "waiting" ? "In the upload area since" : "Uploaded"} {ago(f.when!)}</div>}
                </li>
              ))}
              {items.length > SHOWN && <li className="dim">and {items.length - SHOWN} more</li>}
            </ul>
          </section>
        );
      })}
      {along > 0 && <p className="dim">Skipping them also leaves out {along} lyrics, covers or other files that go with them.</p>}
      <div className="row-actions">
        <button className="btn accent" onClick={() => done(rest)}>{rest.length ? `Skip them, upload ${rest.length}` : "Skip them all"}</button>
        <button className="btn" onClick={() => done(review.files)}>Upload all {review.files.length}</button>
        <button className="btn ghost" onClick={() => done(null)}>Cancel</button>
      </div>
    </Modal>
  );
}

function UploadArea() {
  const progress = useUpload((s) => s.progress);
  const retrying = useUpload((s) => s.retrying);
  const checking = useUpload((s) => s.checking);
  const review = useUpload((s) => s.review);
  const settings = useQuery({ queryKey: ["admin-settings"], queryFn: () => api.get<SettingSpec[]>("/api/admin/settings") });
  const setting = (key: string, fallback: boolean) => {
    const v = settings.data?.find((x) => x.key === key)?.value;
    return v === undefined ? fallback : v !== false;
  };
  const checkOn = setting("upload_check_duplicates", true);
  const bestOn = setting("upload_keep_best", true);
  const deleteOn = setting("upload_delete_worse", false);
  const put = async (key: string, v: boolean) => {
    await api.put("/api/admin/settings", { [key]: v });
    settings.refetch();
  };
  const batches = useQuery({ queryKey: ["batches"], queryFn: () => api.get<Batch[]>("/api/upload/batches"), refetchInterval: 3000 });
  const fileInput = useRef<HTMLInputElement>(null);
  const dirInput = useRef<HTMLInputElement>(null);
  const upload = startUpload;
  const modules = useUi((s) => s.modules);
  const [params, setParams] = useSearchParams();
  const asked = params.get("kind");
  const kind = useUpload((s) => s.kind);
  useEffect(() => {
    if (asked === "audiobooks" || asked === "music") useUpload.setState({ kind: asked });
  }, [asked]);
  const setKind = (k: UploadKind) => {
    useUpload.setState({ kind: k });
    setParams(k === "music" ? {} : { kind: k }, { replace: true });
  };
  const books = kind === "audiobooks" && modules.audiobooks !== false;
  const waiting = (batches.data || []).filter((b) => (b.kind === "audiobooks") === books);


  return (
    <>
      {modules.audiobooks !== false && (
        <div className="upload-kind">
          <Segmented label="What to upload" value={books ? "audiobooks" : "music"} onChange={setKind}
                     options={[{ value: "music", label: "Music" }, { value: "audiobooks", label: "Audiobooks" }]} />
        </div>
      )}
      <section className="panel">
        <div className="panel-head">
          <div><div className="kicker">Upload</div><div className="h3">{books ? "Add audiobooks to the library" : "Add music to the library"}</div></div>
          {!books && <div className="upload-switches">
            <label className="row-actions dim" style={{ gap: 8 }}
                   data-tip="Before files go up, look for ones uploaded before or still waiting to be imported, and for songs the library seems to have already (same title, with the artist or album in the file or folder names). You choose what to skip.">
              <Switch checked={checkOn} onChange={(v) => put("upload_check_duplicates", v)} />
              Check for duplicates
            </label>
            <label className="row-actions dim" style={{ gap: 8 }}
                   data-tip="An album the library has already (same artist and album, most songs alike by title and by length within 2 s), uploaded or put in the watch folder: the better copy stays in the library (lossless before lossy, then bit depth and sample rate, then bitrate, then more songs), the other goes to the library's Duplicates folder. The very same is left out. When the better one lacks songs the other has, both are kept.">
              <Switch checked={bestOn} onChange={(v) => put("upload_keep_best", v)} />
              Keep the best copy
            </label>
            {bestOn && <label className="row-actions dim" style={{ gap: 8 }}
                   data-tip="Full auto: the worse copy is deleted instead of going to the Duplicates folder. Never when each copy has songs the other lacks.">
              <Switch checked={deleteOn} onChange={(v) => {
                if (v && !confirm("Delete the worse copy of an album for good, the library's or the one that came, instead of moving it to the Duplicates folder?")) return;
                put("upload_delete_worse", v);
              }} />
              Delete the other copy
            </label>}
          </div>}
        </div>
        {/* drops are caught by the whole admin page (Admin below) */}
        <div className="dropzone" onClick={() => fileInput.current?.click()}>
          <Upload size={34} />
          <div className="h3">Drop files or whole folders here</div>
          {books ? (
            <div className="dim" style={{ maxWidth: 560 }}>
              A folder per book, or one file. Each is looked up on Audible (Bonnier Audio for a Swedish one, BookBeat when neither knows it), Apple Books and (Warhammer) the Warhammer 40k wiki,
              made one .m4b with chapters, cover and tags (a book in many files is joined, an .mp3 converted), and filed as
              Genre/Author/Series/Vol N - Year - Title in the audiobook upload folder. It starts as soon as the files are up.
            </div>
          ) : (
            <div className="dim" style={{ maxWidth: 520 }}>
              Music is matched with MusicBrainz, gets cover art and a main genre, and is filed as Genre/Artist/Artist - Year - Album
              in the music upload folder. Lyrics (.lrc files beside their songs) go along with them. Chiptunes and tracker
              modules go to the VGM upload folder.
            </div>
          )}
          <div className="row-actions" onClick={(e) => e.stopPropagation()}>
            <button className="btn" onClick={() => fileInput.current?.click()}>Choose files</button>
            <button className="btn" onClick={() => dirInput.current?.click()}>Choose a folder</button>
          </div>
          {checking && <div className="dim">Checking for duplicates…</div>}
          {progress && (
            <div style={{ width: "100%", maxWidth: 420 }}>
              <div className="progressbar"><div style={{ width: `${(progress.done / progress.total) * 100}%` }} /></div>
              <div className="dim" style={{ fontSize: 12, marginTop: 6 }}>{progress.files} files · {fmtBytes(progress.done)} of {fmtBytes(progress.total)}
                {retrying && <span className="error-text"> · the connection was lost: trying again</span>}</div>
            </div>
          )}
        </div>
        {review && <DuplicatesDialog review={review} />}
        {/* emptied once read, so picking the same files again still counts */}
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => {
          upload(Array.from(e.target.files || []).map((f) => ({ file: f, path: f.name })));
          e.target.value = "";
        }} />
        <input ref={dirInput} type="file" hidden {...{ webkitdirectory: "", directory: "" }} onChange={(e) => {
          upload(Array.from(e.target.files || []).map((f) => ({ file: f, path: f.webkitRelativePath || f.name })));
          e.target.value = "";
        }} />
      </section>
      <WatchFolder kinds={books ? ["audiobooks"] : ["", "bandcamp"]} />
      {books && <BookPanels />}
      {(!books || waiting.length > 0) && <section className="panel">
        <div className="panel-head"><div className="h3">{books ? "Uploaded, not filed yet" : "Waiting to be imported"}</div></div>
        {waiting.length ? (
          <div className="list">
            {waiting.map((b) => {
              const running = b.job && (b.job.status === "running" || b.job.status === "queued");
              const state = batchState(b);
              const size = b.files.reduce((n, f) => n + f.size, 0);
              const leftOver = b.job?.status === "done";
              return (
                <div key={b.batch} className="list-row upload-batch">
                  <div className="upload-head">
                    <span className={`status-dot ${state.tone === "bad" ? "bad" : state.tone === "busy" ? "queued" : state.tone === "done" ? "ok" : ""}`} />
                    <div className="grow">
                      <div className="upload-title">Uploaded {ago(b.created)} · {b.files.length} {b.files.length === 1 ? "file" : "files"} · {fmtBytes(size)}</div>
                      <div className={state.tone === "bad" ? "error-text" : "dim"} style={{ fontSize: 12.5 }}>{state.text}</div>
                    </div>
                    {running ? <div style={{ width: 160 }}><div className="progressbar"><div style={{ width: `${(b.job!.progress || 0) * 100}%` }} /></div></div>
                      : (!leftOver || b.kind === "audiobooks") && <button className={`btn${leftOver ? "" : " accent"}`} onClick={async () => { await api.post(`/api/upload/batch/${b.batch}/import`); batches.refetch(); }}>{leftOver ? "Try again" : "Import"}</button>}
                    <button className="mini" aria-label="Discard" data-tip="Discard: these uploaded files are deleted" onClick={async () => {
                      if (!confirm("Discard these uploaded files?")) return;
                      await api.del(`/api/upload/batch/${b.batch}`);
                      batches.refetch();
                    }}><X size={15} /></button>
                  </div>
                  {b.kind === "audiobooks" ? (
                    <ul className="upload-contents">
                      {(b.books || []).map((x) => (
                        <li key={x.name}><span className="grow ellipsis"><b>{x.name}</b>
                          <span className="dim"> · {x.files} {x.files === 1 ? "file" : "files"} · {x.formats.join(", ")} · {fmtBytes(x.size)}</span></span></li>
                      ))}
                    </ul>
                  ) : <BatchContents b={b} onChange={() => void batches.refetch()} />}
                  <details style={{ marginTop: 8 }}>
                    <summary className="dim" style={{ cursor: "pointer", fontSize: 12.5 }}>All {b.files.length} files</summary>
                    <pre className="log">{b.files.map((f) => `${f.path}  (${fmtBytes(f.size)})`).join("\n")}</pre>
                  </details>
                  {b.job && <JobRow j={{ id: b.job.id, type: "import_upload", title: "Import log", status: b.job.status as Job["status"], progress: b.job.progress, message: b.job.message, result: {}, created_at: null, started_at: null, finished_at: null }} />}
                </div>
              );
            })}
          </div>
        ) : <Empty title="Nothing waiting">Uploaded files show up here until you import them.</Empty>}
      </section>}
      {!books && <RecentImports />}
    </>
  );
}

// ---------------------------------------------------------------- albums without artwork

type BareAlbum = Album & { folder: string };
const BARE_PAGE = 100;

/** Admin → Overview → Albums without artwork: each one to give a cover to with Edit metadata (saved
 * with a cover, it leaves the list: every query is fetched again after a save), or ticked, with
 * others, to delete: their files go to the trash, each album to put back on its own. */
function WithoutArtwork() {
  const setEdit = useAdminDialogs((s) => s.setEdit);
  const notify = useUi((s) => s.notify);
  const [shown, setShown] = useState(BARE_PAGE);
  const [ticked, setTicked] = useState<Set<number>>(new Set());
  const [asking, setAsking] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const q = useQuery({ queryKey: ["without-art", shown], placeholderData: (before) => before,
                       queryFn: () => api.get<{ total: number; items: BareAlbum[] }>("/api/admin/without-art", { limit: shown }) });
  if (!q.data) return <Loading />;
  const { total, items } = q.data;
  const songs = items.reduce((n, a) => n + a.track_count, 0);
  const picked = items.filter((a) => ticked.has(a.id));       // only those still listed
  const pickedSongs = picked.reduce((n, a) => n + a.track_count, 0);
  const all = items.length > 0 && picked.length === items.length;
  const tick = (id: number, on: boolean) => setTicked((t) => { const n = new Set(t); if (on) n.add(id); else n.delete(id); return n; });
  const remove = async () => {
    setAsking(false);
    setDeleting(true);
    try {
      const r = await api.post<{ deleted: { id: number }[]; failed: { id: number; why: string }[] }>(
        "/api/manage/albums/delete", { ids: picked.map((a) => a.id) });
      const name = (id: number) => items.find((a) => a.id === id)?.title ?? `album ${id}`;
      setTicked(new Set());
      notify(`${r.deleted.length} ${r.deleted.length === 1 ? "album is" : "albums are"} in the trash`
        + (r.failed.length ? `. Not deleted: ${r.failed.map((f) => `${name(f.id)} (${f.why})`).join("; ")}` : ""),
        r.failed.length ? "error" : "info", { label: "Show the trash", to: "/admin/hidden" });
      refreshAll();
    } catch (e) {
      notify((e as Error).message, "error");
    } finally {
      setDeleting(false);
    }
  };
  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <div className="kicker"><Link to="/admin">Overview</Link> · Artwork</div>
          <div className="h3">{total ? `${fmtNumber(total)} ${total === 1 ? "album" : "albums"} without artwork` : "Every album has artwork"}</div>
        </div>
      </div>
      <p className="dim" style={{ marginTop: 0 }}>
        Albums with no cover in their folder or their songs. <b>Edit</b> finds the album in the sources and its cover; once it's
        saved with a cover it leaves this list. Tick albums to delete their files: they go to the trash, from where each one can be put
        back under Hidden &amp; trash.
      </p>
      {items.length > 0 && (
        <div className="bare-bar">
          <label className="bare-all">
            <input type="checkbox" checked={all} ref={(el) => { if (el) el.indeterminate = picked.length > 0 && !all; }}
                   onChange={(e) => setTicked(e.target.checked ? new Set(items.map((a) => a.id)) : new Set())} />
            {picked.length ? `${fmtNumber(picked.length)} selected (${fmtNumber(pickedSongs)} songs)` : "Select all shown"}
          </label>
          <div className="grow" />
          {picked.length > 0 && (
            <button className="btn danger" disabled={deleting} onClick={() => setAsking(true)}>
              <Trash2 size={15} /> {deleting ? "Deleting…" : `Delete ${picked.length === 1 ? "album" : `${fmtNumber(picked.length)} albums`}`}
            </button>
          )}
        </div>
      )}
      {items.length > 0 && (
        <div className="list bare-albums">
          {items.map((a) => (
            <div key={a.id} className={`list-row ${ticked.has(a.id) ? "ticked" : ""}`}>
              <input type="checkbox" aria-label={`Select ${a.title}`} checked={ticked.has(a.id)} onChange={(e) => tick(a.id, e.target.checked)} />
              <Art src={null} name={a.title} size={64} className="bare-thumb" />
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="ellipsis"><Link to={`/album/${a.id}`}><b>{a.title}</b></Link> <span className="dim">{a.artist}</span></div>
                {/* the end of its path says which folder it is (the whole of it on hover) */}
                <div className="faint ellipsis mono-path" data-tip={a.folder}>…/{a.folder.split("/").slice(-3).join("/")}</div>
              </div>
              <span className="faint bare-meta">{[a.year || null, `${a.track_count} ${a.track_count === 1 ? "song" : "songs"}`].filter(Boolean).join(" · ")}</span>
              <button className="btn small accent" onClick={() => setEdit({ kind: "album", id: a.id, title: a.title })}>
                <ImageIcon size={14} /> Edit
              </button>
            </div>
          ))}
        </div>
      )}
      {items.length < total && (
        <div className="row-actions" style={{ marginTop: 12 }}>
          <span className="dim">{fmtNumber(items.length)} of {fmtNumber(total)} shown ({fmtNumber(songs)} songs)</span>
          <button className="btn" disabled={q.isFetching} onClick={() => setShown((n) => n + BARE_PAGE)}>Show more</button>
        </div>
      )}
      {asking && (
        <Modal onClose={() => setAsking(false)}>
          <h2 className="h2">Delete {picked.length === 1 ? picked[0].title : `${fmtNumber(picked.length)} albums`}?</h2>
          <p className="dim" style={{ margin: "10px 0 12px" }}>
            {fmtNumber(pickedSongs)} {pickedSongs === 1 ? "song" : "songs"} leave the library. The files go to the trash: each album can be put
            back under Admin → Hidden &amp; trash until the trash is emptied.
          </p>
          {picked.length > 1 && (
            <ul className="bare-confirm">
              {picked.slice(0, 8).map((a) => <li key={a.id} className="ellipsis"><b>{a.title}</b> <span className="dim">{a.artist}</span></li>)}
              {picked.length > 8 && <li className="dim">and {fmtNumber(picked.length - 8)} more</li>}
            </ul>
          )}
          <div className="row-actions" style={{ justifyContent: "flex-end", marginTop: 16 }}>
            <button className="btn" onClick={() => setAsking(false)} autoFocus>Cancel</button>
            <button className="btn danger solid" onClick={remove}><Trash2 size={15} /> Delete</button>
          </div>
        </Modal>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- jobs

function Jobs() {
  const jobs = useJobs(80);
  return (
    <section className="panel">
      <div className="panel-head"><div className="h3">Background jobs</div><span className="dim">refreshes every few seconds</span></div>
      {jobs.data ? <div className="list">{jobs.data.map((j) => <JobRow key={j.id} j={j} />)}</div> : <Loading />}
    </section>
  );
}

// ---------------------------------------------------------------- settings (from the server schema)

function AdminSettings() {
  const q = useQuery({ queryKey: ["admin-settings"], queryFn: () => api.get<SettingSpec[]>("/api/admin/settings") });
  const [edits, setEdits] = useState<Record<string, unknown>>({});
  const [error, setError] = useState("");
  const notify = useUi((s) => s.notify);
  const loc = useLocation();
  const groups = useMemo(() => {
    const g: Record<string, SettingSpec[]> = {};
    // a module's settings, and the modules themselves, are under Modules
    // the modules, the watch folders and the tags' general rules have places of their own (Modules, Upload, Tags)
    for (const s of q.data || []) if (!s.module && !["Modules", "Watch folder", "Tags"].includes(s.group)) (g[s.group] ||= []).push(s);
    return g;
  }, [q.data]);
  useEffect(() => {
    if (loc.hash) document.getElementById(decodeURIComponent(loc.hash.slice(1)))?.scrollIntoView();
  }, [loc.hash, q.data]);
  if (!q.data) return <Loading />;
  const dirty = Object.keys(edits).length > 0;
  const save = async () => {
    setError("");
    try {
      await api.put("/api/admin/settings", edits);
      setEdits({});
      q.refetch();
      queryClient.invalidateQueries({ queryKey: ["auth"] });
      notify("Settings saved");
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <>
      {Object.entries(groups).map(([group, specs]) => (
        <section key={group} className="panel" id={group}>
          <div className="panel-head"><div className="h3">{group}</div></div>
          {specs.map((s) => (
            <div key={s.key} className="field">
              <label htmlFor={s.key}>{s.label}</label>
              <SettingField s={s} value={s.key in edits ? edits[s.key] : s.value} onChange={(v) => setEdits({ ...edits, [s.key]: v })} />
              {s.help && <div className="help">{s.help}</div>}
            </div>
          ))}
        </section>
      ))}
      <div style={{ position: "sticky", bottom: 0, padding: "14px 0", background: "linear-gradient(transparent, var(--bg) 40%)" }}>
        <div className="row-actions">
          <button className="btn accent" disabled={!dirty} onClick={save}><Save size={15} /> Save settings</button>
          {dirty && <button className="btn ghost" onClick={() => setEdits({})}>Undo changes</button>}
          {error && <span className="error-text">{error}</span>}
        </div>
      </div>
    </>
  );
}

export default function Admin() {
  const user = useUi((s) => s.user);
  const modules = useUi((s) => s.modules);
  const [dragging, setDragging] = useState(false);
  const go = useNavigate();
  if (!user?.is_admin) return <div className="page"><Empty title="Admins only" /></div>;
  // files dragged over any admin page can be dropped to upload them
  const files = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");
  const nav = [["", "Overview", Activity], ["data", "Data", ChartColumn], ["library", "Library folders", Library], ["modules", "Modules", Blocks],
    ...(modules.network ? [["network", "Library Network", Network] as const] : []), ["upload", "Upload", Upload],
    ["tags", "Tags", TagsIcon], ["edits", "Edits", History], ["hidden", "Hidden & trash", EyeOff], ["jobs", "Jobs", RefreshCw], ["settings", "Settings", Settings2], ["users", "Users", Users],
    ["shares", "Shared links", Share2]] as const;
  return (
    <div className="page wide"
         onDragOver={(e) => { if (!files(e)) return; e.preventDefault(); setDragging(true); }}
         onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
         onDrop={(e) => {
           if (!files(e)) return;
           e.preventDefault();
           setDragging(false);
           const picked = droppedFiles(e.dataTransfer);
           go("/admin/upload");
           picked.then(startUpload);
         }}>
      {dragging && <div className="drop-overlay" aria-hidden><Upload size={40} /><span>Drop to upload {useUpload.getState().kind === "audiobooks" ? "audiobooks" : "music"}</span></div>}
      <Kicker parts={["Admin", "Muzix control room"]} />
      <Display l1="Control" l2="room" small />
      <div className="split">
        <nav className="sidenav">
          {nav.map(([to, label, Icon]) => (
            <NavLink key={to} to={`/admin${to ? "/" + to : ""}`} end className={({ isActive }) => (isActive ? "active" : "")}><Icon size={16} /> {label}</NavLink>
          ))}
        </nav>
        <div style={{ minWidth: 0 }}>
          <Routes>
            <Route index element={<Overview />} />
            <Route path="data" element={<Data />} />
            <Route path="library" element={<LibraryFolders />} />
            <Route path="modules" element={<Modules />} />
            <Route path="network" element={<LibraryNetwork />} />
            <Route path="upload" element={<UploadArea />} />
            <Route path="tags" element={<Tags />} />
            <Route path="edits" element={<Edits />} />
            <Route path="hidden" element={<HiddenAndTrash />} />
            <Route path="jobs" element={<Jobs />} />
            <Route path="settings" element={<AdminSettings />} />
            <Route path="users" element={<AdminUsers />} />
            <Route path="shares" element={<AdminShares />} />
            <Route path="artwork" element={<WithoutArtwork />} />
          </Routes>
        </div>
      </div>
    </div>
  );
}

/** Everyone's public links (components/Share.tsx): who made which, and taking one away. */
function AdminShares() {
  return (
    <section className="panel">
      <div className="panel-head"><div className="h3">Shared links</div></div>
      <p className="dim" style={{ marginTop: 0 }}>
        Public links people on this server made with Share link…: anyone who has one can listen in a browser, without an
        account, until it runs out. Removing one stops it at once. Turn links off for an account under Users.
      </p>
      <SharedLinks all />
    </section>
  );
}
