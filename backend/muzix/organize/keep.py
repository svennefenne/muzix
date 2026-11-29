"""An album that comes in (uploaded, or put in the watch folder) which the library has already: the better of the
two copies is kept (the owner's rules, 2026-11-29).

The same album: the same artist and album title, and at least half the songs of each copy alike, by title and by
length within 2 s (a live take or a radio edit isn't alike). Of two such copies the better one is lossless before
lossy; then of a higher bit depth and sample rate (lossless) or a bitrate higher by more than a tenth (lossy); then
the one with more songs. The two are compared on the songs they share.

What each copy is (`judge`):
- "identical": the very same audio (a FLAC's own checksum of it, an mp3's frames without their tags), song for
  song: the one that came is left out, whatever the settings say.
- "worse": the library's is as good or better and has every song of it: the one that came goes to the library's
  Duplicates/<artist>/<album> (n), or with `upload_delete_worse` (full auto) it's deleted.
- "better": it's better and has every song of the library's: it takes the library's place, the library's goes to
  Duplicates (or is deleted), and the library's songs are read from the new files (manage.take_over), so their ids
  stay, and with them likes, playlists and plays.
- "mixed": the better one lacks songs the other has: neither goes, the admin decides.
- "new": the library hasn't got it. "unknown": its files can't be read (to be judged by their names, as before).
"""

import hashlib
import os
import re
import shutil
import statistics
from collections import Counter
from pathlib import Path

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from .. import db, formats
from ..models import Album, Root, Track
from .duplicates import base, norm, same_title, title_keys

TOLERANCE = 2.0         # seconds two takes of a song may differ by: rips and masterings do, a live take more
MARGIN = 1.10           # a lossy copy is better only by a bitrate higher by more than this (VBR rips wander)
LOSSLESS = {"flac", "alac", "ape", "wv", "wavpack", "aiff", "aif", "wav", "dsf", "dff", "tta", "tak"}
DUPES = "Duplicates"    # the library's own folder for its other copies (organize/beetsplug/musicorg.py), not scanned
MUSIC = ("native", "decode")
DISC = re.compile(r"^(cd|dis[ck])[\s._-]*\d{1,2}$", re.I)       # an album's disc, in a folder of its own


def lossless(song: dict) -> bool:
    """A FLAC, an ALAC (an .m4a may be either it or AAC: its codec says), a WavPack..."""
    return (song.get("codec") or "").lower() in LOSSLESS or (song.get("format") or "").lower() in LOSSLESS


def grade(songs: list[dict]) -> tuple:
    """How good a copy is: (lossless, bit depth, sample rate, bitrate), as most of its songs are."""
    if not songs:
        return (0, 0, 0, 0)
    if 2 * sum(lossless(x) for x in songs) >= len(songs):
        return (1, statistics.median_low(x.get("bit_depth") or 16 for x in songs),
                statistics.median_low(x.get("sample_rate") or 44100 for x in songs), 0)
    return (0, 0, 0, statistics.mean(x.get("bitrate") or 0 for x in songs))


def compare(a: tuple, b: tuple) -> int:
    """1: `a` is the better copy, -1: `b` is, 0: neither."""
    if a[0] != b[0]:
        return 1 if a[0] > b[0] else -1
    if a[0]:
        return (a[1:3] > b[1:3]) - (a[1:3] < b[1:3])
    return 1 if a[3] > b[3] * MARGIN else -1 if b[3] > a[3] * MARGIN else 0


def describe(songs: list[dict]) -> str:
    """"FLAC 24-bit/96 kHz", "MP3 320 kbps"."""
    if not songs:
        return ""
    kind = Counter((x.get("format") or "").upper() for x in songs).most_common(1)[0][0]
    g = grade(songs)
    if g[0]:
        return f"{kind} {g[1]}-bit/{g[2] / 1000:g} kHz"
    return f"{kind} {round(g[3] / 1000)} kbps"


# ---------------------------------------------------------------- the very same audio

_KBPS = {3: (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320),        # MPEG-1 layer III
         2: (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)}             # MPEG-2 and 2.5
_HZ = {3: (44100, 48000, 32000), 2: (22050, 24000, 16000), 0: (11025, 12000, 8000)}


def _frame(data: bytes, at: int) -> int:
    """The length of the mp3 frame starting at `at` (layer III), or 0: not one."""
    h = data[at:at + 4]
    if len(h) < 4 or h[0] != 0xFF or h[1] & 0xE0 != 0xE0:
        return 0
    version, layer, rate, hz = h[1] >> 3 & 3, h[1] >> 1 & 3, h[2] >> 4, h[2] >> 2 & 3
    if layer != 1 or version == 1 or rate in (0, 15) or hz == 3:
        return 0
    kbps = _KBPS[3 if version == 3 else 2][rate]
    return (144 if version == 3 else 72) * kbps * 1000 // _HZ[version][hz] + (h[2] >> 1 & 1)


def _mp3_frames(data: bytes) -> bytes:
    """An mp3's sound without its tags (an ID3v2 at the start, an APE tag and an ID3v1 at the end) or its first,
    silent frame of what its encoder says of it (Xing, Info, VBRI), which a tagger may write anew."""
    start, end = 0, len(data)
    if data[:3] == b"ID3" and len(data) > 10:
        size = (data[6] & 0x7F) << 21 | (data[7] & 0x7F) << 14 | (data[8] & 0x7F) << 7 | (data[9] & 0x7F)
        start = 10 + size + (10 if data[5] & 0x10 else 0)
    for at in range(start, min(len(data) - 4, start + 65536)):       # padding up to the first frame
        n = _frame(data, at)
        if n and (at + n >= len(data) or _frame(data, at + n)):
            start = at
            if any(tag in data[at:at + n] for tag in (b"Xing", b"Info", b"VBRI")):
                start = at + n
            break
    if end - start > 128 and data[end - 128:end - 125] == b"TAG":
        end -= 128
    if end - start > 32 and data[end - 32:end - 24] == b"APETAGEX":
        size = int.from_bytes(data[end - 20:end - 16], "little")
        header = 32 if int.from_bytes(data[end - 12:end - 8], "little") & 0x80000000 else 0
        end -= size + header
    return data[start:max(start, end)]


def audio_id(path: str) -> str | None:
    """What the sound of a file is, whatever its tags say: a FLAC's checksum of its audio, an mp3's frames hashed;
    None for other kinds, or one that can't be read."""
    ext = formats.ext_of(path)
    try:
        if ext == "flac":
            from mutagen.flac import FLAC
            md5 = FLAC(path).info.md5_signature
            return f"flac:{md5:032x}" if md5 else None
        if ext == "mp3":
            with open(path, "rb") as f:
                return "mp3:" + hashlib.sha1(_mp3_frames(f.read())).hexdigest()
    except Exception:
        return None
    return None


def same_audio(a: str, b: str) -> bool:
    x = audio_id(a)
    return x is not None and x == audio_id(b)


# ---------------------------------------------------------------- the same album

def read(paths) -> list[dict]:
    """The songs of a copy that came, as the library would read them (their lengths known)."""
    from .. import scanner
    out = []
    for p in paths:
        rows = scanner.read_file(str(p), "music")
        if rows and rows[0].get("duration"):
            out.append({**rows[0], "path": str(p)})
    return out


def _names(song: dict) -> set[str]:
    return {norm(song.get("artist") or ""), norm(song.get("albumartist") or "")} - {"", "various artists"}


def _by(ours: dict, theirs: dict, context: str) -> bool:
    """The same artist: one of the names (a song "feat." someone has the artist's name in it), or, for a song
    without any, the library's in the names of its folders."""
    mine, them = _names(ours), _names(theirs)
    if mine:
        return bool(mine & them) or any(f" {n} " in f" {m} " for n in them for m in mine)
    return any(f" {n} " in f" {context} " for n in them)


def _alike(a: dict, b: dict) -> bool:
    """Two takes of one song: titles of the same words (brackets aside), lengths within TOLERANCE."""
    return abs(a["duration"] - b["duration"]) <= TOLERANCE and bool(title_keys(a["title"]) & title_keys(b["title"]))


def pair(ours: list[dict], theirs: list[dict], context: str = "") -> list[tuple[int, int]]:
    """Each song of one copy with its take in the other, at most one each: the same title before a like one, the
    closest lengths first."""
    cands = sorted((not same_title(a["title"], b["title"]), abs(a["duration"] - b["duration"]), i, j)
                   for i, a in enumerate(ours) for j, b in enumerate(theirs) if _alike(a, b) and _by(a, b, context))
    mine, them, out = set(), set(), []
    for *_, i, j in cands:
        if i not in mine and j not in them:
            mine.add(i)
            them.add(j)
            out.append((i, j))
    return sorted(out)


def _same_album(ours: list[dict], title: str, context: str) -> bool:
    """The library's album is named as the copy's (brackets aside: "(Remastered)"), or its folder says so."""
    theirs = {norm(title), base(title)} - {""}
    mine = {k for x in ours for k in (norm(x.get("album") or ""), base(x.get("album") or ""))} - {""}
    return bool(theirs & mine) or any(len(t) > 2 and f" {t} " in f" {context} " for t in theirs)


def _library(s: Session, ours: list[dict]) -> dict[int, list[dict]]:
    """The library's albums with a song by the copy's artists or titled as one of its songs: their songs."""
    names = {x.lower() for o in ours for x in (o.get("artist"), o.get("albumartist")) if x}
    titles = {o["title"].lower() for o in ours if o.get("title")}
    if not names and not titles:
        return {}
    ids = set()
    for chunk in _chunks(sorted(names | titles)):
        like = [func.lower(Track.title).in_([c for c in chunk if c in titles])]
        part = [c for c in chunk if c in names]
        if part:
            like += [func.lower(Track.artist).in_(part), func.lower(Track.albumartist).in_(part)]
        ids |= set(s.scalars(select(Track.album_id).where(Track.kind == "music", Track.peer_id.is_(None),
                                                          Track.album_id.is_not(None), or_(*like))
                             .distinct().execution_options(include_hidden=True)))
    out: dict[int, list[dict]] = {}
    cols = (Track.id, Track.album_id, Track.path, Track.title, Track.artist, Track.albumartist, Track.album,
            Track.duration, Track.format, Track.codec, Track.bitrate, Track.sample_rate, Track.bit_depth)
    for chunk in _chunks(sorted(ids)):
        for r in s.execute(select(*cols).where(Track.album_id.in_(chunk), Track.kind == "music", Track.peer_id.is_(None))
                           .execution_options(include_hidden=True)):
            out.setdefault(r.album_id, []).append(dict(r._mapping))
    return out


def _chunks(items: list, n: int = 400):
    for i in range(0, len(items), n):
        yield items[i:i + n]


def album_folder(path: str) -> str:
    """The album folder a song is in: the one above a disc's folder (CD1, Disc 2)."""
    folder = os.path.dirname(path)
    return os.path.dirname(folder) if DISC.match(os.path.basename(folder)) else folder


def _own_folder(songs: list[dict]) -> str:
    """The library album's folder, when it holds that album alone (moved aside whole, it takes nothing else
    along): "" when its songs are in more than one, or other music is in it."""
    folders = {album_folder(x["path"]) for x in songs}
    if len(folders) != 1:
        return ""
    folder = folders.pop()
    mine = {os.path.realpath(x["path"]) for x in songs}
    for r, _dirs, fs in os.walk(folder):
        for f in fs:
            if formats.family(f) in MUSIC and os.path.realpath(os.path.join(r, f)) not in mine:
                return ""
    return folder


def judge(paths, s: Session, context: str = "") -> dict:
    """What a copy of an album that came (its music files) is to the library's (see the module's word):
    {verdict, and for one the library has: album_id, folder (the library's album folder), own (it holds that album
    alone: it can be moved aside whole), tracks (the library's songs' ids), artist, album, ours and theirs (as `describe` says),
    songs, library_songs, more (titles only this copy has), lacks (titles only the library's has), pairs ([path,
    track id] of each song and the library's take of it)}. `context`: the names of the folders it came in."""
    ours = read(paths)
    if not ours or 2 * len(ours) < len(paths):
        return {"verdict": "unknown"}
    context = norm(context)
    best = None
    for aid, theirs in _library(s, ours).items():
        title = Counter(x["album"] for x in theirs).most_common(1)[0][0]
        if not _same_album(ours, title, context):
            continue
        pairs = pair(ours, theirs, context)
        if not pairs or 2 * len(pairs) < len(ours) or 2 * len(pairs) < len(theirs):
            continue
        if best is None or len(pairs) > len(best[2]):
            best = (aid, theirs, pairs)
    if best is None:
        return {"verdict": "new", "songs": len(ours)}
    aid, theirs, pairs = best
    mine, them = {i for i, _ in pairs}, {j for _, j in pairs}
    a, b = [ours[i] for i, _ in pairs], [theirs[j] for _, j in pairs]
    more = [x["title"] for i, x in enumerate(ours) if i not in mine]
    lacks = [x["title"] for j, x in enumerate(theirs) if j not in them]
    c = compare(grade(a), grade(b))
    if c == 0 and not more and not lacks and all(same_audio(x["path"], y["path"]) for x, y in zip(a, b)):
        verdict = "identical"
    elif c == 0:
        verdict = "mixed" if more and lacks else "better" if more else "worse"
    elif c > 0:
        verdict = "mixed" if lacks else "better"
    else:
        verdict = "mixed" if more else "worse"
    folder = _own_folder(theirs)
    if verdict == "better" and not folder:
        verdict = "mixed"           # the library's can't be moved aside whole: the admin decides
    alb = s.get(Album, aid)
    return {"verdict": verdict, "album_id": aid, "folder": folder or album_folder(theirs[0]["path"]), "own": bool(folder),
            "tracks": [x["id"] for x in theirs],
            "artist": (alb.artist_name if alb else "") or theirs[0]["albumartist"] or theirs[0]["artist"],
            "album": (alb.title if alb else "") or theirs[0]["album"],
            "ours": describe(a), "theirs": describe(b), "songs": len(ours), "library_songs": len(theirs),
            "more": more[:20], "lacks": lacks[:20], "pairs": [[ours[i]["path"], theirs[j]["id"]] for i, j in pairs],
            # what beets may name it, for the genre folder of the library's to be the new copy's (genres)
            "names": sorted({f"{alb.artist_name} - {alb.title}" for alb in [alb] if alb}
                            | {f"{x.get('albumartist') or x.get('artist')} - {x['album']}" for x in ours if x.get("album")})}


def safe_name(name: str) -> str:
    """A folder name of an album's: no slashes, not hidden."""
    return name.replace("/", "_").replace("\\", "_").lstrip(". ")[:150] or "album"


def note(v: dict, done: str, where: str = "") -> dict:
    """What an import says of an album it judged: the verdict, the two copies, and what was `done` with the one
    that came or the library's ("left out", "deleted", "duplicates": into the library's Duplicates folder,
    "replaced": in place of the library's), `where` the other copy went."""
    return {k: v.get(k) for k in ("verdict", "artist", "album", "ours", "theirs", "songs", "library_songs",
                                  "more", "lacks", "folder", "own")} | {"done": done, "where": where}


# ---------------------------------------------------------------- the library's copy put aside

def put_aside(folder: str) -> str:
    """A library album into the library's Duplicates/<artist>/<album> (2) and on (as the musicorg plugin names
    them), which the library doesn't scan: its place is for the copy replacing it."""
    with db.session() as s:
        roots = [r.path for r in s.scalars(select(Root).where(Root.kind == "music"))]
    root = next((r for r in roots if folder.startswith(r.rstrip("/") + "/")), None)
    parts = os.path.relpath(folder, root).split(os.sep) if root else []
    if root is None or len(parts) < 2 or parts[0] == DUPES:
        raise RuntimeError(f"{folder} isn't an album in the library")
    dest, n = os.path.join(root, DUPES, parts[-2], parts[-1]), 2
    while os.path.lexists(dest):
        dest, n = os.path.join(root, DUPES, parts[-2], f"{parts[-1]} ({n})"), n + 1
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    shutil.move(folder, dest)
    return dest


def throw_away(aside: str):
    """The library's copy put aside, deleted (full auto): its artist's folder in Duplicates too, when that's empty."""
    shutil.rmtree(aside, ignore_errors=True)
    for d in (os.path.dirname(aside), os.path.dirname(os.path.dirname(aside))):
        try:
            os.rmdir(d)
        except OSError:
            break


def genres(v: dict) -> dict[str, str]:
    """The better copy filed in the library's copy's genre folder (Genre/Artist/Album, as the admin may have chosen
    it): "artist - album" -> that genre, for musicorg's hand-made corrections (importer.file_music)."""
    with db.session() as s:
        roots = [r.path for r in s.scalars(select(Root).where(Root.kind == "music"))]
    folder = v.get("folder") or ""
    root = next((r for r in roots if folder.startswith(r.rstrip("/") + "/")), None)
    parts = os.path.relpath(folder, root).split(os.sep) if root else []
    if len(parts) < 3 or parts[0] in (DUPES, "Uncategorized"):
        return {}
    return {name: parts[0] for name in v.get("names") or []}


def put_back(was: str, now: str):
    """The library's copy back where it was (filing the better one failed), when nothing took its place."""
    if not os.path.lexists(was):
        shutil.move(now, was)


def carry(v: dict, moved: dict[str, str], aside: str = "") -> int:
    """After the better copy was filed (`moved`: each of its files, as it came -> where it is now): the library's
    songs read from it (manage.take_over), and their lyrics (.lrc files) from the copy put `aside` taken along
    where the new one brought none. How many songs."""
    from .. import lyrics, manage
    now = {os.path.realpath(a): b for a, b in moved.items()}
    new = {tid: now.get(os.path.realpath(p)) for p, tid in v.get("pairs") or []}
    pairs = [(tid, p) for tid, p in new.items() if p and os.path.exists(p)]
    if aside and v.get("folder"):
        with db.session() as s:
            old = dict(s.execute(select(Track.id, Track.path).where(Track.id.in_([t for t, _ in pairs]))).all())
        lyrics.carry({os.path.join(aside, os.path.relpath(old[t], v["folder"])): p for t, p in pairs if t in old})
    return manage.take_over(pairs)


def drop(paths: list[str], top: Path):
    """A copy left out (the very same as the library's, or the worse one with full auto): its songs and what's
    named like them deleted, and the folders of nothing else (their covers, logs and such with them), up to `top`."""
    top = Path(os.path.realpath(top))
    mine = {os.path.realpath(p) for p in paths}
    stems = {os.path.splitext(p)[0] for p in mine}
    for folder in sorted({os.path.dirname(p) for p in mine}, key=len, reverse=True):
        if not os.path.isdir(folder):
            continue
        others = [os.path.join(r, f) for r, _d, fs in os.walk(folder) for f in fs
                  if formats.family(f) is not None and os.path.realpath(os.path.join(r, f)) not in mine]
        if not others and Path(folder) != top:
            shutil.rmtree(folder, ignore_errors=True)
            continue
        for f in os.listdir(folder):
            p = os.path.realpath(os.path.join(folder, f))
            if p in mine or os.path.splitext(p)[0] in stems:
                os.remove(p)
    # the folders above emptied
    for folder in sorted({os.path.dirname(p) for p in mine}, key=len, reverse=True):
        d = Path(folder)
        while d != top and top in d.parents:
            try:
                d.rmdir()
            except OSError:
                break
            d = d.parent
