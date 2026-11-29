"""An album that comes in which the library has already: the better copy kept (organize/keep.py, 2026-11-29)."""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from sqlalchemy import delete

from muzix import db, env, settings
from muzix.models import Album, Like, Playlist, PlaylistItem, Root, Track, User
from muzix.organize import keep

FLAC = {"format": "flac", "codec": "flac", "bit_depth": 16, "sample_rate": 44100, "bitrate": 900_000}
FLAC24 = {"format": "flac", "codec": "flac", "bit_depth": 24, "sample_rate": 96000, "bitrate": 2_500_000}
MP3 = {"format": "mp3", "codec": "mp3", "bit_depth": 0, "sample_rate": 44100, "bitrate": 320_000}
V0 = {**MP3, "bitrate": 300_000}
LOW = {**MP3, "bitrate": 128_000}
ALAC = {"format": "m4a", "codec": "alac", "bit_depth": 16, "sample_rate": 44100, "bitrate": 800_000}
AAC = {"format": "m4a", "codec": "mp4a", "bit_depth": 0, "sample_rate": 44100, "bitrate": 256_000}


def test_lossless_first_then_bit_depth_and_sample_rate_then_bitrate():
    g = lambda q: keep.grade([q, q])
    assert keep.compare(g(FLAC), g(MP3)) == 1 and keep.compare(g(MP3), g(FLAC)) == -1
    assert keep.compare(g(FLAC24), g(FLAC)) == 1                 # 24-bit/96 kHz over the CD's
    assert keep.compare(g(ALAC), g(AAC)) == 1                    # an .m4a is lossless when its codec is
    assert keep.compare(g(MP3), g(LOW)) == 1
    assert keep.compare(g(MP3), g(V0)) == 0                      # a VBR rip's wandering bitrate isn't better or worse
    assert keep.compare(g(FLAC), g({**FLAC, "bitrate": 700_000})) == 0     # a FLAC packed tighter is the same sound
    assert keep.describe([FLAC24]) == "FLAC 24-bit/96 kHz" and keep.describe([MP3]) == "MP3 320 kbps"


def test_an_mp3s_sound_without_its_tags():
    frame = lambda fill: b"\xff\xfb\x90\x00" + fill * 413        # MPEG-1 layer III, 128 kbps, 44.1 kHz: 417 bytes
    frames = frame(b"a") + frame(b"b")
    info = b"\xff\xfb\x90\x00" + b"Info" + b"\x00" * 409          # what the encoder says, written anew by a tagger
    id3 = lambda body: b"ID3\x03\x00\x00" + bytes([0, 0, len(body) >> 7, len(body) & 0x7F]) + body
    one = id3(b"TIT2 first title" + b"\x00" * 30) + info + frames + b"TAG" + b"x" * 125
    two = id3(b"TIT2 another, longer title" + b"\x00" * 99) + info.replace(b"\x00" * 9, b"\x01" * 9, 1) + frames
    assert keep._mp3_frames(one) == keep._mp3_frames(two) == frames


def song(title, length, **q):
    return {"title": title, "duration": length, "artist": "Zyx Band", "albumartist": "Zyx Band", "album": "Qwerty Songs",
            **(q or MP3)}


@pytest.fixture
def library(tmp_path):
    """The library's Zyx Band - Qwerty Songs: three songs in mp3 at 320, in a folder of their own."""
    folder = tmp_path / "Rock" / "Zyx Band" / "Zyx Band - 2021 - Qwerty Songs"
    folder.mkdir(parents=True)
    with db.session() as s:
        root = Root(path=str(tmp_path), kind="music")
        s.add(root)
        s.flush()
        alb = Album(title="Qwerty Songs", artist_name="Zyx Band", folder=str(folder), key=f"{folder}\x1fqwerty songs")
        s.add(alb)
        s.flush()
        for n, (title, length) in enumerate((("Opening", 200.0), ("Middle", 180.5), ("Closing", 310.0)), 1):
            p = folder / f"{n}. Zyx Band - Qwerty Songs - {title} (2021).mp3"
            p.write_bytes(b"old")
            s.add(Track(root_id=root.id, album_id=alb.id, path=str(p), title=title, artist="Zyx Band",
                        albumartist="Zyx Band", album="Qwerty Songs", duration=length, **MP3))
        s.commit()
        root_id, album_id = root.id, alb.id
    yield folder, album_id
    with db.session() as s:
        s.execute(delete(Track).where(Track.root_id == root_id))
        s.execute(delete(Album).where(Album.id == album_id))
        s.execute(delete(Root).where(Root.id == root_id))
        s.commit()


def judge(monkeypatch, songs, context="Zyx Band - Qwerty Songs"):
    monkeypatch.setattr(keep, "read", lambda paths: [{**x, "path": f"/up/{i}"} for i, x in enumerate(songs)])
    with db.session() as s:
        return keep.judge([f"/up/{i}" for i in range(len(songs))], s, context=context)


def test_a_better_copy_a_worse_one_and_the_same_album_by_titles_and_lengths(library, monkeypatch):
    folder, album_id = library
    # in FLAC, a second or so off (another rip), "Closing" remastered: better
    v = judge(monkeypatch, [song("Opening", 201.2, **FLAC), song("Middle", 180.0, **FLAC),
                            song("Closing (Remastered)", 309.0, **FLAC)])
    assert v["verdict"] == "better" and v["album_id"] == album_id and v["folder"] == str(folder)
    assert v["ours"] == "FLAC 16-bit/44.1 kHz" and v["theirs"] == "MP3 320 kbps" and len(v["pairs"]) == 3
    # at 128 kbps: worse; the same: worse too (the library's stays)
    assert judge(monkeypatch, [song("Opening", 200, **LOW), song("Middle", 180.5, **LOW), song("Closing", 310, **LOW)])["verdict"] == "worse"
    assert judge(monkeypatch, [song("Opening", 200), song("Middle", 180.5), song("Closing", 310)])["verdict"] == "worse"
    # as good, with a bonus song: better (more songs); in FLAC without one of them: both kept, for the admin
    v = judge(monkeypatch, [song("Opening", 200), song("Middle", 180.5), song("Closing", 310), song("Bonus", 99)])
    assert v["verdict"] == "better" and v["more"] == ["Bonus"]
    v = judge(monkeypatch, [song("Opening", 200, **FLAC), song("Middle", 180.5, **FLAC)])
    assert v["verdict"] == "mixed" and v["lacks"] == ["Closing"]
    # at 128 kbps but with a song the library hasn't: both kept too
    assert judge(monkeypatch, [song("Opening", 200, **LOW), song("Middle", 180.5, **LOW), song("Closing", 310, **LOW),
                               song("Bonus", 99, **LOW)])["verdict"] == "mixed"


def test_not_the_same_album(library, monkeypatch):
    # live: the same titles, other lengths
    assert judge(monkeypatch, [song("Opening", 260), song("Middle", 240), song("Closing", 400)])["verdict"] == "new"
    # the same songs by another band
    other = [{**song(t, n), "artist": "Other Band", "albumartist": "Other Band"} for t, n in (("Opening", 200), ("Middle", 180.5))]
    assert judge(monkeypatch, other)["verdict"] == "new"
    # a single of one of its songs: another album, and one song of three isn't half of it
    single = [{**song("Opening", 200, **FLAC), "album": "Opening"}]
    assert judge(monkeypatch, single, context="Zyx Band - Opening")["verdict"] == "new"
    # untagged songs: the album and the artist in the names of their folders
    bare = [{**song(t, n, **FLAC), "artist": "", "albumartist": "", "album": ""} for t, n in (("Opening", 200), ("Middle", 180.5), ("Closing", 310))]
    assert judge(monkeypatch, bare, context="zyx band - qwerty songs (2021)")["verdict"] == "better"
    assert judge(monkeypatch, bare, context="some folder")["verdict"] == "new"


def test_a_better_copy_goes_to_the_genre_folder_the_librarys_is_in(library, monkeypatch):
    folder, _ = library
    v = judge(monkeypatch, [{**song("Opening", 200, **FLAC), "album": "Qwerty Songs (Remastered)"},
                            song("Middle", 180.5, **FLAC), song("Closing", 310, **FLAC)])
    assert keep.genres(v) == {"Zyx Band - Qwerty Songs": "Rock", "Zyx Band - Qwerty Songs (Remastered)": "Rock"}
    assert keep.genres({**v, "folder": str(folder.parent.parent.parent / "Uncategorized" / "Zyx Band" / "x")}) == {}


def test_a_library_folder_holding_more_than_the_album_isnt_moved_aside(library, monkeypatch):
    folder, _ = library
    (folder / "99. Something Else.mp3").write_bytes(b"other")
    v = judge(monkeypatch, [song("Opening", 200, **FLAC), song("Middle", 180.5, **FLAC), song("Closing", 310, **FLAC)])
    assert v["verdict"] == "mixed"          # better, but the admin decides


def test_a_copy_left_out_goes_with_its_covers_and_leaves_the_rest(tmp_path):
    top = tmp_path / "batch"
    one = top / "Album One"
    two = top / "Album One" / "Album Two"
    for d, files in ((one, ("1.mp3", "1.lrc", "cover.jpg")), (two, ("1.mp3",))):
        d.mkdir(parents=True)
        for f in files:
            (d / f).write_bytes(b"x")
    keep.drop([str(one / "1.mp3")], top)
    assert sorted(os.listdir(one)) == ["Album Two", "cover.jpg"]        # another album below: only its own files
    keep.drop([str(two / "1.mp3")], top)
    assert not two.exists()
    solo = top / "Solo"
    solo.mkdir()
    for f in ("a.flac", "b.flac", "folder.jpg", "rip.log"):
        (solo / f).write_bytes(b"x")
    keep.drop([str(solo / "a.flac"), str(solo / "b.flac")], top)
    assert not solo.exists() and top.exists()


# ---------------------------------------------------------------- through beets

class Ctx:
    def __init__(self):
        self.lines = []

    def log(self, line):
        self.lines.append(line)

    def update(self, *a):
        pass

    def check(self):
        pass


def tone(path: Path, title: str, n: int, *args):
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", f"sine=frequency={300 + 100 * n}:duration=3",
                    *[x for k, v in {"artist": "Zyx Band", "album_artist": "Zyx Band", "album": "Qwerty Songs",
                                     "date": "2021", "track": str(n), "title": title}.items()
                      for x in ("-metadata", f"{k}={v}")], *args, str(path)], check=True)


@pytest.fixture
def beets(tmp_path, monkeypatch):
    """A library with Zyx Band's Qwerty Songs in mp3 at 128 kbps, read into the database, a like and a playlist
    on its first song; beets set up to file uploads without asking anyone online."""
    from muzix import jobs, scanner
    from muzix.organize import importer
    lib = tmp_path / "lib"
    folder = lib / "Rock" / "Zyx Band" / "Zyx Band - 2021 - Qwerty Songs"
    folder.mkdir(parents=True)
    for n, title in ((1, "Song 1"), (2, "Song 2")):
        tone(folder / f"{n}. Zyx Band - Qwerty Songs - {title} (2021).mp3", title, n, "-b:a", "128k")
    b = tmp_path / "beets"
    b.mkdir()
    (b / "lastfm-cache.json").write_text(json.dumps({"artist\x1fzyx band": [["rock", 100]],
                                                     "album\x1fzyx band\x1fqwerty songs": [["rock", 100]]}))
    monkeypatch.setattr(env, "BEETS_DIR", b)
    monkeypatch.setattr(env, "UPLOAD_DIR", tmp_path / "uploads")
    monkeypatch.setattr(importer, "BEET", str(Path(sys.executable).parent / "beet"))
    monkeypatch.setattr(jobs, "submit", lambda *a, **k: 1)
    was = {k: settings.get(k) for k in ("upload_genre_folders", "upload_fetch_art", "upload_musicbrainz",
                                        "upload_keep_best", "upload_delete_worse")}
    settings.set_many({"upload_genre_folders": True, "upload_fetch_art": False, "upload_musicbrainz": False,
                       "upload_keep_best": True, "upload_delete_worse": False})
    with db.session() as s:
        root = Root(path=str(lib), kind="music", upload_target=True, excludes=["Duplicates"])
        s.add(root)
        s.commit()
        root_id = root.id
    scanner.scan_root(Ctx(), Root(id=root_id, path=str(lib), kind="music", excludes=["Duplicates"]), True)
    with db.session() as s:
        user = User(username=f"keep-{os.getpid()}", password_hash="x")
        s.add(user)
        s.flush()
        first = s.query(Track).filter(Track.root_id == root_id).order_by(Track.path).first()
        pl = Playlist(user_id=user.id, name="Mine")
        s.add(pl)
        s.flush()
        s.add_all([Like(user_id=user.id, item_type="track", item_id=first.id), PlaylistItem(playlist_id=pl.id, track_id=first.id)])
        s.commit()
        ids = sorted(t.id for t in s.query(Track).filter(Track.root_id == root_id))
        album_id, user_id = first.album_id, user.id
    yield {"lib": lib, "folder": folder, "ids": ids, "album_id": album_id, "root_id": root_id, "user_id": user_id}
    settings.set_many(was)
    with db.session() as s:
        s.execute(delete(Track).where(Track.root_id == root_id))
        s.execute(delete(Root).where(Root.id == root_id))
        s.execute(delete(User).where(User.id == user_id))
        s.commit()


def upload(name: str, *args, ext="flac", loose=False) -> str:
    batch = "20261129-120000-" + name[:4]
    d = env.UPLOAD_DIR / batch / ("" if loose else "Zyx Band - Qwerty Songs")
    d.mkdir(parents=True)
    for n, title in ((1, "Song 1"), (2, "Song 2")):
        tone(d / f"0{n} {title}.{ext}", title, n, *args)
    return batch


needs_beets = pytest.mark.skipif(not shutil.which("ffmpeg") or not (Path(sys.executable).parent / "beet").exists(),
                                 reason="needs beets (pip install -e './backend[organize]') and ffmpeg")


@needs_beets
def test_a_better_upload_takes_the_librarys_place_its_songs_likes_and_playlists_kept(beets):
    from muzix.organize import importer
    got = importer.import_upload(Ctx(), upload("flac"))
    [kept] = got["kept"]
    assert kept["verdict"] == "better" and kept["done"] == "replaced" and kept["theirs"].startswith("MP3")
    aside = beets["lib"] / "Duplicates" / "Zyx Band" / "Zyx Band - 2021 - Qwerty Songs"
    assert sorted(p.suffix for p in aside.iterdir()) == [".mp3", ".mp3"]
    assert sorted(p.suffix for p in beets["folder"].iterdir()) == [".flac", ".flac"]
    with db.session() as s:
        tracks = s.query(Track).filter(Track.root_id == beets["root_id"]).order_by(Track.path).all()
        assert sorted(t.id for t in tracks) == beets["ids"] and {t.format for t in tracks} == {"flac"}
        assert {t.album_id for t in tracks} == {beets["album_id"]} and all(os.path.exists(t.path) for t in tracks)
        assert s.query(Like).filter(Like.user_id == beets["user_id"], Like.item_id == tracks[0].id).count() == 1
        assert s.query(PlaylistItem).filter(PlaylistItem.track_id == tracks[0].id).count() == 1


@needs_beets
def test_with_full_auto_the_librarys_worse_copy_is_deleted(beets):
    from muzix.organize import importer
    settings.set_many({"upload_delete_worse": True})
    got = importer.import_upload(Ctx(), upload("auto"))
    assert got["kept"][0]["done"] == "replaced" and not (beets["lib"] / "Duplicates").exists()
    assert sorted(p.suffix for p in beets["folder"].iterdir()) == [".flac", ".flac"]


@needs_beets
def test_a_worse_upload_goes_to_duplicates_or_with_full_auto_is_deleted(beets):
    from muzix.organize import importer
    batch = upload("worse", "-b:a", "64k", ext="mp3")
    got = importer.import_upload(Ctx(), batch)
    assert got["kept"][0]["verdict"] == "worse" and got["kept"][0]["done"] == "duplicates"
    assert len(list((beets["lib"] / "Duplicates" / "Zyx Band").glob("*/*.mp3"))) == 2
    assert sorted(p.suffix for p in beets["folder"].iterdir()) == [".mp3", ".mp3"]       # the library's stays

    settings.set_many({"upload_delete_worse": True})
    batch = upload("gone", "-b:a", "64k", ext="mp3")
    got = importer.import_upload(Ctx(), batch)
    assert got["kept"][0]["done"] == "deleted" and not (env.UPLOAD_DIR / batch).exists()
    assert len(list((beets["lib"] / "Duplicates" / "Zyx Band").glob("*/*.mp3"))) == 2


@needs_beets
def test_the_very_same_songs_are_left_out_whatever_the_settings(beets, tmp_path):
    from muzix.organize import importer
    batch = "20261129-120000-same"
    d = env.UPLOAD_DIR / batch / "again"
    d.mkdir(parents=True)
    for p in beets["folder"].iterdir():         # the library's own files, tagged otherwise
        subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(p), "-c", "copy", "-metadata", "comment=again",
                        str(d / p.name)], check=True)
    got = importer.import_upload(Ctx(), batch)
    assert got["kept"][0]["verdict"] == "identical" and got["kept"][0]["done"] == "deleted"
    assert not (beets["lib"] / "Duplicates").exists() and not (env.UPLOAD_DIR / batch).exists()


@needs_beets
def test_songs_picked_without_their_folder_are_judged_by_their_album_tags(beets):
    from muzix.organize import importer
    batch = upload("lose", loose=True)
    got = importer.import_upload(Ctx(), batch)
    assert got["kept"][0]["done"] == "replaced" and not (env.UPLOAD_DIR / batch).exists()
    assert sorted(p.suffix for p in beets["folder"].iterdir()) == [".flac", ".flac"]
