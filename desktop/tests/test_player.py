"""The Muzix window's player (player.py): the page's queue plays, and the next song follows gapless."""
import json
import os
import struct
import time
import wave

import pytest
from PySide6.QtCore import QCoreApplication, QEventLoop

from muzix_desktop import player

pytestmark = pytest.mark.skipif(not player.available(), reason="no GStreamer here")


def _until(app, done, most: float = 8.0):
    """The player plays on (Qt's events) until done(), or `most` seconds: a busy computer is slower. Not
    app.exec(): a quit another test's timer still has would end the wait early."""
    end = time.monotonic() + most
    while not done() and time.monotonic() < end:
        app.processEvents(QEventLoop.ProcessEventsFlag.AllEvents, 50)
        time.sleep(0.005)


def _song(path: str, seconds: float):
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(8000)
        w.writeframes(struct.pack("<h", 1000) * int(8000 * seconds))


def test_the_queue_plays_on_gapless(tmp_path, monkeypatch):
    monkeypatch.setenv("MUZIX_AUDIO_SINK", "fakesink sync=true")
    for name in ("a", "b"):
        _song(str(tmp_path / f"{name}.wav"), 1.5)
    app = QCoreApplication.instance() or QCoreApplication([])
    p = player.Player(lambda url: {}, speakers=False)
    got = []
    p.sent.connect(lambda s: got.append(json.loads(s)))
    items = [{"key": k, "url": f"file://{tmp_path}/{k}.wav", "title": k.upper(), "duration": 1.5, "muzix": k} for k in ("a", "b")]
    p.handle(json.dumps({"t": "load", "index": 0, "position": 0, "play": True, "items": items}))
    _until(app, lambda: p._state_msg()["key"] == "b" and p.position() > 0.3)
    last = p._state_msg()
    p.release()
    assert [m["key"] for m in got if m["t"] == "item"] == ["a", "b"]
    assert not [m for m in got if m["t"] == "error"]
    assert last["key"] == "b" and 0.3 < last["position"] < 1.5 and last["playing"]


def test_after_an_updates_restart_it_plays_on_from_where_it_was(tmp_path, monkeypatch):
    monkeypatch.setenv("MUZIX_AUDIO_SINK", "fakesink sync=true")
    for name in ("a", "b"):
        _song(str(tmp_path / f"{name}.wav"), 3.0)
    app = QCoreApplication.instance() or QCoreApplication([])
    items = [{"key": k, "url": f"file://{tmp_path}/{k}.wav", "title": k.upper(), "duration": 3.0, "muzix": k} for k in ("a", "b")]
    old = player.Player(lambda url: {}, speakers=False)
    old.handle(json.dumps({"t": "load", "index": 1, "position": 0, "play": True, "items": items}))
    _until(app, lambda: old.position() > 1.2)
    was = json.loads(json.dumps(old.snapshot()))        # as resume.json keeps it
    old.release()
    assert was["index"] == 1 and was["playing"] and 1.2 < was["position"] < 3

    # the new start: the page's hello gets the queue, and once the server takes the player's requests (the
    # page's first call has the login) it plays on from there
    signed_in = [False]
    new = player.Player(lambda url: {}, speakers=False, signed_in=lambda: signed_in[0])
    new.resume(was)
    got = []
    new.sent.connect(lambda s: got.append(json.loads(s)))
    new.handle(json.dumps({"t": "hello"}))
    hello = next(m for m in got if m["t"] == "hello")
    assert hello["queue"] == ["a", "b"] and hello["index"] == 1
    _until(app, lambda: False, most=0.4)
    assert not [m for m in got if m["t"] == "item"]       # not before the login
    signed_in[0] = True
    _until(app, lambda: new._state_msg()["playing"] and new.position() > was["position"] + 0.2)
    last = new._state_msg()
    new.release()
    assert last["key"] == "b" and last["playing"] and last["position"] > was["position"]
    assert [m["key"] for m in got if m["t"] == "item"] == ["b"]


class _Speaker(player.QObject):
    """A Cast speaker that does as it's told, and remembers what."""
    speakers, state, status, finished = (player.Signal(), player.Signal(str, str), player.Signal(), player.Signal())
    loudness = player.Signal(float, bool)

    def __init__(self):
        super().__init__()
        self.active, self.name, self.did, self.at = False, "Kitchen", [], 0.0
        self.level, self.muted, self.pictures = 0.3, False, []

    def connect(self, uuid, then):
        self.active = True
        then()

    def disconnect(self):
        self.active = False
        self.did.append("disconnect")

    def load(self, url, mime, it, at, play, live):
        self.did.append(("load", url, round(at, 1) > 0, play))
        self.pictures.append(it["art"])
        self.at = 0.0

    def __getattr__(self, name):        # play, pause, seek, volume, stop_media, _tell, stop
        return lambda *a: self.did.append(name)

    def position(self):
        return self.at

    def buffering(self):
        return False


def test_a_speaker_takes_the_queue_and_gives_it_back(tmp_path, monkeypatch):
    monkeypatch.setenv("MUZIX_AUDIO_SINK", "fakesink sync=true")
    monkeypatch.setattr(player, "Caster", _Speaker)
    for name in ("a", "b"):
        _song(str(tmp_path / f"{name}.wav"), 3)
    app = QCoreApplication.instance() or QCoreApplication([])
    p = player.Player(lambda url: {}, for_speaker=lambda url: url.replace("http://127.0.0.1:1", "https://muzix.example.com"))
    items = [{"key": k, "url": f"file://{tmp_path}/{k}.wav", "cast": f"http://127.0.0.1:1/api/stream/{k}?q=cast&ct=t",
              "castMime": "audio/flac", "title": k, "duration": 3} for k in ("a", "b")]
    items[0].update(art="http://127.0.0.1:1/api/art/album/1?s=600", castArt="http://127.0.0.1:1/api/art/album/1?s=600&artist=true")
    items[1].update(art="http://127.0.0.1:1/api/art/album/2?s=600")         # from a page older than the app
    p.handle(json.dumps({"t": "load", "index": 0, "position": 0, "play": True, "items": items}))
    _until(app, lambda: p.position() > 0.5)
    p.cast_to("kitchen")                    # where it plays here, on the speaker's own address
    speaker = p.caster
    assert speaker.did[0] == ("load", "https://muzix.example.com/api/stream/a?q=cast&ct=t", True, True)
    assert "volume" not in speaker.did      # the speaker keeps its own volume: the window's isn't put on it
    p.handle(json.dumps({"t": "pause"}))
    assert "pause" in speaker.did
    p.handle(json.dumps({"t": "play"}))
    speaker.finished.emit()                 # the song ended there: the next one, there
    assert speaker.did[-1][:2] == ("load", "https://muzix.example.com/api/stream/b?q=cast&ct=t")
    # what a screen shows, on the speaker's own address too
    assert speaker.pictures == ["https://muzix.example.com/api/art/album/1?s=600&artist=true", "https://muzix.example.com/api/art/album/2?s=600"]
    speaker.at = 1.2
    p.stop_casting()                        # back here, from where the speaker was
    _until(app, lambda: p.position() > 1.4)
    st = p._state_msg()
    p.release()
    assert "disconnect" in speaker.did and st["key"] == "b" and 1.4 < st["position"] < 2.9 and st["playing"]


def test_what_played_last_is_kept_for_the_next_start(tmp_path, monkeypatch):
    monkeypatch.setenv("MUZIX_AUDIO_SINK", "fakesink sync=true")
    for name in ("a", "b"):
        _song(str(tmp_path / f"{name}.wav"), 3.0)
    app = QCoreApplication.instance() or QCoreApplication([])
    items = [{"key": k, "url": f"file://{tmp_path}/{k}.wav", "title": k.upper(), "duration": 3.0, "muzix": f'{{"key":"{k}"}}'}
             for k in ("a", "b")]
    last = str(tmp_path / "last.json")
    place = ["server"]
    old = player.Player(lambda url: {}, speakers=False, last=last, place=lambda: place[0])
    old.handle(json.dumps({"t": "load", "index": 1, "position": 0, "play": True, "items": items}))
    _until(app, lambda: old.position() > 1.0)
    old.handle(json.dumps({"t": "pause"}))
    at = old.position()
    old.release()                                   # the app quits

    new = player.Player(lambda url: {}, speakers=False, last=last, place=lambda: place[0])
    got = []
    new.sent.connect(lambda s: got.append(json.loads(s)))
    new.handle(json.dumps({"t": "hello"}))
    hello = next(m for m in got if m["t"] == "hello")
    assert hello["queue"] == [] and hello["last"]["queue"] == [it["muzix"] for it in items]
    assert hello["last"]["index"] == 1 and abs(hello["last"]["position"] - at) < 0.3 and hello["last"]["at"] > 0
    assert not new.want                             # shown paused by the page, nothing plays yet

    place[0] = "local"                              # another library: not its songs
    got.clear()
    new.handle(json.dumps({"t": "hello"}))
    assert "last" not in next(m for m in got if m["t"] == "hello")
    place[0] = "server"
    new.handle(json.dumps({"t": "load", "index": 0, "position": 0, "play": False, "items": items}))
    new.handle(json.dumps({"t": "stop"}))           # a queue cleared is forgotten
    assert not os.path.exists(last)
    new.release()


def test_seeks_one_after_another_are_one_once_they_settle(tmp_path, monkeypatch):
    # +15 pressed again and again: one seek, to where the last one goes, made once they stop; meanwhile the
    # player says it's there already, so the page's next +15 counts from it
    monkeypatch.setenv("MUZIX_AUDIO_SINK", "fakesink sync=true")
    _song(str(tmp_path / "a.wav"), 12.0)
    app = QCoreApplication.instance() or QCoreApplication([])
    p = player.Player(lambda url: {}, speakers=False)
    made = []
    seek = p.bin.seek_simple
    p.bin.seek_simple = lambda fmt, flags, at: (made.append(at / player.Gst.SECOND), seek(fmt, flags, at))[1]
    p.handle(json.dumps({"t": "load", "index": 0, "position": 0, "play": True,
                         "items": [{"key": "a", "url": f"file://{tmp_path}/a.wav", "title": "A", "duration": 12.0}]}))
    _until(app, lambda: p.position() > 0.3)
    for at in (3, 5, 7, 9):
        p.handle(json.dumps({"t": "seek", "position": at}))
        assert p._state_msg()["position"] == at
        _until(app, lambda: False, most=0.1)
    assert made == []
    _until(app, lambda: bool(made) and p.position() > 9.2)
    last = p._state_msg()
    p.release()
    assert made == [9.0]
    assert last["playing"] and 9.2 < last["position"] < 11


def _stand_still(p):
    """The sound output stops taking it, as PipeWire did: the sink's pad blocks, the position stays."""
    pad = p.bin.get_property("audio-sink").get_by_name("out").get_static_pad("sink")
    return pad, pad.add_probe(player.Gst.PadProbeType.BLOCK_DOWNSTREAM, lambda *_: player.Gst.PadProbeReturn.OK)


def test_a_song_that_stands_still_while_it_plays_starts_again_where_it_stood(tmp_path, monkeypatch):
    monkeypatch.setenv("MUZIX_AUDIO_SINK", "fakesink name=out sync=true")
    monkeypatch.setattr(player, "STALL", 0.8)
    _song(str(tmp_path / "a.wav"), 8.0)
    app = QCoreApplication.instance() or QCoreApplication([])
    p = player.Player(lambda url: {}, speakers=False)
    got, revived = [], []
    p.sent.connect(lambda s: got.append(json.loads(s)))
    revive = p._revive
    p._revive = lambda at: (revived.append(at), revive(at))
    p.handle(json.dumps({"t": "load", "index": 0, "position": 0, "play": True,
                         "items": [{"key": "a", "url": f"file://{tmp_path}/a.wav", "title": "A", "duration": 8.0}]}))
    _until(app, lambda: p.position() > 1.0)
    pad, probe = _stand_still(p)
    _until(app, lambda: False, most=0.6)            # what had passed plays out
    stood = p.position()
    _until(app, lambda: False, most=0.3)
    assert abs(p.position() - stood) < 0.05 and p._state_msg()["playing"]       # it says it plays, and stands
    _until(app, lambda: bool(revived))
    pad.remove_probe(probe)                         # the new sound output takes it
    _until(app, lambda: p.position() > stood + 0.5 and p.revived == 0)       # on again: tries counted anew
    last = p._state_msg()
    p.release()
    assert len(revived) == 1 and abs(revived[0] - stood) < 0.05
    assert p.revived == 0
    assert last["playing"] and stood + 0.5 < last["position"] < stood + 3      # on from where it stood
    assert [m["key"] for m in got if m["t"] == "item"] == ["a"]                 # no new song for the page
    assert not [m for m in got if m["t"] == "error"]


def test_a_song_that_stands_still_however_its_started_stops_and_says_so(tmp_path, monkeypatch):
    monkeypatch.setenv("MUZIX_AUDIO_SINK", "fakesink name=out sync=true")
    monkeypatch.setattr(player, "STALL", 0.5)
    _song(str(tmp_path / "a.wav"), 8.0)
    app = QCoreApplication.instance() or QCoreApplication([])
    p = player.Player(lambda url: {}, speakers=False)
    got = []
    p.sent.connect(lambda s: got.append(json.loads(s)))
    p.handle(json.dumps({"t": "load", "index": 0, "position": 0, "play": True,
                         "items": [{"key": "a", "url": f"file://{tmp_path}/a.wav", "title": "A", "duration": 8.0}]}))
    _until(app, lambda: p.position() > 1.0)
    _stand_still(p)
    _until(app, lambda: not p.want, most=12)
    last = p._state_msg()
    p.release()
    assert p.revived == player.REVIVALS
    assert [m["title"] for m in got if m["t"] == "error"] == ["A"]
    assert not last["playing"] and last["position"] > 1.0


def test_the_sleep_timer_fades_pauses_and_puts_the_volume_back(tmp_path, monkeypatch):
    # at a time: the volume goes down over the fade, it pauses, and the volume is back for the next play
    monkeypatch.setenv("MUZIX_AUDIO_SINK", "fakesink sync=true")
    _song(str(tmp_path / "a.wav"), 12.0)
    app = QCoreApplication.instance() or QCoreApplication([])
    p = player.Player(lambda url: {}, speakers=False)
    got = []
    p.sent.connect(lambda s: got.append(json.loads(s)))
    p.handle(json.dumps({"t": "hello"}))
    assert next(m for m in got if m["t"] == "hello")["sleep"]
    p.handle(json.dumps({"t": "load", "index": 0, "position": 0, "play": True,
                         "items": [{"key": "a", "url": f"file://{tmp_path}/a.wav", "title": "A", "duration": 12.0}]}))
    _until(app, lambda: p.position() > 0.3)
    p.handle(json.dumps({"t": "volume", "value": 0.8, "level": 0.9}))
    p.handle(json.dumps({"t": "sleep", "at": int(time.time() * 1000) + 1500, "key": None, "pos": None, "fade": 1}))
    _until(app, lambda: p.bin.get_property("volume") < 0.5)
    assert p.want and 0 < p.bin.get_property("volume") < 0.5           # fading, still playing
    _until(app, lambda: any(m["t"] == "slept" for m in got), most=4)
    assert not p.want and not p._state_msg()["playing"]
    assert abs(p.bin.get_property("volume") - 0.8) < 1e-5               # as it was before the fade

    # a new one replaces it, and none at all turns it off: mid-fade, the volume comes back
    got.clear()
    p.handle(json.dumps({"t": "play"}))
    p.handle(json.dumps({"t": "sleep", "at": int(time.time() * 1000) + 20_000, "key": None, "pos": None, "fade": 30}))
    _until(app, lambda: False, most=0.6)
    assert p.bin.get_property("volume") < 0.8
    p.handle(json.dumps({"t": "sleep", "at": None, "key": None, "pos": None, "fade": 0}))
    assert abs(p.bin.get_property("volume") - 0.8) < 1e-5
    _until(app, lambda: False, most=0.6)
    p.release()
    assert p.sleep_at == 0 and not [m for m in got if m["t"] == "slept"]


def test_the_sleep_timer_pauses_at_a_chapters_end_or_the_songs(tmp_path, monkeypatch):
    monkeypatch.setenv("MUZIX_AUDIO_SINK", "fakesink sync=true")
    for name in ("a", "b"):
        _song(str(tmp_path / f"{name}.wav"), 8.0)       # long enough not to be read through at once (gapless)
    app = QCoreApplication.instance() or QCoreApplication([])
    p = player.Player(lambda url: {}, speakers=False)
    got = []
    p.sent.connect(lambda s: got.append(json.loads(s)))
    items = [{"key": k, "url": f"file://{tmp_path}/{k}.wav", "title": k.upper(), "duration": 8.0} for k in ("a", "b")]
    p.handle(json.dumps({"t": "load", "index": 0, "position": 0, "play": True, "items": items}))
    _until(app, lambda: p.position() > 0.2)
    p.handle(json.dumps({"t": "seek", "position": 4.0}))
    _until(app, lambda: p.position() > 4.1)
    p.handle(json.dumps({"t": "sleep", "at": None, "key": "a", "pos": 5.0, "fade": 0.5}))       # a chapter's end, in it
    _until(app, lambda: any(m["t"] == "slept" for m in got))
    st = p._state_msg()
    assert st["key"] == "a" and not st["playing"] and 4.9 < st["position"] < 5.2

    got.clear()
    p.handle(json.dumps({"t": "seek", "position": 7.0}))
    p.handle(json.dumps({"t": "sleep", "at": None, "key": "a", "pos": None, "fade": 0.5}))      # the song's end
    p.handle(json.dumps({"t": "play"}))
    _until(app, lambda: any(m["t"] == "slept" for m in got))
    st = p._state_msg()
    p.release()
    # paused at its end, or just as the next one began
    assert not st["playing"] and (st["key"] == "a" and st["position"] > 7.7 or st["key"] == "b" and st["position"] < 0.3)
    assert abs(p.bin.get_property("volume") - 1.0) < 1e-5


def test_the_builds_check_plays_a_song_over_http_with_the_relays_headers():
    """app.py --check, on each build's own computer: a song from a server on 127.0.0.1, as the relay serves
    the window's songs (0.4.25 for Windows passed its check, and played nothing: curlhttpsrc never started)."""
    assert player.stream_check() == ""


def test_the_builds_check_says_why_when_nothing_plays(monkeypatch):
    monkeypatch.setattr(player, "_dress", lambda source, headers: None)     # the relay's secret doesn't go along
    why = player.stream_check(timeout=8)
    assert why and "asked" in why
