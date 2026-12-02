"""What an import says it filed: every song of an album, also one with no album artist (beets' list of them then
starts with an empty field, which the output's trimming took away, so its first song wasn't counted and the
computer's watch folder kept an album the library had all of: Mendelssohn's Violin Concertos, 2026-12-02)."""
import re
from types import SimpleNamespace

from muzix.organize import importer


class Ctx:
    def log(self, *a):
        pass


def test_an_album_without_an_album_artist_counts_all_its_songs(monkeypatch):
    songs = [{"id": 100 + n, "albumartist": "", "album": "Mendelssohn: Violin Concerti", "year": 1991, "mb_albumid": "",
              "mo_orig_path": f"/config/uploads/b/1999 - Mendelssohn/{n:02d}.mp3",
              "path": f"/music/mp3/Uncategorized/_Untagged/1999 - Mendelssohn/{n:02d}.mp3", "title": f"Part {n}"}
             for n in range(1, 7)]

    def run(cmd, **kw):         # beet ls -f <format>: each song as the format says
        fmt = cmd[cmd.index("-f") + 1]
        out = "\n".join(re.sub(r"\$(\w+)", lambda m: str(s[m.group(1)]), fmt) for s in songs)
        return SimpleNamespace(stdout=out + "\n", stderr="", returncode=0)
    monkeypatch.setattr(importer.subprocess, "run", run)

    albums = importer.Beet(Ctx(), "config.yaml").albums("mo_batch:b")
    assert [(a["artist"], a["album"], a["year"], a["songs"]) for a in albums] == [("", "Mendelssohn: Violin Concerti", 1991, 6)]
    assert albums[0]["folder"] == "/music/mp3/Uncategorized/_Untagged/1999 - Mendelssohn"
    assert albums[0]["came"] == "/config/uploads/b/1999 - Mendelssohn"
