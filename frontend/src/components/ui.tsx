import { ChevronDown, Network } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { sized } from "../api";

/** Cover art with a generated fallback (colour from the name, big initials); `peer`: the server
 * in the Library Network it's from, marked in the corner. */
export function Art({ src, name, size = 300, round, className = "", onClick, peer, link }: {
  src?: string | null; name?: string; size?: number; round?: boolean; className?: string; onClick?: () => void;
  peer?: string | null;
  link?: string;              // an album or song the chat can link from here (chat/store.ts: linkData)
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [src]);
  const url = src ? sized(src, size) : src;
  const hue = hashHue(name || "");
  return (
    <div className={`art ${round ? "round" : ""} ${className}`} onClick={onClick} data-link={link}
         style={!url || failed ? { background: `linear-gradient(135deg, hsl(${hue} 55% 38%), hsl(${(hue + 50) % 360} 60% 22%))` } : undefined}>
      {url && !failed ? <img src={url} alt="" loading="lazy" onError={() => setFailed(true)} />
        : <div className="art-fallback">{initials(name || "?")}</div>}
      {peer && <NetworkMark peer={peer} />}
    </div>
  );
}

/** "From Kompisens Muzix" beside a title: what's from another server in the Library Network. */
export function FromPeer({ peer }: { peer: string }) {
  return <span className="dotsep from-peer" data-tip="In another library of the Library Network"><Network size={13} /> From {peer}</span>;
}

/** What's from another server in the Library Network: a small mark, its name on hover. */
export function NetworkMark({ peer, className = "" }: { peer: string; className?: string }) {
  return (
    <span className={`net-mark ${className}`} role="img" aria-label={`From ${peer}`} data-tip={`From ${peer}'s library`}>
      <Network />
    </span>
  );
}

export function hashHue(s: string) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
}

function initials(s: string) {
  const words = s.replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || "?").slice(0, 2)).toUpperCase();
}

/** Two-tone headline in the Deck Force style. */
export function Display({ l1, l2, small }: { l1: string; l2?: string; small?: boolean }) {
  return (
    <h1 className={`display ${small ? "small" : ""}`}>
      <span className="l1" data-text={l1}>{l1}</span>
      {l2 && <span className="l2" data-text={l2}>{l2}</span>}
    </h1>
  );
}

/** Spotify's blue dot: a new episode not played yet, or a podcast with ones you haven't seen. */
export function NewDot({ label }: { label: string }) {
  return <span className="new-dot" role="img" aria-label={label} data-tip={label} />;
}

export function Kicker({ parts }: { parts: (string | number | null | undefined | false)[] }) {
  const shown = parts.filter((p) => p !== null && p !== undefined && p !== false && p !== "");
  return (
    <div className="kicker">
      {shown.map((p, i) => (
        <span key={i}>{i > 0 && <span className="sep">·</span>}{p}</span>
      ))}
    </div>
  );
}

/** Lucide's turning arrow with the 15 seconds a tap skips written inside: back, or (mirrored) forward. */
export function Skip15({ forward, size = 24 }: { forward?: boolean; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
         strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <g transform={forward ? "matrix(-1 0 0 1 24 0)" : undefined}>
        <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
        <path d="M3 3v5h5" />
      </g>
      <text x="12" y="15.2" textAnchor="middle" fill="currentColor" stroke="none" fontSize="8.5" fontWeight="800">15</text>
    </svg>
  );
}

/** Artist repeat: lucide's Repeat with a person in front of it, large enough to be told from the 1 of its Repeat1
 * in the player bar. */
export function RepeatArtist({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
         strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m17 1 4 4-4 4" />
      <path d="M3 10V9a4 4 0 0 1 4-4h14" />
      <path d="m7 21-4-4 4-4" />
      <path d="M9 17H3" />
      <circle cx="17" cy="14.3" r="2.8" fill="currentColor" stroke="none" />
      <path d="M11.5 23.5a5.5 5.2 0 0 1 11 0z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function Stripes() {
  return <div className="stripes">{Array.from({ length: 6 }, (_, i) => <span key={i} />)}</div>;
}

/** A titled section; with `onToggle` its title folds it away and opens it again. */
export function Section({ kicker, title, more, children, open = true, onToggle }: {
  kicker?: string; title: string; more?: ReactNode; children: ReactNode; open?: boolean; onToggle?: () => void;
}) {
  return (
    <section className="section">
      <div className="section-head">
        <div>
          {kicker && <div className="kicker">{kicker}</div>}
          <h2 className="h2">
            {onToggle ? (
              <button className="section-toggle" aria-expanded={open} onClick={onToggle}>
                {title}<ChevronDown size={22} aria-hidden />
              </button>
            ) : title}
          </h2>
        </div>
        {more}
      </div>
      {open && children}
    </section>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><div className="h3">{title}</div>{children}</div>;
}

export function Loading() {
  return <div className="dim" style={{ padding: 40 }}>Loading…</div>;
}

export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <label className="switch" data-tip={label ? `${label}: ${checked ? "on" : "off"}` : undefined}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} aria-label={label} />
      <span />
    </label>
  );
}

/** A switch's look, inside something that's clicked itself (a menu's or sheet's item). */
export function SwitchLook({ on }: { on: boolean }) {
  return <span className={`switch switch-look ${on ? "on" : ""}`} aria-hidden="true"><span /></span>;
}

/** Calls back when the element scrolls into view (infinite lists). */
export function useInView(cb: () => void, enabled = true) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!enabled || !ref.current) return;
    const io = new IntersectionObserver((e) => e[0].isIntersecting && cb(), { rootMargin: "600px" });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [cb, enabled]);
  return ref;
}

// ---------------------------------------------------------------- context menu & modal

export interface MenuItem {
  label?: string;
  icon?: ReactNode;
  onClick?: () => void;
  sep?: boolean;
  heading?: string;
  checked?: boolean;     // a switch: the item turns it on or off
  disabled?: boolean;    // shown, not chosen: `note` says why
  note?: string;
  foot?: string;         // a line of small print at the menu's end (the app's version)
}

interface MenuState {
  // `anchor`: what it was opened on (else what's at that point), so only a scroll that moves it closes the menu
  // `up`: it ends just above this (a button at the bottom of the screen: the selected albums' bar)
  open: { x: number; y: number; items: MenuItem[]; anchor: Element | null; up?: number } | null;
  show: (e: { clientX: number; clientY: number; target?: EventTarget | null }, items: MenuItem[], up?: number) => void;
  hide: () => void;
}

export const useMenu = create<MenuState>((set) => ({
  open: null,
  show: (e, items, up) => set({ open: { x: e.clientX, y: e.clientY, items, up,
                                        anchor: e.target instanceof Element ? e.target : document.elementFromPoint(e.clientX, e.clientY) } }),
  hide: () => set({ open: null }),
}));

export function MenuHost() {
  const { open, hide } = useMenu();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (ref.current && e.target instanceof Node && ref.current.contains(e.target)) return;
      hide();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && hide();
    // only a scroll that moves what it was opened on: the lyrics following the song in the side panel leave it open
    const scrolled = (e: Event) => {
      const moved = e.target instanceof Element ? e.target : null;
      if (moved && (ref.current?.contains(moved) || (open.anchor?.isConnected && !moved.contains(open.anchor)))) return;
      hide();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("scroll", scrolled, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("keydown", key);
    };
  }, [open, hide]);
  useEffect(() => {
    if (!open || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    setPos({ x: Math.min(open.x, window.innerWidth - r.width - 8),
             y: open.up !== undefined ? Math.max(8, open.up - r.height - 6) : Math.min(open.y, window.innerHeight - r.height - 8) });
  }, [open]);
  if (!open) return null;
  return (
    <div className="menu" ref={ref} style={{ left: pos.x || open.x, top: pos.y || open.y }} role="menu">
      {open.items.map((it, i) => it.sep ? <hr key={i} /> : it.foot ? <div className="menu-foot" key={i}>{it.foot}</div>
        : it.heading ? <div className="label" key={i}>{it.heading}</div> : it.checked !== undefined ? (
        <button key={i} role="menuitemcheckbox" aria-checked={it.checked} onClick={() => { hide(); it.onClick?.(); }}>
          {it.icon}{it.label}<SwitchLook on={it.checked} />
        </button>
      ) : (
        <button key={i} role="menuitem" disabled={it.disabled} onClick={() => { hide(); it.onClick?.(); }}>
          {it.icon}{it.note ? <span className="menu-text">{it.label}<small>{it.note}</small></span> : it.label}
        </button>
      ))}
    </div>
  );
}

export function Modal({ onClose, children, className = "" }: { onClose: () => void; children: ReactNode; className?: string }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${className}`} role="dialog">{children}</div>
    </div>
  );
}
