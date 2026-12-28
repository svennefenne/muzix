import type { PlayItem, Repeat } from "../store/player";

/** What goes round with repeat on: the songs started together with the one playing (an album, a playlist: their
 * `from`), or with the last one before it that was (a song added after them plays now). null when nothing in the
 * queue was started so (a queue kept from before `from` was): then all of it goes round. */
export function loopOf(queue: PlayItem[], index: number): string | null {
  for (let i = Math.min(index, queue.length - 1); i >= 0; i--) {
    const from = queue[i]?.from;
    if (from) return from;
  }
  return null;
}

/** Whether artist repeat has an artist to go round here: their songs are lined up (lined.ts withArtist), or the
 * song playing is somebody's in this library. Not a podcast, a book, radio, an online tune. */
export function hasArtist(queue: PlayItem[], index: number): boolean {
  const cur = queue[index];
  return (cur?.kind === "track" && !!cur.artistId) || queue.some((it) => it.round);
}

/** Repeat as it works on what plays now: artist repeat is off where there's no artist to go round. */
export function repeatNow(s: { queue: PlayItem[]; index: number; repeat: Repeat }): Repeat {
  return s.repeat === "artist" && !hasArtist(s.queue, s.index) ? "off" : s.repeat;
}

/** Which of the queue's songs go round: with repeat on, what was started; with artist repeat, all the artist's (until
 * they're lined up, those already in the queue). null: nothing does, the queue plays as it lies. */
function goingRound(queue: PlayItem[], index: number, repeat: Repeat): ((it: PlayItem) => boolean) | null {
  const now = repeatNow({ queue, index, repeat });
  if (now === "all") {
    const loop = loopOf(queue, index);
    return (it) => !loop || it.from === loop;
  }
  if (now !== "artist") return null;
  const artist = queue[index]?.artistId;
  return queue.some((it) => it.round) ? (it) => !!it.round : (it) => it.kind === "track" && it.artistId === artist;
}

/** The queue's songs from `index` on, in the order they play. With repeat on: once round what goes round (the
 * album, the playlist, everything by the artist), from the song that plays, a song asked to play next first; songs
 * added to the queue after it wait until repeat is off. Otherwise the queue as it lies. The app and a Cast speaker
 * are handed this order: one round, which their own repeat goes round again. */
export function order(queue: PlayItem[], index: number, repeat: Repeat): number[] {
  if (index < 0 || index >= queue.length) return [];
  const all = [...queue.keys()];
  const rounds = goingRound(queue, index, repeat);
  if (!rounds) return all.slice(index);
  const out = [index];
  for (let i = index + 1; i < queue.length && queue[i].soon; i++) out.push(i);
  const goes = (i: number) => rounds(queue[i]) && !out.includes(i);
  return [...out, ...all.slice(index + 1).filter(goes), ...all.slice(0, index).filter(goes)];
}

/** The song that comes after the one at `index`: null when the queue has run out. (Repeat one isn't asked here: a
 * song that ends starts over, but Next goes on.) */
export function nextOf(queue: PlayItem[], index: number, repeat: Repeat): number | null {
  const o = order(queue, index, repeat);
  return o.length > 1 ? o[1] : o.length && goingRound(queue, index, repeat) ? o[0] : null;
}

/** Whether something plays after this: the next button has somewhere to go. */
export function hasNext(s: { queue: PlayItem[]; index: number; shuffle: boolean; repeat: Repeat }): boolean {
  return nextOf(s.queue, s.index, s.repeat) !== null || (s.shuffle && s.queue.length > 1);
}

/** The song before the one at `index`, null when it's the first. With artist repeat, the artist's one before it: what
 * waits in the queue between their songs isn't gone back to either. */
export function prevOf(queue: PlayItem[], index: number, repeat: Repeat): number | null {
  const rounds = repeat === "artist" ? goingRound(queue, index, repeat) : null;
  for (let i = index - 1; i >= 0; i--) if (!rounds || rounds(queue[i])) return i;
  return null;
}

/** What repeat goes round, in words for its button: "the album" when that is one album. */
export function loopName(queue: PlayItem[], index: number): string {
  const loop = loopOf(queue, index);
  const albums = new Set(queue.filter((it) => (loop ? it.from === loop : true)).map((it) => it.albumId ?? it.album ?? ""));
  return albums.size === 1 && !albums.has("") ? "the album" : loop ? "what you started" : "the queue";
}

/** What the app is handed from `start` on, `n` songs at most: with repeat on, round after round (a song asked to play
 * next only in the first). The app keeps the songs it has played before them and goes back to its first when it gets
 * to the end, so it isn't left to get to the end: the page hands it more in time, and while the page sleeps (a phone's
 * screen off) the rounds last. */
export function handover(queue: PlayItem[], start: number, repeat: Repeat, n: number): number[] {
  const first = order(queue, start, repeat);
  const rounds = goingRound(queue, start, repeat);
  if (!rounds || !first.length) return first.slice(0, n);
  const round = first.filter((i) => rounds(queue[i]));
  const out = [...first];
  while (round.length && out.length < n) out.push(...round);
  return out.slice(0, n);
}
