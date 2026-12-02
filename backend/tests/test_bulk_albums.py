"""Albums picked in admin mode, many at once: the ones filed in Uncategorized found (Library → Albums' filter), and
tags added to all of them or taken off all of them, each keeping its others."""
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import delete

from muzix import db
from muzix.api import library, tags
from muzix.models import Album, Artist, AuthSession, Root, User
from muzix.security import hash_password

NAMES = ["Bulk Composer", "Bulk Nobody"]


@pytest.fixture
def shelf(tmp_path):
    with db.session() as s:
        s.execute(delete(User).where(User.username == "bulk-admin"))
        s.execute(delete(Album).where(Album.key.like("bulk-%")))
        s.execute(delete(Artist).where(Artist.name.in_(NAMES)))
        music, books = Root(path=str(tmp_path / "mp3"), kind="music"), Root(path=str(tmp_path / "other"), kind="vgm")
        admin = User(username="bulk-admin", password_hash=hash_password("secret1"), is_admin=True)
        composer = Artist(name=NAMES[0], tags=[["classical", 100], ["piano", 60]])
        nobody = Artist(name=NAMES[1])
        s.add_all([music, books, admin, composer, nobody])
        s.flush()
        ids = {}
        for key, title, artist, folder, own in (
                ("a1", "Sonatas", composer, f"{music.path}/Uncategorized/{composer.name}/Sonatas", None),
                ("a2", "Nocturnes", composer, f"{music.path}/Uncategorized/{composer.name}/Nocturnes", None),
                ("b", "Fugues", composer, f"{music.path}/Classical/{composer.name}/Fugues", ["baroque", "piano"]),
                ("c", "Noise", nobody, f"{music.path}/Uncategorizedish/{nobody.name}/Noise", None),
                ("d", "Chiptune", nobody, f"{books.path}/Uncategorized/{nobody.name}/Chiptune", None)):
            a = Album(title=title, artist_name=artist.name, artist_id=artist.id, key=f"bulk-{key}", folder=folder,
                      own_tags=own, track_count=1)
            s.add(a)
            s.flush()
            ids[key] = a.id
        s.add(AuthSession(token="bulk-admin-token", user_id=admin.id))
    yield ids
    with db.session() as s:
        s.execute(delete(Album).where(Album.key.like("bulk-%")))
        s.execute(delete(Artist).where(Artist.name.in_(NAMES)))
        s.execute(delete(Root).where(Root.path.like(f"{tmp_path}%")))
        s.execute(delete(User).where(User.username == "bulk-admin"))


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(library.router)
    app.include_router(tags.router)
    return TestClient(app, headers={"authorization": "Bearer bulk-admin-token"})


def _own(album_id):
    with db.session() as s:
        return s.get(Album, album_id).own_tags


def test_the_uncategorized_filter_finds_only_whats_in_a_music_librarys_uncategorized_folder(shelf, client):
    mine = set(shelf.values())
    got = client.get("/api/albums", params={"kind": "all", "uncategorized": True, "limit": 500}).json()
    assert {a["id"] for a in got["items"]} & mine == {shelf["a1"], shelf["a2"]}     # not Uncategorizedish, not VGM's
    every = client.get("/api/albums", params={"kind": "all", "limit": 500}).json()
    assert {a["id"] for a in every["items"]} & mine == mine
    letters = client.get("/api/letters", params={"of": "albums", "kind": "all", "uncategorized": True}).json()
    assert {"N", "S"} <= {x["letter"] for x in letters}


def test_tags_counted_over_the_picked_albums(shelf, client):
    r = client.post("/api/admin/albums/tags/of", json={"ids": [shelf["a1"], shelf["a2"], shelf["b"], shelf["c"]]}).json()
    assert r["albums"] == 4
    assert [(t["name"], t["count"]) for t in r["tags"]] == [("piano", 3), ("classical", 2), ("baroque", 1)]


def test_tags_added_to_all_and_taken_off_all_each_keeping_its_others(shelf, client):
    picked = [shelf["a1"], shelf["a2"], shelf["b"], shelf["c"]]
    r = client.post("/api/admin/albums/tags/edit", json={"ids": picked, "add": ["Romantic"], "remove": ["PIANO"]}).json()
    assert r == {"albums": 4, "removed_everywhere": []}
    assert _own(shelf["a1"]) == ["classical", "Romantic"]       # its artist's, as its own: changed so
    assert _own(shelf["b"]) == ["baroque", "Romantic"]
    assert _own(shelf["c"]) == ["Romantic"]
    again = client.post("/api/admin/albums/tags/edit", json={"ids": picked, "add": ["romantic"], "remove": ["piano"]}).json()
    assert again["albums"] == 0                                 # nothing to change
    # an album only shown its artist's tags, nothing taken off it: it keeps following its artist's
    assert client.post("/api/admin/albums/tags/edit", json={"ids": [shelf["d"]], "remove": ["piano"]}).json()["albums"] == 0
    assert _own(shelf["d"]) is None
