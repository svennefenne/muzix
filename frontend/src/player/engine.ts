/** Plays the queue: two <audio> elements (one plays, the other holds the next song, so one
 * song follows another without a gap), a Web Audio analyser for the skins' backdrops, which
 * move with the music, and the bookkeeping around it (play counts, resume positions, media keys,
 * riding out a dropped connection, carrying on after a reload). */

import { api, sized } from "../api";
import { report } from "../components/ErrorBoundary";
import { fromEpisode, fromTrack, usePlayer, type PlayItem } from "../store/player";
import { useUi } from "../store/ui";
import type { Episode, Track, User } from "../types";
import { type AppLast, appPlayer, useShell } from "./app";
import { artistSongs } from "./artist";
import { caster, type CastHooks, shuffleUpcoming, unshuffle } from "./cast";
import { type Command, connect } from "./connect";
import { mayPlace, place, placedAt } from "./last";
import { withArtist, withoutArtist, withoutLined } from "./lined";
import { nextOf, order, prevOf, repeatNow } from "./order";
import { onMobileData, onNetworkChange, stash } from "./stash";

/** What plays the queue instead of the page's own audio element: a Cast speaker, the Android app's
 * player, or another of the account's devices (Muzix Connect). */
interface Remote {
  loadQueue(start: number, at?: number, autoplay?: boolean): unknown;
  syncUpcoming(): unknown;
  jump(index: number): unknown;
  toggle(): unknown;
  next(): void;
  prev(always?: boolean): void;
  seek(t: number): void;
  setVolume(volume: number, muted: boolean): void;
  stopMedia(): void;
}

/** What a reload (F5) carries on from, kept for this tab only. */
const KEPT_QUEUE = "muzix.queue";
const KEPT_AT = "muzix.at";

interface Kept { user: number; index: number; position: number; playing: boolean; remote: boolean; counted: boolean }

/** What played last on this device, for the next time the page or the app starts (restoreLast): the
 * queue (at most LAST_MAX of it, from `from` on) and where it stood, kept apart as they change apart. */
const LAST_QUEUE = "muzix.last.queue";
const LAST_AT = "muzix.last.at";
const LAST_MAX = 1000;

interface LastQueue { user: number; library: string | null; from: number; queue: PlayItem[]; ordered?: string[] | null }
interface LastAt { user: number; index: number; position: number; at: number }

function keep(key: string, value: unknown, store: Storage = sessionStorage) {
  try {
    store.setItem(key, JSON.stringify(value));
  } catch {
    /* full, or not allowed */
  }
}

function kept<T>(key: string, store: Storage = sessionStorage): T | null {
  try {
    return JSON.parse(store.getItem(key) || "null");
  } catch {
    return null;
  }
}

/** What the spare element can load ahead: files, not live radio. */
const loadsAhead = (it: PlayItem) => it.kind !== "radio";

/** What's downloaded whole away from wifi: songs and episodes, not hours-long audiobook files. */
const stashable = (it: PlayItem) => loadsAhead(it) && it.duration <= 7200 && (it.duration > 0 || it.kind === "track" || it.kind === "online");

class Engine {
  el: HTMLAudioElement;          // the element that plays
  private spare: HTMLAudioElement;   // the next song, loaded and waiting
  private spareKey = "";
  private spareAt = 0;
  private spareRefused = false;  // the browser wouldn't start the spare by itself (iOS): one element it is
  private drawn = -1;            // shuffle's pick for the song after this one, drawn early so it can load
  private aired = new Set<string>();   // shuffled with repeat on: what has played this time round
  ctx: AudioContext | null = null;
  analyser: AnalyserNode | null = null;
  private offset = 0;            // where a progressive stream started (seconds)
  private loadedKey = "";
  private loadedAt = 0;          // where it got to, kept for when it's left for another item
  private scrobbled = false;
  private retryTimer: number | undefined;   // a song waiting for the connection to come back
  private lastSave = 0;
  private saving: Promise<unknown> = Promise.resolve();   // places saved one after another, so the last one stays
  private keepOut = "";          // an episode marked played or taken out of Continue listening while loaded (leaveAlone)
  private radioTimer: number | undefined;
  private stallTimer: number | undefined;   // a station that stops delivering
  private radioRetries = 0;
  private steadyTimer: number | undefined;
  private freq: Uint8Array<ArrayBuffer> | null = null;
  private copies = new Map<HTMLAudioElement, MediaStream>();   // each element's sound, copied for the analyser
  private copyTrack = "";
  private copySource: MediaStreamAudioSourceNode | null = null;
  private hiddenAt = 0;          // while the page is hidden (the screen off): since when, and what playback did
  private trace: string[] = [];
  private stalled = false;
  private lastEnd = 0;
  private lastTick = 0;
  private filling: Promise<boolean> | null = null;   // autoplay looking for more
  private askedNext = "";                              // the episode whose next one was asked for
  private askedArtist = "";                            // the song whose artist's others are asked for, or didn't come (artist repeat)
  private reloaded = "";                               // the item a reload carries on with
  private held = "";                                   // the item the browser held back after a reload, till a click
  private woken = false;                               // a click just started it
  /** An episode or audiobook finished or left, its place saved: the pages that list it fetch again. */
  onSaved: ((item: PlayItem) => void) | null = null;

  constructor() {
    // tells iOS this page plays music, so its audio keeps going with the screen off (Safari 17+)
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (session) session.type = "playback";
    this.el = this.element();
    this.spare = this.element();
    document.addEventListener("visibilitychange", () => this.onVisibility());
    onNetworkChange(() => this.stashAhead());
    this.applyVolume();
    // on a Cast speaker (or in the Android app) that plays; we keep the books (plays, resume points, radio titles)
    const hooks: CastHooks = {
      onStart: () => {
        this.el.pause();
        this.dropSpare();
        this.stashAhead();
      },
      onItem: (key) => {
        const item = usePlayer.getState().queue.find((i) => i.key === key);
        window.clearInterval(this.radioTimer);
        this.saveProgress();
        this.scrobbled = false;
        this.loadedKey = key;
        this.loadedAt = usePlayer.getState().position;
        usePlayer.getState().set({ liveTitle: "", error: "" });
        if (item) {
          this.updateMediaSession(item);
          if (item.kind === "radio") this.pollRadio(item);
        }
      },
      onTime: (pos) => this.progress(pos),
      onEnd: (pos) => {
        usePlayer.getState().set({ playing: false, buffering: false });
        if (usePlayer.getState().current()) this.load(false, pos);
      },
    };
    caster.attach({
      ...hooks,
      onStart: () => {
        connect.claim();        // a speaker chosen while another device played: the music moves to it
        hooks.onStart();
      },
    });
    appPlayer.attach({
      ...hooks,
      onStart: () => {
        hooks.onStart();
        connect.hello();        // the app said what the phone is called
      },
      onIdle: (last) => this.signedIn((user) => this.restoreLast(user, last)),
      onSaved: (key) => {
        const item = usePlayer.getState().queue.find((i) => i.key === key);
        if (item) this.onSaved?.(item);
      },
      onFinish: () => {
        this.saveProgress(true);
        usePlayer.getState().set({ playing: false, buffering: false });
        // autoplay found nothing in time: the app goes on once it has
        this.upNext()?.then((more) => {
          if (more) appPlayer.loadQueue(usePlayer.getState().index + 1);
        });
      },
    });
    caster.load();
    appPlayer.connect();
    this.joinDevices();
    usePlayer.subscribe((s, prev) => {
      if (s.position !== prev.position && s.current()?.key === this.loadedKey) this.loadedAt = s.position;
      if (prev.playing && !s.playing) this.saveProgress();    // paused: an episode's place, saved now
      if (s.playing && !prev.playing) this.keepOut = "";        // played again: its place is the player's again
      if (s.volume !== prev.volume || s.muted !== prev.muted) this.applyVolume();
      if (s.speed !== prev.speed) this.el.playbackRate = s.speed;
      // repeat turned on: what was started goes round, not the songs autoplay had found to follow it
      if (prev.repeat === "off" && s.repeat !== "off" && this.remote !== connect) this.dropAutoplay();
      if (prev.repeat === "artist" && s.repeat !== "artist" && this.remote !== connect) this.dropArtist();
      // a song asked to play next plays once: on later rounds of repeat it waits with the other added ones
      if (s.index !== prev.index && s.current()?.soon) {
        s.set({ queue: s.queue.map((it, i) => (i === s.index ? { ...it, soon: false } : it)) });
      }
      if (s.index !== prev.index || s.queue !== prev.queue || s.repeat !== prev.repeat || s.shuffle !== prev.shuffle) {
        this.upNext();
        this.stashAhead();
      }
      if (s.index !== prev.index || s.queue !== prev.queue || s.repeat !== prev.repeat || s.playing !== prev.playing) {
        if (this.artistDue()) this.fillArtist();
      }
    });
    useUi.subscribe((u, prev) => {
      if (u.autoplay === prev.autoplay) return;
      if (!u.autoplay) this.dropAutoplay();
      else if (this.autoplayDue()) this.fillAutoplay();
    });
    this.mediaSession();
    this.acrossReloads();
  }

  private get remote(): Remote | null {
    return connect.following ? connect : caster.active ? caster : appPlayer.active ? appPlayer : null;
  }

  /** One of the two elements. What happens counts only from the one that plays. */
  private element() {
    const el = new Audio();
    el.preload = "auto";
    const on = (ev: string, fn: () => void) => el.addEventListener(ev, () => el === this.el && fn());
    // first, so they see the song that ended rather than the next one
    for (const ev of ["playing", "waiting", "stalled", "pause", "ended", "error"]) on(ev, () => this.note(ev));
    on("timeupdate", () => this.onTime());
    on("playing", () => {
      usePlayer.getState().set({ playing: true, buffering: false, error: "" });
      this.listen();
      window.clearTimeout(this.stallTimer);
      // a minute of steady radio earns the reconnects back
      window.clearTimeout(this.steadyTimer);
      this.steadyTimer = window.setTimeout(() => (this.radioRetries = 0), 60_000);
    });
    on("pause", () => usePlayer.getState().set({ playing: false }));
    on("waiting", () => this.onWaiting());
    on("canplay", () => usePlayer.getState().set({ buffering: false }));
    on("ended", () => this.onEnded());
    on("error", () => this.onError());
    on("loadedmetadata", () => {
      const cur = usePlayer.getState().current();
      if (cur && !cur.duration && isFinite(el.duration)) usePlayer.getState().set({ duration: el.duration });
    });
    return el;
  }

  // ------------------------------------------------------------ the account's other devices

  /** Signed in, this page is one of the account's devices: it follows the one that plays, or plays
   * and takes its commands (player/connect.ts). */
  private joinDevices() {
    connect.attach({
      onFollow: () => {
        // what played here stops (its place saved first): the other device plays now
        this.saveProgress();
        if (caster.active) caster.stopMedia();
        if (appPlayer.active) appPlayer.stopMedia();
        appPlayer.standby = true;
        this.stop();
        usePlayer.getState().set({ playing: false, buffering: false });
      },
      onItem: (key) => {
        const item = usePlayer.getState().queue.find((i) => i.key === key);
        usePlayer.getState().set({ liveTitle: "", error: "" });
        if (item) this.updateMediaSession(item);
      },
      onUnfollow: (pos) => {
        appPlayer.standby = false;
        usePlayer.getState().set({ playing: false, buffering: false });
        // another library's queue doesn't play here: its songs aren't in this one
        if (usePlayer.getState().current()?.foreign) return usePlayer.getState().set({ queue: [], index: -1, position: 0, duration: 0, ordered: null });
        if (usePlayer.getState().current()) this.begin(false, pos);
      },
      onTakeover: (pos, play) => {
        appPlayer.standby = false;
        const cur = usePlayer.getState().current();
        if (!cur) return;
        this.reloaded = cur.key;      // a browser that wants a click first asks for one
        this.begin(play, cur.kind === "radio" ? undefined : pos);
      },
      onCommand: (c) => this.obey(c),
    });
    const join = (signedIn: boolean) => (signedIn ? connect.start() : connect.stop());
    join(!!useUi.getState().user);
    useUi.subscribe((u, prev) => {
      if (!!u.user !== !!prev.user) join(!!u.user);
    });
  }

  /** The item that's current, started here or on whatever plays for this page (a speaker, the app). */
  private begin(play: boolean, at?: number) {
    const s = usePlayer.getState();
    if (this.remote) return this.remote.loadQueue(s.index, at ?? 0, play);
    this.load(play, at);
  }

  /** A command from another device, for this one, which plays. */
  private obey(c: Command) {
    const s = usePlayer.getState();
    switch (c.cmd) {
      case "play":
      case "pause":
        if ((c.cmd === "play") !== (s.playing || s.buffering)) this.toggle();
        break;
      case "next":
        this.next();
        break;
      case "prev":
        this.prev(!!c.always);
        break;
      case "seek":
        this.seek(Number(c.position) || 0);
        break;
      case "jump": {
        const i = s.queue.findIndex((it) => it.key === c.key);
        if (i >= 0) this.jump(i);
        break;
      }
      case "load": {
        const queue = c.queue as PlayItem[];
        const index = Number(c.index) || 0;
        if (!queue?.length || (c.library && c.library !== connect.mine())) return;
        s.set({ queue, index, ordered: null });
        this.begin(c.play !== false, Number(c.position) || queue[index]?.resume || 0);
        break;
      }
      case "queue": {
        // the queue changed there (added, moved, removed): what plays here plays on
        const queue = c.queue as PlayItem[];
        if (c.library && c.library !== connect.mine()) return;
        const key = s.current()?.key;
        const at = queue.findIndex((it) => it.key === key);
        s.set({ queue, index: at >= 0 ? at : Math.min(Number(c.index) || 0, queue.length - 1), ordered: null });
        if (this.remote) this.remote.syncUpcoming();
        break;
      }
      case "volume":
        s.set({ volume: Number(c.volume) || 0, muted: !!c.muted });
        break;
      case "repeat":
        s.set({ repeat: c.mode as typeof s.repeat });
        break;
      case "shuffle":
        s.set({ shuffle: !!c.on });
        break;
      case "stop":
        this.clear();
        break;
    }
  }

  /** The volume of what plays: here (or on its speaker or app), or on the device this one follows. */
  setVolume(volume: number, muted: boolean) {
    if (this.remote === connect) return connect.setVolume(volume, muted);
    usePlayer.getState().set({ volume, muted });
  }

  // ------------------------------------------------------------ queue control

  /** The music comes here: a song started on this device plays on it, and the device this one followed stops (it
   * hears another plays now). Choosing a device in the picker is how music goes to another. */
  private takeHere() {
    if (!connect.following) return;
    connect.claim();
    appPlayer.standby = false;
  }

  /** Paused on the device this one follows (or gone from it), with songs this library has: play here goes on here. */
  private pausedThere() {
    const s = usePlayer.getState();
    return connect.following && !s.playing && !s.buffering && connect.sameLibrary();
  }

  play(items: PlayItem[], start = 0) {
    if (!items.length) return;
    // what's chosen here plays here, whatever another device played or still plays (2026-12-20: an album started
    // on the phone played on the computer, paused there a while before)
    this.takeHere();
    // started together: what repeat goes round (order.ts), whatever is added to the queue after
    const from = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    items = items.map((it) => ({ ...it, from, soon: false, round: undefined }));
    this.aired.clear();
    usePlayer.getState().set({ queue: items, index: start, ordered: null });
    if (this.remote) return this.remote.loadQueue(start, items[start]?.resume ?? 0);
    this.load(true);
  }

  enqueue(items: PlayItem[], next = false) {
    const s = usePlayer.getState();
    if (s.index < 0) return this.play(items);
    if (connect.following && !connect.sameLibrary()) {
      return useUi.getState().notify("The queue there is another library's music: play this here instead", "error");
    }
    const q = [...s.queue];
    // added, not started: repeat leaves them for after (order.ts); "Play next" plays next all the same, once
    q.splice(next ? s.index + 1 : q.length, 0, ...items.map((it) => ({ ...it, from: undefined, soon: next, round: undefined })));
    s.set({ queue: q });
    useUi.getState().notify(next ? `Playing next: ${items[0].title}` : `Added ${items.length > 1 ? items.length + " songs" : items[0].title} to the queue`);
    if (this.remote) this.remote.syncUpcoming();
  }

  jump(index: number) {
    const here = this.pausedThere();
    if (here) this.takeHere();
    // artist repeat goes on to the artist of a song chosen: theirs are lined up in the other's place (fillArtist)
    const s = usePlayer.getState();
    if (s.repeat === "artist" && this.remote !== connect && s.queue[index] && !s.queue[index].round) {
      const without = withoutArtist(s.queue, index);
      index = without.index;
      this.askedArtist = "";
      this.drawn = -1;
      s.set(without);
    } else s.set({ index });
    if (here) return this.begin(true, usePlayer.getState().current()?.resume ?? 0);
    if (this.remote) return this.remote.jump(index);
    this.load(true);
  }

  remove(index: number) {
    const s = usePlayer.getState();
    const q = s.queue.filter((_, i) => i !== index);
    let idx = s.index;
    if (index < idx) idx--;
    s.set({ queue: q, index: Math.min(idx, q.length - 1) });
    if (this.remote) return index === s.index ? this.remote.loadQueue(Math.min(idx, q.length - 1), 0, s.playing) : this.remote.syncUpcoming();
    if (index === s.index) this.load(s.playing);
  }

  move(from: number, to: number) {
    const s = usePlayer.getState();
    const q = [...s.queue];
    const [it] = q.splice(from, 1);
    q.splice(to, 0, it);
    let idx = s.index;
    if (from === idx) idx = to;
    else if (from < idx && to >= idx) idx--;
    else if (from > idx && to <= idx) idx++;
    s.set({ queue: q, index: idx });
    if (this.remote) this.remote.syncUpcoming();
  }

  clear() {
    if (this.remote) this.remote.stopMedia();
    this.stop();
    usePlayer.getState().set({ queue: [], index: -1, position: 0, duration: 0, ordered: null });
  }

  toggle() {
    const s = usePlayer.getState();
    const cur = s.current();
    if (!cur || this.woken) return;
    // paused on the device followed: it plays on here, where it got to (while it plays there, this pauses it)
    if (this.pausedThere()) {
      this.takeHere();
      return this.begin(true, cur.kind === "radio" ? undefined : s.position);
    }
    if (this.remote) return this.remote.toggle();
    if (this.loadedKey !== cur.key) return this.load(true, s.position || undefined);
    this.ensureAudioGraph();
    if (this.el.paused) this.el.play().catch(() => {});
    else this.el.pause();
  }

  next(auto = false) {
    const s = usePlayer.getState();
    if (!s.queue.length) return;
    if (this.remote) return this.remote.next();
    if (auto && s.repeat === "one") return this.again();
    const idx = (s.shuffle && s.queue.length > 1 ? this.ahead(1)[0] : undefined) ?? nextOf(s.queue, s.index, s.repeat);
    if (idx === null) {
      // the queue ran out: autoplay may still be finding what comes next. Clicked with nothing
      // after it, next does nothing (and an episode isn't marked as heard).
      const more = this.upNext();
      if (more) more.then((found) => (found ? this.next(auto) : auto && this.finish()));
      else if (auto) this.finish();
      return;
    }
    s.set({ index: idx });
    this.load(true);
  }

  /** Repeat one: the song that ended starts over (and counts as played again). The element
   * stops at the end of a song, so seeking back alone leaves it paused. */
  private again() {
    const cur = usePlayer.getState().current();
    if (!cur) return;
    this.scrobbled = false;
    this.seek(0, true);
    this.el.play().catch(() => {});
  }

  private finish() {
    this.saveProgress(true);
    usePlayer.getState().set({ playing: false });
  }

  /** The song before; a few seconds into a song it starts over instead, unless `always` (a
   * swipe, where the cover before is what comes in). */
  prev(always = false) {
    if (this.remote) return this.remote.prev(always);
    const s = usePlayer.getState();
    const before = prevOf(s.queue, s.index, s.repeat);
    if ((s.position > 4 && !always) || before === null) return this.seek(0);
    s.set({ index: before });
    this.load(true);
  }

  stop() {
    window.clearTimeout(this.stallTimer);
    window.clearTimeout(this.retryTimer);
    this.el.pause();
    this.el.removeAttribute("src");
    this.el.load();
    this.loadedKey = "";
    this.dropSpare();
  }

  // ------------------------------------------------------------ autoplay

  /** Autoplay, as on Spotify: with the queue about to run out, similar songs join it, picked by the
   * genre tags of the songs you chose (game music: more from the same chips). Not while the
   * queue repeats, nor after audiobooks, podcasts or radio. Shuffling here never runs out. */
  private autoplayDue() {
    const s = usePlayer.getState();
    return this.remote !== connect && useUi.getState().autoplay && repeatNow(s) === "off" && !(s.shuffle && !this.remote)
      && s.current()?.kind === "track" && s.index >= s.queue.length - 2;
  }

  private fillAutoplay(): Promise<boolean> {
    if (this.filling) return this.filling;
    const s = usePlayer.getState();
    const played = s.queue.slice(0, s.index + 1).filter((it) => it.kind === "track");
    const chosen = played.filter((it) => !it.auto);
    const seeds = (chosen.length ? chosen : played).slice(-5).reverse().map((it) => it.id);
    if (!seeds.length) return Promise.resolve(false);
    const exclude = s.queue.filter((it) => it.kind === "track").map((it) => it.id);
    const at = s.current()?.key;
    const ask = api.post<Track[]>("/api/similar", { seeds, exclude, n: 10 }).then((found) => {
      const q = usePlayer.getState().queue;
      // not wanted any more: turned off, or other music started meanwhile
      if (!found.length || !useUi.getState().autoplay || !q.some((it) => it.key === at)) return false;
      usePlayer.getState().set({ queue: [...q, ...found.map((t) => ({ ...fromTrack(t), auto: true }))] });
      if (this.remote) this.remote.syncUpcoming();
      return true;
    }).catch(() => false).finally(() => {
      this.filling = null;
    });
    this.filling = ask;
    return ask;
  }

  /** Autoplay turned off, or repeat on: the songs it lined up go (lined.ts). */
  private dropAutoplay(feedId?: number) {
    const s = usePlayer.getState();
    const queue = withoutLined(s.queue, s.index, feedId);
    if (queue.length === s.queue.length) return;
    s.set({ queue });
    if (this.remote) this.remote.syncUpcoming();
  }

  /** Artist repeat: the artist's songs aren't lined up yet (turned on now, or other music started with it on). What
   * played last, only shown so far, stays as it was until it plays (player/last.ts). */
  private artistDue() {
    const s = usePlayer.getState();
    const cur = s.current();
    return s.repeat === "artist" && this.remote !== connect && cur?.kind === "track" && !!cur.artistId && placedAt() === null
      && !s.queue.some((it) => it.round) && this.askedArtist !== cur.key;
  }

  /** Everything by the artist playing joins the queue, after what plays next of theirs (lined.ts withArtist); order.ts
   * goes round it. Without an answer the artist's songs in the queue go round, and it's asked again at the next one. */
  private async fillArtist() {
    const cur = usePlayer.getState().current()!;
    const first = !this.askedArtist;
    this.askedArtist = cur.key;
    const songs = await artistSongs(cur);
    const s = usePlayer.getState();
    if (!songs?.length) {
      if (first && s.repeat === "artist") useUi.getState().notify("Couldn't get the artist's other songs: those in the queue repeat for now", "error");
      return;
    }
    this.askedArtist = "";
    // not wanted any more: turned off, other music started, or lined up meanwhile
    if (s.repeat !== "artist" || s.current()?.artistId !== cur.artistId || s.queue.some((it) => it.round)) return;
    // the app and a speaker play a queue that's mixed: the artist's songs go in it as it was, and it's mixed again
    const mixed = !!this.remote && s.shuffle;
    if (mixed) unshuffle();
    this.drawn = -1;
    const now = usePlayer.getState();
    now.set({ queue: withArtist(now.queue, now.index, songs) });
    if (mixed) shuffleUpcoming();
    if (this.remote) this.remote.syncUpcoming();
  }

  /** Artist repeat turned off: the songs it lined up go, but for the one that plays. */
  private dropArtist() {
    this.askedArtist = "";
    const s = usePlayer.getState();
    if (!s.queue.some((it) => it.round)) return;
    this.drawn = -1;
    s.set(withoutArtist(s.queue, s.index));
    if (this.remote) this.remote.syncUpcoming();
  }

  /** What comes once the queue runs out: similar songs, or the podcast's next episode. */
  private upNext(): Promise<boolean> | null {
    return this.filling ?? (this.autoplayDue() ? this.fillAutoplay() : this.episodeDue() ? this.fillEpisode() : null);
  }

  /** A podcast's own autoplay (switched on its page): the episode after this one in its list joins
   * the queue, in the order the page is sorted (a serial from the start, news from the top). */
  private episodeDue() {
    const s = usePlayer.getState();
    const cur = s.current();
    return this.remote !== connect && cur?.kind === "episode" && !!cur.feedId && repeatNow(s) === "off" && s.index >= s.queue.length - 1 && this.askedNext !== cur.key;
  }

  private fillEpisode(): Promise<boolean> {
    const cur = usePlayer.getState().current()!;
    this.askedNext = cur.key;
    const order = useUi.getState().browse[`podcast:${cur.feedId}`]?.sort === "oldest" ? "oldest" : "newest";
    const ask = api.get<{ next: Episode | null }>(`/api/podcasts/episodes/${cur.id}/next`, { order }).then(({ next }) => {
      const q = usePlayer.getState().queue;
      // not wanted any more (other things play), or in the queue already
      if (!next || !q.some((it) => it.key === cur.key) || q.some((it) => it.key === `episode:${next.id}`)) return false;
      usePlayer.getState().set({ queue: [...q, { ...fromEpisode(next), auto: true }] });
      if (this.remote) this.remote.syncUpcoming();
      return true;
    }).catch(() => false).finally(() => {
      this.filling = null;
    });
    this.filling = ask;
    return ask;
  }

  /** A podcast's autoplay switched: its next episode joins the queue now, or the one it lined up goes. */
  podcastAutoplay(feedId: number, on: boolean) {
    if (!on) return this.dropAutoplay(feedId);
    this.askedNext = "";
    this.upNext();
  }

  // ------------------------------------------------------------ loading & seeking

  private srcFor(item: PlayItem, at: number) {
    const q = useUi.getState().quality;
    const params = new URLSearchParams();
    if (q !== "original" && item.kind !== "radio") params.set("q", q);
    const cushion = useUi.getState().radioBuffer;
    if (item.kind === "radio" && cushion > 0) params.set("buffer", String(cushion));
    if (at > 0.5) params.set("t", at.toFixed(1));
    const s = params.toString();
    return s ? item.src + (item.src.includes("?") ? "&" : "?") + s : item.src;
  }

  private load(autoplay: boolean, at?: number) {
    const s = usePlayer.getState();
    const item = s.current();
    window.clearInterval(this.radioTimer);
    if (!item) return;
    const reloaded = this.reloaded === item.key;
    this.reloaded = "";
    this.saveProgress();
    this.loadedAt = at ?? item.resume ?? 0;
    this.scrobbled = false;
    this.radioRetries = 0;
    window.clearTimeout(this.stallTimer);
    window.clearTimeout(this.retryTimer);
    s.set({ position: at ?? item.resume ?? 0, duration: item.duration, liveTitle: "", error: "", buffering: autoplay });
    const start = at ?? item.resume ?? 0;
    this.offset = 0;
    this.loadedKey = item.key;
    this.aired.add(item.key);
    // the next song, loaded while the last one played, takes over without a gap
    const ahead = this.spareKey === item.key && start < 0.5 && !this.spareRefused && !this.spare.error;
    if (ahead) this.swap();
    else {
      this.dropSpare();
      this.el.src = stash.url(item.key) ?? this.srcFor(item, 0);
    }
    this.el.playbackRate = item.kind === "book" || item.kind === "episode" ? s.speed : 1;
    if (start > 0.5) {
      // native files seek in place; streams that can't are restarted at the offset
      const once = () => {
        this.el.removeEventListener("loadedmetadata", once);
        this.seek(start, autoplay);
      };
      this.el.addEventListener("loadedmetadata", once);
    }
    if (autoplay) {
      this.ensureAudioGraph();
      this.el.play().catch((e) => {
        usePlayer.getState().set({ playing: false, buffering: false });
        if (e?.name !== "NotAllowedError") return;
        // after a reload the browser may want a click first
        if (reloaded) return this.playOnTouch(item.key);
        // a browser that only lets an element play that was started by a tap (iOS): back to the one
        // that played, which loads each song itself from now on
        if (ahead) {
          this.spareRefused = true;
          this.swap();
          return this.load(true);
        }
        // a phone may refuse to start the next song while the screen is off
        this.stalled = true;
        this.note("refused to start");
        report("media", `The browser wouldn't start ${item.title}: ${e.message}`);
      });
    }
    if (item.kind === "radio") this.pollRadio(item);
    this.updateMediaSession(item);
    this.stashAhead();
  }

  // ------------------------------------------------------------ the next song, ahead of time

  /** The items that play after this one, as far as `n` (shuffle knows only its next pick). */
  private ahead(n: number): number[] {
    const s = usePlayer.getState();
    if (s.index < 0) return [];
    if (s.shuffle && s.queue.length > 1) {
      const repeat = repeatNow(s);
      if (repeat === "all" || repeat === "artist") {     // what goes round, in a random order, each once a round
        const round = order(s.queue, s.index, repeat).slice(1);
        if (!round.length) return [];
        if (s.queue[round[0]].soon) return [round[0]];   // asked to play next
        if (!round.includes(this.drawn)) {
          let left = round.filter((i) => !this.aired.has(s.queue[i].key));
          if (!left.length) {
            this.aired.clear();
            left = round;
          }
          this.drawn = left[Math.floor(Math.random() * left.length)];
        }
        return [this.drawn];
      }
      if (this.drawn < 0 || this.drawn >= s.queue.length || this.drawn === s.index) {
        do this.drawn = Math.floor(Math.random() * s.queue.length);
        while (this.drawn === s.index);
      }
      return [this.drawn];
    }
    return order(s.queue, s.index, s.repeat).slice(1, 1 + n);
  }

  /** The next song loads into the spare element while this one plays, and takes over the moment
   * this one ends. That also starts a chip tune's render, or an online tune's download. */
  private readyNext() {
    const s = usePlayer.getState();
    const next = s.repeat === "one" ? undefined : s.queue[this.ahead(1)[0] ?? -1];
    if (!next || this.remote || this.spareRefused || !loadsAhead(next) || (next.resume ?? 0) > 0.5) return;
    const whole = stash.url(next.key);
    // loaded already, unless the whole file has come since; one that failed (no connection) tries again now and then
    if (this.spareKey === next.key && (!whole || this.spare.src === whole) && (!this.spare.error || Date.now() - this.spareAt < 5000)) return;
    this.spareKey = next.key;
    this.spareAt = Date.now();
    this.spare.src = whole ?? this.srcFor(next, 0);
  }

  /** The spare plays from now on; the element that played waits for the song after. */
  private swap() {
    const done = this.el;
    this.el = this.spare;
    this.spare = done;
    this.spareKey = "";
    done.pause();
    done.removeAttribute("src");
    done.load();
    this.applyVolume();
    this.listen();
  }

  private dropSpare() {
    this.spareKey = "";
    if (!this.spare.getAttribute("src")) return;
    this.spare.removeAttribute("src");
    this.spare.load();
  }

  /** Away from wifi: the song that plays and the next two, downloaded whole (player/stash.ts). */
  private stashAhead() {
    const s = usePlayer.getState();
    const keep = [this.loadedKey, this.spareKey];
    if (this.remote || !onMobileData() || s.index < 0) return stash.set([], keep);
    const items = [s.index, ...this.ahead(2)].map((i) => s.queue[i]).filter((it) => it && stashable(it));
    stash.set(items.map((it) => ({ key: it.key, url: this.srcFor(it, 0) })), keep);
  }

  seek(t: number, play?: boolean) {
    const s = usePlayer.getState();
    const item = s.current();
    if (!item) return;
    if (item.kind === "radio") return;
    t = Math.max(0, item.duration ? Math.min(t, item.duration - 0.5) : t);
    if (this.remote) return this.remote.seek(t);
    const local = t - this.offset;
    const el = this.el;
    const whole = el.src.startsWith("blob:");
    const canSeek = whole || (el.seekable.length > 0 && local >= 0 && el.seekable.end(el.seekable.length - 1) >= local - 1
      && isFinite(el.duration));
    // an episode has no stream from a time (the server hands over its file as it is): the element goes there
    // itself, once it knows the file if it doesn't yet
    if (canSeek || (item.kind === "episode" && !this.offset)) {
      el.currentTime = local;
    } else {
      const wasPlaying = play ?? !el.paused;
      this.offset = t;
      el.src = this.srcFor(item, t);
      if (wasPlaying) el.play().catch(() => {});
    }
    s.set({ position: t });
  }

  // ------------------------------------------------------------ events

  private onTime() {
    if (this.remote) return;
    const item = usePlayer.getState().current();
    if (!item) return;
    const pos = this.offset + this.el.currentTime;
    const now = Date.now();
    if (this.hiddenAt && this.lastTick && now - this.lastTick > 10_000 && !this.el.paused) {
      this.stalled = true;
      this.note(`no progress for ${Math.round((now - this.lastTick) / 1000)}s`);
    }
    this.lastTick = now;
    this.progress(pos, isFinite(this.el.duration) ? this.el.duration : 0);
    // chip renders are cut to length; a stream that runs over the planned time stops here
    if ((item.kind === "track" || item.kind === "online") && item.duration && pos > item.duration + 1.5) this.onEnded();
  }

  /** Bookkeeping as playback moves on, here or on a Cast speaker: plays, resume points, the next song. */
  private progress(pos: number, mediaDuration = 0) {
    const s = usePlayer.getState();
    const item = s.current();
    if (!item) return;
    s.set({ position: pos });
    const dur = item.duration || mediaDuration;
    if (!this.scrobbled && item.kind === "track" && (pos > 30 || (dur && pos > dur / 2))) {
      this.scrobbled = true;
      api.post("/api/plays", { track_id: item.id }).catch(() => {});
    }
    if (Date.now() - this.lastSave > 10000) this.saveProgress();
    if (dur && dur - pos < 45 && !this.remote) this.readyNext();
  }

  private onEnded() {
    if (this.remote) return;
    this.saveProgress(true);
    this.next(true);
  }

  /** A dropped or stalled station: connect again, a few times, before giving up. */
  private reconnectRadio(): boolean {
    const item = usePlayer.getState().current();
    if (!item || item.kind !== "radio" || this.radioRetries >= 3) return false;
    this.radioRetries++;
    usePlayer.getState().set({ buffering: true, error: "" });
    this.el.src = this.srcFor(item, 0);
    this.el.play().catch(() => {});
    return true;
  }

  private onError() {
    if (this.remote) return;
    const item = usePlayer.getState().current();
    if (!item || !this.el.getAttribute("src")) return;
    if (item.kind === "radio") return this.failed(item);
    // the connection dropped: the downloaded copy plays on, or the song waits for the connection
    const lost = () => this.rescue() || this.awaitConnection(item);
    if (this.el.error?.code === MediaError.MEDIA_ERR_NETWORK) return lost();
    // a song that wouldn't start says only that it couldn't (Chrome): the file, or the connection?
    const err = this.el.error;
    const src = this.el.currentSrc;
    reachable().then((up) => {
      if (usePlayer.getState().current()?.key !== item.key) return;
      if (up) this.failed(item, err, src);
      else lost();
    });
  }

  private failed(item: PlayItem, err = this.el.error, src = this.el.currentSrc) {
    if (item.kind === "radio" && this.reconnectRadio()) return;
    const msg = item.kind === "radio" ? "The station isn't answering" : `Couldn't play ${item.title}`;
    usePlayer.getState().set({ error: msg, playing: false, buffering: false });
    useUi.getState().notify(msg, "error");
    report("media", `${msg}: media error ${err?.code ?? "?"} ${err?.message || ""}`, `\n${src}`);
    if (item.kind === "track" || item.kind === "online") window.setTimeout(() => {
      if (usePlayer.getState().current()?.key === item.key) this.next(true);
    }, 2500);
  }

  // ------------------------------------------------------------ a dropped connection

  /** The music ran dry. Radio that stays silent gets a fresh connection; a song with a copy
   * downloaded ahead plays on from it; a song that stops halfway for long is started again
   * where it stopped (a connection that hung). */
  private onWaiting() {
    const item = usePlayer.getState().current();
    usePlayer.getState().set({ buffering: true });
    window.clearTimeout(this.steadyTimer);
    if (!item || this.remote) return;
    window.clearTimeout(this.stallTimer);
    if (item.kind === "radio") this.stallTimer = window.setTimeout(() => this.reconnectRadio(), 12_000);
    else if (!this.rescue() && this.el.currentTime > 0) {
      this.stallTimer = window.setTimeout(() => usePlayer.getState().current()?.key === item.key && this.awaitConnection(item), 20_000);
    }
  }

  /** Over to the copy downloaded ahead, at the same spot. */
  private rescue(): boolean {
    const cur = usePlayer.getState().current();
    const whole = cur && stash.url(cur.key);
    if (!whole || this.el.src === whole) return false;
    const at = this.offset + this.el.currentTime;
    const el = this.el;
    this.offset = 0;
    el.src = whole;
    el.addEventListener("loadedmetadata", () => (el.currentTime = at), { once: true });
    el.play().catch(() => {});
    this.note("over to the downloaded copy");
    return true;
  }

  /** No connection and no copy: the song waits, and carries on where it stopped once the
   * connection is back (out of a tunnel, say), instead of skipping song after song. */
  private awaitConnection(item: PlayItem) {
    const s = usePlayer.getState();
    const at = s.position;
    const counted = this.scrobbled;
    s.set({ buffering: true, error: "Waiting for the connection…" });
    window.clearTimeout(this.retryTimer);
    const again = () => {
      window.removeEventListener("online", again);
      window.clearTimeout(this.retryTimer);
      if (usePlayer.getState().current()?.key !== item.key || this.remote) return;
      this.load(true, at);
      this.scrobbled = counted;
      usePlayer.getState().set({ error: "Waiting for the connection…" });   // till it plays
    };
    window.addEventListener("online", again);
    this.retryTimer = window.setTimeout(again, 5000);
  }

  /** An episode's or audiobook's place, saved. One left for another keeps the place it got to, in
   * the queue too, so going back to it carries on there; one left at its very end has been heard
   * (the app or a speaker goes on by itself, and tells where it is only every few seconds). */
  /** An episode marked played or taken out of Continue listening (Podcasts.tsx) while it's the one loaded: what was
   * set stays, the place where the player stopped isn't saved over it, until it's played again. */
  leaveAlone(key: string) {
    this.keepOut = key;
  }

  saveProgress(finished = false) {
    if (this.remote === connect) return;      // the device that plays keeps the places
    const s = usePlayer.getState();
    const item = s.queue.find((i) => i.key === this.loadedKey);
    if (!item || item.key === this.keepOut) return;
    this.lastSave = Date.now();
    if (item.kind !== "book" && item.kind !== "episode") return;
    const left = item.key !== s.current()?.key;
    const pos = left ? this.loadedAt : s.position;
    const done = finished || (left && item.duration > 0 && pos > item.duration - 15);
    if (left) s.set({ queue: s.queue.map((it) => (it === item ? { ...it, resume: done ? 0 : pos } : it)) });
    // the app saves the places itself, the page asleep or not (it tells when one was left or heard)
    if (this.remote === appPlayer && appPlayer.saves) return;
    const saved = () => (done || left) && this.onSaved?.(item);
    const put = item.kind === "book" && item.bookId
      ? () => api.put(`/api/books/${item.bookId}/progress`, { position: (item.partOffset || 0) + pos, finished: done && isLastPart(item) })
      : item.kind === "episode" ? () => api.put(`/api/podcasts/episodes/${item.id}/progress`, { position: pos, finished: done }) : null;
    if (put) this.saving = this.saving.then(put).then(saved, () => {});
  }

  private pollRadio(item: PlayItem) {
    const url = item.album || "";
    const poll = () => api.get<{ title: string }>("/api/radio/nowplaying", { url }).then((r) => {
      if (usePlayer.getState().current()?.key === item.key && r.title !== usePlayer.getState().liveTitle) {
        usePlayer.getState().set({ liveTitle: r.title });
        this.updateMediaSession(item, r.title);
      }
    }).catch(() => {});
    window.setTimeout(poll, 4000);
    this.radioTimer = window.setInterval(poll, 15000);
  }

  // ------------------------------------------------------------ across a reload, and to the next time

  /** `then` once signed in: the streams need it, and the sound quality is a preference. */
  private signedIn(then: (user: User) => void) {
    const user = useUi.getState().user;
    if (user) return then(user);
    const off = useUi.subscribe((u) => {
      if (!u.user) return;
      off();
      then(u.user);
    });
  }

  /** The queue, and where it stood, are kept for this tab: after a reload (F5) the music carries
   * on from there, playing if it played. Not in the app: its own player plays on through a reload.
   * With nothing to carry on, what played last on this device shows, paused (restoreLast). */
  private acrossReloads() {
    this.signedIn((user) => this.rememberLast(user));
    if (appPlayer.available) return;      // the app says when it has nothing to play (onIdle)
    const queue = kept<{ user: number; queue: PlayItem[]; ordered?: string[] | null }>(KEPT_QUEUE);
    const at = kept<Kept>(KEPT_AT);
    const start = (user: User) => {
      if (!this.carryOn(user, queue, at)) this.restoreLast(user);
      let last = 0;
      const where = () => {
        const s = usePlayer.getState();
        last = Date.now();
        const playing = s.playing || s.buffering || this.held === s.current()?.key;
        keep(KEPT_AT, { user: user.id, index: s.index, position: s.position, playing, remote: !!this.remote,
                        counted: this.scrobbled } satisfies Kept);
      };
      usePlayer.subscribe((s, prev) => {
        if (s.queue !== prev.queue || s.ordered !== prev.ordered) keep(KEPT_QUEUE, { user: user.id, queue: s.queue, ordered: s.ordered });
        if (s.index !== prev.index || s.playing !== prev.playing || Date.now() - last > 3000) where();
      });
      window.addEventListener("pagehide", where);
      document.addEventListener("visibilitychange", () => document.hidden && where());
    };
    this.signedIn(start);
  }

  private carryOn(user: User, saved: { user: number; queue: PlayItem[]; ordered?: string[] | null } | null, at: Kept | null) {
    const s = usePlayer.getState();
    const item = at && saved?.queue[at.index];
    if (!item || saved.user !== user.id || at.user !== user.id || s.queue.length) return false;
    const pos = item.kind === "radio" ? 0 : at.position;
    s.set({ queue: saved.queue, index: at.index, ordered: saved.ordered ?? null });
    // a speaker that played may still play: it says what (player/cast.ts), and the queue is in place meanwhile
    const here = !at.remote && !this.remote;
    if (here && at.playing) {
      this.reloaded = item.key;
      this.load(true, pos);
    } else if (here && item.kind !== "radio") this.load(false, pos);
    else {
      s.set({ position: pos, duration: item.duration });
      this.updateMediaSession(item);
    }
    this.scrobbled = at.counted;
    return true;
  }

  /** What plays is kept on this device (localStorage) as it goes, for restoreLast; not what another
   * device plays while this one follows it. A queue cleared is forgotten. */
  private rememberLast(user: User) {
    let from = 0;
    let size = 0;
    let last = 0;
    const queue = () => {
      const s = usePlayer.getState();
      from = s.queue.length > LAST_MAX ? Math.min(Math.max(0, s.index - 100), s.queue.length - LAST_MAX) : 0;
      const part = s.queue.slice(from, from + LAST_MAX);
      size = part.length;
      keep(LAST_QUEUE, { user: user.id, library: useShell.getState().library, from, queue: part, ordered: s.ordered } satisfies LastQueue, localStorage);
    };
    const where = () => {
      const s = usePlayer.getState();
      const cur = s.current();
      if (!cur || connect.following) return;
      if (s.index < from || s.index >= from + size) queue();
      last = Date.now();
      keep(LAST_AT, { user: user.id, index: s.index, position: cur.kind === "radio" ? 0 : s.position, at: placedAt() ?? last } satisfies LastAt,
           localStorage);
    };
    usePlayer.subscribe((s, prev) => {
      if (connect.following) return;
      if (!s.queue.length && prev.queue.length) {
        try {
          localStorage.removeItem(LAST_QUEUE);
          localStorage.removeItem(LAST_AT);
        } catch {
          /* not allowed */
        }
      } else if (s.queue !== prev.queue || s.ordered !== prev.ordered) {
        queue();
        where();
      } else if (s.index !== prev.index || s.playing !== prev.playing || Date.now() - last > 15_000) where();
    });
    window.addEventListener("pagehide", where);
    document.addEventListener("visibilitychange", () => document.hidden && where());
  }

  /** The page or the app started with nothing to play: what played last on this device shows, paused
   * where it was, and Play carries on. The app's player keeps its own (`app`: Android's LastPlayed.kt, as
   * its page sleeps while the phone plays on; Muzix Desktop's player.py, as the page's storage is written
   * a while later); the newest counts, Muzix Connect's too (player/last.ts). */
  private restoreLast(user: User, app?: AppLast | null) {
    const q = kept<LastQueue>(LAST_QUEUE, localStorage);
    const at = kept<LastAt>(LAST_AT, localStorage);
    const mine = q && at && q.user === user.id && at.user === user.id && (q.library ?? null) === useShell.getState().library
      ? { queue: q.queue, index: at.index - q.from, position: at.position, ordered: q.ordered ?? null, at: at.at } : null;
    const theirs = app?.queue.length ? { ...app, ordered: null } : null;
    let last = mine && theirs ? (theirs.at > mine.at ? theirs : mine) : mine || theirs;
    if (theirs && last === theirs && mine) {
      // the app's player has the stretch of the queue it was handed: the whole queue, as kept here, where it
      // got to, if what's kept here goes on with the same songs (the page's storage may be behind)
      const tail = theirs.queue.slice(theirs.index).map((it) => it.key);
      const fits = (i: number) => tail.every((key, j) => mine.queue[i + j]?.key === key);
      const starts = mine.queue.map((_, i) => i).filter(fits);
      const i = starts.find((i) => i >= mine.index) ?? starts[0];
      if (i !== undefined) last = { ...mine, index: i, position: theirs.position, at: theirs.at };
    }
    const item = last?.queue[last.index];
    if (!last || !item || connect.following || !mayPlace(last.at)) return;
    const pos = item.kind === "radio" ? 0 : last.position;
    place(last.queue, last.at);
    usePlayer.getState().set({ queue: last.queue, index: last.index, ordered: last.ordered, position: pos, duration: item.duration,
                               playing: false, buffering: false });
    this.scrobbled = pos > 30;          // counted then, most likely
  }

  /** The browser wouldn't play without being clicked first: the first click or key press carries
   * on. A click on play itself doesn't then pause it again. */
  private playOnTouch(key: string) {
    const ask = "The browser held the music back after the reload: click anywhere to carry on";
    const stop = () => {
      this.held = "";
      if (useUi.getState().toast?.text === ask) useUi.setState({ toast: null });
      window.removeEventListener("click", go, true);
      window.removeEventListener("keydown", go, true);
    };
    const go = () => {
      const s = usePlayer.getState();
      if (s.current()?.key !== key || s.playing || this.remote) return stop();
      this.woken = true;
      window.setTimeout(() => (this.woken = false));
      this.ensureAudioGraph();
      this.el.play().then(stop, () => {});
    };
    this.held = key;
    window.addEventListener("click", go, true);
    window.addEventListener("keydown", go, true);
    useUi.getState().notify(ask, "info", { label: "Play", run: go });
  }

  // ------------------------------------------------------------ while the screen is off

  /** Playback while the page is hidden is traced; a stall in it goes to the server's log. */
  private onVisibility() {
    if (document.hidden) {
      this.hiddenAt = Date.now();
      this.trace = [];
      this.stalled = false;
      this.lastEnd = 0;
      return;
    }
    // iOS may have stopped the audio graph the music plays through (no captureStream there)
    if (this.ctx && this.ctx.state !== "running" && !this.el.paused) this.ctx.resume().catch(() => {});
    // a song ended and the next never started, the music went silent, or playback stopped moving
    if (this.hiddenAt && (this.stalled || (this.lastEnd && !this.el.ended))) {
      const away = Math.round((Date.now() - this.hiddenAt) / 1000);
      report("background", `Playback stalled while the page was hidden (${away}s)`, `\n${this.trace.join("\n")}`);
    }
    this.hiddenAt = 0;
  }

  private note(what: string) {
    if (!this.hiddenAt) return;
    const now = Date.now();
    if (what === "ended") this.lastEnd = now;
    if (what === "playing") {
      if (this.lastEnd && now - this.lastEnd > 5000) this.stalled = true;
      this.lastEnd = 0;
      this.lastTick = now;
    }
    if (this.trace.length < 40) {
      const item = usePlayer.getState().current();
      this.trace.push(`+${Math.round((now - this.hiddenAt) / 1000)}s ${what}: ${item?.title ?? "?"} at ${Math.round(this.offset + this.el.currentTime)}s`);
    }
  }

  // ------------------------------------------------------------ audio graph & levels

  /** The analyser behind the skins' backdrops. Where the browser can copy the element's sound
   * (captureStream), the analyser listens to the copy and the element plays to the speakers
   * itself: a phone that pauses Web Audio with the screen off then doesn't stop the music.
   * Elsewhere (Safari, so every iPhone and iPad) the element plays through the audio graph,
   * which the "playback" audio session keeps running with the screen off. */
  ensureAudioGraph() {
    if (this.ctx) {
      if (this.ctx.state !== "running") this.ctx.resume().catch(() => {});   // iOS also has "interrupted"
      return;
    }
    try {
      const ctx = new AudioContext();
      this.ctx = ctx;
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.smoothingTimeConstant = 0.78;
      this.freq = new Uint8Array(this.analyser.frequencyBinCount);
      ctx.addEventListener("statechange", () => {
        this.note(`audio graph ${ctx.state}`);
        // the music itself plays through the graph here: stopping it silenced the music
        if (this.hiddenAt && !this.copies.size && ctx.state !== "running" && !this.el.paused) this.stalled = true;
      });
      const els = [this.el, this.spare] as (HTMLAudioElement & { captureStream?: () => MediaStream })[];
      if (typeof els[0].captureStream === "function") {
        for (const el of els) {
          const copy = el.captureStream!();
          copy.addEventListener("addtrack", () => this.listen());
          this.copies.set(el, copy);
        }
        const silent = ctx.createGain();
        silent.gain.value = 0;
        this.analyser.connect(silent).connect(ctx.destination);   // keeps the analyser running
        this.listen();
      } else {
        for (const el of els) ctx.createMediaElementSource(el).connect(this.analyser);
        this.analyser.connect(ctx.destination);
      }
    } catch {
      this.ctx = null;
    }
  }

  /** Points the analyser at the playing element's newest audio track: every song brings one, and
   * Chrome leaves the old ones in the stream, silent. */
  private listen() {
    const copy = this.copies.get(this.el);
    if (!this.ctx || !copy || !this.analyser) return;
    const tracks = copy.getAudioTracks();
    const track = tracks.at(-1);
    for (const old of tracks.slice(0, -1)) {
      copy.removeTrack(old);
      old.stop();
    }
    if (!track || track.id === this.copyTrack) return;
    this.copySource?.disconnect();
    this.copyTrack = track.id;
    this.copySource = this.ctx.createMediaStreamSource(new MediaStream([track]));
    this.copySource.connect(this.analyser);
  }

  /** Frequency data (0..255 per bin), or null when nothing is analysable. */
  spectrum(): Uint8Array | null {
    if (appPlayer.active) return appPlayer.spectrum();      // the app plays: its own (Muzix Desktop's)
    if (!this.analyser || !this.freq || this.el.paused) return null;
    this.analyser.getByteFrequencyData(this.freq);
    return this.freq;
  }

  /** 0..1 loudness with bass emphasis, for beat-reactive effects. */
  level(): { level: number; bass: number } {
    const f = this.spectrum();
    if (!f) return { level: 0, bass: 0 };
    let sum = 0;
    let bass = 0;
    for (let i = 0; i < f.length; i++) {
      sum += f[i];
      if (i < 12) bass += f[i];
    }
    return { level: sum / f.length / 255, bass: bass / 12 / 255 };
  }

  private applyVolume() {
    const s = usePlayer.getState();
    if (this.remote === connect) return;       // its own volume, which this device's doesn't change
    if (this.remote) return this.remote.setVolume(s.muted ? 0 : s.volume, s.muted);
    for (const el of [this.el, this.spare]) el.volume = s.muted ? 0 : s.volume ** 1.6 * this.fade;   // perceptual curve
  }

  /** The sleep timer's fade (player/sleep.ts): 1 is the volume as set, 0 silence. Here only: a speaker or the app
   * keeps its own. */
  private fade = 1;
  setFade(f: number) {
    if (f === this.fade) return;
    this.fade = f;
    this.applyVolume();
  }

  /** Pauses what plays (nothing when it doesn't). */
  pause() {
    if (usePlayer.getState().playing) this.toggle();
  }

  // ------------------------------------------------------------ media keys

  private mediaSession() {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    ms.setActionHandler("play", () => this.toggle());
    ms.setActionHandler("pause", () => this.toggle());
    ms.setActionHandler("nexttrack", () => this.next());
    ms.setActionHandler("previoustrack", () => this.prev());
    ms.setActionHandler("seekto", (d) => d.seekTime !== undefined && this.seek(d.seekTime));
    ms.setActionHandler("seekforward", () => this.seek(usePlayer.getState().position + 15));
    ms.setActionHandler("seekbackward", () => this.seek(usePlayer.getState().position - 15));
  }

  private updateMediaSession(item: PlayItem, live = "") {
    if (!("mediaSession" in navigator)) return;
    const art = item.art ? [{ src: sized(item.art, 600), sizes: "600x600" }] : [];
    if (live && appPlayer.active) appPlayer.meta(live, item.title);
    navigator.mediaSession.metadata = new MediaMetadata({
      title: live || item.title, artist: live ? item.title : item.artist, album: item.album || "", artwork: art,
    });
    document.title = `${live || item.title} · ${item.artist || useUi.getState().siteName}`;
  }
}

/** Whether Muzix answers: a song that won't start may just be out of reach. */
function reachable() {
  return fetch("/api/health", { cache: "no-store", signal: AbortSignal.timeout(8000) }).then((r) => r.ok, () => false);
}

function isLastPart(item: PlayItem) {
  const s = usePlayer.getState();
  return !s.queue.some((i) => i.bookId === item.bookId && (i.partOffset || 0) > (item.partOffset || 0));
}

export const engine = new Engine();
