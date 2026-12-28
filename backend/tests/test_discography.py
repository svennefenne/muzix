"""An artist's discography says how often each album was played and liked on this server, by everyone (the page
sorts by them), and an album how often each of its songs was played (the artist page's album list shows it)."""
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import delete

from muzix import db
from muzix.api import library
from muzix.models import Album, Artist, AuthSession, Like, PlayEvent, Root, Track, User
from muzix.security import hash_password

NAME = "Discography Band"


@pytest.fixture
def band(tmp_path):
    with db.session() as s:
        s.execute(delete(User).where(User.username.in_(["disco-one", "disco-two"])))
        s.execute(delete(Album).where(Album.key.like("disco-%")))
        s.execute(delete(Artist).where(Artist.name == NAME))
        root = Root(path=str(tmp_path), kind="music")
        one = User(username="disco-one", password_hash=hash_password("secret1"))
        two = User(username="disco-two", password_hash=hash_password("secret2"))
        artist = Artist(name=NAME)
        s.add_all([root, one, two, artist])
        s.flush()
        made = {"root": root.id, "artist": artist.id, "album": {}, "track": {}}
        for title, songs in (("First", ["Intro", "Death Drop"]), ("Second", ["Hush Money"]), ("Third", ["No Dice"])):
            a = Album(title=title, artist_name=NAME, artist_id=artist.id, key=f"disco-{title}", folder=str(tmp_path / title),
                      art="", track_count=len(songs))
            s.add(a)
            s.flush()
            made["album"][title] = a.id
            for i, song in enumerate(songs, 1):
                t = Track(root_id=root.id, path=str(tmp_path / f"{song}.mp3"), title=song, artist=NAME, albumartist=NAME,
                          album=title, album_id=a.id, artist_id=artist.id, track_no=i, kind="music", format="mp3",
                          duration=60)
                s.add(t)
                s.flush()
                made["track"][song] = t.id
        tr = made["track"]
        # played by both of them: Death Drop 3 times, Intro once, Hush Money twice, No Dice never
        s.add_all([PlayEvent(user_id=u, track_id=tr[t]) for u, t in
                   [(one.id, "Death Drop"), (one.id, "Death Drop"), (two.id, "Death Drop"), (two.id, "Intro"),
                    (one.id, "Hush Money"), (two.id, "Hush Money")]])
        # Third saved by both and its song liked; Second's song liked by one
        s.add_all([Like(user_id=one.id, item_type="album", item_id=made["album"]["Third"]),
                   Like(user_id=two.id, item_type="album", item_id=made["album"]["Third"]),
                   Like(user_id=two.id, item_type="track", item_id=tr["No Dice"]),
                   Like(user_id=one.id, item_type="track", item_id=tr["Hush Money"])])
        s.add(AuthSession(token="disco-one-token", user_id=one.id))
    yield made
    with db.session() as s:
        s.execute(delete(Album).where(Album.key.like("disco-%")))
        s.execute(delete(Artist).where(Artist.name == NAME))
        s.execute(delete(Root).where(Root.id == made["root"]))
        s.execute(delete(User).where(User.username.in_(["disco-one", "disco-two"])))


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(library.router)
    return TestClient(app, headers={"authorization": "Bearer disco-one-token"})


def test_albums_say_how_often_they_were_played_and_liked_by_everyone(band, client):
    albums = {a["title"]: a for a in client.get(f"/api/artists/{band['artist']}").json()["albums"]}
    assert {t: (a["plays"], a["likes"]) for t, a in albums.items()} == {"First": (4, 0), "Second": (2, 1), "Third": (0, 3)}
    assert albums["Third"]["liked"] and not albums["Second"]["liked"]      # saved by them, as before


def test_an_albums_songs_say_how_often_they_were_played(band, client):
    tracks = client.get(f"/api/albums/{band['album']['First']}").json()["tracks"]
    assert [(t["title"], t["plays"]) for t in tracks] == [("Intro", 1), ("Death Drop", 3)]
    assert client.get(f"/api/albums/{band['album']['Third']}").json()["tracks"][0]["plays"] == 0


def test_everything_by_an_artist_album_by_album(band, client):
    got = client.get(f"/api/artists/{band['artist']}/songs").json()
    albums = {a["id"]: (a["year"], a["title"]) for a in client.get(f"/api/artists/{band['artist']}").json()["albums"]}
    order = [albums[t["album_id"]] for t in got]
    assert order == sorted(order) and {t for _, t in order} == {"First", "Second", "Third"}
    assert [t["title"] for t in got if t["album_id"] == band["album"]["First"]] == ["Intro", "Death Drop"]
    assert all(t["artist_id"] == band["artist"] and t["stream"] for t in got)      # as the player takes them
    assert client.get("/api/artists/999999/songs").status_code == 404
