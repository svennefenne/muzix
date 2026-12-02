"""Database tables."""

from datetime import datetime, timezone

from sqlalchemy import (JSON, Boolean, DateTime, Float, ForeignKey, Integer, String, Text,
                        UniqueConstraint, Index)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .db import Base


def now():
    return datetime.now(timezone.utc)


# ---------------------------------------------------------------- users & settings

class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(primary_key=True)
    username: Mapped[str] = mapped_column(String(64), unique=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    is_admin: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    prefs: Mapped[dict] = mapped_column(JSON, default=dict)   # theme, volume, ...
    # what an admin leaves out for this account (limits.py); None: nothing
    limits: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    # the account's icon: {"color", "letter"} or {"picture": a file in env.AVATAR_DIR}; None: the first letter
    avatar: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    # may make public links (shares.py) to what it can play; an admin can turn it off for the account
    can_share: Mapped[bool] = mapped_column(Boolean, default=True, server_default="1")


class AuthSession(Base):
    __tablename__ = "sessions"
    token: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    last_seen: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    user_agent: Mapped[str] = mapped_column(String(255), default="")
    name: Mapped[str] = mapped_column(String(120), default="", server_default="")   # an app's name for its device
    prefs: Mapped[dict | None] = mapped_column(JSON, nullable=True)   # the device's own settings (api/me.py)
    user: Mapped[User] = relationship()


class Setting(Base):
    __tablename__ = "settings"
    key: Mapped[str] = mapped_column(String(128), primary_key=True)
    value: Mapped[object] = mapped_column(JSON)


class Root(Base):
    """A folder Muzix scans. kind: music | vgm | audiobooks; or peer, holding what another server
    in the Library Network shares (network.py), at path peer:<its id>."""
    __tablename__ = "roots"
    id: Mapped[int] = mapped_column(primary_key=True)
    path: Mapped[str] = mapped_column(String(1024), unique=True)
    kind: Mapped[str] = mapped_column(String(16), default="music")
    name: Mapped[str] = mapped_column(String(255), default="")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    upload_target: Mapped[bool] = mapped_column(Boolean, default=False)
    excludes: Mapped[list] = mapped_column(JSON, default=list)   # sub-paths to skip
    last_scan: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


# ---------------------------------------------------------------- library

class Artist(Base):
    __tablename__ = "artists"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(512), index=True)
    sort_name: Mapped[str] = mapped_column(String(512), default="")
    mbid: Mapped[str] = mapped_column(String(64), default="")
    genre: Mapped[str] = mapped_column(String(128), default="")        # main genre folder
    tags: Mapped[list] = mapped_column(JSON, default=list)             # [[tag, weight], ...]: its genres, as shown
    tags_checked: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # the tags as Last.fm, MusicBrainz or a linked server gave them (None: as `tags`, from before Admin
    # → Tags); `tags` and `other_tags` are them after the admin's rules and this artist's own edits
    source_tags: Mapped[list | None] = mapped_column(JSON, nullable=True)
    tag_edits: Mapped[dict | None] = mapped_column(JSON, nullable=True)    # {"add": [...], "remove": [...]}
    other_tags: Mapped[list | None] = mapped_column(JSON, nullable=True)   # [[tag, weight], ...] in categories shown apart
    image: Mapped[str] = mapped_column(String(1024), default="")
    hidden: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # admin: hidden from everyone
    peer_only: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # only in other servers' libraries
    away: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # only on computers that are off
    __table_args__ = (UniqueConstraint("name", name="uq_artist_name"),)


class Album(Base):
    __tablename__ = "albums"
    id: Mapped[int] = mapped_column(primary_key=True)
    kind: Mapped[str] = mapped_column(String(16), default="music")     # music | vgm
    title: Mapped[str] = mapped_column(String(512))
    artist_id: Mapped[int | None] = mapped_column(ForeignKey("artists.id", ondelete="SET NULL"),
                                                  nullable=True, index=True)
    artist_name: Mapped[str] = mapped_column(String(512), default="")
    year: Mapped[int] = mapped_column(Integer, default=0)
    genre: Mapped[str] = mapped_column(String(128), default="", index=True)
    folder: Mapped[str] = mapped_column(String(1024), index=True)
    key: Mapped[str] = mapped_column(String(1100), unique=True)        # folder + album identity
    art: Mapped[str] = mapped_column(String(1024), default="")         # path to image or "embedded:<track id>"
    track_count: Mapped[int] = mapped_column(Integer, default=0)
    duration: Mapped[float] = mapped_column(Float, default=0)
    formats: Mapped[str] = mapped_column(String(128), default="")
    mbid: Mapped[str] = mapped_column(String(64), default="")
    added_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now, index=True)
    hidden: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # admin: hidden from everyone
    peer_id: Mapped[int | None] = mapped_column(Integer, nullable=True)   # another server's (network.py)
    shadowed: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # another library's copy shows
    # album, EP or single (releases.py): MusicBrainz's types from the tags ("" not read yet, "none": read, none
    # there), what that makes it (or a guess), and an admin's choice over both
    release_tag: Mapped[str] = mapped_column(String(64), default="", server_default="")
    release_type: Mapped[str] = mapped_column(String(16), default="", server_default="")
    release_guessed: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")
    release_set: Mapped[str] = mapped_column(String(16), default="", server_default="")
    # when a guessed one was looked up at MusicBrainz (its artist's page opened: releases.py), found or not
    release_checked: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # the admin's own genre tags for it instead of its artist's (Edit tags on its cog: a compilation isn't
    # Various Artists' psytrance), as typed, the rules applied as they're read (tagging.album_names); None: its artist's
    own_tags: Mapped[list | None] = mapped_column(JSON(none_as_null=True), nullable=True)
    artist: Mapped[Artist | None] = relationship()


class Track(Base):
    __tablename__ = "tracks"
    id: Mapped[int] = mapped_column(primary_key=True)
    root_id: Mapped[int] = mapped_column(ForeignKey("roots.id", ondelete="CASCADE"), index=True)
    path: Mapped[str] = mapped_column(String(1024))
    subsong: Mapped[int] = mapped_column(Integer, default=-1)   # -1: whole file; n: chip subsong
    kind: Mapped[str] = mapped_column(String(16), default="music")
    format: Mapped[str] = mapped_column(String(16), default="")         # file extension
    codec: Mapped[str] = mapped_column(String(32), default="")
    title: Mapped[str] = mapped_column(String(512), default="")
    artist: Mapped[str] = mapped_column(String(512), default="")
    albumartist: Mapped[str] = mapped_column(String(512), default="")
    album: Mapped[str] = mapped_column(String(512), default="")
    album_id: Mapped[int | None] = mapped_column(ForeignKey("albums.id", ondelete="SET NULL"),
                                                 nullable=True, index=True)
    artist_id: Mapped[int | None] = mapped_column(ForeignKey("artists.id", ondelete="SET NULL"),
                                                  nullable=True, index=True)
    track_no: Mapped[int] = mapped_column(Integer, default=0)
    disc_no: Mapped[int] = mapped_column(Integer, default=0)
    year: Mapped[int] = mapped_column(Integer, default=0)
    genre: Mapped[str] = mapped_column(String(255), default="")
    duration: Mapped[float] = mapped_column(Float, default=0)
    bitrate: Mapped[int] = mapped_column(Integer, default=0)
    sample_rate: Mapped[int] = mapped_column(Integer, default=0)
    bit_depth: Mapped[int] = mapped_column(Integer, default=0)
    channels: Mapped[int] = mapped_column(Integer, default=0)
    size: Mapped[int] = mapped_column(Integer, default=0)
    mtime: Mapped[float] = mapped_column(Float, default=0)
    embedded_art: Mapped[bool] = mapped_column(Boolean, default=False)
    mbid: Mapped[str] = mapped_column(String(64), default="")
    extra: Mapped[dict] = mapped_column(JSON, default=dict)   # system, game, dumper, comment...
    added_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now, index=True)
    seen_scan: Mapped[int] = mapped_column(Integer, default=0)   # scan generation marker
    hidden: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # admin: hidden from everyone
    peer_id: Mapped[int | None] = mapped_column(Integer, nullable=True)   # another server's (network.py)
    shadowed: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # another library's copy shows
    __table_args__ = (UniqueConstraint("path", "subsong", name="uq_track_path"),
                      Index("ix_tracks_album_order", "album_id", "disc_no", "track_no"))


class TagOverride(Base):
    """An admin's edit of a file whose tags can't be written (chip and tracker formats):
    applied over what the file says whenever it is read."""
    __tablename__ = "tag_overrides"
    path: Mapped[str] = mapped_column(String(1024), primary_key=True)
    subsong: Mapped[int] = mapped_column(Integer, primary_key=True)
    fields: Mapped[dict] = mapped_column(JSON, default=dict)


class TrashItem(Base):
    """Something deleted from the library: its files sit in a .muzix-trash folder of its
    library folder until it is restored or the trash is emptied."""
    __tablename__ = "trash"
    id: Mapped[int] = mapped_column(primary_key=True)
    kind: Mapped[str] = mapped_column(String(16))             # album | track | artist | playlist
    title: Mapped[str] = mapped_column(String(512), default="")
    subtitle: Mapped[str] = mapped_column(String(512), default="")
    root_id: Mapped[int | None] = mapped_column(ForeignKey("roots.id", ondelete="SET NULL"), nullable=True)
    folder: Mapped[str] = mapped_column(String(1024), default="")   # the trash folder that holds it
    moves: Mapped[list] = mapped_column(JSON, default=list)          # [[original path, path in the trash], ...]
    size: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class EditRecord(Base):
    """An admin's edit and what it changed (tags, file names, folders, fields), so it can be undone."""
    __tablename__ = "edits"
    id: Mapped[int] = mapped_column(primary_key=True)
    kind: Mapped[str] = mapped_column(String(16))             # album | track | artist | book | ...
    item_id: Mapped[int] = mapped_column(Integer, index=True)
    title: Mapped[str] = mapped_column(String(512), default="")
    summary: Mapped[str] = mapped_column(String(1024), default="")
    undo: Mapped[dict] = mapped_column(JSON, default=dict)     # what was there before, see manage.py
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now, index=True)
    undone_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class Playlist(Base):
    __tablename__ = "playlists"
    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(255))
    description: Mapped[str] = mapped_column(Text, default="")
    public: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    hidden: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # admin: hidden from everyone


class Share(Base):
    """A public link to a song, album, playlist, artist, podcast or episode of this server's own library
    (api/shares.py): whoever has it listens in a browser, without an account, until it runs out
    (expires_at; None: never) or its maker takes it away."""
    __tablename__ = "shares"
    token: Mapped[str] = mapped_column(String(32), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    kind: Mapped[str] = mapped_column(String(16))        # track | album | playlist | artist | podcast | episode
    item_id: Mapped[int] = mapped_column(Integer)
    title: Mapped[str] = mapped_column(String(512), default="")     # its name when it was shared, for the lists
    sub: Mapped[str] = mapped_column(String(512), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    opened: Mapped[int] = mapped_column(Integer, default=0)          # times its page was opened
    user: Mapped[User] = relationship()


class Scheme(Base):
    """A colour scheme a user made (api/schemes.py): its colours, fonts, frame, backdrop and picture, as
    JSON; shared, everyone on the server can use it."""
    __tablename__ = "schemes"
    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(40))
    data: Mapped[dict] = mapped_column(JSON, default=dict)
    shared: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    user: Mapped[User] = relationship()


class PlaylistItem(Base):
    __tablename__ = "playlist_items"
    id: Mapped[int] = mapped_column(primary_key=True)
    playlist_id: Mapped[int] = mapped_column(ForeignKey("playlists.id", ondelete="CASCADE"), index=True)
    position: Mapped[int] = mapped_column(Integer, default=0)
    track_id: Mapped[int | None] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), nullable=True)
    added_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class FilePlaylist(Base):
    """A playlist file found in a library folder; everyone sees these."""
    __tablename__ = "file_playlists"
    id: Mapped[int] = mapped_column(primary_key=True)
    root_id: Mapped[int] = mapped_column(ForeignKey("roots.id", ondelete="CASCADE"), index=True)
    path: Mapped[str] = mapped_column(String(1024), unique=True)
    name: Mapped[str] = mapped_column(String(255), default="")
    entries: Mapped[int] = mapped_column(Integer, default=0)   # lines in the file, found or not
    hidden: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # admin: hidden from everyone
    peer_id: Mapped[int | None] = mapped_column(Integer, nullable=True)   # another server's (network.py)


class FilePlaylistItem(Base):
    __tablename__ = "file_playlist_items"
    id: Mapped[int] = mapped_column(primary_key=True)
    playlist_id: Mapped[int] = mapped_column(ForeignKey("file_playlists.id", ondelete="CASCADE"), index=True)
    position: Mapped[int] = mapped_column(Integer, default=0)
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"))


class Like(Base):
    __tablename__ = "likes"
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    item_type: Mapped[str] = mapped_column(String(16), primary_key=True)   # track | album | artist | station
    item_id: Mapped[int] = mapped_column(Integer, primary_key=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class RecentSearch(Base):
    """Something a user picked from search results: their recent searches, as on Spotify."""
    __tablename__ = "recent_searches"
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    kind: Mapped[str] = mapped_column(String(16), primary_key=True)   # artist | album | track | book
    item_id: Mapped[int] = mapped_column(Integer, primary_key=True)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now, index=True)


class LyricsCache(Base):
    """What LRCLIB had for a song (or that it had nothing, until it's time to ask again)."""
    __tablename__ = "lyrics"
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True)
    synced: Mapped[str] = mapped_column(Text, default="")
    plain: Mapped[str] = mapped_column(Text, default="")
    instrumental: Mapped[bool] = mapped_column(Boolean, default=False)
    found: Mapped[bool] = mapped_column(Boolean, default=False)
    checked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class ArtVersion(Base):
    """How many times a picture has changed: part of its address, so browsers fetch it again."""
    __tablename__ = "art_versions"
    kind: Mapped[str] = mapped_column(String(16), primary_key=True)   # album | artist | book
    item_id: Mapped[int] = mapped_column(Integer, primary_key=True)
    version: Mapped[int] = mapped_column(Integer, default=1)


class PlayEvent(Base):
    __tablename__ = "plays"
    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), index=True)
    played_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now, index=True)


# ---------------------------------------------------------------- audiobooks

class Book(Base):
    __tablename__ = "books"
    id: Mapped[int] = mapped_column(primary_key=True)
    root_id: Mapped[int] = mapped_column(ForeignKey("roots.id", ondelete="CASCADE"), index=True)
    path: Mapped[str] = mapped_column(String(1024), unique=True)   # folder, or the .m4b file
    title: Mapped[str] = mapped_column(String(512))
    author: Mapped[str] = mapped_column(String(512), default="")
    narrator: Mapped[str] = mapped_column(String(512), default="")
    series: Mapped[str] = mapped_column(String(512), default="")
    year: Mapped[int] = mapped_column(Integer, default=0)
    description: Mapped[str] = mapped_column(Text, default="")
    art: Mapped[str] = mapped_column(String(1024), default="")
    duration: Mapped[float] = mapped_column(Float, default=0)
    chapters: Mapped[list] = mapped_column(JSON, default=list)   # [{title, start}] over the whole book
    signature: Mapped[str] = mapped_column(String(64), default="")  # changes when its files change
    added_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    seen_scan: Mapped[int] = mapped_column(Integer, default=0)
    custom: Mapped[dict] = mapped_column(JSON, default=dict, server_default="{}")   # admin's edits, kept over rescans
    hidden: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # admin: hidden from everyone
    peer_id: Mapped[int | None] = mapped_column(Integer, nullable=True)   # another server's (network.py)
    shadowed: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # another library's copy shows
    series_part: Mapped[str] = mapped_column(String(16), default="", server_default="")   # "5", "2.5" in its series
    genre: Mapped[str] = mapped_column(String(64), default="", server_default="")
    language: Mapped[str] = mapped_column(String(8), default="", server_default="")         # "en", "sv" (ISO 639-1)
    asin: Mapped[str] = mapped_column(String(16), default="", server_default="")            # Audible's id
    review: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")        # filed unsure: the admin looks


class BookPart(Base):
    """One audio file of a book, in reading order."""
    __tablename__ = "book_parts"
    id: Mapped[int] = mapped_column(primary_key=True)
    book_id: Mapped[int] = mapped_column(ForeignKey("books.id", ondelete="CASCADE"), index=True)
    position: Mapped[int] = mapped_column(Integer)
    path: Mapped[str] = mapped_column(String(1024))
    title: Mapped[str] = mapped_column(String(512), default="")
    duration: Mapped[float] = mapped_column(Float, default=0)
    offset: Mapped[float] = mapped_column(Float, default=0)   # start time within the book
    format: Mapped[str] = mapped_column(String(16), default="")


class BookProgress(Base):
    __tablename__ = "book_progress"
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    book_id: Mapped[int] = mapped_column(ForeignKey("books.id", ondelete="CASCADE"), primary_key=True)
    position: Mapped[float] = mapped_column(Float, default=0)
    finished: Mapped[bool] = mapped_column(Boolean, default=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


# ---------------------------------------------------------------- podcasts

class Feed(Base):
    __tablename__ = "feeds"
    id: Mapped[int] = mapped_column(primary_key=True)
    url: Mapped[str] = mapped_column(String(2048), unique=True)
    title: Mapped[str] = mapped_column(String(512), default="")
    author: Mapped[str] = mapped_column(String(512), default="")
    description: Mapped[str] = mapped_column(Text, default="")
    image: Mapped[str] = mapped_column(String(2048), default="")
    link: Mapped[str] = mapped_column(String(2048), default="")
    categories: Mapped[list] = mapped_column(JSON, default=list)
    etag: Mapped[str] = mapped_column(String(255), default="")
    modified: Mapped[str] = mapped_column(String(255), default="")
    last_checked: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    error: Mapped[str] = mapped_column(Text, default="")
    custom: Mapped[dict] = mapped_column(JSON, default=dict, server_default="{}")   # admin's edits, kept over refreshes
    hidden: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # admin: hidden from everyone


class Subscription(Base):
    __tablename__ = "subscriptions"
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    feed_id: Mapped[int] = mapped_column(ForeignKey("feeds.id", ondelete="CASCADE"), primary_key=True)
    auto_download: Mapped[bool] = mapped_column(Boolean, default=False)
    autoplay: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # the next episode plays when one ends
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)   # its page last opened (no longer used)


class Episode(Base):
    __tablename__ = "episodes"
    id: Mapped[int] = mapped_column(primary_key=True)
    feed_id: Mapped[int] = mapped_column(ForeignKey("feeds.id", ondelete="CASCADE"), index=True)
    guid: Mapped[str] = mapped_column(String(1024))
    title: Mapped[str] = mapped_column(String(1024), default="")
    description: Mapped[str] = mapped_column(Text, default="")
    published: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True, index=True)
    duration: Mapped[float] = mapped_column(Float, default=0)
    audio_url: Mapped[str] = mapped_column(String(2048), default="")
    mime: Mapped[str] = mapped_column(String(64), default="")
    size: Mapped[int] = mapped_column(Integer, default=0)
    image: Mapped[str] = mapped_column(String(2048), default="")
    local_path: Mapped[str] = mapped_column(String(1024), default="")
    added_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True, default=now)   # first read
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)   # show notes as safe HTML; None: not read yet
    __table_args__ = (UniqueConstraint("feed_id", "guid", name="uq_episode_guid"),)


class EpisodeProgress(Base):
    __tablename__ = "episode_progress"
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    episode_id: Mapped[int] = mapped_column(ForeignKey("episodes.id", ondelete="CASCADE"), primary_key=True)
    position: Mapped[float] = mapped_column(Float, default=0)
    finished: Mapped[bool] = mapped_column(Boolean, default=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


# ---------------------------------------------------------------- radio

class Station(Base):
    """A saved internet radio station (per user)."""
    __tablename__ = "stations"
    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    uuid: Mapped[str] = mapped_column(String(64), default="")   # radio-browser.info id
    name: Mapped[str] = mapped_column(String(512))
    url: Mapped[str] = mapped_column(String(2048))
    homepage: Mapped[str] = mapped_column(String(2048), default="")
    favicon: Mapped[str] = mapped_column(String(2048), default="")
    tags: Mapped[str] = mapped_column(String(1024), default="")
    country: Mapped[str] = mapped_column(String(128), default="")
    codec: Mapped[str] = mapped_column(String(32), default="")
    bitrate: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    hidden: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # admin: hidden from everyone


class RadioPlay(Base):
    """A song a station played while this user listened (the title the stream announced)."""
    __tablename__ = "radio_plays"
    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    station: Mapped[str] = mapped_column(String(2048))   # radio-browser id, or the stream address
    title: Mapped[str] = mapped_column(String(512))
    played_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    __table_args__ = (Index("ix_radio_plays_user_station", "user_id", "station", "played_at"),)


# ---------------------------------------------------------------- jobs


class Job(Base):
    __tablename__ = "jobs"
    id: Mapped[int] = mapped_column(primary_key=True)
    type: Mapped[str] = mapped_column(String(32), index=True)
    title: Mapped[str] = mapped_column(String(255), default="")
    status: Mapped[str] = mapped_column(String(16), default="queued")   # queued|running|done|failed|cancelled
    progress: Mapped[float] = mapped_column(Float, default=0)          # 0..1
    message: Mapped[str] = mapped_column(Text, default="")
    log: Mapped[str] = mapped_column(Text, default="")
    params: Mapped[dict] = mapped_column(JSON, default=dict)
    result: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now, index=True)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class UploadedFile(Base):
    """Every file uploaded (until its batch is discarded): the same one coming again is noticed."""
    __tablename__ = "uploaded_files"
    __table_args__ = (Index("ix_uploaded_files_name_size", "name", "size"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(512))        # the file's name, lower case
    size: Mapped[int] = mapped_column(Integer)
    path: Mapped[str] = mapped_column(String(1024))       # as uploaded, folders included
    batch: Mapped[str] = mapped_column(String(32), index=True)
    uploaded_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    # what its tags say, for the upload area to show it by album
    artist: Mapped[str] = mapped_column(String(512), default="", server_default="")
    album: Mapped[str] = mapped_column(String(512), default="", server_default="")
    title: Mapped[str] = mapped_column(String(512), default="", server_default="")
    year: Mapped[int] = mapped_column(Integer, default=0, server_default="0")


# ---------------------------------------------------------------- library network

class Peer(Base):
    """Another Muzix server in the Library Network (network.py), or a computer sharing its folders
    through the desktop client (tunnel.py). Linked once each side has entered the other's sharing
    code; until then it's one side's request."""
    __tablename__ = "peers"
    id: Mapped[int] = mapped_column(primary_key=True)
    server_id: Mapped[str] = mapped_column(String(64), unique=True)   # its own, from its hello
    name: Mapped[str] = mapped_column(String(255), default="")
    address: Mapped[str] = mapped_column(String(1024), default="")    # where it's reached
    sent: Mapped[bool] = mapped_column(Boolean, default=False)        # our admin entered its code, and it took it
    received: Mapped[bool] = mapped_column(Boolean, default=False)    # its admin entered ours
    key: Mapped[str] = mapped_column(String(128), default="")         # what we show it when we call it
    their_key: Mapped[str] = mapped_column(String(64), default="", index=True)   # sha256 of what it shows us
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    linked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_seen: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    error: Mapped[str] = mapped_column(Text, default="")              # why the last call to it failed
    synced_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    counts: Mapped[dict] = mapped_column(JSON, default=dict, server_default="{}")   # what it shares: albums, tracks...
    # "computer": the desktop client on someone's computer (tunnel.py), which calls in and can't be called
    kind: Mapped[str] = mapped_column(String(16), default="server", server_default="server")
    check: Mapped[str] = mapped_column(String(64), default="", server_default="")   # a computer's: sha256 of our id and its code
    away: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")   # a computer that isn't connected
    chat_after: Mapped[int] = mapped_column(Integer, default=0, server_default="0")   # its messages fetched up to (chat.py)


class ChatMessage(Base):
    """A private message between two people in the Library Network's chat (chat.py), on this server
    or on linked ones. Each server keeps what its own people wrote and got. Where it was written is
    its origin (a server id) and its id there: the same message on both servers."""
    __tablename__ = "chat_messages"
    __table_args__ = (UniqueConstraint("origin", "origin_id", name="uq_chat_origin"),
                      Index("ix_chat_to", "to_server", "to_user"), Index("ix_chat_from", "origin", "from_user"))
    id: Mapped[int] = mapped_column(primary_key=True)
    origin: Mapped[str] = mapped_column(String(64))
    origin_id: Mapped[int] = mapped_column(Integer)
    from_user: Mapped[int] = mapped_column(Integer)                    # the writer's user id there
    from_name: Mapped[str] = mapped_column(String(64), default="")
    from_place: Mapped[str] = mapped_column(String(255), default="")   # that server's name, then
    to_server: Mapped[str] = mapped_column(String(64))
    to_user: Mapped[int] = mapped_column(Integer)
    to_name: Mapped[str] = mapped_column(String(64), default="")
    to_place: Mapped[str] = mapped_column(String(255), default="")
    text: Mapped[str] = mapped_column(Text, default="")
    links: Mapped[list] = mapped_column(JSON, default=list)           # albums and songs, as chat.snapshot made them
    sent_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    read_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)   # its reader here saw it
    delivered: Mapped[bool] = mapped_column(Boolean, default=True)    # one for another server: that server has it


class TagCategory(Base):
    """A group of tags the admin made in Admin → Tags (a country, a mood...): shown with the genres,
    on a row of its own on the artist's page, or not at all."""
    __tablename__ = "tag_categories"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(64), unique=True)
    show: Mapped[str] = mapped_column(String(16), default="apart")     # genre | apart | hidden
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class TagRule(Base):
    """The admin's word on a tag name (its casefolded `key`): removed everywhere, renamed into
    another (several into one merges them), or put in a category. Later lookups follow it too."""
    __tablename__ = "tag_rules"
    key: Mapped[str] = mapped_column(String(128), primary_key=True)
    removed: Mapped[bool] = mapped_column(Boolean, default=False)
    to: Mapped[str] = mapped_column(String(128), default="")             # renamed into
    category_id: Mapped[int | None] = mapped_column(ForeignKey("tag_categories.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class BandcampTags(Base):
    """Bandcamp's tags of an album filed from the watch folder (its genre first, not where it's from): its
    artist's genre tags when MusicBrainz (or Last.fm) has none for them (enrich.artist_tags)."""
    __tablename__ = "bandcamp_tags"
    id: Mapped[int] = mapped_column(primary_key=True)
    artist: Mapped[str] = mapped_column(String(512), index=True)        # as filed: the album's artist
    album: Mapped[str] = mapped_column(String(512))
    tags: Mapped[list] = mapped_column(JSON, default=list)
    added_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class ArtistAbout(Base):
    """What an artist's page says about them (about.py): Discogs' profile of them, or the lead of their Wikipedia
    article, and where it's from ("" when neither had anything: asked again after a while); and other pages about them
    MusicBrainz links (Metal Archives)."""
    __tablename__ = "artist_about"
    artist_id: Mapped[int] = mapped_column(ForeignKey("artists.id", ondelete="CASCADE"), primary_key=True)
    text: Mapped[str] = mapped_column(Text, default="")
    source: Mapped[str] = mapped_column(String(16), default="")         # discogs | wikipedia
    url: Mapped[str] = mapped_column(String(1024), default="")          # the page it's from
    links: Mapped[list | None] = mapped_column(JSON, nullable=True)     # [[name, url], ...]: more about them
    checked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class Traffic(Base):
    """What Muzix sent out on a day (the server's own), to a device, of a kind: music, audiobooks, podcasts,
    radio, pictures or other (the app's pages and lists). traffic.py counts it; the admin's Data page shows it."""
    __tablename__ = "traffic"
    day: Mapped[str] = mapped_column(String(10), primary_key=True)          # 2026-11-17
    user_id: Mapped[int] = mapped_column(Integer, primary_key=True)         # 0: no account; kept when one is removed
    device: Mapped[str] = mapped_column(String(160), primary_key=True)      # "" when no one signed in asked
    kind: Mapped[str] = mapped_column(String(16), primary_key=True)
    bytes: Mapped[int] = mapped_column(Integer, default=0)


# what an admin can hide: hidden rows stay out of every page and list (db.py)
HIDEABLE = (Artist, Album, Track, Playlist, FilePlaylist, Book, Feed, Station)
# what's in more than one library of the Library Network: only one library's copy is listed (mirror.dedupe)
SHADOWABLE = (Album, Track, Book)
