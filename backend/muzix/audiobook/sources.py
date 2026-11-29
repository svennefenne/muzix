"""Where an audiobook's details come from, all without keys:

- Audible's catalog API: title, authors, narrators, series and number, categories, language, runtime, summary, cover.
- Audnexus: Audible's chapter list for a title, with times.
- Bonnier Audio (Swedish audiobooks): its public book search, then the book's page for the narrator, length,
  summary, genre, series and number, first year and a large cover. Asked when Audible isn't sure.
- BookBeat (its app's open search and book API, the Swedish market, which has English and Nordic books too): the
  narrator, length, series and number, genres, publisher, summary and a large cover. Asked when Audible (and Bonnier
  Audio) isn't sure.
- Apple Books (the iTunes Search API, about 20 searches a minute): a large cover, a summary, the release.
- The Warhammer 40k Wiki (Fandom's MediaWiki API) for Black Library's books and audio dramas: first release,
  author, performers, series. Black Library's own site and Lexicanum sit behind a human check, so not those.
- Wikidata: the year a book was first published (its publication date); Open Library's, when Wikidata hasn't the
  book and it's the same author's and a year that can be.

``identify`` asks them in that order and puts the answers together (``Found``)."""

import difflib
import html
import logging
import re
import threading
import time
import unicodedata
import urllib.parse
from dataclasses import dataclass, field

import httpx

from .. import enrich

log = logging.getLogger("muzix.audiobook")
TIMEOUT = 20
_gap = {"audible": 0.3, "audnexus": 0.3, "bonnier": 0.5, "bookbeat": 0.3, "apple": 3.2, "wiki": 0.4, "openlibrary": 0.5, "wikidata": 1.0}
_last: dict[str, float] = {}
_lock = threading.Lock()
WARHAMMER = re.compile(r"warhammer|horus heresy|black library|siege of terra|space marine|gotrek|eisenhorn|ravenor|"
                       r"gaunt'?s ghosts|ciaphas cain|age of sigmar|necromunda|primarchs|40,?000|\b40k\b", re.I)


def _client() -> httpx.Client:
    return httpx.Client(headers={"User-Agent": enrich.UA}, timeout=TIMEOUT, follow_redirects=True)


def _get(source: str, url: str, params: dict | None = None, page: bool = False):
    """A JSON answer (or a page's text), or None. Each source is asked no faster than it allows."""
    for attempt in range(3):
        with _lock:                         # this source's next turn, waited for outside the lock: the others go meanwhile
            turn = max(time.monotonic(), _last.get(source, 0) + _gap[source])
            _last[source] = turn
        if turn > time.monotonic():
            time.sleep(turn - time.monotonic())
        try:
            with _client() as c:
                r = c.get(url, params=params)
            if r.status_code in (429, 503):
                time.sleep(5 * (attempt + 1))
                continue
            if r.status_code >= 400:
                return None
            return r.text if page else r.json()
        except (httpx.HTTPError, ValueError) as e:
            log.info("%s: %s", source, e)
            time.sleep(2 * (attempt + 1))
    return None


def norm(s: str) -> str:
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower()
    s = re.sub(r"\b(the|a|an)\b", " ", s.replace("&", "and"))
    return re.sub(r"[\W_]+", "", s)


def sim(a: str, b: str) -> float:
    """How alike two titles or names are, 0..1; one inside the other counts as the same."""
    a, b = norm(a), norm(b)
    if not a or not b:
        return 0.0
    if (a in b or b in a) and min(len(a), len(b)) > 3:
        return 1.0
    return difflib.SequenceMatcher(None, a, b).ratio()


def bare_title(t: str) -> str:
    """A shop's title without what shops add: (Unabridged), ": The Horus Heresy, Book 3", "Star Wars: ", which
    edition it is ("(Narrated by Stephen Fry)", "(Full-Cast Edition)": the series says that)."""
    t = re.sub(r"\s*[\[(](unabridged|abridged|dramati[sz]ed adaptation)[\])]", "", t or "", flags=re.I)
    t = re.sub(r"\s*\((narrated|read|performed) by [^)]*\)|\s*\(full[- ]cast( audio)?( edition)?\)", "", t, flags=re.I)
    t = re.sub(r"\s*\((audio drama|novel|novella|short story|anthology|audiobook|audio book)\)\s*$", "", t, flags=re.I)
    t = re.sub(r"[:,]\s*(the )?horus heresy.*$|[:,]\s*(a )?warhammer( 40,000)?.*$|[:,]\s*star wars\b.*$", "", t, flags=re.I)
    t = re.sub(r"^star wars:\s*", "", t, flags=re.I)
    return re.sub(r"\s+", " ", t).strip(" -:,")


# ---------------------------------------------------------------- one book, from any source

SOURCES = {"audible": "Audible", "bonnier": "Bonnier Audio", "bookbeat": "BookBeat", "apple": "Apple Books",
           "wiki": "Warhammer 40k Wiki"}


def book(source: str, id: str, **kw) -> dict:
    """A source's book, alike for every source: what identify() takes and "Pick the right book" lists."""
    return {"source": source, "id": str(id), "asin": "", "url": "", "title": "", "subtitle": "", "authors": [],
            "narrators": [], "runtime": 0, "release": "", "year": "", "format": "", "publisher": "", "series": [],
            "categories": [], "image": "", "language": "", "summary": "", **kw}


# a disc's label and nothing else ("CD3", "Disc 2", "CD1-CD9"): no book's title, not to be looked for
DISC_LABEL = re.compile(r"^\s*(cd|disc|disk)\s*[-_.]?\s*\d+(\s*[-–]\s*((cd|disc|disk)\s*[-_.]?\s*)?\d+)?\s*$", re.I)


def split_by(t: str) -> tuple[str, str]:
    """"Mordets praktik av Kerstin Ekman", "Mrs Dalloway by Virginia Woolf" → (title, author); ("", "") if it isn't."""
    m = re.match(r"^(.+?)\s+(?:av|by)\s+((?:[A-ZÅÄÖÆØÉ][\w'.-]*\s+){1,3}[A-ZÅÄÖÆØÉ][\w'.-]+)$", (t or "").strip())
    return (m.group(1).strip(" -:,"), m.group(2).strip()) if m else ("", "")


# ---------------------------------------------------------------- Audible

GROUPS = "contributors,product_attrs,product_desc,product_extended_attrs,media,series,category_ladders"
AUDIBLE_LINK = re.compile(r"audible\.([a-z.]+)/pd/(?:[^/?#]+/)?([A-Z0-9]{10})\b|^\s*(?:([a-z]{2}):)?(B0[0-9A-Z]{8})\s*$", re.I)
# Audible's stores: the US one first; the UK one too when no US book is as long as ours, for a British edition the US
# store has under another title ("Philosopher's Stone (Full-Cast Edition)" is "Sorcerer's Stone" there)
STORES = {"us": "audible.com", "uk": "audible.co.uk", "ca": "audible.ca", "au": "audible.com.au", "de": "audible.de"}
STORE_OF = {d: k for k, d in STORES.items()}


def audible_search(title: str, author: str = "", keywords: str = "", store: str = "us") -> list[dict]:
    params = {"num_results": 10, "products_sort_by": "Relevance", "response_groups": GROUPS, "image_sizes": "1215,500"}
    if keywords:
        params["keywords"] = keywords
    else:
        params["title"] = title
        if author:
            params["author"] = author
    d = _get("audible", f"https://api.{STORES[store]}/1.0/catalog/products", params) or {}
    return [_audible_slim(p, store) for p in d.get("products", []) if p.get("asin")]


def audible_get(asin: str, store: str = "us") -> dict | None:
    d = _get("audible", f"https://api.{STORES[store]}/1.0/catalog/products/{asin}",
             {"response_groups": GROUPS, "image_sizes": "1215,500"}) or {}
    return _audible_slim(d["product"], store) if d.get("product", {}).get("asin") else None


def _audible_slim(p: dict, store: str = "us") -> dict:
    imgs = p.get("product_images") or {}
    return book(
        "audible", p["asin"] if store == "us" else f"{store}:{p['asin']}", asin=p["asin"], store=store,
        url=f"https://www.{STORES[store]}/pd/{p['asin']}",
        title=p.get("title") or "", subtitle=p.get("subtitle") or "",
        authors=[a["name"] for a in p.get("authors") or [] if "translator" not in a["name"].lower()],
        narrators=[n["name"] for n in p.get("narrators") or []],
        runtime=(p.get("runtime_length_min") or 0) * 60, release=p.get("release_date") or "",
        format=p.get("format_type") or "", publisher=p.get("publisher_name") or "",
        series=[(s.get("title") or "", s.get("sequence") or "") for s in p.get("series") or []],
        categories=[[c["name"] for c in lad.get("ladder", [])] for lad in p.get("category_ladders") or []],
        image=imgs.get("1215") or imgs.get("500") or "", language=(p.get("language") or "").lower(),
        summary=p.get("publisher_summary") or p.get("merchandising_summary") or "",
    )


def audible_chapters(asin: str, store: str = "us") -> dict | None:
    """{"runtime": s, "chapters": [{"start": s, "title"}]} for the Audible recording, from Audnexus."""
    d = _get("audnexus", f"https://api.audnex.us/books/{asin}/chapters", {"region": store} if store != "us" else None)
    if not d or not d.get("chapters"):
        return None
    return {"runtime": d.get("runtimeLengthSec") or 0,
            "chapters": [{"start": c["startOffsetMs"] / 1000, "title": c["title"]} for c in d["chapters"]]}


# ---------------------------------------------------------------- Bonnier Audio

BONNIER = "https://www.bonnieraudio.se"
BONNIER_SEARCH = "https://data.bonnierforlagen.se/api/v1/public/works/search/"
BONNIER_BOOK = re.compile(r"bonnieraudio\.se/bocker/(\d+)", re.I)


def _with_subtitle(t: str) -> tuple[str, str]:
    """"Konsten att läsa tankar : hur du förstår ..." → (title, subtitle)."""
    title, _, sub = html.unescape(t or "").partition(" : ")
    return title.strip(), sub.strip()


def bonnier_search(q: str) -> list[dict]:
    """Bonnier Audio's books for a title: its search takes a title, or a surname and a title, not a full name. Brief:
    no narrator or length (those are on the book's page, bonnier_get)."""
    d = _get("bonnier", BONNIER_SEARCH, {"main_publisher": 0, "site_type": "audio_site", "site_domain": "www.bonnieraudio.se",
                                         "page": 1, "limit": 10, "s": q}) or {}
    data = d.get("data") if isinstance(d, dict) else None
    out = []
    for it in data.get("items", []) if isinstance(data, dict) else []:
        if not it.get("id") or not it.get("bookPath"):
            continue
        title, sub = _with_subtitle(it.get("title", ""))
        out.append(book("bonnier", it["id"], url=BONNIER + it["bookPath"], title=title, subtitle=sub,
                        authors=[a["name"] for a in it.get("authors") or [] if a.get("name")],
                        release=it.get("publishingDate") or "", language="swedish", publisher="Bonnier Audio",
                        image=re.sub(r"/bokbilder/[a-z]/", "/bokbilder/g/", it.get("coverImage") or "")))
    return out


def _text(v: str) -> str:
    v = re.sub(r"<\s*br\s*/?>", "\n", v or "", flags=re.I)
    v = html.unescape(re.sub(r"<[^>]+>", "", v))
    v = re.sub(r"\n[ \t]+|[ \t]+\n", "\n", re.sub(r"[ \t]+", " ", v))
    return re.sub(r"\n{3,}", "\n\n", v).strip()


def _section(page: str, cls: str) -> str:
    """The first <section class="cls"> (the page has each twice, for wide and narrow screens)."""
    m = re.search(rf'<section class="{re.escape(cls)}[^"]*">(.*?)</section>', page, re.S)
    return m.group(1) if m else ""


def bonnier_book(page: str, url: str) -> dict | None:
    """A Bonnier Audio book's page read."""
    m = re.search(r"<h1[^>]*>(.*?)</h1>", page, re.S)
    if not m:
        return None
    title, sub = _with_subtitle(_text(m.group(1)))
    intro = re.search(r'class="book__content__intro__author"(.*?)</div>', page, re.S)
    authors = [_text(a) for a in re.findall(r"<a [^>]*>(.*?)</a>", intro.group(1) if intro else "", re.S)]
    facts: dict[str, str] = {}
    for part in (_section(page, "book__content__facts"), _section(page, "book__content__details")):
        for k, v in re.findall(r"<strong>\s*([^<:]+?)\s*:\s*</strong>(.*?)(?=<strong>|</p>|<br)", part, re.S):
            facts.setdefault(k.strip(), _text(v))
    played = facts.get("Speltid", "")
    h, mins = re.search(r"(\d+)\s*h", played), re.search(r"(\d+)\s*min", played)
    series, vol = facts.get("Serie", ""), ""
    shelf = re.search(r"Boken ingår i serien.*?</h2>(.*?)</section>", page, re.S)
    own = BONNIER_BOOK.search(url)
    if series and shelf and own:             # the series' books are listed in order
        ids = list(dict.fromkeys(re.findall(r"/bocker/(\d+)/", shelf.group(1))))
        vol = str(ids.index(own.group(1)) + 1) if own.group(1) in ids else ""
    year = re.search(r"(19|20)\d\d", facts.get("Originalutgåvans utgivningsår", "") or facts.get("Utgivningsdag", ""))
    image = re.search(r'<meta property="og:image" content="([^"]+)"', page)
    return book(
        "bonnier", own.group(1) if own else url, url=url, title=title, subtitle=sub, authors=authors,
        narrators=[n.strip() for n in re.split(r",|&|\boch\b", facts.get("Uppläsare", "")) if n.strip()],
        runtime=(int(h.group(1)) * 3600 if h else 0) + (int(mins.group(1)) * 60 if mins else 0),
        release=facts.get("Utgivningsdag", ""), year=year.group(0) if year else "", publisher="Bonnier Audio",
        series=[(series, vol)] if series else [],
        categories=[[c] for c in (facts.get("Genre", ""), facts.get("Thema-kod", "")) if c],
        image=image.group(1) if image else "", language="swedish", summary=_text(_section(page, "book__content__excerpt")),
    )


def bonnier_get(url: str) -> dict | None:
    """A Bonnier Audio book by its page (https://www.bonnieraudio.se/bocker/155255/mordets-praktik/) or number."""
    m = BONNIER_BOOK.search(url or "") or re.fullmatch(r"\s*(\d+)\s*", url or "")
    if not m:
        return None
    url = url if BONNIER_BOOK.search(url) and url.startswith("http") else f"{BONNIER}/bocker/{m.group(1)}/"
    page = _get("bonnier", url, page=True)
    return bonnier_book(page, url) if page else None


def bonnier_find(titles: list[str], authors: list[str] = (), most: int = 5) -> list[dict]:
    """Bonnier Audio's books for the first of ``titles`` it has any for, the likeliest first, read from their pages."""
    hits: dict[str, dict] = {}
    for t in [t for t in dict.fromkeys(titles) if t]:
        for h in bonnier_search(t):
            hits.setdefault(h["id"], h)
        if hits:
            break

    def likely(h):
        ts = max((sim(h["title"], t) for t in titles if t), default=0)
        au = any(sim(a, b) > 0.8 for a in authors for b in h["authors"])
        return ts + au * 0.5

    out = []
    for h in sorted(hits.values(), key=lambda h: -likely(h))[:most]:
        p = bonnier_get(h["url"])
        if p:
            p["authors"], p["image"] = p["authors"] or h["authors"], p["image"] or h["image"]
            out.append(p)
    return out


def bonnier_lookup(g: "Guess") -> tuple[dict, bool] | None:
    """The Bonnier Audio book a guess is, and whether that's sure (as for Audible: the title, an author, the length)."""
    titles = [g.title] + g.titles[:2]
    near = [h for h in bonnier_find(titles, g.authors, most=3)
            if max((sim(h["title"], t) for t in titles if t), default=0) >= 0.8]
    ranked = sorted(((_score(p, g), p) for p in near), key=lambda x: -x[0][0])
    if not ranked or ranked[0][0][0] < 0.7 or ranked[0][0][1] < 0.6:
        return None
    return ranked[0][1], ranked[0][0][0] >= 0.8


# ---------------------------------------------------------------- BookBeat

BOOKBEAT_SEARCH = "https://search-api.bookbeat.com/api/appsearch/books"
BOOKBEAT_BOOK = "https://edge.bookbeat.com/api/books/46/{}"         # 46: the Swedish market's
BOOKBEAT_LINK = re.compile(r"bookbeat\.(?:com|se)/(?:[a-z]{2}/)?book/(?:[^/?#]*-)?(\d+)", re.I)


def _bookbeat_cover(url: str) -> str:
    """The cover 1400 px wide (the search gives it 400)."""
    return re.sub(r"\?.*$", "", url) + "?w=1400" if url else ""


def _bookbeat_people(people: list, role: str) -> list[str]:
    return [p["displayname"].strip() for p in people or [] if p.get("role") == role and (p.get("displayname") or "").strip()]


def _bookbeat_series(s: dict | None, title: str = "") -> list[tuple[str, str]]:
    """{"name": "Fjällbacka", "partnumber": 1, "displaypartnumber": "1"} → [("Fjällbacka", "1")]; a book in parts
    ("Wind and Truth (1 of 5)", displayed as 5.1) is the series' 5th."""
    if not s or not (s.get("name") or "").strip():
        return []
    shown = "" if re.search(r"\(\d+ of \d+\)", title) else s.get("displaypartnumber")
    return [(s["name"].strip(), str(shown or s.get("partnumber") or ""))]


def bookbeat_search(q: str, author: str = "") -> list[dict]:
    """BookBeat's audiobooks for a title (a title and a name together find nothing; ``author``, a full name, narrows
    it). Brief: no length, publisher or genres (those are bookbeat_get's)."""
    params = {"query": q, "market": "Sweden", "kid": "False", "format": "AudioBook", "v": 20, "offset": 0, "limit": 10}
    if author:
        params["author"] = author
    d = _get("bookbeat", BOOKBEAT_SEARCH, params) or {}
    items = (d.get("_embedded") or {}).get("books") if isinstance(d, dict) else None
    out = []
    for it in items or []:
        if not it.get("id") or not it.get("title") or not it.get("audiobookisbn"):
            continue
        title, sub = _with_subtitle(it["title"])
        people = (it.get("_embedded") or {}).get("contributors") or []
        out.append(book("bookbeat", it["id"], url=it.get("shareurl") or f"https://www.bookbeat.com/se/book/{it['id']}",
                        title=title, subtitle=sub,
                        authors=_bookbeat_people(people, "bb-author") or [a for a in [(it.get("author") or "").strip()] if a],
                        narrators=_bookbeat_people(people, "bb-narrator"), release=(it.get("published") or "")[:10],
                        language=(it.get("language") or "").lower(), series=_bookbeat_series(it.get("series"), it["title"]),
                        format=(it.get("contenttypetags") or [""])[0], image=_bookbeat_cover(it.get("image") or ""),
                        summary=_text(it.get("description") or "")))
    return out


def bookbeat_book(d: dict) -> dict | None:
    """A BookBeat book as its book API has it."""
    if not isinstance(d, dict) or not d.get("id") or not d.get("title"):
        return None
    audio = next((e for e in d.get("editions") or [] if (e.get("format") or "").lower() == "audiobook"), {})
    people = audio.get("contributors") or []

    def split(v):                   # "Kerstin Ekman, Eva X" (the names when an edition doesn't list its people)
        return [n.strip() for n in re.split(r",|&", v or "") if n.strip()]

    title, sub = _with_subtitle(d["title"])
    year = str(d.get("originalpublishyear") or "")
    return book(
        "bookbeat", d["id"], url=d.get("shareurl") or f"https://www.bookbeat.com/se/book/{d['id']}",
        title=title, subtitle=(d.get("subtitle") or "").strip() or sub,
        authors=_bookbeat_people(people, "bb-author") or split(d.get("author")),
        narrators=_bookbeat_people(people, "bb-narrator") or split(d.get("narrator")),
        runtime=int(d.get("audiobooklength") or 0), release=(audio.get("published") or d.get("published") or "")[:10],
        year=year if re.fullmatch(r"(1[0-9]|20)\d\d", year) else "", format=(d.get("contenttypetags") or [""])[0],
        publisher=(audio.get("publisher") or "").strip(), series=_bookbeat_series(d.get("series"), d["title"]),
        # its genres in English ("Crime Novels"), as Audible's are put into ours (place.CATEGORY)
        categories=[[n] for g in d.get("genres") or [] if (n := (g.get("nonTranslatedTitle") or g.get("name") or "").strip())],
        image=_bookbeat_cover(d.get("cover") or ""), language=(d.get("language") or "").lower(),
        summary=_text(d.get("summary") or d.get("shortSummary") or ""),
    )


def bookbeat_get(id: str) -> dict | None:
    """A BookBeat book by its number or its page (https://www.bookbeat.com/se/book/mordets-praktik-196)."""
    m = BOOKBEAT_LINK.search(id or "") or re.fullmatch(r"\s*(\d+)\s*", id or "")
    return bookbeat_book(_get("bookbeat", BOOKBEAT_BOOK.format(m.group(1))) or {}) if m else None


def bookbeat_find(titles: list[str], authors: list[str] = (), most: int = 5) -> list[dict]:
    """BookBeat's audiobooks for the first of ``titles`` it has any for (by an author's name first, then anyone's),
    the likeliest first, read in full."""
    hits: dict[str, dict] = {}
    for t in [t for t in dict.fromkeys(titles) if t]:
        for a in [a for a in authors[:2] if a] + [""]:
            for h in bookbeat_search(t, a):
                hits.setdefault(h["id"], h)
            if hits:
                break
        if hits:
            break

    def likely(h):
        ts = max((sim(bare_title(h["title"]), t) for t in titles if t), default=0)
        au = any(sim(a, b) > 0.8 for a in authors for b in h["authors"])
        return ts + au * 0.5

    out = []
    for h in sorted(hits.values(), key=lambda h: -likely(h))[:most]:
        p = bookbeat_get(h["id"])
        if p:
            p["image"], p["series"] = p["image"] or h["image"], p["series"] or h["series"]
            out.append(p)
    return out


def bookbeat_lookup(g: "Guess") -> tuple[dict, bool] | None:
    """The BookBeat book a guess is, and whether that's sure: the title, an author and (when both are known) a length
    within a tenth; in the guess's language, when it has one (BookBeat has a book's translations too)."""
    titles = [g.title] + g.titles[:2]
    near = [h for h in bookbeat_find(titles, g.authors, most=3)
            if max((sim(bare_title(h["title"]), t) for t in titles if t), default=0) >= 0.8
            and (not g.language or not h["language"] or h["language"][:2] == g.language[:2])]
    ranked = sorted(((_score(p, g), p) for p in near), key=lambda x: -x[0][0])
    if not ranked or ranked[0][0][0] < 0.7 or ranked[0][0][1] < 0.6:
        return None
    (score, _), p = ranked[0]
    longer = max(p["runtime"], g.duration)
    return p, score >= 0.8 and (not p["runtime"] or not g.duration or abs(p["runtime"] - g.duration) <= 0.1 * longer)


# ---------------------------------------------------------------- Apple Books

APPLE_LINK = re.compile(r"(?:books|itunes)\.apple\.com/(?:([a-z]{2})/)?[^?#]*?/id(\d+)", re.I)
APPLE_STORES = ("us", "se")          # the Swedish store has books the American one hasn't (and Swedish ones)


def _apple_slim(r: dict, country: str) -> dict:
    art = r.get("artworkUrl100") or ""
    return book("apple", f"{country}:{r['collectionId']}", url=(r.get("collectionViewUrl") or "").split("?")[0],
                title=r.get("collectionName") or "",
                authors=[a.strip() for a in re.split(r",|&", r.get("artistName") or "") if a.strip()],
                release=(r.get("releaseDate") or "")[:10], categories=[[r["primaryGenreName"]]] if r.get("primaryGenreName") else [],
                image=re.sub(r"/\d+x\d+bb\.(jpg|png)$", "/1400x1400bb.jpg", art) if art else "",
                summary=r.get("description") or "")


def apple_list(q: str, country: str = "us") -> list[dict]:
    d = _get("apple", "https://itunes.apple.com/search", {"term": q, "media": "audiobook", "entity": "audiobook",
                                                          "limit": 10, "country": country}) or {}
    return [_apple_slim(r, country) for r in d.get("results", []) if r.get("collectionId")]


def apple_get(id: str) -> dict | None:
    """An Apple Books audiobook by "se:744991348" (store:number) or its page."""
    m = APPLE_LINK.search(id or "")
    country, num = (m.group(1) or "us", m.group(2)) if m else (id.partition(":")[0] if ":" in id else "us", id.rpartition(":")[2])
    if not num.isdigit():
        return None
    for c in dict.fromkeys([country.lower(), *APPLE_STORES]):
        d = _get("apple", "https://itunes.apple.com/lookup", {"id": num, "country": c}) or {}
        r = next((r for r in d.get("results", []) if r.get("collectionId")), None)
        if r:
            return _apple_slim(r, c)
    return None


def apple_search(title: str, author: str = "") -> dict | None:
    """The Apple Books audiobook a title (and author) is, from the American store."""
    best = None
    for p in apple_list(f"{title} {author}".strip()):
        ts = sim(bare_title(p["title"]), title)
        au = max((sim(a, author) for a in p["authors"]), default=0) if author else 0
        score = ts * 0.7 + (au > 0.8) * 0.3
        if ts >= 0.8 and (best is None or score > best[0]):
            best = (score, p)
    return best[1] if best else None


# ---------------------------------------------------------------- the Warhammer 40k Wiki

WIKI = "https://warhammer40k.fandom.com/api.php"
WIKI_LINK = re.compile(r"warhammer40k\.fandom\.com/wiki/([^?#]+)", re.I)
KINDS = ["Audio Drama", "Novel", "Short Story", "Novella", "Anthology", "Audiobook", "Audio Book"]


def _unwiki(v: str) -> str:
    v = re.sub(r"<ref.*?(</ref>|/>)", "", v or "", flags=re.S)
    v = re.sub(r"\[\[File:[^\]]*\]\]", "", v)
    v = re.sub(r"\[\[(?:[^|\]]*\|)?([^\]]*)\]\]", r"\1", v)
    v = re.sub(r"<br\s*/?>", ", ", v)
    v = re.sub(r"<[^>]+>|'{2,}|\{\{[^}]*\}\}", "", v)
    return re.sub(r"\s+", " ", v).strip(" ,")


def infobox(text: str) -> dict:
    """The fields of a page's book infobox ({{Audiobook}}, {{Infobox book}} ...)."""
    text = text or ""
    m = re.search(r"\{\{\s*(Audiobook|Book|Novel|Anthology|Audio ?Drama|Infobox[^|\n]*)", text, re.I)
    if not m or not re.search(r"audio|book|novel|anthology", m.group(1), re.I):
        return {}
    depth, i = 0, m.start()
    while i < len(text) - 1:
        if text[i:i + 2] == "{{":
            depth, i = depth + 1, i + 2
        elif text[i:i + 2] == "}}":
            depth, i = depth - 1, i + 2
            if depth == 0:
                break
        else:
            i += 1
    body = text[m.end():i - 2]
    parts, cur, d = [], "", 0
    for ch in body:                                # | outside [[ ]] and {{ }} separates the fields
        d += ch in "[{"
        d -= ch in "]}"
        if ch == "|" and d == 0:
            parts.append(cur)
            cur = ""
        else:
            cur += ch
    parts.append(cur)
    box = {"template": m.group(1).strip()}
    for part in parts:
        if "=" in part:
            k, v = part.split("=", 1)
            box[k.strip().lower().replace(" ", "_")] = _unwiki(v)
    box.setdefault("title", box.get("title1") or box.get("name") or "")
    return box


def _wiki_pages(title: str) -> list[str]:
    """The wiki's pages that may be the book: its title as it is and with a kind, then its search's."""
    q = _get("wiki", WIKI, {"action": "query", "titles": "|".join([title] + [f"{title} ({k})" for k in KINDS]),
                            "redirects": 1, "format": "json"}) or {}
    pages = [p["title"] for p in q.get("query", {}).get("pages", {}).values() if "missing" not in p]
    s = _get("wiki", WIKI, {"action": "query", "list": "search", "srsearch": title, "srlimit": 8, "format": "json"}) or {}
    return pages + [x["title"] for x in s.get("query", {}).get("search", []) if x["title"] not in pages]


def _wiki_box(page: str) -> dict:
    p = _get("wiki", WIKI, {"action": "parse", "page": page, "prop": "wikitext", "format": "json", "redirects": 1}) or {}
    return infobox(p.get("parse", {}).get("wikitext", {}).get("*", ""))


def _wiki_minutes(box: dict) -> int:
    hours = re.search(r"(\d+)\s*(hours?|hrs?)", box.get("length", ""), re.I)
    mins = re.search(r"(\d+)\s*min", box.get("length", ""), re.I)
    return (int(hours.group(1)) * 60 if hours else 0) + (int(mins.group(1)) if mins else 0)


def _wiki_slim(page: str, box: dict) -> dict:
    year = re.search(r"(19|20)\d\d", box.get("release_date") or box.get("released") or box.get("published") or "")
    narrators = box.get("performer") or box.get("narrator") or box.get("narrated_by") or ""
    series = re.sub(r"\s*\((novels|series)\)$", "", box.get("series", ""), flags=re.I)
    author = box.get("author", "")
    return book("wiki", page, url="https://warhammer40k.fandom.com/wiki/" + page.replace(" ", "_"),
                title=box["title"] or page, publisher="Black Library", language="english",
                authors=[] if author.lower().startswith("various") else
                [a.strip() for a in re.split(r",|\band\b|&", author) if a.strip()][:3],
                narrators=[n.strip() for n in re.split(r",|\band\b", narrators) if n.strip()][:6],
                runtime=_wiki_minutes(box) * 60, year=year.group(0) if year else "",
                series=[] if re.match(r"^(n/?a|none|various)$", series, re.I) or not series else [(series, "")])


def wiki_list(title: str) -> list[dict]:
    """The wiki's books for a title, read from their pages."""
    out = []
    for page in _wiki_pages(title)[:8]:
        if max(sim(re.sub(r"\s*\([^)]*\)$", "", page), title), sim(page, title)) < 0.6:
            continue
        box = _wiki_box(page)
        if box:
            out.append(_wiki_slim(page, box))
    return out


def wiki_get(page: str) -> dict | None:
    m = WIKI_LINK.search(page or "")
    if m:
        page = urllib.parse.unquote(m.group(1)).replace("_", " ")
    box = _wiki_box(page) if page else {}
    return _wiki_slim(page, box) if box else None


def wiki_lookup(title: str, author: str = "", minutes: int = 0) -> dict | None:
    best = None
    for page in _wiki_pages(title)[:10]:
        if max(sim(re.sub(r"\s*\([^)]*\)$", "", page), title), sim(page, title)) < 0.8:
            continue
        box = _wiki_box(page)
        if not box:
            continue
        au = sim(box.get("author", ""), author) if author else 0.5
        length = _wiki_minutes(box)
        close = bool(length and minutes and abs(length - minutes) <= max(15, 0.2 * minutes))
        audio = "audio" in (box.get("type", "") + page + box["template"]).lower()
        score = sim(box["title"] or page, title) * 0.5 + (au > 0.8) * 0.3 + close * 0.1 + (audio == (minutes < 300)) * 0.1
        if best is None or score > best[0]:
            best = (score, page, box)
    if not best or best[0] < 0.6:
        return None
    score, page, box = best
    w = _wiki_slim(page, box)
    return {"page": page, "title": w["title"], "author": box.get("author", ""), "year": w["year"],
            "narrators": w["narrators"], "series": w["series"][0][0] if w["series"] else ""}


# ---------------------------------------------------------------- the year first published

WIKIDATA = "https://query.wikidata.org/sparql"
# the works Wikidata's search finds for a title, with an author and a publication date
WORKS = """SELECT ?label ?author ?date WHERE {
  SERVICE wikibase:mwapi { bd:serviceParam wikibase:endpoint "www.wikidata.org"; wikibase:api "EntitySearch";
                           mwapi:search "%s"; mwapi:language "%s". ?item wikibase:apiOutputItem mwapi:item. }
  ?item wdt:P50 ?a; wdt:P577 ?date.
  ?a rdfs:label ?author. FILTER(lang(?author) = "%s")
  ?item rdfs:label ?label. FILTER(lang(?label) = "%s")
} LIMIT 30"""


def wikidata_year(title: str, author: str, lang: str = "en") -> str:
    """The year Wikidata says a book (that title, by that author) was first published, or ""."""
    q = re.sub(r'["\\]', " ", title)
    d = _get("wikidata", WIKIDATA, {"query": WORKS % (q, lang, lang, lang), "format": "json"}) or {}
    years = [int(b["date"]["value"][:4]) for b in (d.get("results") or {}).get("bindings", [])
             if norm(b["label"]["value"]) == norm(title) and sim(b["author"]["value"], author) > 0.8
             and b["date"]["value"][:4].isdigit()]
    return str(min(years)) if years else ""


def first_published(title: str, author: str, lang: str = "") -> str:
    """The year a book was first published: Wikidata's, else Open Library's when it's the same author's and from 1800 on
    (Open Library has Interview with the Vampire from 1672, Blood Canticle from 1998)."""
    year = wikidata_year(title, author, "sv" if (lang or "")[:2] in ("sv", "sw") else "en")
    if year:
        return year
    d = _get("openlibrary", "https://openlibrary.org/search.json",
             {"title": title, "author": author, "fields": "title,first_publish_year,author_name", "limit": 5}) or {}
    years = [x["first_publish_year"] for x in d.get("docs", [])[:3]
             if x.get("first_publish_year") and sim(x.get("title", ""), title) > 0.8
             and any(sim(a, author) > 0.8 for a in x.get("author_name") or [])
             and 1800 <= x["first_publish_year"] <= time.gmtime().tm_year]   # it's for books Wikidata hasn't
    return str(min(years)) if years else ""


# ---------------------------------------------------------------- all together

@dataclass
class Guess:
    """What a book's folder and files say about it."""
    title: str = ""
    titles: list = field(default_factory=list)       # other ways to put it (the album tag, the file name)
    authors: list = field(default_factory=list)
    narrator: str = ""
    series: str = ""
    vol: str = ""
    year: str = ""
    asin: str = ""
    duration: float = 0
    language: str = ""
    keywords: str = ""              # what the upload's other books are (theme_of): "Star Wars", for one no tag names


@dataclass
class Found:
    title: str
    authors: list
    narrators: list
    series: str = ""
    vol: str = ""
    year: str = ""
    subtitle: str = ""
    language: str = ""
    description: str = ""
    publisher: str = ""
    asin: str = ""
    categories: list = field(default_factory=list)
    images: list = field(default_factory=list)       # cover addresses, the best first
    chapters: dict | None = None                     # Audible's, for the same recording
    warhammer: bool = False
    sources: list = field(default_factory=list)
    sure: bool = False
    context: list = field(default_factory=list)      # the source's title and series names, for theme_of


UMBRELLA = re.compile(r"^(warhammer( 40,000)?|star wars|star wars: legends|the cosmere|wizarding world.*)$", re.I)


def vol_text(v: str) -> str:
    v = (v or "").strip()
    if not re.match(r"^\d+(\.\d+)?$", v):
        return ""
    return v.rstrip("0").rstrip(".") if "." in v else str(int(v))


def _score(p: dict, g: Guess) -> tuple[float, float]:
    titles = [g.title] + g.titles
    ts = max((sim(bare_title(p["title"]), t) for t in titles if t), default=0)
    names = p["authors"] + p["narrators"]
    # what the upload's other books are stands in for an author no tag names, for a book about as long as ours
    themed = g.keywords and in_theme([p["title"], p["subtitle"], *(s[0] for s in p["series"])], g.keywords) and \
        (not p["runtime"] or not g.duration or abs(p["runtime"] - g.duration) <= 0.3 * max(p["runtime"], g.duration))
    au = 1.0 if any(sim(a, n) > 0.8 for a in g.authors for n in names) or themed else 0.0
    dur = 1 - min(1, abs(p["runtime"] - g.duration) / max(g.duration, 1)) if p["runtime"] and g.duration else 0.3
    return ts * 0.55 + au * 0.25 + dur * 0.2, ts


def search(source: str, q: str, author: str = "") -> list[dict]:
    """One source's books for a search ("Mordets praktik av Kerstin Ekman" is looked for as that, then as "Mordets
    praktik" by her), or the book a link to it is (a link to another source's: nothing)."""
    q, author = (q or "").strip(), (author or "").strip()
    if re.match(r"^(https?://|www\.)", q, re.I) or AUDIBLE_LINK.search(q):
        p = get(source, q)
        return [p] if p else []
    title, by = split_by(q)
    for q, author in [(q, author)] + ([(title, by)] if title else []):
        hits = _search(source, q, author)
        if hits:
            return hits
    return []


def _search(source: str, q: str, author: str) -> list[dict]:
    if source == "audible":
        return audible_search(q, author) or audible_search("", keywords=f"{q} {author}".strip())
    if source == "bonnier":
        return bonnier_find([q], [author] if author else [])
    if source == "bookbeat":
        return bookbeat_find([q], [author] if author else [])
    if source == "apple":
        out: dict[str, dict] = {}
        for c in APPLE_STORES:
            for p in apple_list(f"{q} {author}".strip(), c):
                out.setdefault(p["id"].partition(":")[2], p)
        return list(out.values())
    if source == "wiki":
        return wiki_list(q)
    return []


def get(source: str, id: str) -> dict | None:
    """A source's book by what search() gave as its id, or by a link to it."""
    id = (id or "").strip()
    if source == "audible":
        m = AUDIBLE_LINK.search(id)
        if m and m.group(2):                # a link: the store is its site's
            store, asin = STORE_OF.get("audible." + m.group(1).lower(), "us"), m.group(2)
        else:                               # an ASIN, "uk:B0F14RFHS6" for one in the UK store
            m = re.fullmatch(r"(?:([a-z]{2}):)?([A-Z0-9]{10})", id, re.I)
            if not m:
                return None
            store, asin = (m.group(1) or "us").lower(), m.group(2)
        return audible_get(asin.upper(), store if store in STORES else "us")
    if source == "bonnier":
        return bonnier_get(id)
    if source == "bookbeat":
        return bookbeat_get(id) if BOOKBEAT_LINK.search(id) or re.fullmatch(r"\d+", id) else None
    if source == "apple":
        return apple_get(id) if APPLE_LINK.search(id) or re.fullmatch(r"([a-z]{2}:)?\d+", id) else None
    if source == "wiki":
        link = re.match(r"^(https?://|www\.)", id) or AUDIBLE_LINK.search(id)
        return wiki_get(id) if WIKI_LINK.search(id) or not link else None
    return None


def _audible_pick(g: Guess) -> tuple[dict | None, bool]:
    """Audible's book for a guess, and whether it agrees on title and author (and length) enough to be sure."""
    cands: dict[str, dict] = {}
    if g.asin:
        p = audible_get(g.asin)
        if p:
            cands[p["id"]] = p
    for t in [g.title] + g.titles[:1]:
        for a in g.authors[:2] or [""]:
            if t:
                for p in audible_search(t, a):
                    cands.setdefault(p["id"], p)
    if not cands and g.title:
        for p in audible_search("", keywords=f"{g.title} {g.authors[0] if g.authors else ''}".strip()):
            cands.setdefault(p["id"], p)
    if g.keywords:                  # "Crucible" alone is somebody else's; "Crucible Star Wars" is Troy Denning's
        for t in [g.title] + g.titles[:1]:
            if t:
                for p in audible_search("", keywords=f"{t} {g.keywords}"):
                    cands.setdefault(p["id"], p)
    if g.duration and g.title and (not g.language or g.language[:2] == "en") and \
            not any(p["runtime"] and abs(p["runtime"] - g.duration) <= max(120, 0.015 * g.duration) for p in cands.values()):
        for t in [g.title] + g.titles[:1]:
            for a in g.authors[:1] or [""]:
                for p in audible_search(t, a, store="uk"):
                    cands.setdefault(p["id"], p)
    ranked = sorted(((_score(p, g), p) for p in cands.values()
                     if not p["language"] or not g.language or p["language"][:2] == g.language[:2] or p["asin"] == g.asin),
                    key=lambda x: -x[0][0])
    pick = ranked[0][1] if ranked and ranked[0][0][0] >= 0.7 and ranked[0][0][1] >= 0.6 else None
    return pick, bool(pick) and ranked[0][0][0] >= 0.8


THEME_STOP = {"legends", "unabridged", "abridged", "a novel", "novel", "the", "book", "series", "dramatized",
              "dramatized adaptation", "an original novel", "audio drama", "canon", "collection"}


def _segments(s: str) -> set[str]:
    """The parts of a shop's title or series name: "Star Wars: X-Wing - Legends (abridged)" is star wars, x wing."""
    out = set()
    for seg in re.split(r"\s*[:(),\[\]]\s*|\s+[-–]\s+", s or ""):
        w = " ".join(_words(seg))
        if w and w not in THEME_STOP and not re.fullmatch(r"(book|vol|volume|part)?\s*\d+", w):
            out.add(w)
    return out


def theme_of(found: list) -> str:
    """What most of the books an upload's sources were sure of are part of ("star wars" for "Star Wars: The Thrawn
    Trilogy - Legends", "Kenobi: Star Wars Legends" …), for looking for the rest as that too; "" when nothing stands
    out (three of them at least, and two in five)."""
    sure = [f for f in found if f.sure and f.context]
    counts: dict[str, int] = {}
    for f in sure:
        for seg in set().union(*(_segments(c) for c in f.context)):
            counts[seg] = counts.get(seg, 0) + 1
    best = sorted(counts.items(), key=lambda kv: (-kv[1], -len(kv[0])))
    return best[0][0] if best and best[0][1] >= 3 and best[0][1] >= 0.4 * len(sure) else ""


def in_theme(texts: list, theme: str) -> bool:
    """Whether a book's title or series names say it is part of ``theme`` (theme_of)."""
    want = _words(theme)
    for t in texts:
        w = _words(t)
        if want and any(w[i:i + len(want)] == want for i in range(len(w) - len(want) + 1)):
            return True
    return False


def _words(s: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower())


FILLER = {"the", "a", "an", "book", "vol", "volume", "part", "series", "saga", "cycle", "chronicles", "unabridged", "audiobook"}


def around(longer: str, title: str, names: list[str]) -> bool:
    """Whether ``longer`` is ``title`` with only names (the author's, the series'), numbers and the like around it."""
    lw, tw = _words(longer), _words(title)
    known = FILLER | {w for n in names for w in _words(n)}
    for i in range(len(lw) - len(tw) + 1):
        if tw and lw[i:i + len(tw)] == tw:
            rest = lw[:i] + lw[i + len(tw):]
            return bool(rest) and all(w.isdigit() or w in known for w in rest)
    return False


def without_series(title: str, series: list) -> str:
    """A shop's title without its series before it: "The New Jedi Order: Rebel Dreams" (in "Star Wars: The New Jedi
    Order"), "The Thrawn Trilogy, Book 3: The Last Command", "Jedi Quest #2: The Trial of the Jedi"; but "Dune: House
    Atreides" (in "Prelude to Dune") stays."""
    segs = {" ".join(_words(p)) for s in series for p in re.split(r"\s*:\s*|\s+[-–]\s+", s or "")}
    known = {w for s in series for w in _words(s)}
    parts = title.split(":")
    while len(parts) > 1:
        words = _words(parts[0])
        named = [w for w in words if not w.isdigit() and w not in ("book", "vol", "volume", "part")]
        if words and (" ".join(words) in segs or (named != words and named and all(w in known for w in named))):
            parts = parts[1:]
        else:
            break
    return ":".join(parts).strip() or title


def _take(f: Found, g: Guess, pick: dict):
    """What a source's book says, into what's found."""
    f.sources.append(pick["source"])
    f.context = [pick["title"], pick.get("subtitle") or "", *(s[0] for s in pick.get("series") or [])]
    title = without_series(bare_title(pick["title"]), [s[0] for s in pick.get("series") or []])
    short, who = split_by(g.title)
    if short and norm(short) == norm(title) and any(sim(who, a) > 0.8 for a in pick["authors"]):
        f.title = title                     # "Mordets praktik av Kerstin Ekman" was "Mordets praktik" by her
    elif g.title and around(g.title, title, pick["authors"] + g.authors + [s[0] for s in pick["series"]] + [g.series]):
        f.title = title                     # "Anne Rice - Vampire Chronicles 11 - Prince Lestat" is "Prince Lestat"
    # a name already given (a folder like "Vol 5 - 2024 - Wind and Truth") stays, unless it's something else
    elif not g.title or sim(title, g.title) < 0.8:
        f.title = title
    f.authors = pick["authors"][:3] or f.authors
    f.narrators = f.narrators or pick["narrators"]
    f.subtitle, f.publisher, f.asin = pick["subtitle"], pick["publisher"], pick["asin"]
    f.description, f.categories = pick["summary"], pick["categories"]
    f.language = f.language or pick["language"]
    f.year = f.year or pick["year"]
    if pick["image"]:
        f.images.append(pick["image"])
    if not f.series:
        s = [s for s in pick["series"] if s[0] and not UMBRELLA.match(s[0])]
        if s:
            f.series = re.sub(r":\s*warhammer( 40,000| chronicles)?$", "", s[0][0], flags=re.I).strip()
            f.vol = vol_text(s[0][1])
    if pick["source"] == "audible" and pick["runtime"] and g.duration and abs(pick["runtime"] - g.duration) <= 120:
        f.chapters = audible_chapters(pick["asin"], pick.get("store") or "us")


def identify(g: Guess, chosen: dict | None = None) -> Found:
    """The book a guess is, as well as the sources can tell: Audible's, or Bonnier Audio's when Audible isn't sure
    (and the book may be Swedish), or BookBeat's when neither is; ``sure`` when one agrees on title, author and
    length. ``chosen``: the book the admin picked, from any source (search()), taken as sure."""
    f = Found(title=g.title, authors=list(g.authors[:1]), narrators=[g.narrator] if g.narrator else [],
              series=g.series, vol=g.vol, year=g.year, language=g.language)
    if chosen:
        pick, sure = chosen, True
    elif DISC_LABEL.match(g.title):        # all there is to go by is "CD3": anything a source has for that is a guess
        return f
    else:
        pick, sure = _audible_pick(g)
        if not sure and g.title and (not g.language or g.language[:2] == "sw"):
            b = bonnier_lookup(g)
            if b and (b[1] or not pick):
                pick, sure = b
        if not sure and g.title:
            b = bookbeat_lookup(g)
            if b and (b[1] or not pick):
                pick, sure = b
    if pick:
        _take(f, g, pick)
    source = (pick or {}).get("source")
    f.warhammer = source == "wiki" or bool(WARHAMMER.search(" ".join([f.title, f.series, f.publisher, " ".join(g.titles)])))
    author = f.authors[0] if f.authors else ""
    if f.warhammer and source != "wiki":
        w = wiki_lookup(f.title, author, int(g.duration // 60))
        if w:
            f.sources.append("wiki")
            f.year = g.year or w["year"] or f.year
            f.narrators = f.narrators or w["narrators"]
            if not f.series and w["series"]:
                f.series = w["series"]
            if not f.authors and w["author"] and not w["author"].lower().startswith("various"):
                f.authors = [a.strip() for a in re.split(r",|\band\b|&", w["author"]) if a.strip()][:3]
    a = pick if source == "apple" else apple_search(f.title, author)
    if a:
        if "apple" not in f.sources:
            f.sources.append("apple")
        f.description = f.description or a["summary"]
        if a["image"] and a["image"] not in f.images:
            f.images.append(a["image"])
    if not f.year and f.title and author:
        f.year = first_published(f.title, author, f.language)
    if not f.year:
        f.year = ((pick or {}).get("release") or (a or {}).get("release") or "")[:4]
    f.sure = sure or (f.warhammer and "wiki" in f.sources)
    return f
