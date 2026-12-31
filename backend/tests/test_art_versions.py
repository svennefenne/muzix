"""A changed picture gets a new address everywhere it's shown, so browsers don't keep the old one."""
import io

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from muzix import art, db, manage, serial
from muzix.api import library
from muzix.models import Album, Artist, Root, Track


def _png(colour) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (40, 40), colour).save(out, "PNG")
    return out.getvalue()


def test_a_new_picture_gets_a_new_address_and_keeps_it():
    with db.session() as s:
        pictured, plain = Artist(name="Pictured Artist"), Artist(name="Coverless Artist")
        root = Root(path="/art-v", kind="music")
        s.add_all([pictured, plain, root])
        s.flush()
        mine = Album(title="Own Picture", artist_name=pictured.name, artist_id=pictured.id, folder="/art-v/a", key="art-v-a", art="/art-v/a/cover.jpg")
        theirs = Album(title="Borrowed Cover", artist_name=plain.name, artist_id=plain.id, folder="/art-v/b", key="art-v-b", art="/art-v/b/cover.jpg")
        s.add_all([mine, theirs])
        s.flush()
        ids = {"pictured": pictured.id, "plain": plain.id, "mine": mine.id, "theirs": theirs.id}
        s.add(Track(root_id=root.id, path="/art-v/b/1.mp3", title="Song", album_id=theirs.id, artist_id=plain.id))

    def shown():
        with db.session() as s:
            song = s.query(Track).filter_by(path="/art-v/b/1.mp3").one()
            return {"pictured": serial.artist(s.get(Artist, ids["pictured"]))["art"],
                    "plain": serial.artist(s.get(Artist, ids["plain"]))["art"],
                    "mine": serial.album(s.get(Album, ids["mine"]))["art"],
                    "theirs": serial.album(s.get(Album, ids["theirs"]))["art"],
                    "song": serial.track(song)["art"]}

    first = shown()
    assert first["pictured"] == f"/api/art/artist/{ids['pictured']}?v=1"
    assert first["song"] == first["theirs"] == f"/api/art/album/{ids['theirs']}?v=1"

    manage.set_cover("artist", ids["pictured"], _png("red"))        # the artist's own picture
    after = shown()
    assert after["pictured"] == f"/api/art/artist/{ids['pictured']}?v=2"
    assert {k: v for k, v in after.items() if k != "pictured"} == {k: v for k, v in first.items() if k != "pictured"}

    # an album's cover (its folder isn't Muzix's to write, so the cover goes into Muzix's data):
    # the album, its songs, and the artist that shows that cover for want of a picture of its own
    manage.set_cover("album", ids["theirs"], _png("blue"))
    manage.set_cover("album", ids["mine"], _png("green"))
    after = shown()
    assert after["theirs"].endswith("?v=2") and after["song"] == after["theirs"]
    assert after["plain"].endswith("?v=2")
    assert after["mine"].endswith("?v=2") and after["pictured"].endswith("?v=2")     # has its own picture

    art._versions = None           # as after a restart
    assert shown() == after


def test_a_cast_screen_gets_the_artist_for_an_album_without_a_cover(tmp_path):
    """A Nest Hub fetches the picture itself, with no login; an album page still says there's no cover."""
    app = FastAPI()
    app.include_router(library.router)
    c = TestClient(app)
    with db.session() as s:
        pictured, plain = Artist(name="Cast Pictured"), Artist(name="Cast Plain")
        s.add_all([pictured, plain])
        s.flush()
        cover = tmp_path / "cover.png"
        cover.write_bytes(_png("green"))
        made = [Album(title=t, artist_name=a.name, artist_id=a.id, folder=f"/cast/{t}", key=f"cast-{t}", art=p)
                for t, a, p in (("covered", pictured, str(cover)), ("bare", pictured, ""), ("theirs", plain, str(cover)), ("nothing", plain, ""))]
        s.add_all(made)
        s.flush()
        ids, pid = {a.title: a.id for a in made}, pictured.id
    manage.set_cover("artist", pid, _png("red"))

    def shown(title, query=""):
        r = c.get(f"/api/art/album/{ids[title]}?s=600{query}")
        return Image.open(io.BytesIO(r.content)).convert("RGB").getpixel((20, 20)) if r.status_code == 200 else r.status_code

    def near(got, want):
        return isinstance(got, tuple) and all(abs(a - b) < 12 for a, b in zip(got, want))

    assert near(shown("covered", "&artist=true"), (0, 128, 0))         # its cover, when it has one
    assert near(shown("bare", "&artist=true"), (255, 0, 0))            # else the artist
    assert shown("bare") == 404
    assert shown("nothing", "&artist=true") == 404                     # never another album's cover
    assert c.get("/api/art/album/99999999?artist=true").status_code == 404
