import type { PlayItem } from "../store/player";

/** The queue without what autoplay lined up and hasn't played yet: its similar songs (no `feedId`), or one
 * podcast's next episodes (that feed's). What has played, and everything chosen, stays. Autoplay turned off, or
 * repeat turned on (an album on repeat starts over after its last song, not after the songs autoplay found). */
export function withoutLined(queue: PlayItem[], index: number, feedId?: number): PlayItem[] {
  const lined = (it: PlayItem) => !!it.auto && (feedId === undefined ? it.kind !== "episode" : it.feedId === feedId);
  return queue.filter((it, i) => i <= index || !lined(it));
}

/** Artist repeat: the queue with all the artist's songs in it. `songs` are the artist's, album by album; those the
 * queue hasn't got come after the artist's own that play next (the album goes on first), from the one playing on: the
 * rest of its album, the albums after it, then those before. What waits in the queue (other artists') stays, after
 * them. Every song that goes round says so (`round`): "own" was there already, "more" came with artist repeat. */
export function withArtist(queue: PlayItem[], index: number, songs: PlayItem[]): PlayItem[] {
  const theirs = new Set(songs.map((it) => it.key));
  const cur = queue[index]?.key;
  // a song in the queue twice goes round once: the one that plays, or the first
  const seen = new Set(theirs.has(cur) ? [cur] : []);
  const here = queue.map((it, i): PlayItem => {
    if (!theirs.has(it.key) || (i !== index && seen.has(it.key))) return { ...it, round: undefined };
    seen.add(it.key);
    return { ...it, round: "own" };
  });
  const at = songs.findIndex((it) => it.key === cur) + 1;
  const more = [...songs.slice(at), ...songs.slice(0, at)].filter((it) => !seen.has(it.key)).map((it): PlayItem => ({ ...it, round: "more" }));
  let end = index + 1;
  while (end < here.length && (here[end].round || here[end].soon)) end++;
  return [...here.slice(0, end), ...more, ...here.slice(end)];
}

/** Artist repeat off (or going on to another artist's song, at `index`): the songs that came with it go, but for
 * the one at `index`; the queue is what it was. */
export function withoutArtist(queue: PlayItem[], index: number): { queue: PlayItem[]; index: number } {
  const stays = (it: PlayItem, i: number) => it.round !== "more" || i === index;
  return {
    queue: queue.filter(stays).map((it) => (it.round ? { ...it, round: undefined } : it)),
    index: queue.slice(0, index).filter(stays).length,
  };
}
