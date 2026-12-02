"""What an artist's page says about them: Discogs' profile of them, or the lead of their English Wikipedia article
when Discogs has none, and links to more about them (their Metal Archives page). Looked up the first time the page is
opened, in the background, and kept (artist_about); when neither had anything it's asked again after a while.

The artist is found by its MusicBrainz id when it has one (MusicBrainz links the Discogs artist, the Wikidata item
and other databases: no namesakes); without one, through one of its albums at Discogs, whose artist must have its
name. Metal Archives is only linked: it answers Muzix with a browser check (Cloudflare), which isn't for Muzix to get
past."""

import logging
import re
import threading
from datetime import datetime, timedelta, timezone
from urllib.parse import unquote

import httpx
from sqlalchemy import select

from . import db, providers, settings
from .models import Album, Artist, ArtistAbout

log = logging.getLogger("muzix.about")
AGAIN = timedelta(days=30)          # nothing found: asked again after this
NOT_ONE = {"various artists", "various", "unknown artist", "[unknown]", ""}
LINKED = {"metal-archives": "Metal Archives"}       # MusicBrainz' links shown beside the source
_lock = threading.Lock()
_pending: set[int] = set()


def get(s, a: Artist) -> dict:
    """{text, source, url, links} as kept (text "" when nothing was found); {checking: True} while it's looked up
    (the page asks again)."""
    row = s.get(ArtistAbout, a.id)
    if row is not None and (row.text or _aware(row.checked_at) > datetime.now(timezone.utc) - AGAIN):
        return {"text": row.text, "source": row.source, "url": row.url, "links": row.links or []}
    if a.name.casefold() in NOT_ONE:
        return {"text": ""}
    albums = list(s.scalars(select(Album.title).where(Album.artist_id == a.id)
                            .order_by(Album.track_count.desc(), Album.year).limit(2)))
    with _lock:
        if a.id in _pending:
            return {"checking": True}
        _pending.add(a.id)
    threading.Thread(target=_run, args=(a.id, a.name, a.mbid, albums), name=f"artist-about-{a.id}", daemon=True).start()
    return {"checking": True}


def _aware(t: datetime) -> datetime:
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


def _run(artist_id: int, name: str, mbid: str, albums: list[str]):
    try:
        found = lookup(name, mbid, albums)
        if found is None:           # a source didn't answer: asked again next time the page is opened
            return
        text, source, url, links = found
        with db.session() as s:
            if s.get(Artist, artist_id) is None:
                return
            row = s.get(ArtistAbout, artist_id) or ArtistAbout(artist_id=artist_id)
            row.text, row.source, row.url, row.links = text, source, url, links
            row.checked_at = datetime.now(timezone.utc)
            s.add(row)
            s.commit()
    except Exception:
        log.exception("about %s", name)
    finally:
        with _lock:
            _pending.discard(artist_id)


def lookup(name: str, mbid: str, albums: list[str]) -> tuple[str, str, str, list] | None:
    """(text, source, url, links): Discogs' profile, else Wikipedia's lead ("", "", "" when neither has them), and
    [[name, url]] of the other pages MusicBrainz links; None when a source couldn't be asked (tried again later)."""
    failed = False
    with providers._client() as c:
        links = {}
        if mbid:
            try:
                links = _mb_links(c, mbid)
            except (providers.SourceError, httpx.HTTPError, ValueError) as e:
                log.info("about %s: MusicBrainz: %s", name, e)
                return None
        more = [[LINKED[k], links[k]] for k in LINKED if links.get(k)]
        if settings.get("discogs_token"):
            try:
                dc = links.get("discogs") or _dc_by_album(c, name, albums)
                if dc:
                    a = providers._dc_get(c, f"artists/{dc}")
                    text = _clean(c, a.get("profile") or "")
                    if text:
                        return text, "discogs", a.get("uri") or f"https://www.discogs.com/artist/{dc}", more
            except (providers.SourceError, httpx.HTTPError, ValueError) as e:
                log.info("about %s: Discogs: %s", name, e)
                failed = True
        try:
            wiki = _wikipedia(c, links)
            if wiki:
                return (*wiki, more)
        except (httpx.HTTPError, ValueError) as e:
            log.info("about %s: Wikipedia: %s", name, e)
            failed = True
    return None if failed else ("", "", "", more)


def _mb_links(c: httpx.Client, mbid: str) -> dict:
    """The artist's Discogs id, Metal Archives page, Wikidata item and English Wikipedia title, as MusicBrainz links
    them."""
    d = providers._get(c, f"https://musicbrainz.org/ws/2/artist/{mbid}", {"inc": "url-rels", "fmt": "json"}, mb=True)
    out = {}
    for r in d.get("relations") or []:
        url = (r.get("url") or {}).get("resource") or ""
        if r.get("type") == "discogs" and (m := re.search(r"/artist/(\d+)", url)):
            out.setdefault("discogs", m.group(1))
        elif r.get("type") == "wikidata" and (m := re.search(r"/(Q\d+)$", url)):
            out.setdefault("wikidata", m.group(1))
        elif re.match(r"https?://(?:www\.)?metal-archives\.com/bands?/", url):
            out.setdefault("metal-archives", url)
        elif r.get("type") == "wikipedia" and (m := re.match(r"https?://en\.wikipedia\.org/wiki/(.+)$", url)):
            out.setdefault("wikipedia", unquote(m.group(1)).replace("_", " "))
    return out


def _dc_by_album(c: httpx.Client, name: str, albums: list[str]) -> str | None:
    """The Discogs artist of one of their albums (as a master, or a release when there's none) with their name."""
    key = name.casefold()
    for title in albums:
        for kind in ("master", "release"):
            found = providers._dc_get(c, "database/search", {"type": kind, "artist": name, "release_title": title,
                                                             "per_page": 3})["results"]
            if not found:
                continue
            d = providers._dc_get(c, f"{kind}s/{found[0]['id']}")
            for a in d.get("artists") or []:
                if providers._dc_name(a.get("name", "")).casefold() == key and a.get("id"):
                    return str(a["id"])
            break
    return None


# [a=Name], [a123] (an artist), [l=Label], [l123], [r123] (a release), [m123] (a master), [url=…]text[/url], [b] …
_REF = re.compile(r"\[([alrm])=([^\]]*)\]|\[([alrm])(\d+)\]|\[url=[^\]]*\](.*?)\[/url\]|\[url\](.*?)\[/url\]"
                  r"|\[/?[biustg]\]", re.I | re.S)
_PATHS = {"a": "artists", "l": "labels", "r": "releases", "m": "masters"}
RESOLVED = 8            # ids looked up at most per profile; the rest are left out


def _clean(c: httpx.Client | None, profile: str) -> str:
    """Discogs' markup as plain text: names and titles as they read, links as their text."""
    names: dict[tuple[str, str], str] = {}

    def name_of(kind: str, id_: str) -> str:
        if (kind, id_) not in names:
            names[(kind, id_)] = ""
            if c is not None and len(names) <= RESOLVED:
                try:
                    d = providers._dc_get(c, f"{_PATHS[kind]}/{id_}")
                    names[(kind, id_)] = providers._dc_name(d.get("name") or d.get("title") or "")
                except (providers.SourceError, httpx.HTTPError, ValueError):
                    pass
        return names[(kind, id_)]

    def sub(m: re.Match) -> str:
        if m.group(1):
            return providers._dc_name(m.group(2))
        if m.group(3):
            return name_of(m.group(3).lower(), m.group(4))
        if m.group(5) is not None:
            return m.group(5)
        if m.group(6) is not None:
            return m.group(6)
        return ""

    text = _REF.sub(sub, profile.replace("\r\n", "\n").replace("\r", "\n"))
    text = re.sub(r"\(\s*\)", "", text)                 # what was only an id nobody could name
    text = re.sub(r"[ \t]{2,}", " ", text)
    text = re.sub(r" +([.,;:!?])", r"\1", text)
    text = re.sub(r"[ \t]+\n", "\n", text)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def _wikipedia(c: httpx.Client, links: dict) -> tuple[str, str, str] | None:
    """The lead of the artist's English Wikipedia article, as plain text."""
    title = links.get("wikipedia")
    if not title and links.get("wikidata"):
        q = links["wikidata"]
        d = c.get(f"https://www.wikidata.org/wiki/Special:EntityData/{q}.json")
        d.raise_for_status()
        title = (((d.json().get("entities") or {}).get(q) or {}).get("sitelinks") or {}).get("enwiki", {}).get("title")
    if not title:
        return None
    r = c.get("https://en.wikipedia.org/w/api.php", params={"action": "query", "prop": "extracts|info", "exintro": 1,
                                                             "explaintext": 1, "redirects": 1, "inprop": "url",
                                                             "titles": title, "format": "json"})
    r.raise_for_status()
    for page in ((r.json().get("query") or {}).get("pages") or {}).values():
        text = re.sub(r"\n+", "\n\n", (page.get("extract") or "").strip())     # its paragraphs are a line each
        if text and "may refer to" not in text[:300]:
            return text, "wikipedia", page.get("fullurl") or f"https://en.wikipedia.org/wiki/{title.replace(' ', '_')}"
    return None

