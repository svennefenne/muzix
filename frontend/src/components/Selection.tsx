/** Admin mode: albums selected, many at once, to give them all a genre (Change genre) or add tags to them all
 * or take tags off them all (Edit tags), from the bar at the bottom. An album is selected by the box on its
 * cover or row (or the lists' Select button); then a click selects, Shift+click a run of them as they're shown,
 * and Select all all of them: the whole list where it comes a page at a time (useSelectAll), else those on the page
 * (not those under `data-pick-skip`, like an artist's Appears on). Leaving the page, Done or Escape ends it. */

import { useQuery } from "@tanstack/react-query";
import { CheckSquare, Guitar, Plus, RotateCcw, Square, Tags, X } from "lucide-react";
import { type MouseEvent, useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { create } from "zustand";
import { api, fmtNumber } from "../api";
import { useUi } from "../store/ui";
import { refreshAll, useAdminMode } from "./AdminMode";
import { useTagOverview } from "./TagEditor";
import { Loading, Modal, useMenu } from "./ui";

interface Picked { id: number; title: string }
type Params = Record<string, string | number | boolean | undefined>;
interface Whole { total: number; load: () => Promise<Picked[]> }     // the list the page shows, all of it

interface Selection {
  on: boolean;                  // selecting: a box on every album, and a click selects
  picked: Picked[];
  anchor: number | null;        // where a Shift+click's run starts
  busy: string | null;          // what's being done to them, as it goes
  halt: boolean;                // Stop: no more after the one being done
  whole: Whole | null;          // a list that comes a page at a time, for Select all (useSelectAll)
  start: () => void;
  stop: () => void;
  clear: () => void;
  toggle: (p: Picked) => void;
  run: (to: Picked) => void;
  all: (these: Picked[]) => void;
  renamed: (from: number, to: number) => void;
  setBusy: (busy: string | null) => void;
}

export const useSelection = create<Selection>((set, get) => ({
  on: false,
  picked: [],
  anchor: null,
  busy: null,
  halt: false,
  whole: null,
  start: () => set({ on: true }),
  stop: () => set({ on: false, picked: [], anchor: null }),
  clear: () => set({ picked: [], anchor: null }),
  toggle: (p) => set((s) => ({
    on: true, anchor: p.id,
    picked: s.picked.some((x) => x.id === p.id) ? s.picked.filter((x) => x.id !== p.id) : [...s.picked, p],
  })),
  // the albums from the last one clicked to this one, as the page shows them (across its sections)
  run: (to) => {
    const { anchor, picked } = get();
    const shown = onPage();
    const a = shown.findIndex((x) => x.id === anchor), b = shown.findIndex((x) => x.id === to.id);
    if (anchor === null || a < 0 || b < 0) return get().toggle(to);
    const have = new Set(picked.map((x) => x.id));
    const more = shown.slice(Math.min(a, b), Math.max(a, b) + 1).filter((x) => !have.has(x.id) && have.add(x.id));
    set({ on: true, picked: [...picked, ...more], anchor: to.id });
  },
  all: (these) => {
    const { picked } = get();
    const have = new Set(picked.map((x) => x.id));
    set({ on: true, picked: [...picked, ...these.filter((x) => !have.has(x.id) && have.add(x.id))] });
  },
  renamed: (from, to) => set((s) => ({ picked: s.picked.map((x) => (x.id === from ? { ...x, id: to } : x)) })),
  setBusy: (busy) => set(busy ? { busy } : { busy: null, halt: false }),
}));

/** The albums on the page, in its order (its Appears on and the like left out for Select all). */
function onPage(all = false): Picked[] {
  return [...document.querySelectorAll<HTMLElement>("[data-pick]")]
    .filter((el) => !all || !el.closest("[data-pick-skip]"))
    .map((el) => ({ id: Number(el.dataset.pick), title: el.dataset.pickTitle || "" }));
}

const WHOLE_PAGE = 500;       // /api/albums' most at once

/** A list shown a page at a time (Library → Albums, a genre's): Select all selects all of it, not only the
 * pages loaded so far, asked for as `path` with these `params`; `total` is how many it holds. */
export function useSelectAll(path: string, params: Params, total: number | undefined) {
  const key = JSON.stringify([path, params]);
  useEffect(() => {
    if (total === undefined) return;
    const mine: Whole = {
      total,
      load: async () => {
        const got: Picked[] = [];
        for (let offset = 0; ; offset += WHOLE_PAGE) {
          const page = await api.get<{ total: number; items: { id: number; title: string; peer?: string | null }[] }>(
            path, { ...params, limit: WHOLE_PAGE, offset });
          got.push(...page.items.filter((a) => !a.peer).map((a) => ({ id: a.id, title: a.title })));     // a friend's: not ours to change
          if (page.items.length < WHOLE_PAGE || offset + WHOLE_PAGE >= page.total) return got;
        }
      },
    };
    useSelection.setState({ whole: mine });
    return () => { if (useSelection.getState().whole === mine) useSelection.setState({ whole: null }); };
  }, [key, total]);   // eslint-disable-line react-hooks/exhaustive-deps
}

function pick(e: MouseEvent, p: Picked) {
  e.preventDefault();
  e.stopPropagation();
  const s = useSelection.getState();
  if (s.busy) return;
  if (e.shiftKey && s.anchor !== null) s.run(p);
  else s.toggle(p);
}

/** An album's link while selecting: a click on it (anywhere: its cover, play button or cog too) selects it
 * instead. `data-pick` puts it in the page's order for Shift+click. */
export function usePick(id: number, title: string, peer?: string | null) {
  const admin = useAdminMode();
  const on = useSelection((s) => s.on) && admin && !peer;
  const picked = useSelection((s) => s.on && s.picked.some((x) => x.id === id));
  if (!admin || peer) return { picked: false, props: {} };
  return {
    picked,
    props: {
      "data-pick": id, "data-pick-title": title,
      onClickCapture: on ? (e: MouseEvent) => pick(e, { id, title }) : undefined,
    },
  };
}

/** The box on an album's cover or row: shown on hover in admin mode, and on every album while selecting. */
export function PickBox({ id, title, peer }: { id: number; title: string; peer?: string | null }) {
  const admin = useAdminMode();
  const picked = useSelection((s) => s.on && s.picked.some((x) => x.id === id));
  if (!admin || peer) return null;
  return (
    <button type="button" className={`pick-box ${picked ? "on" : ""}`} role="checkbox" aria-checked={picked}
            aria-label={picked ? `Unselect ${title}` : `Select ${title}`}
            data-tip={picked ? undefined : "Select it, to change the genre or tags of several albums at once"}
            onClick={(e) => pick(e, { id, title })}>
      {picked && <CheckIcon />}
    </button>
  );
}

function CheckIcon() {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M20 6 9 17l-5-5" /></svg>;
}

/** The lists' Select button (admin mode): boxes on every album, for a touch screen too. */
export function SelectButton() {
  const admin = useAdminMode();
  const on = useSelection((s) => s.on);
  if (!admin) return null;
  return (
    <button className={`btn ${on ? "accent" : ""}`} aria-pressed={on} onClick={() => (on ? useSelection.getState().stop() : useSelection.getState().start())}
            data-tip={on ? "Done selecting" : "Select albums, to change the genre or tags of several at once"}>
      {on ? <CheckSquare size={15} /> : <Square size={15} />} Select
    </button>
  );
}

interface GenreChoices { genres: string[] }
interface Edited { written: number; moved_to?: string | null; edit_id?: number | null; album_id?: number | null }

const albums = (n: number) => `${n} album${n === 1 ? "" : "s"}`;

/** Each selected album given the genre, one after the other (the cog's Change genre, so each is an edit of its own
 * in Admin → Edits); Undo puts them all back. */
async function changeGenres(genre: string) {
  const { notify } = useUi.getState();
  const sel = useSelection.getState();
  const list = [...sel.picked];
  const edits: number[] = [], failed: string[] = [];
  let changed = 0, already = 0;
  for (const [i, p] of list.entries()) {
    if (useSelection.getState().halt) break;
    sel.setBusy(`Filing ${i + 1} of ${list.length} in ${genre}…`);
    try {
      const r = await api.put<Edited>(`/api/manage/album/${p.id}/genre`, { genre });
      if (r.edit_id) edits.push(r.edit_id);
      if (r.written || r.moved_to) changed++;
      else already++;
      if (r.album_id && r.album_id !== p.id) sel.renamed(p.id, r.album_id);
    } catch (e) {
      failed.push(`${p.title}: ${(e as Error).message}`);
    }
  }
  const stopped = useSelection.getState().halt;
  sel.setBusy(null);
  refreshAll();
  const said = [
    changed ? `${albums(changed)} ${changed === 1 ? "is" : "are"} ${genre} now` : "",
    already ? `${albums(already)} ${already === 1 ? "was" : "were"} ${genre} already` : "",
    stopped ? `stopped before the rest` : "",
    failed.length ? `${failed.length} couldn't be changed: ${failed.slice(0, 2).join("; ")}${failed.length > 2 ? "…" : ""}` : "",
  ].filter(Boolean).join(", ");
  notify(said.charAt(0).toUpperCase() + said.slice(1), failed.length ? "error" : "info",
         edits.length ? { label: "Undo", run: () => void undoAll(edits) } : undefined);
}

async function undoAll(edits: number[]) {
  const { notify } = useUi.getState();
  const sel = useSelection.getState();
  let failed = 0;
  for (const [i, id] of [...edits].reverse().entries()) {
    sel.setBusy(`Undoing ${i + 1} of ${edits.length}…`);
    try {
      await api.post(`/api/manage/edits/${id}/undo`);
    } catch {
      failed++;
    }
  }
  sel.setBusy(null);
  refreshAll();
  notify(failed ? `${failed} of ${edits.length} couldn't be undone: see Admin → Edits` : `Undone: ${albums(edits.length)} are as they were`,
         failed ? "error" : "info");
}

/** The bar at the bottom while selecting: how many, Change genre, Edit tags, and Done. */
export function SelectionBar() {
  const admin = useAdminMode();
  const { on, picked, busy, whole } = useSelection();
  const showMenu = useMenu((s) => s.show);
  const notify = useUi((s) => s.notify);
  const [tags, setTags] = useState(false);
  const [gathering, setGathering] = useState(false);
  const [allAt, setAllAt] = useState<number | null>(null);    // how many Select all came to (a friend's albums aren't)
  const { pathname } = useLocation();
  useEffect(() => {
    if (!useSelection.getState().busy) useSelection.getState().stop();
  }, [pathname]);
  useEffect(() => { if (!on) setAllAt(null); }, [on]);
  useEffect(() => {
    document.documentElement.toggleAttribute("data-selecting", on && admin);
    if (!on) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !useSelection.getState().busy && !document.querySelector(".modal")) useSelection.getState().stop();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [on, admin]);
  if (!on || !admin) return null;
  const n = picked.length;
  const total = whole ? whole.total : new Set(onPage(true).map((x) => x.id)).size;
  const canAll = !busy && n < total && n !== allAt;
  const selectAll = async () => {
    setGathering(true);
    try {
      const these = whole ? await whole.load() : onPage(true);
      useSelection.getState().all(these);
      setAllAt(useSelection.getState().picked.length);
    } catch (err) {
      notify((err as Error).message, "error");
    } finally {
      setGathering(false);
    }
  };
  const touch = matchMedia("(pointer: coarse)").matches;
  const genres = async (e: MouseEvent) => {
    const at = { clientX: e.clientX, clientY: e.clientY, target: e.currentTarget };
    const top = e.currentTarget.closest(".select-bar")?.getBoundingClientRect().top;      // opens above the bar
    try {
      const c = await api.get<GenreChoices>(`/api/manage/album/${picked[0].id}/genres`);
      showMenu(at, [
        { heading: `Change genre of ${albums(n)}` },
        ...c.genres.map((g) => ({ label: g, icon: <Guitar size={16} />, onClick: () => void changeGenres(g) })),
      ], top);
    } catch (err) {
      notify((err as Error).message, "error");
    }
  };
  return (
    <div className="select-bar" role="toolbar" aria-label="Selected albums">
      <div className="select-what">
        <span className="select-count" aria-live="polite">
          {busy || (gathering ? "Selecting all…" : n ? `${albums(n)} selected`
            : touch ? "Tap albums to select them" : "Select albums: click them, Shift+click for a run")}
        </span>
        {canAll && (
          <button className="linkish select-all" disabled={gathering} onClick={() => void selectAll()}
                  data-tip={whole ? `All ${albums(total)} in this list, not only those loaded so far` : `All ${albums(total)} on this page`}>
            Select all{whole ? ` ${fmtNumber(total)}` : ""}
          </button>
        )}
      </div>
      {busy ? (
        <button className="btn" onClick={() => useSelection.setState({ halt: true })}>Stop</button>
      ) : <>
        <button className="btn" disabled={!n} onClick={(e) => void genres(e)}
                data-tip="Tag their songs with a genre and file them in its folder"><Guitar size={15} /> Change genre</button>
        <button className="btn" disabled={!n} onClick={() => setTags(true)}
                data-tip="Add tags to all of them, or take tags off all of them"><Tags size={15} /> Edit tags</button>
        {n > 0 && <button className="btn ghost" onClick={() => useSelection.getState().clear()}>Clear</button>}
        <button className="mini" aria-label="Done selecting" data-tip="Done (Esc)" onClick={() => useSelection.getState().stop()}><X size={18} /></button>
      </>}
      {tags && <AlbumsTags ids={picked.map((p) => p.id)} onClose={() => setTags(false)} />}
    </div>
  );
}

interface TagCount { name: string; count: number; category: number | null }

/** Edit tags on the selected albums: their tags with how many of them have each, taken off all of them with
 * the ×, and tags added to all of them; each album keeps its other tags (backend tagging.edit_album_tags). */
function AlbumsTags({ ids, onClose }: { ids: number[]; onClose: () => void }) {
  const notify = useUi((s) => s.notify);
  const q = useQuery({ queryKey: ["albums-tags", ids], gcTime: 0,
                       queryFn: () => api.post<{ albums: number; tags: TagCount[] }>("/api/admin/albums/tags/of", { ids }) });
  const all = useTagOverview();
  const [add, setAdd] = useState<string[]>([]);
  const [remove, setRemove] = useState<string[]>([]);
  const [typed, setTyped] = useState("");
  const [saving, setSaving] = useState(false);
  if (!q.data) return <Modal onClose={onClose}><Loading /></Modal>;
  const d = q.data;
  const same = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase();
  const category = (c: number | null) => all.data?.categories.find((x) => x.id === c)?.name;
  const adding = (name: string) => {
    const t = name.trim();
    setTyped("");
    if (!t) return;
    if (remove.some((r) => same(r, t))) return setRemove(remove.filter((r) => !same(r, t)));
    if (!add.some((a) => same(a, t)) && !d.tags.some((x) => same(x.name, t) && x.count === d.albums)) setAdd([...add, t]);
  };
  const save = async () => {
    setSaving(true);
    try {
      const r = await api.post<{ albums: number; removed_everywhere: string[] }>("/api/admin/albums/tags/edit", { ids, add, remove });
      notify(r.removed_everywhere.length
        ? `Saved on ${albums(r.albums)}. Not shown: ${r.removed_everywhere.join(", ")} (removed everywhere, under Admin → Tags)`
        : r.albums ? `Tags saved on ${albums(r.albums)}` : "They had those tags already", r.removed_everywhere.length ? "error" : "info");
      refreshAll();
      onClose();
    } catch (e) {
      notify((e as Error).message, "error");
      setSaving(false);
    }
  };
  return (
    <Modal onClose={onClose} className="tag-editor">
      <div className="kicker">Album tags</div>
      <h2 className="h2">{albums(d.albums)}</h2>
      <p className="dim" style={{ margin: "8px 0 14px" }}>
        Add tags to all of them, or take a tag off all of them with its ×. Each album keeps its other tags. An album
        with its artist's tags gets them as its own, for it alone.
      </p>
      <div className="tags tag-edit">
        {d.tags.map((t) => {
          const gone = remove.some((r) => same(r, t.name));
          return (
            <span key={t.name} className={`tag ${gone ? "gone" : ""}`}>
              {t.name}{t.category != null && category(t.category) && <small>{category(t.category)}</small>}
              <small className="tag-count" data-tip={`On ${t.count} of the ${albums(d.albums)}`}>{t.count === d.albums ? "all" : `${t.count} of ${d.albums}`}</small>
              <button className="tag-x" aria-label={gone ? `Keep ${t.name}` : `Take ${t.name} off all of them`} data-tip={gone ? "Keep it" : undefined}
                      onClick={() => setRemove(gone ? remove.filter((r) => !same(r, t.name)) : [...remove, t.name])}>
                {gone ? <RotateCcw size={11} /> : <X size={12} />}
              </button>
            </span>
          );
        })}
        {add.map((t) => (
          <span key={t} className="tag mine" data-tip="Added to all of them">
            {t}<small className="tag-count">new</small>
            <button className="tag-x" aria-label={`Don't add ${t}`} onClick={() => setAdd(add.filter((x) => x !== t))}><X size={12} /></button>
          </span>
        ))}
        {d.tags.length + add.length === 0 && <span className="faint">No tags</span>}
      </div>
      <form className="tag-add" onSubmit={(e) => { e.preventDefault(); adding(typed); }}>
        <input className="input" list="albums-tag-names" value={typed} onChange={(e) => setTyped(e.target.value)}
               placeholder="Add a tag to all of them…" maxLength={128} aria-label="Add a tag to all of them" autoFocus />
        <datalist id="albums-tag-names">{all.data?.tags.slice(0, 400).map((t) => <option key={t.name} value={t.name} />)}</datalist>
        <button className="btn" disabled={!typed.trim()}><Plus size={15} /> Add</button>
      </form>
      <div className="row-actions" style={{ justifyContent: "flex-end", marginTop: 20 }}>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn accent" disabled={saving || !(add.length || remove.length)} onClick={() => void save()}>
          {saving ? "Saving…" : `Save on ${albums(d.albums)}`}
        </button>
      </div>
    </Modal>
  );
}
