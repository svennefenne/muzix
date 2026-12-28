// What autoplay lined up leaves the queue (src/player/lined.ts), when autoplay is turned off or repeat on: an
// album on repeat went on to the similar songs autoplay had found before repeat was turned on (2026-11-28).
// Run with `npm test`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withArtist, withoutArtist, withoutLined } from "../src/player/lined.ts";
import { handover, hasNext, loopName, nextOf, order, prevOf, repeatNow } from "../src/player/order.ts";
import type { PlayItem } from "../src/store/player.ts";

const song = (title: string, auto = false): PlayItem =>
  ({ key: `track:${title}`, kind: "track", id: title, title, artist: "", duration: 200, src: "", auto });
const episode = (title: string, feedId: number, auto = false): PlayItem =>
  ({ key: `episode:${title}`, kind: "episode", id: title, title, artist: "", duration: 200, src: "", feedId, auto });

const titles = (q: PlayItem[]) => q.map((it) => it.title);

test("the album on repeat goes round without the songs autoplay found after it", () => {
  const queue = [song("1"), song("2"), song("3"), song("Other 1", true), song("Other 2", true)];
  assert.deepEqual(titles(withoutLined(queue, 1)), ["1", "2", "3"]);
});

test("an autoplay song that has played (or plays now) stays; one chosen after it too", () => {
  const queue = [song("1"), song("Other 1", true), song("Other 2", true), song("Chosen"), song("Other 3", true)];
  assert.deepEqual(titles(withoutLined(queue, 1)), ["1", "Other 1", "Chosen"]);
});

test("a podcast's next episodes are its own: they go only when that podcast's autoplay is turned off", () => {
  const queue = [song("1"), episode("Ep 1", 7), episode("Ep 2", 7, true), song("Other", true)];
  assert.deepEqual(titles(withoutLined(queue, 0)), ["1", "Ep 1", "Ep 2"]);
  assert.deepEqual(titles(withoutLined(queue, 0, 7)), ["1", "Ep 1", "Other"]);
});

// Repeat goes round what was started — the album, the playlist — not the queue (src/player/order.ts, 2026-11-28).

const started = (from: string, ...names: string[]) =>
  names.map((t): PlayItem => ({ ...song(t), from, albumId: from === "album" ? 7 : undefined }));
const added = (t: string, soon = false): PlayItem => ({ ...song(t), soon });

test("repeat goes round the album that was started; songs added after it wait, autoplay's too", () => {
  const queue = [...started("album", "1", "2", "3"), added("Added"), { ...song("Similar", true) }];
  assert.equal(nextOf(queue, 2, "all"), 0);                        // after the album's last song: its first
  assert.deepEqual(order(queue, 1, "all"), [1, 2, 0]);             // one round, from the song that plays
  assert.equal(nextOf(queue, 2, "off"), 3);                        // without repeat the queue goes on
  assert.equal(loopName(queue, 1), "the album");
});

test("a song asked to play next plays next, repeat or not, then the album goes on", () => {
  const queue = [...started("album", "1", "2"), added("Asked", true), ...started("album", "3")];
  assert.deepEqual(order(queue, 1, "all"), [1, 2, 3, 0]);
  const heard = queue.map((it) => ({ ...it, soon: false }));       // played once: on the next round it waits
  assert.deepEqual(order(heard, 1, "all"), [1, 3, 0]);
});

test("an added song playing when repeat is turned on: what was started before it goes round", () => {
  const queue = [...started("list", "a", "b"), added("Added"), added("Later")];
  assert.equal(nextOf(queue, 2, "all"), 0);
  assert.equal(loopName(queue, 2), "what you started");
});

test("a queue nothing was started in goes round as a whole, from the song that plays", () => {
  const queue = [song("x"), song("y"), song("z")];
  assert.deepEqual(order(queue, 1, "all"), [1, 2, 0]);
  assert.equal(nextOf(queue, 2, "off"), null);
  assert.equal(nextOf(queue, 2, "one"), null);                     // repeat one: Next still goes on (nothing here)
});

test("the app is handed round after round of the album, from the song that plays, the asked one only once", () => {
  // "Play next" on song 2 puts the asked one right after it
  const queue = [...started("album", "1", "2"), added("Asked", true), ...started("album", "3"), added("Added")];
  // the album started at song 2: the app's own repeat would go back to song 2, so it gets the rounds instead
  assert.deepEqual(titles(handover(queue, 1, "all", 9).map((i) => queue[i])), ["2", "Asked", "3", "1", "2", "3", "1", "2", "3"]);
  assert.deepEqual(titles(handover(queue, 1, "off", 9).map((i) => queue[i])), ["2", "Asked", "3", "Added"]);
  assert.deepEqual(handover(queue, 1, "one", 3), [1, 2, 3]);       // repeat one: the app repeats the song itself
});

// Artist repeat (2026-12-28): everything by the artist playing goes round.

const by = (artistId: number, ...names: string[]) => names.map((t): PlayItem => ({ ...song(t), artistId }));
/** The artist's songs as the library has them: three albums, two songs each. */
const discography = by(1, "A1", "A2", "B1", "B2", "C1", "C2");
const played = (q: PlayItem[], i: number, n = 99) => titles(order(q, i, "artist").map((j) => q[j]).slice(0, n));

test("artist repeat: the album goes on, then the albums after it, those before, and round again", () => {
  const album = by(1, "B1", "B2").map((it) => ({ ...it, from: "album" }));
  const queue = withArtist(album, 0, discography);
  assert.deepEqual(titles(queue), ["B1", "B2", "C1", "C2", "A1", "A2"]);
  assert.deepEqual(played(queue, 0), ["B1", "B2", "C1", "C2", "A1", "A2"]);
  assert.equal(nextOf(queue, 5, "artist"), 0);
  assert.equal(repeatNow({ queue, index: 0, repeat: "artist" }), "artist");
});

test("artist repeat in a playlist: other artists' songs wait, and the queue is as it was once it's off", () => {
  const list = [...by(2, "x"), ...by(1, "A2"), ...by(3, "y"), ...by(1, "C1"), song("nobody's")].map((it) => ({ ...it, from: "list" }));
  const queue = withArtist(list, 1, discography);
  assert.deepEqual(titles(queue), ["x", "A2", "B1", "B2", "C2", "A1", "y", "C1", "nobody's"]);
  assert.deepEqual(played(queue, 1), ["A2", "B1", "B2", "C2", "A1", "C1"]);
  assert.equal(prevOf(queue, 7, "artist"), 5);          // not y
  assert.equal(prevOf(queue, 1, "artist"), null);       // not x
  assert.equal(prevOf(queue, 7, "off"), 6);
  const off = withoutArtist(queue, 7);
  assert.deepEqual([titles(off.queue), off.index], [["x", "A2", "y", "C1", "nobody's"], 3]);
  const later = withoutArtist(queue, 3);                // one that came with it plays: it stays till it's done
  assert.deepEqual([titles(later.queue), later.index], [["x", "A2", "B2", "y", "C1", "nobody's"], 2]);
  assert.ok(off.queue.every((it) => !it.round && it.from === "list"));
});

test("artist repeat: a song asked to play next plays once, whoever's it is, and the artist goes on", () => {
  const queue = withArtist([...by(1, "A1"), { ...by(2, "Asked")[0], soon: true }], 0, discography);
  assert.deepEqual(played(queue, 0, 3), ["A1", "Asked", "A2"]);
  const heard = queue.map((it) => ({ ...it, soon: false }));
  assert.deepEqual(played(heard, 1), ["Asked", "A2", "B1", "B2", "C1", "C2", "A1"]);     // its own artist doesn't take over
  assert.deepEqual(played(heard, 6, 2), ["C2", "A1"]);
});

test("until the artist's songs are lined up, the ones in the queue go round; a song in it twice, once", () => {
  const queue = [...by(1, "A1"), ...by(2, "x"), ...by(1, "A2")];
  assert.deepEqual(played(queue, 0), ["A1", "A2"]);
  const twice = withArtist([...by(1, "A1", "A2", "A1")], 2, discography.slice(0, 2));
  assert.deepEqual(twice.map((it) => it.round), [undefined, "own", "own"]);              // the one that plays
});

test("artist repeat is off for what has no artist here: a podcast goes on to its next episode", () => {
  const queue = [episode("Ep 1", 7), episode("Ep 2", 7)];
  assert.equal(repeatNow({ queue, index: 1, repeat: "artist" }), "off");
  assert.equal(nextOf(queue, 1, "artist"), null);
  assert.equal(nextOf(queue, 0, "artist"), 1);
});

test("the app is handed round after round of the artist's songs", () => {
  const queue = withArtist([...by(1, "A2"), ...by(2, "x")], 0, discography.slice(0, 3));
  assert.deepEqual(titles(handover(queue, 0, "artist", 7).map((i) => queue[i])), ["A2", "B1", "A1", "A2", "B1", "A1", "A2"]);
});

test("one song by the artist: it plays over and over, and there's a next", () => {
  const queue = withArtist([...by(1, "A1"), ...by(2, "x")], 0, discography.slice(0, 1));
  assert.equal(nextOf(queue, 0, "artist"), 0);
  assert.ok(hasNext({ queue, index: 0, shuffle: false, repeat: "artist" }));
  assert.ok(!hasNext({ queue, index: 1, shuffle: false, repeat: "off" }));
});
