"""An artist's page says something about them (about.py): Discogs' profile, its markup read as plain text, or the lead
of their Wikipedia article, and a link to their Metal Archives page; looked up once in the background and kept, asked again later only when nothing was found."""
import threading
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import delete

from muzix import about, db
from muzix.models import Album, Artist, ArtistAbout


def test_discogs_markup_reads_as_plain_text():
    looked = []

    class Discogs:      # what the ids name, as Discogs answers
        pass

    def dc_get(c, path, params=None):
        looked.append(path)
        known = {"artists/45": {"name": "Ralf Hütter (2)"}, "labels/9": {"name": "Kling Klang"},
                 "masters/7": {"title": "Autobahn"}}
        if path not in known:
            raise about.providers.SourceError("not found")
        return known[path]

    profile = ("German group formed in 1970.\r\nFormerly known as [a=Organisation], with [a45] on [l=Philips] and [l9].\r\n"
               "\r\n\r\n\r\n[b]Their[/b] [m7] came in 1974; [r999] too. See [url=https://kraftwerk.com]their site[/url] or "
               "[url]https://example.com[/url].  \r\n")
    old = about.providers._dc_get
    about.providers._dc_get = dc_get
    try:
        text = about._clean(Discogs(), profile)
    finally:
        about.providers._dc_get = old
    assert text == ("German group formed in 1970.\nFormerly known as Organisation, with Ralf Hütter on Philips and Kling Klang."
                    "\n\nTheir Autobahn came in 1974; too. See their site or https://example.com.")
    assert looked == ["artists/45", "labels/9", "masters/7", "releases/999"]
    assert about._clean(None, "By [a123] ([a124]).") == "By."           # nobody to ask: the ids are left out


@pytest.fixture
def artist():
    with db.session() as s:
        a = Artist(name="Aboutwave", mbid="mb-aboutwave")
        s.add(a)
        s.flush()
        s.add(Album(title="Aboutwave Sun", artist_name=a.name, artist_id=a.id, folder="/about/a", key="about-a", track_count=9))
        s.add(Album(title="Aboutwave EP", artist_name=a.name, artist_id=a.id, folder="/about/b", key="about-b", track_count=3))
        s.commit()
        yield a.id
    with db.session() as s:
        s.execute(delete(Album).where(Album.key.in_(["about-a", "about-b"])))
        s.execute(delete(Artist).where(Artist.name == "Aboutwave"))
        s.commit()


def _get(artist_id):
    with db.session() as s:
        return about.get(s, s.get(Artist, artist_id))


def _settle():
    for t in threading.enumerate():
        if t.name.startswith("artist-about-"):
            t.join(5)


def test_looked_up_once_in_the_background_and_kept(artist, monkeypatch):
    asked, gate = [], threading.Event()

    def lookup(name, mbid, albums):
        asked.append((name, mbid, albums))
        gate.wait(5)
        return ("Aboutwave are a band.", "discogs", "https://www.discogs.com/artist/1-Aboutwave",
                [["Metal Archives", "https://www.metal-archives.com/bands/Aboutwave/1"]])
    monkeypatch.setattr(about, "lookup", lookup)

    assert _get(artist) == {"checking": True}
    assert _get(artist) == {"checking": True}           # still being looked up: not asked twice
    gate.set()
    _settle()
    assert asked == [("Aboutwave", "mb-aboutwave", ["Aboutwave Sun", "Aboutwave EP"])]    # its biggest albums first
    want = {"text": "Aboutwave are a band.", "source": "discogs", "url": "https://www.discogs.com/artist/1-Aboutwave",
            "links": [["Metal Archives", "https://www.metal-archives.com/bands/Aboutwave/1"]]}
    assert _get(artist) == want
    with db.session() as s:
        s.get(ArtistAbout, artist).checked_at = datetime.now(timezone.utc) - timedelta(days=400)
        s.commit()
    assert _get(artist) == want and len(asked) == 1     # found: kept for good


def test_nothing_found_is_asked_again_later_and_a_failure_at_once(artist, monkeypatch):
    answers = [None, ("", "", "", [])]
    monkeypatch.setattr(about, "lookup", lambda *a: answers.pop(0))

    assert _get(artist) == {"checking": True}           # a source didn't answer: nothing kept
    _settle()
    with db.session() as s:
        assert s.get(ArtistAbout, artist) is None
    assert _get(artist) == {"checking": True}           # so it's asked again: nobody has anything
    _settle()
    assert _get(artist) == {"text": "", "source": "", "url": "", "links": []} and not answers
    with db.session() as s:
        s.get(ArtistAbout, artist).checked_at = datetime.now(timezone.utc) - about.AGAIN - timedelta(hours=1)
        s.commit()
    answers.append(("Found at last.", "wikipedia", "https://en.wikipedia.org/wiki/Aboutwave", []))
    assert _get(artist) == {"checking": True}           # a month on: asked again
    _settle()
    assert _get(artist)["text"] == "Found at last."


def test_various_artists_isnt_looked_up(monkeypatch):
    monkeypatch.setattr(about, "lookup", lambda *a: pytest.fail("looked up"))
    with db.session() as s:
        a = Artist(name="Various Artists")
        s.add(a)
        s.flush()
        assert about.get(s, a) == {"text": ""}
        s.rollback()


def test_musicbrainz_links_name_the_sources(monkeypatch):
    """What MusicBrainz links: Discogs' artist, the Wikidata item, the Wikipedia article and the Metal Archives band."""
    rels = {"relations": [
        {"type": "discogs", "url": {"resource": "https://www.discogs.com/artist/93816"}},
        {"type": "wikidata", "url": {"resource": "https://www.wikidata.org/wiki/Q162247"}},
        {"type": "other databases", "url": {"resource": "https://www.metal-archives.com/bands/Therion/94"}},
        {"type": "wikipedia", "url": {"resource": "https://en.wikipedia.org/wiki/Therion_%28band%29"}},
        {"type": "discogs", "url": {"resource": "https://www.discogs.com/artist/1-Namesake"}}]}
    monkeypatch.setattr(about.providers, "_get", lambda *a, **k: rels)
    assert about._mb_links(None, "mb") == {"discogs": "93816", "wikidata": "Q162247", "wikipedia": "Therion (band)",
                                           "metal-archives": "https://www.metal-archives.com/bands/Therion/94"}
