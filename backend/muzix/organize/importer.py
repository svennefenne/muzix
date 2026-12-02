"""Uploads: tag, find art and file new music into the library with beets + musicorg.

Each upload batch is a folder in /config/uploads/<batch>. Music goes through
beets (MusicBrainz match, genre decision, cover art, Genre/Artist/Album naming,
tags written, covers embedded) and is moved into the music upload folder.
Chip/tracker files are copied into the VGM upload folder as they are. The watch
folder (watch.py) files its albums the same way, from where they are (file_music).
"""

import json
import os
import shutil
import subprocess
from pathlib import Path

import yaml
from sqlalchemy import select

from .. import db, env, formats, jobs, lyrics, scanner, settings
from ..models import Artist, Root
from . import compilation, keep

PLUGIN_DIR = Path(__file__).parent / "beetsplug"
BEET = shutil.which("beet") or "beet"


def beets_config(music_root: str, batch: str, autotag: bool | None = None, bandcamp_tags: str = "",
                 bandcamp_only: bool = False, own: bool = False, overrides: str = "") -> str:
    """beets' settings for one import; `autotag` False: the files' tags as they are (matched already);
    `bandcamp_tags`: a file of Bandcamp's tags for the albums, by their folders (musicorg's genres go by them);
    `bandcamp_only`: those tags alone (the watch folder for Bandcamp alone); `own`: an own compilation
    (compilation.py), whose cover is one in its folder or none: a search by its name finds another's; `overrides`:
    the hand-made genre corrections to go by, when not the admin's own file."""
    cfg = {
        "directory": music_root,
        "library": str(env.BEETS_DIR / "library.db"),
        "statefile": str(env.BEETS_DIR / "state.pickle"),
        "plugins": ["musicbrainz", "fetchart", "embedart", "musicorg"],
        "pluginpath": [str(PLUGIN_DIR)],
        "clutter": [],
        "ignore": [".*", "*~", "System Volume Information"],
        "import": {
            "write": False, "copy": False, "move": False, "quiet": True, "quiet_fallback": "asis",
            "timid": False, "incremental": False, "resume": False, "duplicate_action": "keep",
            # beets bug: WAV-wrapped files already named .mp3 are overwritten and deleted
            "remux_mp3_in_wav": False,
            "log": str(env.BEETS_DIR / "import.log"),
            "autotag": bool(settings.get("upload_musicbrainz")) if autotag is None else autotag,
        },
        "original_date": True, "per_disc_numbering": False, "id3v23": True, "max_filename_length": 200,
        "match": {"strong_rec_thresh": 0.10},
        "musicbrainz": {"genres": True, "search_limit": 5},
        "fetchart": {"auto": False, "sources": ["filesystem"] if own else ["coverart", "filesystem", "itunes", "amazon", "albumart"],
                     "cautious": False, "cover_names": ["cover", "front", "folder", "albumart", "album", "art"],
                     "minwidth": 200, "maxwidth": 1200, "quality": 90},
        "embedart": {"auto": False, "maxwidth": 600, "quality": 88, "ifempty": False, "remove_art_file": False},
        "musicorg": {"lastfm_cache": str(env.BEETS_DIR / "lastfm-cache.json"),
                     "overrides": overrides or str(env.DATA_DIR / "genre-overrides.yaml"),
                     "artist_genres": str(env.BEETS_DIR / "artist-genres.json"),
                     "bandcamp_tags": bandcamp_tags, "bandcamp_only": bandcamp_only,
                     # the owner's rule: soundtracks go to Soundtrack, whatever else the artist plays
                     "soundtrack_titles": "always"},
        "ui": {"color": False},
    }
    if settings.get("upload_genre_folders"):
        pattern = "$mo_root/$mo_artistdir/$mo_albumdir/$mo_track"
    else:
        pattern = "$albumartist/$album%aunique{}/$track $title"
    cfg["paths"] = {"default": pattern, "comp": pattern, "singleton": pattern}
    path = env.BEETS_DIR / f"config-{batch}.yaml"
    path.write_text(yaml.safe_dump(cfg, allow_unicode=True))
    return str(path)


def write_artist_genres():
    with db.session() as s:
        rows = s.execute(select(Artist.name, Artist.genre).where(Artist.genre != "")).all()
    (env.BEETS_DIR / "artist-genres.json").write_text(json.dumps(dict(rows), ensure_ascii=False))


class Beet:
    def __init__(self, ctx, config: str):
        self.ctx, self.config = ctx, config

    def __call__(self, *args, check=True, quiet=False):
        cmd = [BEET, "-c", self.config, *args]
        self.ctx.log("$ beet " + " ".join(args)[:300])
        r = subprocess.run(cmd, capture_output=True, text=True, cwd=str(env.BEETS_DIR),
                           env={**os.environ, "BEETSDIR": str(env.BEETS_DIR)}, timeout=6 * 3600)
        out = (r.stdout + r.stderr).strip()
        for line in [] if quiet else out.splitlines()[-40:]:
            self.ctx.log("  " + line[:300])
        if check and r.returncode != 0:
            raise RuntimeError(f"beet {args[0]} failed ({r.returncode})")
        return out

    def albums(self, query: str) -> list[dict]:
        """The albums of the songs a query finds, as filed: {artist, album, year, folder, songs, mbid, came} (the
        genre is the folder's first part; mbid: the MusicBrainz release it was matched with, or ""; came: the
        folder it came in)."""
        out: dict[str, dict] = {}
        # each line starts with the song's id: an empty album artist first would be trimmed off with the output's
        # start, and its song not counted
        for line in self("ls", "-f", "$id\t$albumartist\t$album\t$year\t$mb_albumid\t$mo_orig_path\t$path", query,
                         quiet=True).splitlines():
            r = line.split("\t", 6)[1:]
            if len(r) != 6:
                continue
            mbid, came = r.pop(3), os.path.dirname(r.pop(3))
            folder = os.path.dirname(r[3])
            if os.path.basename(folder).lower().startswith(("cd", "disc", "disk")) and len(os.path.basename(folder)) < 8:
                folder = os.path.dirname(folder)        # one album over its discs
            a = out.setdefault(folder, {"artist": r[0], "album": r[1], "year": int(r[2]) if r[2].isdigit() else 0,
                                        "folder": folder, "songs": 0, "mbid": mbid, "came": came})
            a["songs"] += 1
        return list(out.values())

    def songs(self, query: str) -> dict[str, tuple[str, str]]:
        """id -> (path, title) of the songs a query finds."""
        rows = (line.split("\t", 2) for line in self("ls", "-f", "$id\t$path\t$title", query, quiet=True).splitlines())
        return {r[0]: (r[1], r[2]) for r in rows if len(r) == 3}


def upload_root(kind: str) -> str | None:
    with db.session() as s:
        r = s.scalar(select(Root).where(Root.kind == kind, Root.upload_target.is_(True), Root.enabled.is_(True)))
        if r is None:
            r = s.scalar(select(Root).where(Root.kind == kind, Root.enabled.is_(True)).order_by(Root.id))
        return r.path if r else None


def own_file(batch: str) -> Path:
    """Beside the upload batch (not in it, where it would be one of its files): its folders marked own
    compilations (api/upload.py)."""
    return env.UPLOAD_DIR / f".{batch}.compilations.json"


def compilations(batch: str) -> list[str]:
    """The batch's folders (paths in it) marked own compilations."""
    try:
        got = json.loads(own_file(batch).read_text())
    except (OSError, ValueError):
        return []
    return [f for f in got if isinstance(f, str)] if isinstance(got, list) else []


def together(done: list[dict]) -> dict:
    """Several filings' results (file_music) as one."""
    out: dict = {"albums": [a for d in done for a in d.get("albums") or []],
                 "report": "\n".join(d["report"] for d in done if d.get("report"))[-2000:]}
    if done:
        out["music_root"] = done[-1].get("music_root")
    return out


@jobs.job("import_upload")
def import_upload(ctx: jobs.JobContext, batch: str):
    batch_dir = (env.UPLOAD_DIR / batch).resolve()
    if env.UPLOAD_DIR.resolve() not in batch_dir.parents or not batch_dir.is_dir():
        raise RuntimeError("no such upload batch")
    music, chips = [], []
    for root, _, files in os.walk(batch_dir):
        for f in files:
            fam = formats.family(f)
            if fam in ("native", "decode"):
                music.append(os.path.join(root, f))
            elif fam is not None:
                chips.append(os.path.join(root, f))
    ctx.log(f"{len(music)} music files, {len(chips)} chiptune/tracker files")
    result = {"music": len(music), "vgm": len(chips)}

    if chips:
        dest_root = upload_root("vgm") or upload_root("music")
        if not dest_root:
            raise RuntimeError("add a VGM or music folder on the admin page first")
        for path in chips:
            rel = os.path.relpath(path, batch_dir)
            dest = os.path.join(dest_root, "Uploads", rel)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            if not os.path.exists(dest):
                shutil.copy2(path, dest)
                os.chmod(dest, 0o644)
            os.remove(path)
        ctx.log(f"copied {len(chips)} files to {dest_root}/Uploads")
        result["vgm_folder"] = os.path.join(dest_root, "Uploads")

    if music:
        done = []
        # the folders marked own compilations first, each by itself (organize/compilation.py), then the rest
        for i, rel in enumerate(compilations(batch)):
            folder = (batch_dir / rel).resolve()
            if batch_dir not in folder.parents or not folder.is_dir() or not compilation.songs_in(folder):
                continue
            made = compilation.make(folder)
            ctx.log(f"an own compilation: {rel}, its {made['songs']} songs as {compilation.VA} - {made['album']}")
            got = file_music(ctx, folder, f"{batch}-own{i}", autotag=False, own=True)
            for a in got.get("albums") or []:
                a["match"] = "own"
            done.append(got)
        if settings.get("upload_keep_best"):
            mine = [(batch_dir / rel).resolve() for rel in compilations(batch)]
            rest = [p for p in music if os.path.exists(p) and not any(c in Path(p).parents for c in mine)]
            got, kept = _keep_best(ctx, batch_dir, batch, rest)
            done += got
            if kept:
                result["kept"] = kept
        if any(os.path.exists(p) for p in music):
            done.append(file_music(ctx, batch_dir, batch))
        result.update(together(done))

    left = [os.path.relpath(os.path.join(r, f), batch_dir) for r, _, fs in os.walk(batch_dir) for f in fs]
    if not left:
        shutil.rmtree(batch_dir, ignore_errors=True)
        own_file(batch).unlink(missing_ok=True)
    else:
        ctx.log(f"{len(left)} files were not imported and stay in the upload area")
    result["left"] = left[:200]
    jobs.submit("scan", "Scan new uploads")
    return result


def albums_in(top: Path, music: list[str]) -> list[tuple[Path, list[str]]]:
    """The albums of an upload, each with its songs: a folder with music in it is one (a disc's folder, CD1, part of
    the one above it); songs right in the upload, by their album tags."""
    out: dict = {}
    for p in music:
        folder = Path(keep.album_folder(p))
        if folder == top:
            rows = scanner.read_file(p, "music")
            tag = (rows[0]["albumartist"] or rows[0]["artist"], rows[0]["album"]) if rows and rows[0]["album"] else None
            out.setdefault((folder, tag or p), []).append(p)
        else:
            out.setdefault((folder, None), []).append(p)
    return [(folder, paths) for (folder, _), paths in sorted(out.items(), key=lambda kv: str(kv[0][0]))]


def _keep_best(ctx: jobs.JobContext, top: Path, batch: str, music: list[str]) -> tuple[list[dict], list[dict]]:
    """The upload's albums the library has already (keep.py), each dealt with by itself before the rest are filed:
    the very same left out; a worse one into the library's Duplicates folder (with full auto, deleted); a better
    one in the library's place (the library's into Duplicates, or deleted), its songs, likes and plays kept; when
    each has songs the other lacks, this one into Duplicates. Their filings, and what was done with each."""
    delete = bool(settings.get("upload_delete_worse"))
    done, kept = [], []
    with db.session() as s:
        judged = [(folder, paths, keep.judge(paths, s, context=os.path.relpath(folder, top)))
                  for folder, paths in albums_in(top, music)]
    for i, (folder, paths, v) in enumerate(judged):
        if v["verdict"] in ("new", "unknown"):
            continue
        name = f"{v['artist']} - {v['album']}"
        if v["verdict"] == "identical" or (v["verdict"] == "worse" and delete):
            keep.drop(paths, top)
            ctx.log(f"{name}: {'the very same as' if v['verdict'] == 'identical' else 'worse than'} the library's "
                    f"({v['ours']} against {v['theirs']}): deleted")
            kept.append(keep.note(v, "deleted"))
            continue
        if folder == top:       # songs right in the upload: into a folder of their own, to be filed by themselves
            folder = top / f".keep-{i}" / keep.safe_name(name)
            folder.mkdir(parents=True, exist_ok=True)
            for p in paths:
                dest = folder / os.path.basename(p)
                shutil.move(p, dest)
                for side in (os.path.splitext(p)[0] + ".lrc",):
                    if os.path.exists(side):
                        shutil.move(side, folder / os.path.basename(side))
                v["pairs"] = [[str(dest) if a == p else a, t] for a, t in v.get("pairs") or []]
        if v["verdict"] in ("worse", "mixed"):
            got = file_music(ctx, folder, f"{batch}-k{i}", duplicate=True)
            done.append(got)
            ctx.log(f"{name}: {why(v)}: filed into the library's Duplicates folder")
            kept.append(keep.note(v, "duplicates", ", ".join(a["folder"] for a in got.get("albums") or [])))
            continue
        # better: in the library's place
        moved: dict[str, str] = {}
        with scanner.holding(v["tracks"]):
            aside = keep.put_aside(v["folder"])
            try:
                got = file_music(ctx, folder, f"{batch}-k{i}", moved=moved, genres=keep.genres(v))
            except Exception:
                keep.put_back(v["folder"], aside)
                raise
            n = keep.carry(v, moved, aside)
        done.append(got)
        if delete:
            keep.throw_away(aside)
        ctx.log(f"{name}: better than the library's ({v['ours']} against {v['theirs']}): filed in its place, "
                f"{n} of its songs read from the new files; the library's copy "
                + ("deleted" if delete else f"put aside in {aside}"))
        kept.append(keep.note(v, "replaced", "" if delete else aside))
    for d in top.glob(".keep-*"):
        if not any(fs for _r, _d, fs in os.walk(d)):
            shutil.rmtree(d, ignore_errors=True)
    return done, kept


def why(v: dict) -> str:
    if v["verdict"] == "mixed":
        mine = f"{v['ours']} against {v['theirs']}"
        if v["lacks"] and v["more"]:
            return f"{mine}; each has songs the other lacks"
        return f"{mine}; the better one lacks {len(v['lacks'] or v['more'])} of the other's songs"
    return f"the library's is as good or better ({v['ours']} against {v['theirs']})"


def file_music(ctx: jobs.JobContext, source, batch: str, autotag: bool | None = None, search_id: str = "",
               duplicate: bool = False, bandcamp_tags: dict[str, list[str]] | None = None,
               bandcamp_only: bool = False, own: bool = False, moved: dict | None = None,
               genres: dict[str, str] | None = None) -> dict:
    """The music in `source` matched with MusicBrainz (with `search_id`, as that release; with `autotag` False,
    as its tags have it), given a main genre and cover art, and moved into the music upload folder. `duplicate`:
    the library has it already, filed anyway: to Duplicates/<artist>/<album> (2), (3), ... as the library's own.
    `bandcamp_tags`: Bandcamp's tags of its albums, by the folders they're in (its genre first): the main genre
    goes by them too (with `bandcamp_only`, by them alone), and each album filed says its own ("tags").
    `own`: an own compilation, tagged as one already (compilation.py; with `autotag` False). `moved`: filled with
    where each file went (as it came -> in the library). `genres`: "artist - album" -> the main genre to file it
    under, over the admin's own corrections (a better copy into its library copy's genre folder, keep.genres)."""
    out: dict = {}
    music_root = upload_root("music")
    if not music_root or not os.access(music_root, os.W_OK):
        raise RuntimeError("the music upload folder is missing or read-only; check the admin page")
    write_artist_genres()
    bc_file = ""
    if bandcamp_tags:
        bc_file = str(env.BEETS_DIR / f"bandcamp-{batch}.json")
        Path(bc_file).write_text(json.dumps(bandcamp_tags, ensure_ascii=False))
    over = ""
    if genres:
        mine = env.DATA_DIR / "genre-overrides.yaml"
        merged = (yaml.safe_load(mine.read_text(encoding="utf-8")) or {}) if mine.is_file() else {}
        over = str(env.BEETS_DIR / f"overrides-{batch}.yaml")
        Path(over).write_text(yaml.safe_dump({**merged, **genres}, allow_unicode=True), encoding="utf-8")
    beet = Beet(ctx, beets_config(music_root, batch, autotag, bc_file, bandcamp_only, own, over))
    tag = f"mo_batch:{batch}"
    plan = ("mplan", "--duplicates", tag) if duplicate else ("mplan", tag)
    ctx.update(0.05, "matching with MusicBrainz")
    beet("import", *(["-S", search_id] if search_id else []), "--", str(source))
    beet("modify", "-y", "-a", f"mo_batch={batch}", f"path:{source}")
    ctx.update(0.35, "deciding genres")
    beet(*plan)
    beet("mgenre", tag)
    if settings.get("upload_fetch_art"):
        ctx.update(0.5, "finding cover art")
        beet("fetchart", "-q", tag, check=False)
    beet(*plan)
    ctx.update(0.65, "writing tags and moving files")
    before = beet.songs(tag)
    beet("write", tag)
    beet("move", tag)
    after = beet.songs(tag)
    went = {path: after[i][0] for i, (path, _) in before.items() if i in after}
    if moved is not None:
        moved.update(went)
    if n := lyrics.carry(went, {path: title for path, title in before.values()}):
        ctx.log(f"{n} lyrics files went along with their songs")
    beet("embedart", "-y", tag, "artpath::.", check=False)
    beet("extractart", "-a", "-n", "cover", tag, "^artpath::.", check=False)
    for r, _, fs in os.walk(music_root):
        for f in fs:
            if f.startswith("cover") and os.stat(os.path.join(r, f)).st_mode & 0o777 == 0o600:
                os.chmod(os.path.join(r, f), 0o644)
    out["report"] = beet("mreport", tag, check=False)[-2000:]
    out["albums"] = beet.albums(tag)
    for a in out["albums"]:
        came = a.pop("came", "")
        if found := (bandcamp_tags or {}).get(came) or (bandcamp_tags or {}).get(os.path.dirname(came)):
            a["tags"] = found
    out["music_root"] = music_root
    for f in (bc_file, over):
        if f:
            Path(f).unlink(missing_ok=True)
    return out
