"""The watch folder (Admin → Upload): albums put in a folder, on this server or on a computer linked through
Muzix Desktop (tunnel.py, when that computer allows it), are filed into the library by themselves, as
uploads are (organize/importer.py): a main genre, cover art, Genre/Artist/Artist - Year - Album.

Each album is first looked up on MusicBrainz, and a release counts when its songs are as many and as long as
the album's (match()); when none does, on Bandcamp, whose track list and cover then go into the files; when
neither has it, it's filed as its own tags say and listed as unmatched for the admin to look at.

The folder is looked at every minute; an album (a folder in it, or a single file) is taken once it hasn't
changed for two minutes, or at once with Transfer now (check(now=True): what doesn't change in a few
seconds). Its music goes into the library: from the server's folder itself, and from a computer's as a copy,
each file checked whole as it comes; once the library has every one of its songs, the computer's album is
deleted there (2026-11-12, the admin's choice: the library has it), else it goes to _Done. On the server,
what's left (covers, .cue, .nfo, .log) goes to _Done/<album>.

An album the library has already (organize/keep.py: the same artist and album, at least half the songs alike by
title and length) is judged by its files once they're here (2026-11-29): the very same is left out, a worse copy
goes to the library's Duplicates folder (with full auto, deleted), a better one takes the library's place (the
library's to Duplicates, or deleted; its songs' likes and plays stay); when the better one lacks songs the other
has, it goes to _Duplicates/<album> for the admin. With "Keep the best copy" off, or files that can't be read, an
album at least half of whose songs the library seems to have by their names goes to _Duplicates/<album>; with
fewer it's filed as any album. From _Duplicates the admin sees why (the songs and what they're like in the
library) and files it anyway: into the library's Duplicates/<artist>/<album> (2) beside its other copies, as
an album of its own, or in place of the library's copy, which goes to Duplicates instead; or throws it away
(into the computer's trash; on the server, deleted). One that couldn't be filed goes to _Failed/<album>.

A folder put in _Compilations is an own compilation (organize/compilation.py): songs from different albums
the admin put together, filed as one album by Various Artists named after the folder, whether the library has
its songs or not (2026-11-14). It's taken as any album is, once it stays as it is.
Folders whose names start with "_" or "." are the watch folder's own, and left alone.
"""

import logging
import os
import re
import secrets
import shutil
import threading
import time
from collections import Counter
from contextlib import ExitStack
from datetime import datetime
from pathlib import Path, PurePosixPath

import httpx
from sqlalchemy import select

from . import db, enrich, env, formats, jobs, providers, scanner, settings, tunnel
from .meta import tags, tagwrite
from .models import Job, Peer, Root
from .audiobook.group import DISC as BOOK_DISC, book_of
from .organize import compilation, duplicates, importer, keep

log = logging.getLogger(__name__)

POLL = 60               # seconds between looks at the folder
DISC = re.compile(r"^(cd|dis[ck])[\s._-]*\d{1,2}$", re.I)    # an album's disc, in a folder of its own
SETTLE = 120            # seconds an album must stay as it is before it's taken
HELD = ("_Done", "_Duplicates", "_Failed")
OWN = "_Compilations"   # own compilations: each folder in it filed as one (organize/compilation.py)
DUPES = "Duplicates"    # the library's own folder for its other copies (organize/beetsplug/musicorg.py), not scanned
MUSIC = ("native", "decode")


# ---------------------------------------------------------------- where the folder is

class Place:
    """The watch folder: list what's in it, bring an album here, move one aside, delete one."""

    key = ""
    only = ""       # "bandcamp": its albums matched with Bandcamp alone

    def entries(self, held: str = "") -> dict[str, list[tuple[str, int, float]]]:
        """Each album (in the folder, or in `held`): (path in it, size, modified) of its files."""
        raise NotImplementedError

    def fetch(self, name: str, held: str, into: Path) -> Path:
        """The album's folder here, to file it from."""
        raise NotImplementedError

    def move(self, name: str, held: str, to: str):
        """The album (in the folder, or in `held`) into one of HELD."""
        raise NotImplementedError

    def held(self) -> dict[str, list[str]]:
        """The albums in _Duplicates and _Failed."""
        raise NotImplementedError

    def aside(self, name: str, parts: list[str], to: str):
        """Some of the albums of a folder of albums (`parts`: their folders in it) into `to`, under the folder's
        name (_Duplicates/<name>/<part>): the rest of it is filed."""
        raise NotImplementedError

    def remove(self, name: str, held: str):
        """The album deleted: filed whole, the library has every song of it."""
        raise NotImplementedError

    def trash(self, name: str, held: str) -> str:
        """An album set aside, thrown away by the admin: "trash" (the computer's) or "deleted" (on this server,
        which has no trash)."""
        raise NotImplementedError


def _unique(folder: Path, name: str) -> Path:
    """`name` in `folder`, or "name (2)" and on when it's taken: a move never overwrites."""
    stem, ext = os.path.splitext(name)
    if not 1 < len(ext) <= 6 or " " in ext:
        stem, ext = name, ""
    dest, n = folder / name, 2
    while dest.exists():
        dest, n = folder / f"{stem} ({n}){ext}", n + 1
    return dest


class ServerPlace(Place):
    def __init__(self, path: str):
        self.root = Path(path)
        self.key = f"server:{path}"

    def entries(self, held=""):
        base = self.root / held if held else self.root
        out = {}
        if held == OWN and not base.exists():
            try:
                base.mkdir()                # there to be found, for the admin to put compilations in
            except OSError:
                pass
        if not base.is_dir():
            return out
        for e in os.scandir(base):
            if e.name.startswith(("_", ".")):
                continue
            if e.is_file():
                st = e.stat()
                out[e.name] = [(e.name, st.st_size, st.st_mtime)]
            elif e.is_dir():
                files = []
                for r, dirs, fs in os.walk(e.path):
                    dirs[:] = [d for d in dirs if not d.startswith(".")]
                    for f in fs:
                        p = os.path.join(r, f)
                        try:
                            st = os.stat(p)
                        except OSError:
                            continue
                        files.append((os.path.relpath(p, base), st.st_size, st.st_mtime))
                out[e.name] = files
        return out

    def _at(self, name: str, held: str) -> Path:
        path = (self.root / held / name) if held else (self.root / name)
        if self.root.resolve() not in path.resolve().parents:
            raise ValueError("not in the watch folder")
        return path

    def fetch(self, name, held, into):
        return self._at(name, held)         # filed from where it is: the same share as the library

    def move(self, name, held, to):
        src = self._at(name, held)
        if not src.exists():
            return
        (self.root / to).mkdir(exist_ok=True)
        shutil.move(str(src), str(_unique(self.root / to, name)))

    def held(self):
        return {h: sorted(e.name for e in os.scandir(self.root / h) if not e.name.startswith("."))
                if (self.root / h).is_dir() else [] for h in HELD[1:]}

    def aside(self, name, parts, to):
        if to not in HELD:
            raise ValueError("not one of the watch folder's own folders")
        entry = self._at(name, "")
        for part in parts:
            src = entry / part
            if entry.resolve() not in src.resolve().parents:
                raise ValueError("not in the album folder")
            if src.exists():
                dest = self.root / to / name / Path(part).parent
                dest.mkdir(parents=True, exist_ok=True)
                shutil.move(str(src), str(_unique(dest, src.name)))

    def remove(self, name, held):
        if "/" in name or name in ("", ".", ".."):
            raise ValueError("not an album in the watch folder")
        path = self._at(name, held)
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        elif path.exists() or path.is_symlink():
            path.unlink()

    def trash(self, name, held):
        self.remove(name, held)
        return "deleted"

    def gather(self, name: str, parts: list[str]) -> str:
        """Loose files or discs' folders (a book's, loose_books) into a folder of their own in the watch folder: its
        name."""
        dest = _unique(self.root, name)
        dest.mkdir()
        for p in parts:
            src = self._at(p, "")
            if src.exists():                # a file, or a disc's folder
                shutil.move(str(src), str(dest / p))
        return dest.name


class ComputerPlace(Place):
    """A folder on a computer, through its connection (tunnel.py); Muzix Desktop allows it only for the folder
    the admin picked, on a server it lets pick one (desktop/muzix_desktop/sharing.py)."""

    def __init__(self, peer_id: int, path: str):
        self.peer_id, self.path = peer_id, path
        self.key = f"computer:{peer_id}:{path}"

    def _ask(self, op: str, timeout: float = 60, **args):
        return tunnel.get(self.peer_id).ask(op, timeout=timeout, path=self.path, **args)

    def entries(self, held: str = ""):
        got = self._ask("watch_list", held=held)
        return {e["name"]: [(f[0], int(f[1]), float(f[2])) for f in e["files"]] for e in got}

    def _file(self, rel: str, held: str):
        return tunnel.get(self.peer_id).chunks("watch_file", timeout=120, path=self.path, held=held, rel=rel)

    def fetch(self, name, held, into):
        """The album copied here, each file checked whole (as long as the computer said it is): one that comes
        short fails the album, which then stays on the computer."""
        files = self.entries(held).get(name)
        if files is None:
            raise RuntimeError("it isn't in the watch folder any more")
        into.mkdir(parents=True, exist_ok=True)
        for rel, size, _ in files:
            dest = (into / rel).resolve()
            if into.resolve() not in dest.parents:
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            with open(dest, "wb") as out:
                for chunk in self._file(rel, held):
                    out.write(chunk)
            if dest.stat().st_size != size:
                raise RuntimeError(f"{rel} came short from the computer ({dest.stat().st_size} of {size} bytes)")
        return into / name

    def move(self, name, held, to):
        self._ask("watch_move", name=name, held=held, to=to)

    def aside(self, name, parts, to):
        self._ask("watch_aside", name=name, parts=parts, to=to)        # Muzix Desktop 0.4.23 on

    def held(self):
        """Each folder asked for itself: one the computer hasn't got (no album has failed there yet, say) holds
        none, and doesn't hide the others."""
        out = {}
        for h in HELD[1:]:
            try:
                out[h] = [e["name"] for e in self._ask("watch_list", held=h)]
            except tunnel.Refused as e:
                if "No such file" not in str(e):        # not there yet: nothing set aside, nothing to say
                    log.info("The watch folder's %s on the computer: %s", h, e)
                out[h] = []
        return out

    def remove(self, name, held):
        self._ask("watch_delete", name=name, held=held)

    def trash(self, name, held):
        self._ask("watch_trash", name=name, held=held)
        return "trash"


ONLY = ("", "bandcamp", "audiobooks")      # a folder's albums matched with MusicBrainz then Bandcamp, or with Bandcamp
                                            # alone; or audiobooks (audiobook/pipeline.py)


def folders() -> list[dict]:
    """The watch folders as the admin set them, the usual one and the one for Bandcamp alone: [{"folder",
    "computer" (a computer's id; "" for this server), "only" (ONLY)}]. One set before there could be two
    (watch_folder, watch_computer) is the usual one."""
    got = [f for f in settings.get("watch_folders") or [] if isinstance(f, dict) and f.get("folder")]
    if not got and settings.get("watch_folder"):
        got = [{"folder": settings.get("watch_folder"), "computer": settings.get("watch_computer") or ""}]
    out: dict[str, dict] = {}
    for f in got:           # one of each kind (a list of any, as on 2026-11-13 for a day: the first of each)
        only = f.get("only") or ""
        if only in ONLY and only not in out:
            out[only] = {"folder": f["folder"], "computer": f.get("computer") or "", "only": only}
    return [out[k] for k in ONLY if k in out]


def set_folders(fs: list[dict]):
    """The watch folders, the usual one first, and it in watch_folder and watch_computer too (what older apps'
    admin pages read; the one for Bandcamp alone they don't know)."""
    fs = sorted(fs, key=lambda f: ONLY.index(f["only"]))
    usual = next((f for f in fs if not f["only"]), {"folder": "", "computer": ""})
    settings.set_many({"watch_folders": fs, "watch_folder": usual["folder"], "watch_computer": usual["computer"]})


def _peer_id(computer: str) -> int | None:
    with db.session() as s:
        return s.scalar(select(Peer.id).where(Peer.server_id == computer, Peer.kind == "computer"))


def key_of(f: dict) -> str:
    """A folder's key, as its Place has it (whether it can be reached or not)."""
    return f"computer:{_peer_id(f['computer'])}:{f['folder']}" if f["computer"] else f"server:{f['folder']}"


def place(key: str = "") -> Place | None:
    """The watch folder with that key (the usual one, without one), or None: none set, or its computer isn't
    connected."""
    fs = folders()
    f = next((f for f in fs if (key_of(f) == key if key else not f["only"])), None)
    if f is None:
        return None
    if f["computer"]:
        peer = _peer_id(f["computer"])
        if peer is None or not tunnel.connected(peer):
            return None
        where: Place = ComputerPlace(peer, f["folder"])
    elif os.path.isdir(f["folder"]):
        where = ServerPlace(f["folder"])
    else:
        return None
    where.only = f["only"]
    return where


# ---------------------------------------------------------------- matching

def _album(files: list[Path]) -> list[dict]:
    """The album's songs in order, with what their tags say and how long they are."""
    out = []
    for p in files:
        try:
            t = tags.read(str(p))
        except Exception:       # a file mutagen can't read: by its name, of unknown length
            t = None
        out.append({"path": p, "disc": (t and t.disc_no) or 1, "no": (t and t.track_no) or 0,
                    "title": (t and t.title) or p.stem, "artist": (t and t.artist) or "", "albumartist": (t and t.albumartist) or "",
                    "album": (t and t.album) or "", "year": (t and t.year) or 0, "length": (t and t.duration) or 0})
    return sorted(out, key=lambda s: (s["disc"], s["no"], str(s["path"])))


def _named(songs: list[dict], folder: str) -> tuple[str, str]:
    """(artist, album) as the tags have them most, or as the folder is named ("Artist - Year - Album")."""
    artist = Counter(s["albumartist"] or s["artist"] for s in songs if s["albumartist"] or s["artist"]).most_common(1)
    album = Counter(s["album"] for s in songs if s["album"]).most_common(1)
    if artist and album:
        return artist[0][0], album[0][0]
    parts = [p.strip() for p in re.split(r"\s+-\s+", folder) if p.strip()]
    parts = [p for p in parts if not re.fullmatch(r"\(?\d{4}\)?", p)]
    if len(parts) >= 2:
        return (artist[0][0] if artist else parts[0]), (album[0][0] if album else parts[-1])
    return (artist[0][0] if artist else ""), (album[0][0] if album else folder)


def fits(songs: list[dict], tracks: list[dict]) -> bool:
    """Whether a release is this album: as many songs, nearly all of them as long (within three seconds, or a
    percent of a long one), none far off."""
    if not songs or len(songs) != len(tracks):
        return False
    known = [(s["length"], t.get("length") or 0) for s, t in zip(songs, tracks) if s["length"] and t.get("length")]
    if len(known) < 0.8 * len(songs):
        return False
    close = sum(abs(a - b) <= max(3.0, a * 0.01) for a, b in known)
    return close >= 0.9 * len(known) and all(abs(a - b) <= 15 for a, b in known)


SOURCES = ("musicbrainz", "bandcamp")     # where an album is looked up, in turn (a Bandcamp-only folder: Bandcamp)


def _found(source: str, songs: list[dict], artist: str, album: str, ctx=None) -> tuple[str, dict] | None:
    """The release on `source` that has this album's songs (as many, as long): (its id, its details), or None."""
    search = providers._musicbrainz if source == "musicbrainz" else providers._bandcamp
    try:
        found = search("album", artist, album, "")
    except (providers.SourceError, httpx.HTTPError, ValueError, KeyError) as e:
        ctx and ctx.log(f"{source}: {e}")
        return None
    # those as long as the album first (MusicBrainz says how many songs a release has)
    found.sort(key=lambda r: r.get("tracks") not in (None, 0, len(songs)))
    for r in found[:4]:
        try:
            d = providers.details(source, "album", r["id"], artist=artist)
        except (providers.SourceError, httpx.HTTPError, ValueError, KeyError):
            continue
        if fits(songs, d["tracks"]):
            return d.get("mbid") or r["id"], d
    return None


def match(songs: list[dict], folder: str, ctx=None, sources: tuple[str, ...] = SOURCES) -> tuple[str, str, dict | None]:
    """("musicbrainz", release id, its details), ("bandcamp", id, its details) or ("none", "", None)."""
    artist, album = _named(songs, folder)
    if not album:
        return "none", "", None
    for source in sources:
        got = _found(source, songs, artist, album, ctx)
        if got:
            ctx and ctx.log(f"{source}: {got[1]['artist']} - {got[1]['title']} has the same songs")
            return source, got[0], got[1]
        ctx and ctx.log(f"{source}: nothing with these songs ({artist} - {album})")
    return "none", "", None


def bandcamp_tags(songs: list[dict], folder: str, ctx=None) -> list[str]:
    """Bandcamp's tags for an album MusicBrainz matched (its genre first), for its main genre to go by too:
    MusicBrainz often has none for what's mostly on Bandcamp."""
    artist, album = _named(songs, folder)
    got = _found("bandcamp", songs, artist, album, ctx) if album else None
    tags = (got[1].get("tags") or []) if got else []
    if tags:
        ctx and ctx.log(f"bandcamp's tags: {', '.join(tags)}")
    return tags


def _apply(songs: list[dict], d: dict, folder: Path):
    """A release's names into the album's files (Bandcamp's: MusicBrainz's beets writes itself), and its cover
    beside them for beets to take. (Its tags go to musicorg, for the main genre: import_watched.)"""
    for s, t in zip(songs, d["tracks"]):
        if tagwrite.writable(str(s["path"])):
            tagwrite.write(str(s["path"]), {"title": t["title"], "artist": t.get("artist") or d["artist"],
                                            "albumartist": d["artist"], "album": d["title"], "track_no": t["no"],
                                            "disc_no": t.get("disc") or 1, "year": d.get("year") or s["year"] or ""})
    if d.get("cover") and not any(p.name.lower().startswith(("cover.", "folder.", "front.")) for p in folder.iterdir()):
        try:
            with httpx.Client(timeout=20, follow_redirects=True) as c:
                r = c.get(d["cover"])
                r.raise_for_status()
            (folder / "cover.jpg").write_bytes(r.content)
        except httpx.HTTPError:
            pass        # beets finds a cover itself then


# ---------------------------------------------------------------- filing an album

def _batch() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(2)


HOW = ("duplicates", "album", "replace")     # an album from _Duplicates filed: into Duplicates, as any, in place of


def _album_folder(path: str) -> str:
    """The album folder a song is in (the one above a disc's folder)."""
    folder = os.path.dirname(path)
    return os.path.dirname(folder) if DISC.match(os.path.basename(folder)) else folder


def replaced(found: list[dict]) -> list[str]:
    """The library's albums a copy put in the watch folder would replace: each folder of the library songs it
    was found like, when at least half of that folder's songs were."""
    count = Counter(_album_folder(f["match"]["path"]) for f in found if (f.get("match") or {}).get("path"))
    out = []
    for folder, n in count.items():
        songs = sum(1 for _r, _d, fs in os.walk(folder) for f in fs if formats.family(f) in MUSIC)
        if songs and 2 * n >= songs:
            out.append(folder)
    return sorted(out)


def _aside(folder: str) -> str:
    """A library album into the library's Duplicates/<artist>/<album> (2) and on (keep.put_aside)."""
    return keep.put_aside(folder)


@jobs.job("import_watched")
def import_watched(ctx: jobs.JobContext, name: str, key: str, held: str = "", how: str = ""):
    """One album from the watch folder (`held`: from _Duplicates or _Failed, filed anyway; from _Duplicates
    `how`: into the library's Duplicates folder (the default), as an album of its own, or in place of the
    library's copy; from _Compilations, an own compilation)."""
    where = place(key)
    if where is None or where.key != key:
        raise RuntimeError("the watch folder changed or can't be reached")
    if how and (held != "_Duplicates" or how not in HOW):
        raise ValueError(f"not a way to file it: {how}")
    out: dict = {"name": name}
    duplicate = held == "_Duplicates" and how in ("", "duplicates")     # beside the library's copy, in Duplicates
    best = not held and bool(settings.get("upload_keep_best"))         # the better copy kept (organize/keep.py)
    delete = bool(settings.get("upload_delete_worse"))
    batch = _batch()
    work = env.UPLOAD_DIR / batch
    moved: list[tuple[str, str]] = []       # the library's copies put aside for this one, put back if it fails
    with ExitStack() as stack:              # the library's songs held while a better copy of their album is filed
        try:
            found: list[dict] = []
            if not held:
                files = where.entries().get(name)
                if files is None:
                    return {**out, "gone": True}
                music = [(rel, size) for rel, size, _ in files if formats.family(rel) in MUSIC]
                if music:
                    with db.session() as s:
                        found = duplicates.check(music, s)["found"]
                if found and not best:      # by their names alone
                    music, found = _set_aside(ctx, where, name, music, found, out)
                    if found and 2 * len(found) >= len(music):
                        where.move(name, "", "_Duplicates")
                        ctx.log(f"{len(found)} of its {len(music)} songs seem to be in the library already: set aside in _Duplicates")
                        return {**out, "duplicate": True, "songs": len(music), "found": found[:40]}
                    if found:
                        ctx.log(f"{len(found)} of its {len(music)} songs seem to be in the library already, fewer than half: "
                                "filed as any album")
            folder = where.fetch(name, held, work)
            single = folder.is_file()
            if single:      # a song by itself: in a folder of its own, as beets files albums
                (work / folder.stem).mkdir(parents=True, exist_ok=True)
                folder = Path(shutil.move(str(folder), str(work / folder.stem / folder.name))).parent
            paths = [Path(r) / f for r, _, fs in os.walk(folder) for f in fs]
            music_paths = [p for p in paths if formats.family(p.name) in MUSIC]
            chips = [p for p in paths if formats.family(p.name) not in (None, *MUSIC)]
            if not music_paths and not chips:
                raise RuntimeError("there's no music in it")
            if chips:
                out["vgm_folder"] = _file_chips(ctx, chips, folder, name)

            only = where.only == "bandcamp"         # a Bandcamp-only folder: no MusicBrainz, beets' either; its genre
                                                    # Bandcamp's tags' alone
            bandcamp, tags = set(), {}              # Bandcamp's albums; each album's Bandcamp tags, by its folder
            done: list[dict] = []                   # what each filing filed
            went: dict[str, str] = {}               # each file filed: as it came -> where it is now

            def look_up(songs: list[dict], at: Path) -> tuple[str, str, dict | None]:
                source, ref, d = match(songs, at.name, ctx, sources=("bandcamp",) if only else SOURCES)
                if source == "bandcamp":
                    _apply(songs, d, at)
                    bandcamp.add((d["artist"].lower(), d["title"].lower()))
                found = d.get("tags") if source == "bandcamp" else \
                    bandcamp_tags(songs, at.name, ctx) if source == "musicbrainz" else []
                if found:
                    tags[str(at)] = found
                return source, ref, d

            def file_one(at: Path, songs: list[Path], source: Path | None = None, duplicate: bool = False,
                         genres: dict | None = None) -> dict:
                """One album (`at`, its folder) looked up and filed by itself (from `source`, the folder it's in)."""
                how_, ref, _d = look_up(_album(songs), at)
                got = importer.file_music(ctx, source or at, f"{batch}-{len(done)}",
                                          autotag=False if how_ == "bandcamp" or only else None,
                                          search_id=ref if how_ == "musicbrainz" else "", duplicate=duplicate,
                                          bandcamp_tags=tags, bandcamp_only=only, moved=went,
                                          **({"genres": genres} if genres else {}))
                done.append(got)
                return got

            judged = None       # in place of the library's copy (how="replace"): the library's album it replaces
            if how == "replace":
                files = where.entries(held).get(name) or []
                music = [(rel, size) for rel, size, _ in files if formats.family(rel) in MUSIC]
                with db.session() as s:
                    old = replaced(duplicates.check(music, s)["found"])
                    v = keep.judge([str(p) for p in music_paths], s, context=name)
                if v.get("own") and v["folder"] not in old:        # the library's copy as its songs' tags and lengths say
                    old.append(v["folder"])
                if v.get("album_id") and v["folder"] in old:       # its songs' likes and plays go to the new copy
                    judged = v
                    stack.enter_context(scanner.holding(v["tracks"]))
                for f in old:       # first, so the new one takes their place
                    moved.append((f, _aside(f)))
                    ctx.log(f"the library's {f} put aside in {moved[-1][1]}")

            total, dropped = len(music_paths), 0       # the songs to file (or leave out), and those left out
            if best and music_paths:
                r = _keep_best(ctx, where, name, folder, single, music_paths, found, out)
                if r is not None:
                    return r            # set aside whole
                music_paths = [p for p in music_paths if p.exists()]
                total = len(music_paths)
                for at, songs, v in out.pop("_judged"):
                    label = f"{v['artist']} - {v['album']}"
                    if v["verdict"] == "identical" or (v["verdict"] == "worse" and delete):
                        keep.drop([str(p) for p in songs], folder.parent)
                        dropped += len(songs)
                        ctx.log(f"{label}: {'the very same as' if v['verdict'] == 'identical' else 'worse than'} the "
                                f"library's ({v['ours']} against {v['theirs']}): deleted")
                        out.setdefault("kept", []).append(keep.note(v, "deleted"))
                    elif v["verdict"] == "worse":
                        got = file_one(at, songs, duplicate=True)
                        ctx.log(f"{label}: the library's is as good or better ({v['ours']} against {v['theirs']}): "
                                "filed into the library's Duplicates folder")
                        out.setdefault("kept", []).append(
                            keep.note(v, "duplicates", ", ".join(a["folder"] for a in got.get("albums") or [])))
                    else:       # better: in the library's place
                        stack.enter_context(scanner.holding(v["tracks"]))
                        aside = keep.put_aside(v["folder"])
                        moved.append((v["folder"], aside))
                        file_one(at, songs, genres=keep.genres(v))
                        n = keep.carry(v, went, aside)
                        moved.pop()     # filed: its place is taken
                        if delete:
                            keep.throw_away(aside)
                        ctx.log(f"{label}: better than the library's ({v['ours']} against {v['theirs']}): filed in its "
                                f"place, {n} of its songs read from the new files; the library's copy "
                                + ("deleted" if delete else f"put aside in {aside}"))
                        out.setdefault("kept", []).append(keep.note(v, "replaced", "" if delete else aside))
                music_paths = [p for p in music_paths if p.exists()]

            if music_paths and held == OWN:
                made = compilation.make(folder)
                ctx.log(f"an own compilation: its {made['songs']} songs as {compilation.VA} - {made['album']}")
                got = importer.file_music(ctx, folder, batch, autotag=False, own=True)
                for a in got.get("albums") or []:
                    a["match"] = "own"
                done.append(got)
                out["match"] = "own"
            elif music_paths:
                albums = _albums_in(folder, music_paths)
                if len(albums) == 1:
                    file_one(albums[0][0], albums[0][1], source=folder, duplicate=duplicate,
                             genres=keep.genres(judged) if judged else None)
                else:
                    # several albums (an artist's, say): each looked up by itself; beets then matches each one with
                    # MusicBrainz in one go, and keeps Bandcamp's names for those only Bandcamp has
                    ctx.log(f"{len(albums)} albums in it")
                    for where_, songs in albums:
                        look_up(_album(songs), where_)
                    done.append(importer.file_music(ctx, folder, batch, autotag=False if only else None,
                                                    duplicate=duplicate, bandcamp_tags=tags, bandcamp_only=only,
                                                    moved=went))
            if done:
                out.update(importer.together(done))
            if out.get("match") != "own":
                enrich.keep_bandcamp_tags(out.get("albums") or [])
                # each album as it was filed: matched with MusicBrainz (beets says which release), Bandcamp, or neither
                for a in out.get("albums") or []:
                    a["match"] = "musicbrainz" if a.get("mbid") else \
                        "bandcamp" if (a["artist"].lower(), a["album"].lower()) in bandcamp else "none"
                got = {a["match"] for a in out.get("albums") or []}
                if got or "albums" in out:
                    out["match"] = got.pop() if len(got) == 1 else "mixed" if got else "none"
            if judged:
                n = keep.carry(judged, went, dict(moved).get(judged["folder"], ""))
                ctx.log(f"{n} of the library's songs read from the new files: their likes, playlists and plays stay")
            if moved:
                out["replaced"] = [{"from": a, "to": b} for a, b in moved]
            # from a computer: once the library has every one of its songs (or left out what it has the very same of),
            # the album is deleted there (else it's kept in _Done); on the server, what's left of it, the folders the
            # music was in emptied
            songs = sum(int(a.get("songs") or 0) for a in out.get("albums") or [])
            if isinstance(where, ComputerPlace):
                if songs + dropped == total:
                    try:
                        where.remove(name, held)
                        out["removed"] = True
                        ctx.log(f"all {songs} of its songs are in the library: deleted from the computer's watch folder")
                    except Exception as e:      # a Muzix Desktop before 0.4.22, say
                        ctx.log(f"couldn't delete it on the computer ({e}): kept in _Done")
                        where.move(name, held, "_Done")
                else:
                    ctx.log(f"{songs} of its {total} songs were filed: kept in _Done on the computer")
                    where.move(name, held, "_Done")
            else:
                _prune(folder)
                if folder.exists():
                    where.move(name, held, "_Done")
            jobs.submit("scan", "Scan the watch folder's albums")
            return out
        except Exception:
            for was, now in reversed(moved):        # the library's copies back where they were
                try:
                    keep.put_back(was, now)
                except Exception:
                    log.exception("watch folder: couldn't put %s back", was)
            try:
                where.move(name, held, "_Failed")
            except Exception:
                log.exception("watch folder: couldn't set %s aside", name)
            raise
        finally:
            if work.exists():
                shutil.rmtree(work, ignore_errors=True)       # a computer's album as it came: filed, or in its _Failed


def _keep_best(ctx, where: Place, name: str, folder: Path, single: bool, music: list[Path], found: list[dict],
               out: dict) -> dict | None:
    """Each album of what came judged by its files (keep.py), those whose files can't be read by their names (at
    least half their songs `found`). Those to decide on (the better copy lacks songs the other has, or found by
    their names) set aside in _Duplicates: all of them (the result to return), or of a folder of albums those
    alone. The rest the library has, to be dealt with by the caller, in out["_judged"]: (folder, songs, verdict)."""
    albums = _albums_in(folder, music)
    local = {str(folder.parent / f["path"]) for f in found}
    judged = []
    with db.session() as s:
        for at, songs in albums:
            v = keep.judge([str(p) for p in songs], s, context=" ".join(at.relative_to(folder.parent).parts))
            if v["verdict"] == "unknown":
                hits = len(found) if single or len(albums) == 1 else sum(str(p) in local for p in songs)
                v = {"verdict": "held" if hits and 2 * hits >= len(songs) else "new", "hits": hits}
                if hits and v["verdict"] == "new":
                    ctx.log(f"{hits} of its {len(songs)} songs seem to be in the library already, fewer than half: "
                            "filed as any album")
            judged.append((at, songs, v))
    for at, _songs, v in judged:
        if v["verdict"] == "mixed":
            ctx.log(f"{v['artist']} - {v['album']}: the library has it ({importer.why(v)}): set aside in _Duplicates "
                    "for you to decide")
    aside = [(at, songs, v) for at, songs, v in judged if v["verdict"] in ("held", "mixed")]
    notes = [keep.note(v, "aside") for _at, _songs, v in aside if v["verdict"] == "mixed"]
    parted = False
    if aside and len(aside) < len(judged) and all(at != folder for at, _, _ in aside):
        parts = [str(at.relative_to(folder)) for at, _, _ in aside]
        try:
            where.aside(name, parts, "_Duplicates")
            parted = True
        except tunnel.Refused as e:         # a Muzix Desktop before 0.4.23
            ctx.log(f"couldn't set some of its albums aside on the computer ({e}): the folder judged as one")
        if parted:
            mine = {str(p) for _at, songs, _v in aside for p in songs}
            out["aside"] = {"albums": parts, "songs": len(mine),
                            "found": [f for f in found if str(folder.parent / f["path"]) in mine][:40]}
            if notes:
                out["aside"]["kept"] = notes
            ctx.log(f"{len(parts)} of its {len(judged)} albums seem to be in the library already: set aside in "
                    f"_Duplicates/{name}")
            for at, _songs, _v in aside:
                if at.exists():             # a computer's copy here (on the server, moved there already)
                    shutil.rmtree(at, ignore_errors=True)
    if aside and not parted:    # all of them, or a folder whose own songs can't be parted from the rest: as one
        n = sum(v.get("hits", len(songs)) for _at, songs, v in aside)
        if len(aside) == len(judged) or 2 * n >= len(music):
            where.move(name, "", "_Duplicates")
            ctx.log(f"{n} of its {len(music)} songs seem to be in the library already: set aside in _Duplicates")
            return {**out, "duplicate": True, "songs": len(music), "found": found[:40], **({"kept": notes} if notes else {})}
    out["_judged"] = [(at, songs, v) for at, songs, v in judged if v["verdict"] in ("identical", "worse", "better")
                      and not (at == folder and len(judged) > 1) and all(p.exists() for p in songs)]
    return None


def _file_chips(ctx, chips: list[Path], folder: Path, name: str) -> str:
    """Chiptunes and tracker modules, as uploads have them: into the VGM upload folder's Uploads, as they are."""
    dest_root = importer.upload_root("vgm") or importer.upload_root("music")
    if not dest_root:
        raise RuntimeError("add a VGM or music folder on the admin page first")
    for p in chips:
        dest = Path(dest_root) / "Uploads" / name / p.relative_to(folder)
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not dest.exists():
            shutil.copy2(p, dest)
            os.chmod(dest, 0o644)
        os.remove(p)
    ctx.log(f"copied {len(chips)} chiptune and tracker files to {dest_root}/Uploads")
    return str(Path(dest_root) / "Uploads")


def _set_aside(ctx, where: Place, name: str, music: list[tuple[str, int]], found: list[dict], out: dict):
    """A folder of albums (an artist's, say): each judged by itself, those the library has (at least half their
    songs found) set aside in _Duplicates/<name>/ so the rest are filed. The music and the songs found left.
    One album, or all of them or none the library's: the folder judged as one, as one album is."""
    top = PurePosixPath(name)
    albums = _albums_in(top, [PurePosixPath(rel) for rel, _ in music])
    if len(albums) < 2:
        return music, found
    of = {str(p): a for a, songs in albums for p in songs}          # each song's album
    hits = Counter(of.get(str(PurePosixPath(f["path"]))) for f in found)
    dup = {a for a, songs in albums if hits[a] and 2 * hits[a] >= len(songs)}
    if not dup or len(dup) == len(albums) or top in dup:        # songs right in the folder: can't be parted
        return music, found
    parts = [str(a.relative_to(top)) for a, _ in albums if a in dup]
    try:
        where.aside(name, parts, "_Duplicates")
    except tunnel.Refused as e:         # a Muzix Desktop before 0.4.23
        ctx.log(f"couldn't set some of its albums aside on the computer ({e}): the folder judged as one")
        return music, found
    out["aside"] = {"albums": parts, "songs": sum(len(songs) for a, songs in albums if a in dup),
                    "found": [f for f in found if of.get(str(PurePosixPath(f["path"]))) in dup][:40]}
    ctx.log(f"{len(parts)} of its {len(albums)} albums seem to be in the library already: set aside in _Duplicates/{name}")
    return ([m for m in music if of[str(PurePosixPath(m[0]))] not in dup],
            [f for f in found if of.get(str(PurePosixPath(f["path"]))) not in dup])


def _albums_in(folder: Path, music: list[Path]) -> list[tuple[Path, list[Path]]]:
    """The albums in what was put in the watch folder, each with its songs: a folder with music in it is one,
    a disc's folder (CD1, Disc 2) is part of the one above it."""
    out: dict[Path, list[Path]] = {}
    for p in music:
        album = p.parent
        if album != folder and DISC.match(album.name):
            album = album.parent
        out.setdefault(album, []).append(p)
    return sorted(out.items(), key=lambda a: str(a[0]))


def _prune(folder: Path):
    """The folders under `folder` (and it) that nothing is left in."""
    if not folder.is_dir():
        return
    for r, _dirs, _files in os.walk(folder, topdown=False):
        try:
            if not os.listdir(r):
                os.rmdir(r)
        except OSError:
            pass


# ---------------------------------------------------------------- looking every minute

_seen: dict[str, dict[str, tuple[tuple, float]]] = {}      # folder's key → album → (how it looked, since when)
_states: dict[str, dict] = {}                                # folder's key → {checked, error, waiting}
_checking = threading.Lock()                    # the minute's look and Transfer now's, one at a time
NOW_LOOK = 3.0      # seconds between Transfer now's two looks: an album that changes between them is still coming in


def _busy(key: str) -> set[str]:
    """What's being filed from the folder: names, and _Compilations/<name> for its compilations; a book's loose files
    (loose_books) by their own names too."""
    out = set()
    with db.session() as s:
        for j in s.scalars(select(Job).where(Job.type.in_(("import_watched", "import_books_watched")),
                                             Job.status.in_(("queued", "running")))):
            p = j.params or {}
            if p.get("key") == key:
                out.add(_seen_as(p.get("held", ""), p.get("name", "")))
                out.update(p.get("parts") or [])
    return out


def loose_books(found: dict) -> tuple[dict, dict]:
    """The audiobook watch folder's entries with each book lying loose in it as one entry, named for the book:
    (entries, {book: [its parts]}). A book lies loose as two or more sound files whose names differ only in their
    number, or as its discs' folders ("CD1" … "CD9", "Elantris [01]" …, named "CD1-CD9" and "Elantris"). A file's
    album tag isn't asked (the folder may be on a computer); a book's files that are different books after all are
    told apart when it's filed (audiobook/group.py)."""
    parts: dict[str, list[str]] = {}
    discs: dict[str, list[str]] = {}
    for name, files in found.items():
        if len(files) == 1 and files[0][0] == name and formats.is_audio(name):
            b = book_of(name)
            if b:
                parts.setdefault(b, []).append(name)
        elif files and BOOK_DISC.search(name) and not name.strip().isdigit():
            discs.setdefault(BOOK_DISC.sub("", name).strip(" -_.[]()").casefold(), []).append(name)
    def natural(n):                 # CD2 before CD10
        return [int(x) if x.isdigit() else x.casefold() for x in re.split(r"(\d+)", n)]
    for ns in discs.values():
        if len(ns) > 1:
            ns = sorted(ns, key=natural)
            base = BOOK_DISC.sub("", ns[0]).strip(" -_.[]()")
            parts.setdefault(base or f"{ns[0]}-{ns[-1]}", []).extend(ns)
    groups = {b: sorted(ns, key=natural) for b, ns in parts.items() if len(ns) > 1 and b not in found}
    out = {n: fs for n, fs in found.items() if not any(n in ns for ns in groups.values())}
    for b, ns in groups.items():
        out[b] = [f for n in ns for f in found[n]]
    return out, groups


def _seen_as(held: str, name: str) -> str:
    return f"{OWN}/{name}" if held == OWN else name


def _own(where: Place) -> dict:
    """The compilations in _Compilations; none from a computer whose Muzix Desktop doesn't know it (before 0.4.33)."""
    try:
        return where.entries(OWN)
    except Exception as e:
        if not isinstance(where, ComputerPlace):
            raise
        log.debug("the watch folder's %s on the computer: %s", OWN, e)
        return {}


def _look(files) -> tuple:
    return len(files), sum(f[1] for f in files), max(f[2] for f in files)


def check(now: bool = False, key: str = "") -> dict:
    """One look in each watch folder (with `key`, in that one): albums that stayed as they were for SETTLE are
    taken. `now` (Transfer now, in one folder: the usual one without `key`): at once, each album that stays as it is
    between two looks NOW_LOOK apart (one still being copied in waits). Says which were taken and which wait."""
    with _checking:
        fs = folders()
        keys = [key_of(f) for f in fs]
        for k in list(_seen):           # folders no longer watched
            if k not in keys:
                _seen.pop(k, None)
                _states.pop(k, None)
        if now:
            usual = next((key_of(f) for f in fs if not f["only"]), "")
            keys = [k for k in keys if k == (key or usual)]
            if not keys:
                raise RuntimeError("no watch folder is set")
        elif key:
            keys = [k for k in keys if k == key]
        out = {"taken": [], "waiting": []}
        for k in keys:
            got = _check_one(k, now)
            out["taken"] += got["taken"]
            out["waiting"] += got["waiting"]
        return {"taken": sorted(out["taken"]), "waiting": sorted(out["waiting"])}


def _check_one(key: str, now: bool) -> dict:
    seen, st = _seen.setdefault(key, {}), _states.setdefault(key, {"checked": 0.0, "error": "", "waiting": []})
    where = place(key)
    if where is None:
        seen.clear()
        st.update(error="the folder can't be reached", waiting=[])
        if now:
            raise RuntimeError(st["error"])
        return {"taken": [], "waiting": []}
    try:
        books = where.only == "audiobooks"
        found = where.entries() | ({} if books else {f"{OWN}/{n}": fs for n, fs in _own(where).items()})
        if now:
            time.sleep(NOW_LOOK)
            again = where.entries() | ({} if books else {f"{OWN}/{n}": fs for n, fs in _own(where).items()})
        groups = {}
        if books:
            found, groups = loose_books(found)
            if now:
                again = loose_books(again)[0]
    except Exception as e:      # a computer gone meanwhile, a share away: next time
        st.update(error=str(e) or e.__class__.__name__, checked=time.time())
        if now:
            raise
        return {"taken": [], "waiting": []}
    t, busy, waiting, taken = time.time(), _busy(key), [], []
    for name in list(seen):
        if name not in found:
            del seen[name]
    for name, files in found.items():
        if name in busy or not files or any(n in busy for n in groups.get(name, ())):
            continue
        look = _look(files)
        before = seen.get(name)
        if before is None or before[0] != look:
            seen[name] = (look, t)
        if (bool(again.get(name)) and _look(again[name]) == look) if now else t - seen[name][1] >= SETTLE:
            if books and name in groups:
                jobs.submit("import_books_watched", f"Audiobook watch folder: {name}", name=name, key=key,
                            parts=groups[name])
            elif books:
                jobs.submit("import_books_watched", f"Audiobook watch folder: {name}", name=name, key=key)
            elif name.startswith(OWN + "/"):
                own = name[len(OWN) + 1:]
                jobs.submit("import_watched", f"Watch folder: {own} (own compilation)", name=own, key=key, held=OWN)
            else:
                jobs.submit("import_watched", f"Watch folder: {name}", name=name, key=key)
            seen.pop(name, None)
            taken.append(name)
        else:
            waiting.append(name)
    st.update(checked=t, error="", waiting=sorted(waiting))
    return {"taken": sorted(taken), "waiting": sorted(waiting)}


def state(key: str = "") -> dict:
    """How a watch folder stands (the usual one, without `key`): {checked, error, waiting}."""
    if not key:
        key = next((key_of(f) for f in folders() if not f["only"]), "")
    return dict(_states.get(key) or {"checked": 0.0, "error": "", "waiting": []})


def start():
    def loop():
        time.sleep(30)
        while True:
            try:
                check()
            except Exception:
                log.exception("watch folder")
            time.sleep(POLL)
    threading.Thread(target=loop, name="watch-folder", daemon=True).start()
