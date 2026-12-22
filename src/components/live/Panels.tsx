"use client";
import { InfoTip } from "@/components/ui/Tooltip";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type { Feed, FeedVehicle } from "@/lib/liveMap";
import { TOWNS } from "@/lib/towns";
import { STATUS_COLOR, KINDS, kindKey, vehicleSvg } from "./icons";
import type { LngLat } from "./track";
import { ArrowLeft, Building2, CarFront, CircleCheck, ChevronRight, Clock3, Navigation, Radar, Radio, Route as RouteIcon, Siren, TriangleAlert } from "lucide-react";
import { MessagesButton } from "@/components/messages/MessagesButton";
import { THEME_TOGGLE_KEY } from "@/lib/client/mapStyle";
import { formatCompact } from "@/lib/money";

export type MapStyle = "dark" | "light" | "osm";
export interface Filters { kinds: string[]; statuses: string[]; operator: string; routes: boolean; advisories: boolean; /** FRSC critical corridors layer (undefined hides the switch). */ frsc?: boolean; /** Staff only: the geofence layer (undefined hides the switch). */ zones?: boolean }
export interface SearchPick { type: "vehicle" | "operator" | "route" | "place" | "code"; id: string; at?: LngLat; zoom?: number; routeIds?: string[] }

const STATUS_LABEL: Record<string, string> = { on_route: "On route", delayed: "Running late", boarding: "At the park", arrived: "Arrived" };
const KIND_LABEL: Record<string, string> = { coach: "Coach", bus: "Bus", minibus: "Minibus", car: "Car", truck: "Truck" };
const fmt = (iso: string | null) => iso ? new Intl.DateTimeFormat("en-NG", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Africa/Lagos" }).format(new Date(iso)) : "–";

/* ---------- icons ---------- */
const P: Record<string, string> = {
  search: "M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14zm9 16-4.3-4.3",
  layers: "M12 3 2 8l10 5 10-5-10-5zm-10 9 10 5 10-5M2 16l10 5 10-5",
  filter: "M3 5h18M6 12h12M10 19h4",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  spark: "M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6",
  plus: "M12 5v14M5 12h14", minus: "M5 12h14", x: "M6 6l12 12M18 6 6 18",
  locate: "M12 2v3M12 19v3M2 12h3M19 12h3M12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10z",
  home: "M3 11 12 4l9 7M5 10v10h14V10", expand: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  chev: "M6 9l6 6 6-6", bus: "M6 3h12a2 2 0 0 1 2 2v12H4V5a2 2 0 0 1 2-2zM4 11h16M7 17v3M17 17v3M7 14h.01M17 14h.01",
  route: "M6 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM6 15V9a4 4 0 0 1 4-4h6M18 9v6a4 4 0 0 1-4 4H8",
  pin: "M12 21s-7-6.2-7-11a7 7 0 1 1 14 0c0 4.8-7 11-7 11zm0-9a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  shield: "M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3z", building: "M4 21V5l8-2v18M12 9h8v12M7 8h2M7 12h2M7 16h2M15 13h2M15 17h2",
  clock: "M12 7v5l3 2M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18z", eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zm10-3a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  replay: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2",
  stats: "M4 20V10M10 20V4M16 20v-7M22 20H2", alert: "M12 3 2 20h20L12 3zM12 10v4M12 17h.01", share: "M4 12v7h16v-7M12 3v12M7 8l5-5 5 5",
};
export function I({ n, className = "h-4 w-4" }: { n: keyof typeof P | string; className?: string }) {
  return <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={P[n]} /></svg>;
}

function Mark() {
  return (
    <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden>
      <rect width="32" height="32" rx="9" fill="url(#scg)" />
      <defs><linearGradient id="scg" x1="0" y1="0" x2="32" y2="32"><stop stopColor="#1B2B47" /><stop offset="1" stopColor="#0B1426" /></linearGradient></defs>
      <path d="M7 24 C 12 18, 14 12, 25 8" stroke="#3DDC97" strokeWidth="2.6" fill="none" strokeLinecap="round" />
      <circle cx="7" cy="24" r="2.2" fill="#E8EEF6" /><circle cx="25" cy="8" r="2.2" fill="#3DDC97" />
    </svg>
  );
}

export function ViewerBadge({ feed, compact = false }: { feed: Feed; compact?: boolean }) {
  const m = feed.viewer.mode;
  const live = m !== "delayed";
  const title = m === "live" ? "Real time" : `Delayed ${feed.viewer.delayMin} min`;
  return (
    <span title={title} className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide ring-1 ${live ? "bg-mint/15 text-mint ring-mint/30" : "bg-amber/15 text-amber ring-amber/30"}`}>
      {live ? <span className="sc-dot" /> : <I n="clock" className="h-3.5 w-3.5" />}
      {live ? (m === "mixed" ? (compact ? "Live*" : "Live · your fleet") : "Live") : compact ? `−${feed.viewer.delayMin}m` : `Delayed ${feed.viewer.delayMin} min`}
      {m !== "live" && !compact && <InfoTip text={`Positions are ${feed.viewer.delayMin} minutes old and rounded to about 2 km. Signed-in staff see live positions for their own vehicles.`} doc="live-map#public-delay" className="-mr-1 !normal-case" />}
    </span>
  );
}

/* ---------- top bar + search ---------- */
type Item = { key: string; label: string; sub: string; icon: string; pick: SearchPick };

function useSearchIndex(feed: Feed) {
  return useMemo(() => {
    const items: Item[] = [];
    for (const v of feed.vehicles) items.push({ key: "v" + v.id, label: v.code ? `${v.code} · ${v.plate}` : v.plate, sub: `${v.operator} · ${v.origin} → ${v.destination}`, icon: "bus", pick: { type: "vehicle", id: v.id } });
    const ops = new Map<string, number>(); for (const v of feed.vehicles) ops.set(v.operator, (ops.get(v.operator) ?? 0) + 1);
    for (const [o, n] of ops) items.push({ key: "o" + o, label: o, sub: `Operator · ${n} vehicle${n === 1 ? "" : "s"} on the map`, icon: "building", pick: { type: "operator", id: o } });
    const pairs = new Map<string, string[]>();
    for (const r of Object.values(feed.routes)) { const k = [r.origin, r.destination].sort().join(" ⇄ "); pairs.set(k, [...(pairs.get(k) ?? []), r.id]); }
    for (const [k, ids] of pairs) items.push({ key: "r" + k, label: k, sub: "Route", icon: "route", pick: { type: "route", id: k, routeIds: ids } });
    for (const p of feed.parks) items.push({ key: "p" + p.name, label: p.name, sub: "Motor park", icon: "pin", pick: { type: "place", id: p.name, at: [p.lon, p.lat], zoom: 13 } });
    for (const t of TOWNS) items.push({ key: "t" + t.name, label: t.name, sub: `Town · ${t.state} State`, icon: "pin", pick: { type: "place", id: t.name, at: t.at, zoom: 10 } });
    return items;
  }, [feed.vehicles, feed.routes, feed.parks]);
}

function Hl({ text, q }: { text: string; q: string }) {
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) return <>{text}</>;
  return <>{text.slice(0, i)}<mark className="bg-transparent text-mint">{text.slice(i, i + q.length)}</mark>{text.slice(i + q.length)}</>;
}

export function SearchBox({ feed, onPick, autoFocus = false }: { feed: Feed; onPick: (p: SearchPick) => void; autoFocus?: boolean }) {
  const index = useSearchIndex(feed);
  const [q, setQ] = useState(""); const [open, setOpen] = useState(false); const [i, setI] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const results = useMemo(() => {
    const s = q.trim().toLowerCase(); if (!s) return [];
    const norm = (x: string) => x.toLowerCase().replace(/[•\s-]/g, "");
    const scored = index.map((it) => {
      const l = it.label.toLowerCase(), sub = it.sub.toLowerCase();
      const score = l.startsWith(s) ? 0 : l.includes(s) ? 1 : norm(it.label).includes(norm(s)) && norm(s).length >= 2 ? 2 : sub.includes(s) ? 3 : 9;
      return { it, score };
    }).filter((x) => x.score < 9).sort((a, b) => a.score - b.score || a.it.label.localeCompare(b.it.label)).slice(0, 8).map((x) => x.it);
    const code = s.toUpperCase().replace(/\s/g, "");
    if (/^(SC-?)?[A-Z0-9]{5}$/.test(code) && !scored.some((x) => x.label.startsWith(code.startsWith("SC") ? code : "SC-" + code))) {
      scored.unshift({ key: "code", label: `Find trip ${code.startsWith("SC") ? code.replace(/^SC-?/, "SC-") : "SC-" + code}`, sub: "Trip code from a ticket", icon: "search", pick: { type: "code", id: code } });
    }
    return scored;
  }, [q, index]);
  useEffect(() => { setI(0); }, [q]);
  useEffect(() => { if (autoFocus) input.current?.focus(); }, [autoFocus]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const tag = (document.activeElement as HTMLElement | null)?.tagName;
      const typing = tag === "INPUT" || tag === "TEXTAREA" || (document.activeElement as HTMLElement | null)?.isContentEditable;
      if (e.key === "/" && !typing) { e.preventDefault(); input.current?.focus(); }
      if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey) && !e.altKey) { e.preventDefault(); input.current?.focus(); }
    };
    addEventListener("keydown", k); return () => removeEventListener("keydown", k);
  }, []);
  const choose = (it: Item) => { onPick(it.pick); setOpen(false); setQ(""); input.current?.blur(); };
  return (
    <div className="relative w-full">
      <div className="sc-glass flex h-11 items-center gap-2 rounded-2xl px-3.5 ring-1 ring-fg/10 focus-within:ring-mint/50">
        <I n="search" className="h-4 w-4 shrink-0 text-snow/50" />
        <input ref={input} value={q} onChange={(e) => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setI((x) => Math.min(results.length - 1, x + 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setI((x) => Math.max(0, x - 1)); }
            else if (e.key === "Enter" && results[i]) { e.preventDefault(); choose(results[i]); }
            else if (e.key === "Escape") { setOpen(false); input.current?.blur(); }
          }}
          role="combobox" aria-expanded={open && results.length > 0} aria-controls="sc-search-list" aria-activedescendant={results[i] ? `sc-opt-${i}` : undefined} aria-autocomplete="list"
          placeholder="Search vehicles, trips, towns" aria-label="Search the map" className="h-full w-full min-w-0 bg-transparent text-sm text-snow placeholder:text-snow/40 focus:outline-none" />
        <kbd className="hidden rounded-md border border-fg/15 px-1.5 text-[10px] text-snow/40 md:block">/</kbd>
      </div>
      {open && results.length > 0 && (
        <ul id="sc-search-list" role="listbox" className="sc-glass absolute left-0 right-0 top-12 z-50 max-h-[60vh] overflow-auto rounded-2xl p-1.5 shadow-2xl ring-1 ring-fg/10">
          {results.map((it, k) => (
            <li key={it.key} id={`sc-opt-${k}`} role="option" aria-selected={k === i} onMouseDown={(e) => { e.preventDefault(); choose(it); }} onMouseEnter={() => setI(k)}
              className={`flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2 ${k === i ? "bg-fg/10" : ""}`}>
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-fg/5 text-mint"><I n={it.icon} /></span>
              <span className="min-w-0"><span className="block truncate text-sm font-semibold"><Hl text={it.label} q={q.trim()} /></span><span className="block truncate text-xs text-snow/50">{it.sub}</span></span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** `account`: the signed-in person's menu (rendered on the server and passed in), shown at the top right like every staff page. */
/** Elements a map search lane must start after: widget cards, the draw toolbar and its open panel, and drill drawers. */
const LANE_AVOID = "[data-sc-widget], [data-sc-avoid=map-tools], [data-sc-avoid=map-tools-panel], [data-sc-avoid=drill]";

/**
 * Search bar for a map whose left side holds widgets and the draw toolbar (control room). It starts after the rightmost of
 * those that share its row, recentres in the space left, and is recalculated whenever they collapse, resize or move, so it is
 * never over or behind anything. On narrow maps it takes the full top row (`onStack(true)` lets the page move the left
 * column down); when the space beside the panels is too small it folds into a search button that opens on demand.
 */
export function MapSearchLane({ feed, onPick, onStack }: { feed: Feed; onPick: (p: SearchPick) => void; onStack?: (stacked: boolean) => void }) {
  const lane = useRef<HTMLDivElement>(null);
  const [geo, setGeo] = useState<{ left: number; stacked: boolean; folded: boolean }>({ left: 12, stacked: false, folded: false });
  const [openFolded, setOpenFolded] = useState(false);
  const stackRef = useRef(onStack); stackRef.current = onStack;
  useEffect(() => {
    const el = lane.current, box = el?.parentElement;
    if (!el || !box) return;
    let raf = 0;
    const watched = new Set<Element>();
    const measure = () => {
      raf = 0;
      const c = box.getBoundingClientRect();
      const stacked = c.width < 640;
      let right = 0;
      if (!stacked) {
        const bandTop = c.top + 4, bandBottom = c.top + 12 + 44 + 6;
        for (const n of box.querySelectorAll<HTMLElement>(LANE_AVOID)) {
          if (el.contains(n)) continue;
          const r = n.getBoundingClientRect();
          if (r.width < 1 || r.height < 1 || r.bottom <= bandTop || r.top >= bandBottom) continue;
          if (r.left - c.left > c.width * 0.55) continue; // only the left-hand column
          right = Math.max(right, r.right - c.left);
        }
      }
      const left = right ? Math.round(right + 12) : 12;
      const folded = !stacked && c.width - left - 12 < 240;
      setGeo((g) => (g.left === left && g.stacked === stacked && g.folded === folded ? g : { left, stacked, folded }));
    };
    const queue = () => { if (!raf) raf = requestAnimationFrame(measure); };
    const ro = new ResizeObserver(queue);
    const moved = new MutationObserver(queue);
    const attach = () => {
      for (const n of box.querySelectorAll(LANE_AVOID)) if (!watched.has(n)) { watched.add(n); ro.observe(n); moved.observe(n, { attributes: true, attributeFilter: ["style", "class", "data-shift", "hidden"] }); }
      for (const n of [...watched]) if (!box.contains(n)) { ro.unobserve(n); watched.delete(n); }
      queue();
    };
    ro.observe(box);
    const mo = new MutationObserver(attach);
    mo.observe(box, { childList: true, subtree: true });
    attach();
    return () => { ro.disconnect(); mo.disconnect(); moved.disconnect(); if (raf) cancelAnimationFrame(raf); };
  }, []);
  useEffect(() => { stackRef.current?.(geo.stacked); }, [geo.stacked]);
  useEffect(() => { if (!geo.folded) setOpenFolded(false); }, [geo.folded]);
  const style = geo.stacked ? { left: 0, right: 0 } : { left: geo.folded && !openFolded ? undefined : geo.left, right: 0 };
  return (
    <div ref={lane} data-sc-avoid="map-search" data-left={geo.left} data-stacked={geo.stacked || undefined} data-folded={geo.folded || undefined}
      className={`pointer-events-none absolute top-0 z-30 flex p-3 transition-[left] duration-200 motion-reduce:transition-none ${geo.folded && !openFolded ? "justify-end" : "justify-center"}`}
      style={geo.folded && !openFolded ? { right: 0 } : style}>
      {geo.folded && !openFolded ? (
        <button type="button" onClick={() => setOpenFolded(true)} aria-label="Search the map" title="Search vehicles, trips, towns" data-testid="map-search-fold"
          className="pointer-events-auto sc-glass grid h-11 w-11 place-items-center rounded-2xl ring-1 ring-fg/10 hover:bg-fg/10"><I n="search" className="h-4 w-4" /></button>
      ) : (
        <div className="pointer-events-auto w-full max-w-xl" onBlur={(e) => { if (geo.folded && !e.currentTarget.contains(e.relatedTarget as Node)) setTimeout(() => setOpenFolded(false), 180); }}>
          <SearchBox feed={feed} onPick={onPick} autoFocus={openFolded} />
        </div>
      )}
    </div>
  );
}

export function TopBar({ feed, signedIn, onPick, account }: { feed: Feed; signedIn: boolean; onPick: (p: SearchPick) => void; account?: ReactNode }) {
  return (
    <header className="pointer-events-none absolute inset-x-0 top-0 z-30 flex flex-wrap items-center gap-2 p-3 md:flex-nowrap md:gap-4">
      <Link href="/" className="pointer-events-auto sc-glass flex h-11 min-w-0 shrink items-center gap-2.5 rounded-2xl pl-2 pr-2 min-[420px]:pr-3.5 ring-1 ring-fg/10">
        <Mark />
        <span className="hidden min-w-0 leading-none min-[420px]:block md:block"><span className="block truncate whitespace-nowrap text-[15px] font-semibold">Safe Corridor</span><span className="mt-1 hidden text-[10px] font-medium uppercase leading-none tracking-[.14em] text-snow/45 sm:block">Nigeria road watch</span></span>
      </Link>
      {signedIn && (
        <Link href="/control" data-testid="topbar-control" aria-label="Control room" className="sc-lift pointer-events-auto sc-glass flex h-11 shrink-0 items-center gap-2 rounded-2xl pl-1.5 pr-1.5 text-sm font-semibold ring-1 ring-fg/10 hover:bg-fg/10 min-[380px]:pr-3">
          <span className="sc-ico"><Radar /></span><span className="hidden lg:inline">Control room</span><span className="hidden min-[380px]:inline lg:hidden">Control</span>
        </Link>
      )}
      <div className="pointer-events-auto order-3 w-full md:order-none md:mx-auto md:max-w-xl md:flex-1"><SearchBox feed={feed} onPick={onPick} /></div>
      <div className="pointer-events-auto ml-auto flex shrink-0 items-center gap-2 md:ml-0">
        {account && (
          <Link href="/ride" data-testid="topbar-ride" aria-label="Get a ride" className="sc-lift sc-glass flex h-11 shrink-0 items-center gap-2 rounded-2xl pl-1.5 pr-1.5 text-sm font-semibold ring-1 ring-fg/10 hover:bg-fg/10 min-[380px]:pr-3">
            <span className="sc-ico"><CarFront /></span><span className="hidden min-[380px]:inline">Ride</span>
          </Link>
        )}
        {signedIn && <MessagesButton enabled glass />}
        {account}
      </div>
    </header>
  );
}

/* ---------- widgets ---------- */
export const WIDGETS = [
  { id: "stats", title: "Network now", icon: "stats" },
  { id: "busiest", title: "Busiest corridors", icon: "route" },
  { id: "advisories", title: "Advisories", icon: "shield" },
] as const;
type WState = { closed: string[]; collapsed: string[] };
const WKEY = "sc.widgets.v1";
export function useWidgetState(key: string = WKEY) {
  const [s, setS] = useState<WState>({ closed: [], collapsed: [] });
  const [ready, setReady] = useState(false);
  useEffect(() => {
    try { const raw = localStorage.getItem(key); if (raw) setS(JSON.parse(raw)); else if (innerWidth < 768) setS({ closed: ["busiest", "advisories"], collapsed: ["stats"] }); } catch { /* ignore */ }
    setReady(true);
  }, []);
  const save = (n: WState) => { setS(n); try { localStorage.setItem(key, JSON.stringify(n)); } catch { /* ignore */ } };
  return {
    ...s, ready,
    toggleCollapse: (id: string) => save({ ...s, collapsed: s.collapsed.includes(id) ? s.collapsed.filter((x) => x !== id) : [...s.collapsed, id] }),
    close: (id: string) => save({ ...s, closed: [...s.closed, id] }),
    open: (id: string) => save({ closed: s.closed.filter((x) => x !== id), collapsed: s.collapsed.filter((x) => x !== id) }),
    restoreAll: () => save({ closed: [], collapsed: [] }),
  };
}
export type WidgetState = ReturnType<typeof useWidgetState>;

function Widget({ id, title, icon, badge, state, children }: { id: string; title: string; icon: string; badge?: ReactNode; state: WidgetState; children: ReactNode }) {
  const collapsed = state.collapsed.includes(id);
  return (
    <section className="sc-glass sc-pop overflow-hidden rounded-xl ring-1 ring-fg/10" aria-label={title}>
      <div className="flex items-center gap-1.5 px-2.5 py-1.5">
        <span aria-hidden className="text-snow/70"><I n={icon} className="h-3.5 w-3.5" /></span>
        <button onClick={() => state.toggleCollapse(id)} className="flex min-w-0 flex-1 items-center gap-1.5 text-left" aria-expanded={!collapsed}>
          <h2 className="truncate text-[12px] font-semibold">{title}</h2>{badge}
        </button>
        <button onClick={() => state.toggleCollapse(id)} className="rounded-md p-0.5 text-snow/50 hover:bg-fg/10 hover:text-snow" aria-label={collapsed ? `Expand ${title}` : `Collapse ${title}`}><I n="chev" className={`h-3.5 w-3.5 transition-transform ${collapsed ? "-rotate-90" : ""}`} /></button>
        <button onClick={() => state.close(id)} className="rounded-md p-0.5 text-snow/50 hover:bg-fg/10 hover:text-snow" aria-label={`Close ${title}`}><I n="x" className="h-3 w-3" /></button>
      </div>
      {!collapsed && <div className="border-t border-fg/5 px-2.5 pb-2 pt-1.5">{children}</div>}
    </section>
  );
}

type NetKind = "onroad" | "today" | "arrived" | "boarding" | "operators" | "alerts" | "stale" | "advisories";
type NetView = { kind: NetKind } | { kind: "operator"; name: string };
const NET_LABEL = { onroad: "On the road", today: "Trips today", arrived: "Arrived today", boarding: "Boarding at parks", operators: "Operators", alerts: "Open alerts", stale: "Signal stale", advisories: "Advisories" } as const;

/** Optional control-room figures and drill-ins; the live map derives the same tiles from the feed when these are omitted. */
export type NetworkNowExtras = {
  alerts?: number; stale?: number; advisories?: number;
  onAlerts?: () => void; onStale?: () => void; onAdvisories?: () => void;
};

/** Network now: each number opens the vehicles behind it; Operators opens operators, then their vehicles. A back chevron steps out. */
export function NetworkNow({ feed, onVehicle, onPlace, extras }: { feed: Feed; onVehicle?: (id: string) => void; onPlace?: (at: LngLat) => void; extras?: NetworkNowExtras }) {
  const [stack, setStack] = useState<NetView[]>([]);
  const view = stack[stack.length - 1] ?? null;
  const push = (v: NetView) => setStack((s) => [...s, v]);
  const back = () => setStack((s) => s.slice(0, -1));
  const vs = feed.vehicles;
  const alertN = extras?.alerts ?? vs.filter((x) => x.state === "alert").length;
  const staleN = extras?.stale ?? vs.filter((x) => x.state === "stale").length;
  const advN = extras?.advisories ?? feed.advisories.length;
  const of = (v: NetView): FeedVehicle[] =>
    v.kind === "onroad" ? vs.filter((x) => x.status === "on_route" || x.status === "delayed")
    : v.kind === "arrived" ? vs.filter((x) => x.status === "arrived")
    : v.kind === "boarding" ? vs.filter((x) => x.status === "boarding")
    : v.kind === "alerts" ? vs.filter((x) => x.state === "alert")
    : v.kind === "stale" ? vs.filter((x) => x.state === "stale")
    : v.kind === "operator" ? vs.filter((x) => !x.private && x.operator === v.name)
    : v.kind === "today" ? vs : [];
  const operators = useMemo(() => {
    const m = new Map<string, number>();
    for (const x of feed.vehicles) if (!x.private) m.set(x.operator, (m.get(x.operator) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [feed.vehicles]);
  const go = (kind: NetKind, extra?: () => void) => { if (extra) extra(); else push({ kind }); };
  const tiles: [Exclude<NetKind, "boarding" | "advisories">, number, ReactNode, string][] = [
    ["onroad", feed.stats.onRoad, <Navigation key="i" />, ""], ["today", feed.stats.tripsToday, <RouteIcon key="i" />, ""],
    ["arrived", feed.stats.arrivedToday, <CircleCheck key="i" />, ""], ["operators", feed.stats.operators, <Building2 key="i" />, ""],
    ["alerts", alertN, <Siren key="i" />, alertN ? "text-alert" : ""], ["stale", staleN, <Radio key="i" />, staleN ? "text-amber" : ""],
  ];
  const tileClick: Partial<Record<NetKind, () => void>> = { alerts: extras?.onAlerts, stale: extras?.onStale, advisories: extras?.onAdvisories };
  if (!view) return (
    <div className="grid grid-cols-2 gap-1.5" data-testid="net-now">
      {tiles.map(([k, n, ic, tone]) => (
        <button key={k} onClick={() => go(k, tileClick[k])} className="group rounded-lg bg-fg/[.04] px-2 py-1.5 text-left ring-1 ring-transparent hover:bg-fg/[.07] hover:ring-mint/30" data-testid="net-stat" aria-label={`${NET_LABEL[k]}: ${n}. Show list`}>
          <div className="flex items-center justify-between"><span className={`tabular text-lg font-semibold leading-none ${tone}`} title={Number(n).toLocaleString("en-NG")}>{formatCompact(Number(n))}</span><span className={`sc-ico sc-ico-sm group-hover:text-snow ${tone || "text-snow/60"}`}>{ic}</span></div>
          <div className="mt-0.5 text-[10px] text-snow/50">{NET_LABEL[k]}</div>
        </button>
      ))}
      <button onClick={() => go("boarding")} className="group col-span-2 flex items-center justify-between rounded-lg bg-fg/[.04] px-2 py-1.5 text-[11px] hover:bg-fg/[.07]" data-testid="net-stat">
        <span className="flex items-center gap-1.5 text-snow/60"><span className="sc-ico sc-ico-sm"><Clock3 /></span>Boarding at parks</span><span className="flex items-center gap-0.5"><b className="tabular">{feed.stats.boarding}</b><ChevronRight className="h-3 w-3 text-snow/40" /></span>
      </button>
      <button onClick={() => go("advisories", extras?.onAdvisories)} className="group col-span-2 flex items-center justify-between rounded-lg bg-fg/[.04] px-2 py-1.5 text-[11px] hover:bg-fg/[.07]" data-testid="net-stat">
        <span className={`flex items-center gap-1.5 ${advN ? "text-amber" : "text-snow/60"}`}><span className="sc-ico sc-ico-sm"><TriangleAlert /></span>Advisories</span><span className="flex items-center gap-0.5"><b className={`tabular ${advN ? "text-amber" : ""}`}>{advN}</b><ChevronRight className="h-3 w-3 text-snow/40" /></span>
      </button>
    </div>
  );
  const title = view.kind === "operator" ? view.name : NET_LABEL[view.kind];
  const list = view.kind === "operators" || view.kind === "advisories" ? null : of(view);
  const total = view.kind === "today" ? feed.stats.tripsToday : view.kind === "arrived" ? feed.stats.arrivedToday : null;
  return (
    <div data-testid="net-list">
      <div className="mb-1 flex items-center gap-1">
        <button onClick={back} className="grid h-6 w-6 place-items-center rounded-md text-snow/70 hover:bg-fg/10 hover:text-snow" aria-label="Back" data-testid="net-back"><ArrowLeft className="h-3.5 w-3.5" /></button>
        <span className="min-w-0 flex-1 truncate text-[12px] font-semibold">{title}</span>
        <span className="tabular text-[11px] text-snow/50">{view.kind === "advisories" ? feed.advisories.length : list ? list.length : operators.length}</span>
      </div>
      {view.kind === "operators" ? (
        operators.length ? <ul className="max-h-[42vh] space-y-0.5 overflow-y-auto">
          {operators.map(([name, n]) => (
            <li key={name}><button onClick={() => push({ kind: "operator", name })} className="flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-left text-[12px] hover:bg-fg/5" data-testid="net-row">
              <span className="sc-ico sc-ico-sm text-snow/60"><Building2 /></span><span className="min-w-0 flex-1 truncate">{name}</span><b className="tabular text-snow/70">{n}</b><ChevronRight className="h-3 w-3 text-snow/35" />
            </button></li>
          ))}
        </ul> : <p className="text-[12px] text-snow/50">No operators on the map right now.</p>
      ) : view.kind === "advisories" ? (
        feed.advisories.length ? <ul className="max-h-[42vh] space-y-0.5 overflow-y-auto">
          {feed.advisories.map((a) => (
            <li key={a.id}><button onClick={() => onPlace?.(a.center)} className="flex w-full gap-2 rounded-md px-1 py-1 text-left hover:bg-fg/5" data-testid="net-row">
              <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: a.color || (a.severity === "high" ? "#FF5A5F" : a.severity === "medium" ? "#F59E3B" : "#F5C26B") }} />
              <span className="min-w-0"><span className="block truncate text-[12px] font-semibold">{a.name}</span><span className="block truncate text-[10px] text-snow/50">{a.kindLabel} · {a.area}</span></span>
            </button></li>
          ))}
        </ul> : <p className="text-[12px] text-snow/50">No active advisories.</p>
      ) : list && list.length ? (
        <ul className="max-h-[42vh] space-y-0.5 overflow-y-auto">
          {list.map((v) => {
            const c = STATUS_COLOR[v.state && v.state !== "ok" ? v.state : v.status];
            return (
              <li key={v.id}><button onClick={() => onVehicle?.(v.id)} className="flex w-full items-center gap-2 rounded-md px-1 py-1 text-left hover:bg-fg/5" data-testid="net-row">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: c }} />
                <span className="min-w-0"><span className="block truncate text-[12px] font-semibold">{v.private ? "Private car" : v.plate}<span className="font-normal text-snow/50"> · {v.private ? "Private trip" : v.operator}</span></span><span className="block truncate text-[10px] text-snow/50">{v.origin} → {v.destination} · {v.state === "alert" ? "Alarm" : v.state === "stale" ? "Signal lost" : STATUS_LABEL[v.status]}</span></span>
              </button></li>
            );
          })}
        </ul>
      ) : <p className="text-[12px] text-snow/50">None on the map right now.</p>}
      {list && total != null && total > list.length && <p className="mt-1 text-[10px] text-snow/45">{list.length} of {formatCompact(total)} are on the map now.</p>}
    </div>
  );
}

export function Widgets({ feed, state, onRoute, onPlace, onVehicle, extras, topClass }: { feed: Feed; state: WidgetState; onRoute: (ids: string[]) => void; onPlace: (at: LngLat) => void; onVehicle?: (id: string) => void; extras?: NetworkNowExtras; topClass?: string }) {
  if (!state.ready) return null;
  const shown = WIDGETS.filter((w) => !state.closed.includes(w.id));
  if (!shown.length) return null;
  const max = Math.max(1, ...feed.busiest.map((b) => b.count));
  const sev: Record<string, string> = { high: "bg-[#FF5A5F]", medium: "bg-[#F59E3B]", low: "bg-amber" };
  return (
    <aside data-sc-avoid="widgets" data-sc-widget className={`pointer-events-none absolute bottom-[80px] left-3 z-20 flex w-[min(244px,calc(100%-24px))] flex-col gap-1.5 overflow-y-auto pb-2 ${topClass ?? "top-[118px] md:top-[70px]"}`}>
      {shown.map((w) => (
        <div key={w.id} className="pointer-events-auto">
          <Widget id={w.id} title={w.title} icon={w.icon} state={state}>
            {w.id === "stats" && <NetworkNow feed={feed} onVehicle={onVehicle} onPlace={onPlace} extras={extras} />}
            {w.id === "busiest" && (feed.busiest.length ? (
              <ol className="space-y-0.5">
                {feed.busiest.slice(0, 5).map((b, k) => (
                  <li key={b.name}><button onClick={() => onRoute(b.routeIds)} className="group w-full rounded-md px-1 py-1 text-left hover:bg-fg/5">
                    <div className="flex items-center justify-between text-[12px]"><span className="truncate"><span className="mr-1.5 text-snow/35 tabular">{k + 1}</span>{b.name}</span><b className="tabular text-snow/80">{b.count}</b></div>
                    <div className="mt-0.5 h-0.5 rounded-full bg-fg/5"><div className="h-0.5 rounded-full bg-gradient-to-r from-mint/70 to-mint" style={{ width: `${(b.count / max) * 100}%` }} /></div>
                  </button></li>
                ))}
              </ol>
            ) : <p className="text-[12px] text-snow/50">No vehicles on the road right now.</p>)}
            {w.id === "advisories" && (feed.advisories.length ? (
              <ul className="space-y-0.5">
                {feed.advisories.slice(0, 6).map((a) => (
                  <li key={a.id}><button onClick={() => onPlace(a.center)} className="flex w-full gap-2 rounded-md px-1 py-1 text-left hover:bg-fg/5">
                    <span className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${a.color ? "" : sev[a.severity]}`} style={a.color ? { background: a.color } : undefined} />
                    <span className="min-w-0"><span className="block truncate text-[12px] font-semibold">{a.name}</span><span className="block truncate text-[10px] text-snow/50">{a.kind === "zone" ? (a.severity === "high" ? "High risk" : a.severity === "medium" ? "Caution" : "Advisory") : a.kindLabel} · {a.area}{a.hours ? ` · ${a.hours}` : ""}{a.until ? ` · until ${new Date(a.until).toLocaleString("en-GB", { timeZone: "Africa/Lagos", hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" })}` : ""}</span></span>
                  </button></li>
                ))}
              </ul>
            ) : <p className="text-[12px] text-snow/50">No active advisories.</p>)}
          </Widget>
        </div>
      ))}
    </aside>
  );
}

/* ---------- detail panel ---------- */
export function DetailPanel({ v, delayMin, shown, follow, onFollow, onRoute, onClose }: { v: FeedVehicle; delayMin: number; shown: () => number | null; follow: boolean; onFollow: () => void; onRoute: () => void; onClose: () => void }) {
  const [, force] = useState(0);
  useEffect(() => { const t = setInterval(() => force((x) => x + 1), 1000); return () => clearInterval(t); }, []);
  const p = v.status === "arrived" ? 1 : v.status === "boarding" ? 0 : Math.min(1, shown() ?? v.progress);
  const color = STATUS_COLOR[v.state && v.state !== "ok" ? v.state : v.status];
  const live = v.mode === "live";
  const [copied, setCopied] = useState(false);
  const rows: [string, string][] = [
    ["Vehicle", `${KIND_LABEL[kindKey(v.kind)] ?? v.kind}${v.model ? ` · ${v.model}` : ""}`],
    ["Plate", v.plate],
    ["Nearest town", `${v.near}, ${v.nearState}`],
    ["Speed", live ? (v.speedKph != null ? `${v.speedKph} km/h` : "–") : "Hidden in public view"],
    ["Departed", v.departedAt ? (live ? fmt(v.departedAt) : `about ${fmt(v.departedAt)}`) : "Not yet"],
    ["Arrival window", v.etaFrom ? `${fmt(v.etaFrom)} – ${fmt(v.etaTo)}` : v.status === "arrived" ? "Arrived" : "–"],
  ];
  if (v.code) rows.unshift(["Trip code", v.code]);
  return (
    <aside className="sc-glass sc-slide absolute inset-x-2 bottom-[94px] z-30 max-h-[52vh] overflow-y-auto rounded-3xl ring-1 ring-fg/10 md:inset-x-auto md:bottom-auto md:right-3 md:top-[70px] md:max-h-[calc(100%-170px)] md:w-[340px]" aria-label="Vehicle details">
      <div className="relative overflow-hidden rounded-t-3xl px-4 pb-3 pt-4" style={{ background: `radial-gradient(120% 90% at 85% 0%, ${color}33, transparent 60%)` }}>
        <button onClick={onClose} className="absolute right-3 top-3 rounded-full bg-fg/5 p-1.5 text-snow/70 hover:text-snow" aria-label="Close details"><I n="x" className="h-4 w-4" /></button>
        <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider">
          <span className="rounded-full px-2 py-0.5" style={{ background: color + "26", color }}>{v.state === "alert" ? "Alarm" : v.state === "stale" ? "Signal lost" : STATUS_LABEL[v.status]}</span>
        </div>
        <h2 className="mt-2 text-xl font-semibold leading-tight">{v.origin} <span className="text-snow/40">→</span> {v.destination}</h2>
        <p className="text-sm text-snow/60">{v.operator}</p>
        <div className="mx-auto mt-1 h-24 w-56" dangerouslySetInnerHTML={{ __html: vehicleSvg(v.kind, color) }} />
      </div>
      <div className="px-4 pb-4">
        <div className="flex justify-between text-[11px] font-semibold uppercase tracking-wide text-snow/50"><span>{v.origin}</span><span className="tabular text-snow">{Math.round(p * 100)}%</span><span>{v.destination}</span></div>
        <div className="relative mt-1.5 h-1.5 rounded-full bg-fg/10"><div className="h-1.5 rounded-full" style={{ width: `${p * 100}%`, background: color }} /><span className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--sc-surface-solid)]" style={{ left: `${p * 100}%`, background: color }} /></div>
        <dl className="mt-4 grid grid-cols-2 gap-px overflow-hidden rounded-2xl bg-fg/10 text-[13px]">
          {rows.map(([k, val]) => (<div key={k} className="bg-[var(--sc-surface-solid)] px-3 py-2.5"><dt className="text-[10.5px] font-semibold uppercase tracking-wide text-snow/45">{k}</dt><dd className="mt-0.5 truncate font-semibold text-snow" title={val}>{val}</dd></div>))}
        </dl>
        <div className="mt-3 grid grid-cols-3 gap-2">
          <button onClick={onFollow} className={`flex flex-col items-center gap-1 rounded-xl px-2 py-2 text-[11px] font-semibold ring-1 ${follow ? "bg-mint text-abyss ring-mint" : "bg-fg/5 ring-fg/10 hover:bg-fg/10"}`}><I n="eye" />{follow ? "Following" : "Follow"}</button>
          <button onClick={onRoute} className="flex flex-col items-center gap-1 rounded-xl bg-fg/5 px-2 py-2 text-[11px] font-semibold ring-1 ring-fg/10 hover:bg-fg/10"><I n="route" />Whole route</button>
          {live && v.code ? (
            <Link href={`/status/${v.code}`} className="flex flex-col items-center gap-1 rounded-xl bg-fg/5 px-2 py-2 text-[11px] font-semibold ring-1 ring-fg/10 hover:bg-fg/10"><I n="share" />Family link</Link>
          ) : (
            <button onClick={() => { navigator.clipboard?.writeText(`${location.origin}/?v=${v.id}`).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {}); }} className="flex flex-col items-center gap-1 rounded-xl bg-fg/5 px-2 py-2 text-[11px] font-semibold ring-1 ring-fg/10 hover:bg-fg/10"><I n="share" />{copied ? "Copied" : "Share"}</button>
          )}
        </div>
        <p className="mt-3 text-[11px] leading-snug text-snow/45">
          {live ? `As of ${fmt(v.asOf)}${v.estimated ? " · estimated" : ""}`
            : `As of ${fmt(v.asOf)} · ${delayMin} min behind${v.estimated ? " · estimated" : ""}`}
        </p>
      </div>
    </aside>
  );
}

/* ---------- right controls, dock, footer ---------- */
function RoundBtn({ n, label, onClick }: { n: string; label: string; onClick: () => void }) {
  return <button onClick={onClick} title={label} aria-label={label} className="sc-glass grid h-10 w-10 place-items-center rounded-full ring-1 ring-fg/10 hover:bg-fg/10"><I n={n} /></button>;
}
/**
 * Compass: the arrow points to north and turns with the map. Click resets north and flat; drag it sideways to rotate.
 * Right-drag or Ctrl+drag on the map rotates and tilts too (two-finger twist on touch).
 */
export function Compass({ bearing, pitch, onNorth, onRotate, className = "" }: { bearing: number; pitch: number; onNorth: () => void; onRotate?: (deg: number) => void; className?: string }) {
  const drag = useRef<{ x: number; moved: boolean } | null>(null);
  const turned = Math.abs(bearing) > 0.5 || pitch > 0.5;
  return (
    <button type="button" data-testid="map-compass" data-bearing={Math.round(bearing)}
      onPointerDown={(e) => { if (!onRotate) return; drag.current = { x: e.clientX, moved: false }; (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); }}
      onPointerMove={(e) => { const d = drag.current; if (!d || !onRotate) return; const dx = e.clientX - d.x; if (Math.abs(dx) < 2) return; d.moved = true; d.x = e.clientX; onRotate(dx * 1.2); }}
      onPointerUp={() => { setTimeout(() => { drag.current = null; }, 0); }}
      onClick={() => { if (drag.current?.moved) return; onNorth(); }}
      onKeyDown={(e) => { if (!onRotate) return; if (e.key === "ArrowLeft") { e.preventDefault(); onRotate(-15); } else if (e.key === "ArrowRight") { e.preventDefault(); onRotate(15); } }}
      title={turned ? `Bearing ${Math.round(((bearing % 360) + 360) % 360)}°. Click to face north. Drag (or right-drag the map) to rotate.` : "North is up. Drag here, or right-drag / Ctrl+drag the map, to rotate and tilt."}
      aria-label={`Compass, bearing ${Math.round(((bearing % 360) + 360) % 360)} degrees. Reset to north`}
      className={`sc-glass grid h-10 w-10 touch-none place-items-center rounded-full ring-1 ring-fg/10 hover:bg-fg/10 ${className}`}>
      <svg viewBox="0 0 24 24" className="h-6 w-6 transition-transform duration-100 motion-reduce:transition-none" style={{ transform: `rotateX(${Math.min(pitch, 60) * 0.6}deg) rotate(${-bearing}deg)` }} aria-hidden>
        <path d="M12 2.5 16 12H8z" fill="currentColor" className="text-snow/80" />
        <path d="M12 21.5 8 12h8z" fill="currentColor" className="text-snow/30" />
      </svg>
    </button>
  );
}

export function MapControls({ shifted, onZoom, onHome, onLocate, onFullscreen, bearing = 0, pitch = 0, onNorth, onRotate }: {
  shifted: boolean; onZoom: (d: number) => void; onHome: () => void; onLocate: () => void; onFullscreen: () => void;
  bearing?: number; pitch?: number; onNorth?: () => void; onRotate?: (deg: number) => void;
}) {
  return (
    <div data-sc-avoid="map-controls" className={`absolute right-3 top-1/2 z-20 hidden -translate-y-1/2 flex-col gap-2 transition-[right] md:flex ${shifted ? "md:right-[356px]" : ""}`}>
      {onNorth && <Compass bearing={bearing} pitch={pitch} onNorth={onNorth} onRotate={onRotate} />}
      <div className="sc-glass flex flex-col overflow-hidden rounded-full ring-1 ring-fg/10">
        <button onClick={() => onZoom(1)} aria-label="Zoom in" title="Zoom in" className="grid h-10 w-10 place-items-center hover:bg-fg/10"><I n="plus" /></button>
        <span className="mx-2 h-px bg-fg/10" />
        <button onClick={() => onZoom(-1)} aria-label="Zoom out" title="Zoom out" className="grid h-10 w-10 place-items-center hover:bg-fg/10"><I n="minus" /></button>
      </div>
      <RoundBtn n="locate" label="My location" onClick={onLocate} />
      <RoundBtn n="home" label="Whole country" onClick={onHome} />
      <RoundBtn n="expand" label="Full screen" onClick={onFullscreen} />
    </div>
  );
}

function Pop({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  return (
    <div data-sc-avoid="dock-pop" className="sc-glass sc-pop absolute bottom-[94px] left-1/2 z-40 w-[min(320px,calc(100vw-24px))] -translate-x-1/2 rounded-2xl p-3 shadow-2xl ring-1 ring-fg/10">
      <div className="mb-2 flex items-center justify-between"><h3 className="text-[13px] font-semibold">{title}</h3><button onClick={onClose} className="rounded-md p-1 text-snow/50 hover:bg-fg/10" aria-label="Close"><I n="x" className="h-3.5 w-3.5" /></button></div>
      {children}
    </div>
  );
}
function Chip({ on, onClick, children, color }: { on: boolean; onClick: () => void; children: ReactNode; color?: string }) {
  return <button onClick={onClick} aria-pressed={on} className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ring-1 ${on ? "bg-mint/15 text-mint ring-mint/40" : "bg-fg/5 text-snow/70 ring-fg/10 hover:bg-fg/10"}`}>{color && <span className="h-2 w-2 rounded-full" style={{ background: color }} />}{children}</button>;
}

export function Dock({ feed, style, setStyle, filters, setFilters, operators, widgets, markers, setMarkers, kinds = KINDS.filter((k) => k !== "truck"), statuses = STATUS_LABEL, widgetList = WIDGETS, className = "", onReplay }: {
  /** Kept so existing call sites compile; the Simulation switch now lives in Admin → Platform settings. */
  feed?: unknown; style: MapStyle; setStyle: (s: MapStyle) => void; filters: Filters; setFilters: (f: Filters) => void; operators: string[]; widgets: WidgetState;
  /** Control room: symbol markers (dots and arrows) or realistic ones (vehicle and building icons). */
  markers?: "symbol" | "realistic"; setMarkers?: (m: "symbol" | "realistic") => void;
  kinds?: readonly string[]; statuses?: Record<string, string>; widgetList?: readonly { id: string; title: string; icon: string }[]; className?: string;
  /** Staff: opens map replay (time travel). */
  onReplay?: () => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const tog = (arr: string[], x: string) => (arr.includes(x) ? arr.filter((y) => y !== x) : [...arr, x]);
  const nFilters = filters.kinds.length + filters.statuses.length + (filters.operator ? 1 : 0);
  const btn = (id: string, icon: string, label: string, extra?: ReactNode, onClick?: () => void) => (
    <button onClick={onClick ?? (() => setOpen(open === id ? null : id))} aria-expanded={open === id}
      className={`relative flex min-w-[58px] flex-col items-center gap-0.5 rounded-xl px-2.5 py-1.5 text-[10.5px] font-semibold md:min-w-[66px] ${open === id ? "bg-fg/12 text-snow" : "text-snow/70 hover:bg-fg/8 hover:text-snow"}`}>
      <I n={icon} className="h-[18px] w-[18px]" />{label}{extra}
    </button>
  );
  return (
    <>
      {open === "style" && (
        <Pop title="Map style" onClose={() => setOpen(null)}>
          <div className="grid grid-cols-3 gap-2">
            {([["dark", "Night", "CisTech Map"], ["light", "Day", "CisTech Map"], ["osm", "OSM", "Public tiles"]] as const).map(([id, l, s]) => (
              <button key={id} onClick={() => setStyle(id)} className={`rounded-xl p-2 text-left ring-1 ${style === id ? "bg-mint/15 ring-mint/50" : "bg-fg/5 ring-fg/10 hover:bg-fg/10"}`}>
                <MapThumb kind={id} />
                <span className="block text-xs font-semibold">{l}</span><span className="block text-[10px] text-snow/50">{s}</span>
              </button>
            ))}
          </div>
          <p className="mt-2 text-[10.5px] text-snow/40">Press <kbd className="rounded bg-fg/10 px-1 font-semibold text-snow/70">{THEME_TOGGLE_KEY.toUpperCase()}</kbd> to switch Day and Night. Satellite: staff only.</p>
        </Pop>
      )}
      {open === "filters" && (
        <Pop title="Filters" onClose={() => setOpen(null)}>
          <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-snow/40">Vehicle type</p>
          <div className="flex flex-wrap gap-1.5">{kinds.map((k) => <Chip key={k} on={filters.kinds.includes(k)} onClick={() => setFilters({ ...filters, kinds: tog(filters.kinds, k) })}>{KIND_LABEL[k]}</Chip>)}</div>
          <p className="mb-1.5 mt-3 text-[10.5px] font-semibold uppercase tracking-wide text-snow/40">Status</p>
          <div className="flex flex-wrap gap-1.5">{Object.keys(statuses).map((s) => <Chip key={s} color={STATUS_COLOR[s]} on={filters.statuses.includes(s)} onClick={() => setFilters({ ...filters, statuses: tog(filters.statuses, s) })}>{statuses[s]}</Chip>)}</div>
          <p className="mb-1.5 mt-3 text-[10.5px] font-semibold uppercase tracking-wide text-snow/40">Operator</p>
          <OperatorSelect value={filters.operator} options={operators} onChange={(v) => setFilters({ ...filters, operator: v })} />
          <div className="mt-3 flex flex-wrap gap-1.5">
            <Chip on={filters.routes} onClick={() => setFilters({ ...filters, routes: !filters.routes })}>Route lines</Chip>
            <Chip on={filters.advisories} onClick={() => setFilters({ ...filters, advisories: !filters.advisories })}>Advisories</Chip>
            {filters.frsc !== undefined && <Chip on={filters.frsc} onClick={() => setFilters({ ...filters, frsc: !filters.frsc })}>FRSC corridors</Chip>}
            {filters.zones !== undefined && <Chip on={filters.zones} onClick={() => setFilters({ ...filters, zones: !filters.zones })}>Geofences</Chip>}
          </div>
          {nFilters > 0 && <button onClick={() => setFilters({ ...filters, kinds: [], statuses: [], operator: "" })} className="mt-3 text-xs font-semibold text-mint">Clear filters</button>}
        </Pop>
      )}
      {open === "widgets" && (
        <Pop title="Widgets" onClose={() => setOpen(null)}>
          <ul className="space-y-1">
            {widgetList.map((w) => { const on = !widgets.closed.includes(w.id); return (
              <li key={w.id}><button onClick={() => (on ? widgets.close(w.id) : widgets.open(w.id))} className="flex w-full items-center justify-between rounded-lg px-2 py-2 text-sm hover:bg-fg/5">
                <span className="flex items-center gap-2"><span className="text-mint"><I n={w.icon} /></span>{w.title}</span>
                <span className={`h-5 w-9 rounded-full p-0.5 transition ${on ? "bg-mint" : "bg-fg/15"}`}><span className={`block h-4 w-4 rounded-full bg-white transition ${on ? "translate-x-4" : ""}`} /></span>
              </button></li>
            ); })}
          </ul>
          <button onClick={widgets.restoreAll} className="mt-2 text-xs font-semibold text-mint">Restore all</button>
        </Pop>
      )}
      {open === "markers" && markers && setMarkers && (
        <Pop title="Markers" onClose={() => setOpen(null)}>
          <div className="grid grid-cols-2 gap-2" data-testid="marker-toggle">
            {([["symbol", "Symbols", "Dots and arrows"], ["realistic", "Realistic", "Vehicles and buildings"]] as const).map(([id, l, d]) => (
              <button key={id} onClick={() => setMarkers(id)} aria-pressed={markers === id} className={`rounded-xl p-2.5 text-left ring-1 ${markers === id ? "bg-mint/15 ring-mint/50" : "bg-fg/5 ring-fg/10 hover:bg-fg/10"}`}>
                <span className="mb-1.5 flex h-8 items-center gap-1.5">{id === "symbol" ? <><span className="h-2.5 w-2.5 rounded-full bg-mint ring-2 ring-night" /><svg viewBox="0 0 12 12" className="h-3.5 w-3.5 text-sky"><path d="M6 1l4 9-4-2-4 2z" fill="currentColor" /></svg><span className="h-2 w-2 rounded-full bg-snow/70" /></> : <><span dangerouslySetInnerHTML={{ __html: vehicleSvg("bus", STATUS_COLOR.on_route) }} className="h-7 w-7 [&>svg]:h-7 [&>svg]:w-7" /><I n="building" className="h-5 w-5 text-sky" /></>}</span>
                <span className="block text-xs font-semibold">{l}</span><span className="block text-[10px] text-snow/50">{d}</span>
              </button>
            ))}
          </div>
        </Pop>
      )}
      <nav data-sc-avoid="dock" className={`sc-glass absolute bottom-[34px] left-1/2 z-30 flex -translate-x-1/2 items-center gap-0.5 rounded-2xl p-1 shadow-2xl ring-1 ring-fg/10 ${className}`} aria-label="Map tools">
        {btn("style", "layers", "Map")}
        {btn("filters", "filter", "Filters", nFilters ? <span className="absolute right-1.5 top-1 grid h-4 min-w-4 place-items-center rounded-full bg-mint px-1 text-[9px] font-semibold text-abyss">{nFilters}</span> : null)}
        {btn("widgets", "grid", "Widgets", widgets.closed.length ? <span className="absolute right-2 top-1 h-1.5 w-1.5 rounded-full bg-amber" /> : null)}
        {markers && setMarkers && btn("markers", markers === "realistic" ? "bus" : "pin", "Markers")}
        {onReplay && <span className="mx-0.5 h-7 w-px bg-fg/10" aria-hidden />}
        {onReplay && btn("replay", "replay", "Replay", undefined, () => { setOpen(null); onReplay(); })}
      </nav>
    </>
  );
}

export function Footer({ offline }: { offline: boolean }) {
  const [health, setHealth] = useState<"ok" | "degraded" | "down">("ok");
  useEffect(() => {
    let stop = false;
    const check = () => fetch("/api/health", { cache: "no-store" }).then((r) => r.json()).then((j) => { if (!stop) setHealth(!j.ok ? "down" : j.companyMap === "ok" ? "ok" : "degraded"); }).catch(() => !stop && setHealth("down"));
    check(); const t = setInterval(check, 60_000); return () => { stop = true; clearInterval(t); };
  }, []);
  const h = offline ? "down" : health;
  return (
    <footer className="absolute inset-x-0 bottom-0 z-20 flex h-[26px] items-center gap-2.5 overflow-x-auto whitespace-nowrap bg-deep/80 px-3 text-[11px] text-snow/50 backdrop-blur [scrollbar-width:none] sm:gap-3">
      <span><span className="hidden sm:inline">© {new Date().getFullYear()} </span>Safe Corridor</span>
      <Link href="/about" className="hover:text-snow">About</Link>
      <Link href="/about#privacy" className="hover:text-snow">Privacy<span className="hidden sm:inline"> &amp; NDPA</span></Link>
      <Link href="/docs" className="hover:text-snow">Docs</Link>
      <Link href="/login" className="hidden hover:text-snow sm:inline">Staff login</Link>
      <span className="ml-auto inline-flex items-center gap-1.5" title="Service status">
        <span className={`h-1.5 w-1.5 rounded-full ${h === "ok" ? "bg-mint" : h === "degraded" ? "bg-amber" : "bg-[#FF5A5F]"}`} />
        <span className="hidden sm:inline">{h === "ok" ? "All systems normal" : h === "degraded" ? "Map partly degraded" : "Reconnecting…"}</span>
      </span>
    </footer>
  );
}


const THUMB = {
  dark: { land: "#0E1A2E", park: "#13263A", water: "#0A2440", block: "#15233A", minor: "#22344F", major: "#3A5A86", motorway: "#4E7DBA", label: "#7F93B3" },
  light: { land: "#F4F1EA", park: "#DDEBCF", water: "#B9D3EA", block: "#E6E1D6", minor: "#FFFFFF", major: "#F2D28B", motorway: "#E8A85F", label: "#8A8F99" },
  osm: { land: "#F2EFE9", park: "#C8E6B0", water: "#AAD3DF", block: "#E0D8CE", minor: "#FFFFFF", major: "#F9D88C", motorway: "#E892A2", label: "#6B6B6B" },
} as const;

/** Small hand-drawn map preview (water, parks, blocks, roads) so each style tile reads as a real map. */
function MapThumb({ kind }: { kind: keyof typeof THUMB }) {
  const c = THUMB[kind];
  return (
    <svg viewBox="0 0 120 56" preserveAspectRatio="xMidYMid slice" className="mb-1.5 block h-10 w-full overflow-hidden rounded-lg" aria-hidden="true">
      <rect width="120" height="56" fill={c.land} />
      <path d="M0 40 C18 34 26 46 44 42 S70 30 82 38 S106 52 120 46 V56 H0Z" fill={c.water} />
      <path d="M86 4 h22 v14 h-22z" fill={c.park} rx="3" />
      <ellipse cx="22" cy="14" rx="11" ry="7" fill={c.park} />
      {[[38, 6, 12, 8], [54, 6, 10, 8], [38, 18, 12, 7], [54, 18, 10, 7], [70, 8, 9, 10], [70, 22, 9, 6], [8, 26, 12, 6], [94, 24, 14, 7]].map(([x, y, w, h], i) => (
        <rect key={i} x={x} y={y} width={w} height={h} rx="1" fill={c.block} />
      ))}
      <g fill="none" stroke={c.minor} strokeWidth="1" strokeLinecap="round">
        <path d="M0 24 H120" /><path d="M52 0 V40" /><path d="M67 0 V36" /><path d="M36 0 V44" /><path d="M84 0 C84 14 90 22 120 22" /><path d="M0 34 C12 30 20 32 30 28" />
      </g>
      <path d="M0 50 C20 30 40 26 60 16 S98 6 120 2" fill="none" stroke={c.major} strokeWidth="2.4" strokeLinecap="round" />
      <path d="M10 0 C24 18 46 30 64 34 S100 30 120 36" fill="none" stroke={c.motorway} strokeWidth="2.8" strokeLinecap="round" />
      <circle cx="61" cy="25" r="1.8" fill={c.label} />
      <rect x="64" y="23.5" width="14" height="2.4" rx="1.2" fill={c.label} opacity=".7" />
    </svg>
  );
}


/** Dark glass dropdown that matches the map UI (the native <select> list renders white and unreadable on Windows). */
function OperatorSelect({ value, options, onChange }: { value: string; options: string[]; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const all = useMemo(() => [{ v: "", l: "All operators" }, ...options.map((o) => ({ v: o, l: o }))], [options]);
  const [hi, setHi] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!open) return;
    setHi(Math.max(0, all.findIndex((o) => o.v === value)));
    const away = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open, all, value]);
  useEffect(() => { list.current?.children[hi]?.scrollIntoView({ block: "nearest" }); }, [hi, open]);
  const pick = (v: string) => { onChange(v); setOpen(false); };
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === "Escape") { if (open) { e.stopPropagation(); setOpen(false); } return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) { setOpen(true); return; }
      setHi((h) => (h + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (open) pick(all[hi].v); else setOpen(true);
    }
  };
  const label = all.find((o) => o.v === value)?.l ?? "All operators";
  return (
    <div ref={root} className="relative" onKeyDown={onKey}>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={open} aria-label="Operator"
        className={`flex w-full items-center justify-between gap-2 rounded-xl bg-fg/5 px-3 py-2 text-left text-sm ring-1 transition ${open ? "ring-mint/50 bg-fg/10" : "ring-fg/10 hover:bg-fg/10"}`}>
        <span className={`truncate ${value ? "text-snow" : "text-snow/80"}`}>{label}</span>
        <I n="chev" className={`h-4 w-4 shrink-0 text-snow/50 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <ul ref={list} role="listbox" aria-label="Operator"
          className="sc-glass sc-slide absolute inset-x-0 bottom-[calc(100%+6px)] z-50 max-h-60 overflow-y-auto rounded-xl p-1 ring-1 ring-fg/10 [scrollbar-width:thin]">
          {all.map((o, i) => (
            <li key={o.v || "_all"} role="option" aria-selected={o.v === value} onPointerEnter={() => setHi(i)} onClick={() => pick(o.v)}
              className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-sm ${i === hi ? "bg-fg/10 text-snow" : "text-snow/75"} ${o.v === value ? "font-semibold text-mint" : ""}`}>
              <span className="truncate">{o.l}</span>
              {o.v === value && <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12l5 5 9-10" /></svg>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
