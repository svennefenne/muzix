/** Playback in the Muzix Android app. The app's own player (Android's Media3, in a service)
 * holds the next stretch of the queue and plays it, so songs go on with the screen off and the
 * lock screen, headset and car controls work. The engine hands its controls to this module the
 * way it does to a Cast speaker; the app reports back what plays and where (android/…/PlayerBridge.kt).
 * The app casts by itself too: every entry carries the signed link a speaker would play. */

import { sized } from "../api";
import { create } from "zustand";
import { type Collection, type Downloaded, useDownloads } from "../downloads";
import { report } from "../components/ErrorBoundary";
import { usePlayer, type PlayItem, type Repeat } from "../store/player";
import { useUi } from "../store/ui";
import { type CastHooks, type CastState, type Slim, castArt, castLink, castMime, castUrl, shuffleUpcoming, slim, unshuffle } from "./cast";
import { handover, nextOf, prevOf, repeatNow } from "./order";

interface Bridge {
  postMessage(data: string): void;
  addEventListener(type: "message", listener: (e: MessageEvent<string>) => void): void;
}

declare global {
  interface Window {
    MuzixApp?: Bridge;
  }
}

export interface AppHooks extends CastHooks {
  onFinish(): void;                // the queue played to its end
  onSaved(key: string): void;      // the app saved where an episode or audiobook was left, or that it was heard
  onIdle(last: AppLast | null): void;   // the app has nothing to play; what it played last, if it kept that
}

/** What the app's own player played last (Android: LastPlayed.kt, 0.10.17 on; Muzix Desktop: player.py, 0.4.16 on). */
export interface AppLast { queue: PlayItem[]; index: number; position: number; at: number }

interface AppState {
  key: string; position: number; duration: number; playing: boolean; buffering: boolean;
  seekable: boolean; ended: boolean; left: number;
}

/** The page is the Android app's (its web view says MuzixApp/<version> (Android)); Muzix Desktop's isn't. A few
 * pages are laid out for it alone (the album's buttons and songs, the cover's back, swiping episodes away),
 * with <html data-shell="android"> for their styles. */
export const inAndroidApp = typeof navigator !== "undefined" && /MuzixApp\//.test(navigator.userAgent);

/** The page is Muzix Desktop's: it has the app's bridge and isn't the Android app. */
export const inDesktopApp = typeof window !== "undefined" && !!window.MuzixApp && !inAndroidApp;

const WINDOW = 100;    // songs handed over at a time
const TOP_UP = 20;     // hand over more when the app gets down to this many

class AppPlayer {
  readonly available = typeof window !== "undefined" && !!window.MuzixApp;
  private hooks: AppHooks | null = null;
  private connected = false;
  /** The app saying what the phone's volume is now (its buttons, another device): the slider follows, and nothing
   * goes back. Sent back, a report that waited while the page was frozen set the phone to what it was then, after
   * the buttons had changed it (it went back to the page's old volume once the app was opened again). */
  private hearing = false;
  private state: AppState | null = null;
  private offset = 0;              // where the current song's stream started, when it was restarted at a time
  private handed = new Set<string>();
  private asked = "";              // the item we last started; one the app goes on to by itself starts at 0
  sharesNative = false;            // the app opens Android's share sheet (copy, shareSheet)
  private clipboard = false;       // the app copies to the clipboard
  /** The app saves where episodes and audiobooks got to, and carries on in one heard partly, itself
   * (since 0.5.0): the page sleeps with the screen off, the app's player doesn't. */
  saves = false;
  /** The phone's own name (Settings → About phone), for the other devices' device pickers (since 0.7.0). */
  deviceName = "";
  /** The app's own id as one of the account's devices (player/connect.ts; Android 0.10.17, Muzix Desktop 0.4.16 on). */
  deviceId = "";
  /** Another device plays (player/connect.ts): the app's player is stopped, and what it says about itself doesn't count. */
  standby = false;
  /** The app downloads and installs a newer version of itself (since 0.8.0). */
  updates = false;
  /** The app runs the sleep timer itself (player/sleep.ts), so it fades and pauses with the page asleep. */
  sleeps = false;

  get active() {
    return this.connected;
  }

  attach(hooks: AppHooks) {
    this.hooks = hooks;
  }

  connect() {
    const app = window.MuzixApp;
    if (!app) return;
    app.addEventListener("message", (e) => this.onMessage(e.data));
    this.send({ t: "hello" });
    useUi.subscribe((u, prev) => {
      if (this.connected && (u.quality !== prev.quality || u.radioBuffer !== prev.radioBuffer || u.autoplay !== prev.autoplay || u.browse !== prev.browse
        || u.downloadWifi !== prev.downloadWifi)) this.prefs();
    });
    usePlayer.subscribe((s, prev) => {
      if (!this.connected) return;
      if (s.repeat !== prev.repeat) {
        this.repeat();
        this.syncUpcoming();      // repeat on: one round of what goes round; off: the queue as it lies
      }
      if (s.speed !== prev.speed) this.speed();
      if (s.shuffle && !prev.shuffle) {
        shuffleUpcoming();
        this.syncUpcoming();
      } else if (!s.shuffle && prev.shuffle && unshuffle()) {
        this.syncUpcoming();      // shuffle off: the queue in its order again
      }
    });
    // the status and navigation bars follow the skin's background
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      const bars = () => this.send({ t: "bars", color: meta.getAttribute("content") || "" });
      new MutationObserver(bars).observe(meta, { attributes: true, attributeFilter: ["content"] });
      bars();
    }
  }

  /** This page as one of the account's devices (player/connect.ts), and its sound settings: the app keeps
   * the device's connection itself while the page is out of view and frozen (ConnectLink.kt, since 0.7.2). */
  tellDevice(hello: object) {
    this.send({ t: "device", hello });
  }

  private prefs() {
    const ui = useUi.getState();
    // autoplay: the app carries it on itself while the page is frozen (android/…/Autoplay.kt), a podcast's
    // next episode too, in the order its page is sorted: `oldest` are the podcasts sorted oldest first
    const oldest = Object.entries(ui.browse).filter(([k, b]) => k.startsWith("podcast:") && b?.sort === "oldest").map(([k]) => Number(k.slice(8)));
    this.send({ t: "prefs", quality: ui.quality, radioBuffer: ui.radioBuffer, autoplay: ui.autoplay, oldest, downloadWifi: ui.downloadWifi });
  }

  /** Back to the app's screen for the server's address. */
  changeServer() {
    this.send({ t: "server" });
  }

  /** The user menu's switch: the music on this phone or computer (the app's own library), or the server's. */
  useLibrary(which: "server" | "local") {
    this.send({ t: "library", which });
  }

  /** Another folder for the app's own library: the system's folder picker (Android 0.10.1, Muzix Desktop 0.3.2 on). */
  addFolder() {
    this.send({ t: "folder" });
  }

  /** The app puts text on the system's clipboard itself (Android 0.10.32, Muzix Desktop 0.4.37 on): a page
   * on a plain-http address, or in Qt's web view, may not be allowed to. False: the page has to. */
  copy(text: string): boolean {
    if (!this.clipboard) return false;
    this.send({ t: "copy", text });
    return true;
  }

  /** Android's share sheet (messages, mail, chat apps) for a link (Android 0.10.32 on). */
  shareSheet(url: string, title: string) {
    this.send({ t: "share", url, title });
  }

  /** A page of the server's web version, in the phone's browser: the app has no admin pages of its own. */
  openOnServer(path: string) {
    const url = location.origin + path;
    if (this.available) this.send({ t: "open", url });
    else window.open(url, "_blank", "noopener");
  }

  // ------------------------------------------------------------ the backdrops' spectrum (the app's player)

  private freq = new Uint8Array(256);
  private heard = 0;

  /** The app's spectrum (base64, a byte per band, as the analyser's), smoothed as the analyser smooths. */
  private onSpectrum(bands: string) {
    const raw = atob(bands);
    for (let i = 0; i < this.freq.length && i < raw.length; i++) this.freq[i] = 0.78 * this.freq[i] + 0.22 * raw.charCodeAt(i);
    this.heard = performance.now();
  }

  /** The playing song's frequency data, while the app sends it (engine.ts's spectrum()). */
  spectrum(): Uint8Array | null {
    return performance.now() - this.heard < 300 ? this.freq : null;
  }

  // ------------------------------------------------------------ downloads (downloads.ts)

  private onDownloads(list: Downloaded[], offline: boolean) {
    const was = useDownloads.getState();
    useDownloads.getState().set({ available: true, list, offline });
    // the server gone, or back: the page starts again from what it can reach
    if (was.available && was.offline !== offline) window.dispatchEvent(new Event("muzix:reachable"));
  }

  /** A collection onto the phone, in the format the device's settings ask for. */
  download(c: Collection) {
    const ui = useUi.getState();
    const items = c.items.map((it) => {
      const u = new URL(it.src, location.origin);
      if (ui.downloadFormat !== "original") u.searchParams.set("q", "high");
      return { key: it.key, url: u.toString(), title: it.title, artist: it.artist, album: it.album || "",
               duration: it.duration, muzix: JSON.stringify(slim(it)) };
    });
    this.send({ t: "download", collection: { ...c, items }, wifiOnly: ui.downloadWifi });
  }

  undownload(id: string) {
    this.send({ t: "undownload", id });
  }

  /** The page's sign-in state, which the app keeps to open offline. */
  signedIn(state: object) {
    this.send({ t: "signedIn", state });
  }

  /** A newer version of the app (appUpdate.ts): the app downloads it and opens Android's installer, or
   * Muzix Desktop puts it in and starts again (0.4.6 on); an older app, which can't, opens it in the
   * browser, which downloads it. */
  update(url: string) {
    if (this.updates) this.send({ t: "update", url });
    else location.assign(url);
  }

  private send(msg: object) {
    window.MuzixApp?.postMessage(JSON.stringify(msg));
  }

  // ------------------------------------------------------------ handing the queue over

  private url(it: PlayItem, from: number) {
    const u = new URL(it.src, location.origin);
    const ui = useUi.getState();
    if (it.kind === "radio") {
      if (ui.radioBuffer > 0) u.searchParams.set("buffer", String(ui.radioBuffer));
    } else if (ui.quality !== "original") u.searchParams.set("q", ui.quality);
    if (from > 0.5) u.searchParams.set("t", from.toFixed(1));
    return u.toString();
  }

  /** Whether the app gets the file as it is, and can seek in it; converted streams start at a time instead. */
  private direct(it: PlayItem) {
    if (it.kind === "episode") return true;     // an episode's stream is the file, whatever the quality
    if (useUi.getState().quality !== "original" || it.kind === "radio") return false;
    return it.castNative ?? it.kind === "book";
  }

  private item(it: PlayItem, token: string, from = 0) {
    const art = it.art ? new URL(sized(it.art, 600), location.origin).toString() : "";
    return {
      key: it.key, url: this.url(it, from), title: it.title, artist: it.artist, album: it.album || "", art,
      duration: it.kind === "radio" ? 0 : it.duration, offset: from, resume: it.resume ?? 0, muzix: JSON.stringify(slim(it)),
      cast: castUrl(it, token, from), castMime: castMime(it), castArt: castArt(it), live: it.kind === "radio",
    };
  }

  private async token() {
    try {
      return await castLink();
    } catch {
      return "";        // no speaker links; playing on the phone doesn't need them
    }
  }

  /** The items from `start` on in the order they play (with repeat on, round after round: order.ts handover), as
   * many as one handover takes. */
  private upcoming(start: number) {
    const s = usePlayer.getState();
    return handover(s.queue, start, s.repeat, WINDOW).map((i) => s.queue[i]);
  }

  /** Starts the app on the queue at `start`, `at` seconds in. */
  async loadQueue(start: number, at = 0, autoplay = true) {
    const s = usePlayer.getState();
    if (start < 0) return;
    if (s.shuffle && start === s.index) {
      shuffleUpcoming();
      start = 0;
    }
    const first = usePlayer.getState().queue[start];
    const items = this.upcoming(start);
    if (!items.length) return useUi.getState().notify("Nothing in the queue plays in the app");
    const into = at > 0.5 && items[0] === first ? at : 0;
    // the song that plays now says itself whether it can seek (a chip tune being rendered can't); an episode
    // has no stream from a time (the server hands over its file as it is): the app goes there itself
    const now = this.state?.key === items[0].key;
    const direct = items[0].kind === "episode" || (now ? !!this.state?.seekable && !this.offset : this.direct(items[0]));
    this.offset = direct ? 0 : into;
    this.asked = items[0].key;
    this.handed = new Set(items.map((it) => it.key));
    const token = await this.token();
    this.repeat();          // artist repeat is off for what has no artist here (a podcast)
    this.send({
      t: "load", index: 0, position: direct ? into : 0, play: autoplay,
      items: items.map((it, i) => this.item(it, token, i === 0 ? this.offset : 0)),
    });
    usePlayer.getState().set({ buffering: autoplay, error: "" });
  }

  /** Makes the app's upcoming songs match ours, without touching what plays now. */
  async syncUpcoming() {
    const s = usePlayer.getState();
    const want = this.upcoming(s.index).slice(s.current() ? 1 : 0);
    this.handed = new Set([s.current()?.key ?? "", ...want.map((it) => it.key)]);
    const token = await this.token();
    this.send({ t: "upcoming", items: want.map((it) => this.item(it, token)) });
  }

  /** The sleep timer (player/sleep.ts), for the app to run: pause at `at` (ms), or when `key` gets to `pos` seconds
   * (or to its end), the volume going down over the last `fade` seconds; all null turns it off. */
  sleep(timer: { at: number | null; key: string | null; pos: number | null; fade: number }) {
    if (this.sleeps) this.send({ t: "sleep", ...timer });
  }

  /** The app's speaker picker (while casting: the speaker's volume and Stop casting). */
  chooseSpeaker() {
    this.send({ t: "cast" });
  }

  // ------------------------------------------------------------ controls

  toggle() {
    const s = usePlayer.getState();
    if (!this.state?.key) return this.loadQueue(s.index, s.position, true);
    this.send({ t: this.state.playing ? "pause" : "play" });
  }

  /** The app starts an item it has from the beginning: one to carry on in (an episode left halfway)
   * is handed over again, starting there. */
  jump(index: number) {
    const it = usePlayer.getState().queue[index];
    const at = it?.resume ?? 0;
    // with repeat on, the app has the rounds from the song that played: from this one it gets them anew
    const rounds = ["all", "artist"].includes(repeatNow(usePlayer.getState()));
    if (it && this.handed.has(it.key) && at <= 0.5 && !rounds) {
      this.asked = it.key;
      this.send({ t: "jump", key: it.key });
    } else this.loadQueue(index, at);
  }

  next() {
    const s = usePlayer.getState();
    const i = nextOf(s.queue, s.index, s.repeat);
    if (i === null) return;
    if (i === s.index) this.loadQueue(i);       // repeat, and the song is all that goes round
    else this.jump(i);
  }

  prev(always = false) {
    const s = usePlayer.getState();
    const before = prevOf(s.queue, s.index, s.repeat);
    if ((s.position > 4 && !always) || before === null) return this.seek(0);
    this.jump(before);
  }

  seek(t: number) {
    const s = usePlayer.getState();
    const cur = s.current();
    if (!cur || cur.kind === "radio") return;
    // files seek in the app; converted and rendered streams are restarted at the time
    if (this.direct(cur) && !this.offset && this.state?.seekable) this.send({ t: "seek", position: t });
    else this.loadQueue(s.index, t, s.playing);
    s.set({ position: t });
  }

  /** The phone's media volume (`level`, since 0.7.1: what the other devices' sliders show);
   * older apps set their player's own volume (`value`). */
  setVolume(volume: number, muted: boolean) {
    if (this.hearing) return;
    this.send({ t: "volume", value: muted ? 0 : volume ** 1.6, muted, level: volume });
  }

  stopMedia() {
    this.send({ t: "stop" });
    this.handed.clear();
  }

  /** What a radio station plays now, for the lock screen. */
  meta(title: string, artist: string) {
    this.send({ t: "meta", title, artist });
  }

  /** Repeat, as the app's own player knows it: it goes round the list it has, which is the rounds of the artist's
   * songs with artist repeat (`artist`: what the phone tells the other devices while the page sleeps, ConnectLink.kt). */
  private repeat() {
    const mode = repeatNow(usePlayer.getState());
    this.send({ t: "repeat", mode: mode === "artist" ? "all" : mode, artist: usePlayer.getState().repeat === "artist" });
  }

  private speed() {
    const s = usePlayer.getState();
    const spoken = s.current()?.kind === "book" || s.current()?.kind === "episode";
    this.send({ t: "speed", value: spoken ? s.speed : 1 });
  }

  // ------------------------------------------------------------ the app's side

  private onMessage(data: string) {
    let m: { t?: string } & Record<string, unknown>;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (m.t === "hello") this.onHello(m as unknown as Parameters<AppPlayer["onHello"]>[0]);
    else if (this.standby && (m.t === "item" || m.t === "state" || m.t === "error")) return;
    else if (m.t === "item") this.onItem(m.key as string, (m.offset as number) || 0, m.muzix as string);
    else if (m.t === "state") this.onState(m as unknown as AppState);
    else if (m.t === "saved") this.hooks?.onSaved(m.key as string);
    else if (m.t === "slept") window.dispatchEvent(new Event("muzix:slept"));     // the app's sleep timer paused it
    else if (m.t === "volume") this.phoneVolume(m.value as number, !!m.muted);
    else if (m.t === "queue") this.onQueue(m.queue as string[], m.index as number);
    else if (m.t === "repeat") usePlayer.getState().set({ repeat: m.mode as Repeat });     // set from another device meanwhile
    else if (m.t === "downloads") this.onDownloads(m.list as Downloaded[], !!m.offline);
    else if (m.t === "spectrum") this.onSpectrum(m.bands as string);
    else if (m.t === "cast") usePlayer.getState().set({ castState: m.state as CastState, castDevice: (m.device as string) || "" });
    else if (m.t === "notify") useUi.getState().notify(m.text as string);     // Muzix Desktop's own word (its update)
    else if (m.t === "error") {
      const msg = `Couldn't play ${(m.title as string) || "this"}`;
      useUi.getState().notify(msg, "error");
      report("media", `${msg} in the app: ${m.message as string}`);
    }
  }

  /** The phone's volume as the app reports it, shown here; the store's listeners call setVolume as it changes. */
  private phoneVolume(volume: number, muted: boolean) {
    this.hearing = true;
    try {
      usePlayer.getState().set({ volume, muted });
    } finally {
      this.hearing = false;
    }
  }

  /** The app answered: it plays from now on. If it already plays something (the page was
   * reloaded), its queue becomes ours. */
  private onHello(m: { queue: string[]; index: number; state: AppState; saves?: boolean; device?: string; volume?: number; updates?: boolean;
                       downloads?: Downloaded[]; offline?: boolean; opens?: boolean; desktop?: { version: string; platform: string };
                       library?: Library; last?: { queue: string[]; index: number; position: number; at: number };
                       deviceId?: string; shares?: boolean; clipboard?: boolean; sleep?: boolean }) {
    // an app that opens the web version's admin pages in the browser (Android 0.9 on, Muzix Desktop) has none of its own;
    // Muzix Desktop says its version and system, for its updates (appUpdate.ts); an app with a library of its
    // own (Android 0.10.1, Muzix Desktop 0.3.1 on) says which one shows
    useShell.setState({ opens: !!m.opens || !!m.downloads, desktop: m.desktop ?? null, library: m.library ?? null });
    // an app that downloads (Android 0.9 on, Muzix Desktop 0.4 on) says what it has; the computer downloads the
    // files as they are, unless this device chose otherwise (its prefs, when they come, have the last word)
    if (m.downloads) this.onDownloads(m.downloads, !!m.offline);
    if (m.desktop && !useUi.getState().user?.prefs?.download_format) useUi.setState({ downloadFormat: "original" });
    // the phone's media volume is the volume here, before anything is sent to the app
    if (typeof m.volume === "number") usePlayer.getState().set({ volume: m.volume });
    this.connected = true;
    this.saves = !!m.saves;
    this.updates = !!m.updates;
    this.sleeps = !!m.sleep;
    // copies to the clipboard (both apps) and opens the share sheet (Android) itself
    this.clipboard = !!m.clipboard;
    this.sharesNative = !!m.shares;
    this.deviceName = m.device || "";
    this.deviceId = m.deviceId || "";
    this.prefs();
    this.hooks?.onStart();
    const s = usePlayer.getState();
    this.repeat();
    const queue = carried(m.queue);
    if (queue.length && !s.queue.length) {
      s.set({ queue, index: Math.max(0, m.index), ordered: null });
      this.handed = new Set(queue.map((it) => it.key));
      const cur = queue[Math.max(0, m.index)];
      if (cur) this.hooks?.onItem(cur.key);
    }
    this.onState(m.state);
    if (!queue.length) this.hooks?.onIdle(m.last ? { ...m.last, queue: carried(m.last.queue) } : null);
  }

  /** Back in view: another device gave the app a new queue while the page was frozen; it's ours now. */
  private onQueue(items: string[], index: number) {
    const queue = carried(items);
    if (!queue.length) return;
    this.handed = new Set(queue.map((it) => it.key));
    usePlayer.getState().set({ queue, index: Math.max(0, Math.min(index, queue.length - 1)), ordered: null });
  }

  private onItem(key: string, offset: number, carried: string) {
    this.offset = offset;
    const s = usePlayer.getState();
    let index = s.queue.findIndex((i) => i.key === key);
    if (index < 0) {
      try {
        s.set({ queue: [...s.queue, JSON.parse(carried) as PlayItem] });
        index = usePlayer.getState().queue.length - 1;
      } catch {
        return;
      }
    }
    const item = usePlayer.getState().queue[index];
    s.set({ index, duration: item.duration, position: offset });
    this.hooks?.onItem(key);
    this.speed();
    // gone on by itself (the last one ended, or the lock screen's next) to an episode heard halfway: on
    // from there (a newer app does it itself, as the page may only see it much later)
    const at = item.resume ?? 0;
    if (!this.saves && key !== this.asked && at > 0.5 && offset < 0.5) this.seek(at);
    this.asked = "";
  }

  private onState(st: AppState) {
    this.state = st;
    const s = usePlayer.getState();
    s.set({ playing: st.playing, buffering: st.buffering });
    if (!st.key) return;
    if (st.key === s.current()?.key) {
      if (!s.duration && st.duration) s.set({ duration: st.duration });
      this.hooks?.onTime(st.position);
    }
    if (st.ended) this.hooks?.onFinish();
    else if (st.left < TOP_UP && nextOf(s.queue, s.index, s.repeat) !== null && this.upcoming(s.index).length - 1 > st.left) {
      this.syncUpcoming();      // the app nears the end of what it has
    }
  }
}

/** The items as the app carries them (each the page's own description of it, as JSON). */
function carried(items: string[]): PlayItem[] {
  return items.map((j) => {
    try {
      return JSON.parse(j) as Slim;
    } catch {
      return null;
    }
  }).filter(Boolean) as PlayItem[];
}

/** The music the app shows: the server's, or the one on this phone or computer. */
export type Library = "server" | "local";

/** What the app around the page does itself. */
export const useShell = create<{ opens: boolean; desktop: { version: string; platform: string } | null; library: Library | null }>(
  () => ({ opens: false, desktop: null, library: null }));

export const appPlayer = new AppPlayer();
