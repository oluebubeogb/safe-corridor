"use client";
import { useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import type { Map as MlMap, GeoJSONSource, LngLatBoundsLike } from "maplibre-gl";
import { Ambulance, ArrowUpRight, Bell, Bus, CarFront, ChevronLeft, ChevronRight, Clock, Crosshair, Landmark, LayoutGrid, List, LocateFixed, MapPin, MessageSquareText, RefreshCw, Send, Shield, Siren, Sparkles, UserRound, Users } from "lucide-react";
import { areaFeatures, normalizeArea, type AreaInput } from "@/lib/area/geometry";
import { OVERLAY_LABEL, type OverlayRef, type OverlayType } from "@/lib/area/overlayShapes";
import { readAreaQueryView } from "@/lib/area/view";
import type { AreaItem, AreaResult, AreaSection, Tone } from "@/lib/area/query";
import type { CopilotMessage } from "@/db/schema";
import { setCopilot } from "@/components/copilot/store";
import { replayContext, useReplayMoment } from "@/lib/client/replayStore";
import { fmtClock, fmtDay } from "@/lib/replay/core";
import { fmtDist } from "@/lib/mapTools";
import { InfoTip } from "@/components/ui/Tooltip";
import { useMapStyle } from "@/lib/client/mapStyle";
import { themeFor } from "@/lib/theme";
import { formatCompact } from "@/lib/money";
import { addLandmarkSymbolLayer, landmarkFeatureProps, landmarkSymbolLayerIds } from "@/lib/map/landmarkSymbols";
import { addHighlightLayer, fadeInHighlight, hostVehicleId, needsQueryMarker } from "@/lib/map/highlight";
import { QUERY_HOVER_LAYERS, registerHoverSource, resolveQueryFeature } from "@/lib/map/hover";

/** A drawn shape (input), or a map overlay (geofence, advisory, risk zone, park, corridor, district…) whose real geometry the server loads. */
export type QueryCandidate = { id: string; label: string; input?: AreaInput; overlay?: OverlayRef };
type OverlayHit = { type: OverlayType; id: string; label: string; sub?: string };
export const overlayCandidate = (h: { type: OverlayType; id: string; label?: string }): QueryCandidate => ({ id: `ov:${h.type}:${h.id}`, label: h.label ?? OVERLAY_LABEL[h.type], overlay: { type: h.type, id: h.id } });
const ICON: Record<string, ComponentType<{ className?: string }>> = { bus: Bus, user: UserRound, users: Users, alert: Siren, bell: Bell, car: CarFront, ambulance: Ambulance, park: MapPin, clock: Clock, shield: Shield, pin: Landmark };
const TONE: Record<Tone, string> = { ok: "bg-mint/15 text-mint", warn: "bg-amber/15 text-amber", alert: "bg-alert/15 text-alert", muted: "bg-fg/10 text-snow/55", info: "bg-sky-400/15 text-sky-300" };
const TYPE_COLOR: Record<string, string> = { zone: "#F59E3B", trip: "#3DDC97", driver: "#3DDC97", passenger: "#A78BFA", incident: "#FF5A5F", alert: "#F59E3B", private: "#4EA8FF", ambulance: "#F472B6", park: "#C9D4E3", departure: "#C9D4E3", advisory: "#F5B841", landmark: "#94A3B8" };
const EMPTY: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: [] };
type View = { kind: "overview" } | { kind: "section"; id: string } | { kind: "item"; item: AreaItem };

function Badge({ b }: { b?: AreaItem["badge"] }) { return b ? <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold capitalize ${TONE[b.tone]}`}>{b.label}</span> : null; }

function Row({ it, onOpen, onHover }: { it: AreaItem; onOpen: (it: AreaItem) => void; onHover?: (it: AreaItem | null) => void }) {
  return (
    <li><button onClick={() => onOpen(it)} onMouseEnter={() => onHover?.(it)} onMouseLeave={() => onHover?.(null)} className="group flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left hover:bg-fg/5" data-testid="area-item">
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: TYPE_COLOR[it.type] }} aria-hidden />
      <span className="min-w-0 flex-1"><span className="block truncate text-[12.5px] font-medium">{it.title}</span>{it.sub && <span className="block truncate text-[11px] text-snow/50">{it.sub}</span>}</span>
      <Badge b={it.badge} />{it.distanceM != null && <span className="shrink-0 text-[11px] tabular text-snow/45">{fmtDist(it.distanceM)}</span>}
      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-snow/30 group-hover:text-snow/70" />
    </button></li>
  );
}

export const AREA_QUERY_VIEW_KEY = "sc-area-query-view";
const countTone = (tone?: Tone) => tone === "alert" ? "text-alert" : tone === "warn" ? "text-amber" : "";

/** Remembered list/cards layout for the Query area overview. */
export function useAreaQueryView() {
  const [layout, setLayout] = useState<"list" | "cards">("list");
  useEffect(() => {
    try { setLayout(readAreaQueryView(localStorage.getItem(AREA_QUERY_VIEW_KEY))); } catch { /* ignore */ }
  }, []);
  const chooseLayout = (v: "list" | "cards") => { setLayout(v); try { localStorage.setItem(AREA_QUERY_VIEW_KEY, v); } catch { /* ignore */ } };
  return { layout, chooseLayout };
}

const toggleBtn = (on: boolean) => `grid h-6 w-6 place-items-center rounded-md ${on ? "bg-mint/20 text-mint ring-1 ring-mint/40" : "text-snow/45 hover:bg-fg/10 hover:text-snow"}`;

/** Compact list/cards switch, for the Query area panel header. */
export function AreaQueryViewToggle({ layout, onChange }: { layout: "list" | "cards"; onChange: (v: "list" | "cards") => void }) {
  return (
    <div className="flex items-center gap-0.5" role="group" aria-label="Overview layout">
      <button type="button" aria-label="List view" aria-pressed={layout === "list"} data-testid="area-view-list" onClick={() => onChange("list")} className={toggleBtn(layout === "list")}><List className="h-3.5 w-3.5" /></button>
      <button type="button" aria-label="Cards view" aria-pressed={layout === "cards"} data-testid="area-view-cards" onClick={() => onChange("cards")} className={toggleBtn(layout === "cards")}><LayoutGrid className="h-3.5 w-3.5" /></button>
    </div>
  );
}


function StatRow({ s, icon: S, disabled, onOpen }: { s: AreaResult["stats"][number]; icon: ComponentType<{ className?: string }>; disabled: boolean; onOpen: () => void }) {
  return (
    <li>
      <button onClick={onOpen} disabled={disabled} className="group flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left hover:bg-fg/5 disabled:cursor-default disabled:hover:bg-transparent" data-testid="area-stat">
        <span className="sc-ico sc-ico-sm" data-on={s.value > 0 ? "true" : undefined}><S /></span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="truncate text-[12.5px] font-medium">{s.label}</span>
            <span className={`ml-auto shrink-0 text-[12.5px] font-semibold tabular ${countTone(s.tone)}`} title={s.value.toLocaleString("en-NG")}>{formatCompact(s.value)}</span>
          </span>
          {s.sub && <span className="block truncate text-[11px] text-snow/50">{s.sub}</span>}
        </span>
        <ChevronRight className={`h-3.5 w-3.5 shrink-0 ${disabled ? "text-snow/15" : "text-snow/30 group-hover:text-snow/70"}`} />
      </button>
    </li>
  );
}

/** Map overlays to query: geofences, advisories, risk zones, hotspots, route corridors, parks and districts (search by name). */
function OverlayPicker({ onPick }: { onPick: (h: OverlayHit) => void }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<OverlayHit[]>([]);
  useEffect(() => {
    const ctl = new AbortController();
    const t = setTimeout(() => {
      fetch(`/api/map/area/overlays?q=${encodeURIComponent(q.trim())}`, { signal: ctl.signal }).then((r) => r.json()).then((j) => setHits(j.overlays ?? [])).catch(() => { /* aborted or offline */ });
    }, q ? 220 : 0);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [q]);
  return (
    <div className="mt-3 border-t border-line pt-2.5" data-testid="area-overlay-picker">
      <div className="text-[11px] uppercase tracking-wide text-snow/45">Or query a map zone</div>
      <input value={q} onChange={(e) => setQ(e.target.value.slice(0, 60))} placeholder="Geofence, risk zone, park, route, district…" aria-label="Search map zones" className="dark-field mt-1 !py-1.5 text-[12.5px]" data-testid="area-overlay-search" />
      {hits.length > 0 && (
        <ul className="mt-1 max-h-56 space-y-0.5 overflow-y-auto">
          {hits.map((h) => (
            <li key={`${h.type}:${h.id}`}><button onClick={() => onPick(h)} className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left hover:bg-fg/5" data-testid="area-overlay-hit">
              <Shield className="h-3.5 w-3.5 shrink-0 text-snow/50" />
              <span className="min-w-0 flex-1"><span className="block truncate text-[12.5px]">{h.label}</span>{h.sub && <span className="block truncate text-[11px] capitalize text-snow/50">{h.sub}</span>}</span>
            </button></li>
          ))}
        </ul>
      )}
      {q.trim().length >= 2 && hits.length === 0 && <p className="mt-1 text-[11px] text-snow/45">No map zones match.</p>}
    </div>
  );
}

/** Query area: what is inside a drawn shape (only what this account may see), with drill-down, Ask AI and Open in AI chat. */
export default function AreaQueryPanel({ map, target, candidates, onPick, onDraw, bufferM, setBufferM, onItem, layout = "list" }: {
  map: MlMap; target: QueryCandidate | null; candidates: QueryCandidate[]; onPick: (c: QueryCandidate) => void; onDraw: (tool: "circle" | "polygon" | "measure-area" | "line") => void;
  bufferM: number; setBufferM: (m: number) => void; onItem?: (it: AreaItem | null) => boolean | void;
  /** Overview layout (list is the default). Chosen from the panel header. */
  layout?: "list" | "cards";
}) {
  const [res, setRes] = useState<AreaResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stack, setStack] = useState<View[]>([{ kind: "overview" }]);
  const [q, setQ] = useState("");
  const [chat, setChat] = useState<CopilotMessage[]>([]);
  const [sid, setSid] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [tick, setTick] = useState(0);
  const [showAll, setShowAll] = useState(false);
  const [hoverIt, setHoverIt] = useState<AreaItem | null>(null);
  const lastHl = useRef<string | null>(null);
  const [mapStyle] = useMapStyle();
  // Map replay: results describe the replay moment (vehicles then, incidents then, zone events in the hour before).
  const moment = useReplayMoment();
  const dark = themeFor(mapStyle) === "dark";
  const view = stack[stack.length - 1]!;
  const push = (v: View) => setStack((s) => [...s, v]);
  const back = () => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s));
  const key = target ? (target.overlay ? `ov:${target.overlay.type}:${target.overlay.id}` : JSON.stringify(target.input)) : "";
  // The area's real geometry: the drawn shape, or the overlay's shape as loaded (with access checks) by the server.
  const input: AreaInput | undefined = target?.overlay ? res?.area.input : target?.input;
  const norm = useMemo(() => { const n = input ? normalizeArea(input) : null; return n?.ok ? n.area : null; }, [input]);

  useEffect(() => {
    setErr(null);
    if (moment == null || !res) { setRes(null); setStack([{ kind: "overview" }]); setChat([]); setSid(null); }
    if (!target) return;
    const ctl = new AbortController(); setBusy(true);
    const at = moment != null ? { at: new Date(moment).toISOString() } : {};
    fetch("/api/map/area", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(target.overlay ? { overlay: target.overlay, ...at } : { area: target.input, ...at }), signal: ctl.signal })
      .then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j.error ?? "Could not query this area."); setRes(j.result); })
      .catch((e) => { if ((e as Error).name !== "AbortError") setErr((e as Error).message); }).finally(() => setBusy(false));
    return () => ctl.abort();
  }, [key, tick, moment]); // eslint-disable-line react-hooks/exhaustive-deps

  const all = useMemo(() => res?.sections.flatMap((s) => s.items) ?? [], [res]);
  const sel = view.kind === "item" ? view.item : null;
  const secItems = view.kind === "section" ? res?.sections.find((s) => s.id === view.id)?.items ?? [] : null;

  // Map: the area outline and the items found (the list in view, or everything), the selected one larger.
  useEffect(() => {
    const draw = () => {
      if (!map.getStyle()) return;
      if (!map.getSource("tk-qarea")) {
        map.addSource("tk-qarea", { type: "geojson", data: EMPTY });
        map.addSource("tk-qitems", { type: "geojson", data: EMPTY });
        map.addSource("tk-q-hl", { type: "geojson", data: EMPTY });
        map.addLayer({ id: "tk-qarea-fill", type: "fill", source: "tk-qarea", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": "#3DDC97", "fill-opacity": 0.07 } });
        map.addLayer({ id: "tk-qarea-buffer", type: "line", source: "tk-qarea", filter: ["==", ["geometry-type"], "LineString"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#3DDC97", "line-opacity": 0.14, "line-width": 4 } });
        map.addLayer({ id: "tk-qarea-line", type: "line", source: "tk-qarea", paint: { "line-color": "#3DDC97", "line-width": 2, "line-dasharray": [3, 2] } });
        addHighlightLayer(map, { id: "tk-q-hl", source: "tk-q-hl" });
        addLandmarkSymbolLayer(map, { id: "tk-qitems-lm", source: "tk-qitems", dark, filter: ["has", "lmKind"] });
      } else {
        if (map.getLayer("tk-qitems") && map.getLayer("tk-qitems")?.type === "circle") map.removeLayer("tk-qitems");
        if (!map.getSource("tk-q-hl")) map.addSource("tk-q-hl", { type: "geojson", data: EMPTY });
        addHighlightLayer(map, { id: "tk-q-hl", source: "tk-q-hl" });
        addLandmarkSymbolLayer(map, { id: "tk-qitems-lm", source: "tk-qitems", dark, filter: ["has", "lmKind"] });
      }
      // Drawn circles already show on the map; everything else (and every overlay, circles included) gets the query outline.
      const outline: GeoJSON.Feature[] = norm && !(input?.kind === "circle" && !target?.overlay) ? areaFeatures(norm) : [];
      (map.getSource("tk-qarea") as GeoJSONSource).setData({ type: "FeatureCollection", features: outline });
      // Line buffers drawn to scale: each line carries k (metres either side → pixels at zoom 0, Web Mercator, at its latitude).
      if (outline.some((f) => f.geometry.type === "LineString")) map.setPaintProperty("tk-qarea-buffer", "line-width", ["interpolate", ["exponential", 2], ["zoom"], 0, ["get", "k"], 22, ["*", ["get", "k"], 2 ** 22]]);
      const pool = secItems ?? all;
      const markers = (showAll ? pool : (sel && needsQueryMarker(sel.type) ? [sel] : [])).filter((x) => x.at && needsQueryMarker(x.type));
      (map.getSource("tk-qitems") as GeoJSONSource).setData({ type: "FeatureCollection", features: markers.map((x) => ({ type: "Feature", geometry: { type: "Point", coordinates: x.at! }, properties: { id: x.id, type: x.type, sub: x.sub ?? "", distanceM: x.distanceM ?? "", ...(x.type === "landmark" || x.lmKind ? landmarkFeatureProps(x.title, x.lmKind ?? "other", sel?.id === x.id) : { label: x.title, sel: sel?.id === x.id ? 1 : 0, lmKind: "other" }) } })) });
      const ring = sel ?? hoverIt;
      // Vehicles already get the live map's own selection ring — don't stack a second one.
      const ringFeat = ring && ring.at && !hostVehicleId(ring)
        ? [{ type: "Feature" as const, geometry: { type: "Point" as const, coordinates: ring.at }, properties: { kind: ring.type === "landmark" ? "landmark" : ring.type === "park" ? "park" : "vehicle", color: TYPE_COLOR[ring.type] ?? "#3DDC97" } }]
        : [];
      (map.getSource("tk-q-hl") as GeoJSONSource)?.setData({ type: "FeatureCollection", features: ringFeat });
      const hlKey = ringFeat.length && ring ? ring.id : null;
      if (hlKey && hlKey !== lastHl.current) fadeInHighlight(map, "tk-q-hl");
      lastHl.current = hlKey;
      registerHoverSource(map, "query", QUERY_HOVER_LAYERS, resolveQueryFeature);
    };
    try { draw(); } catch { /* style loading */ }
    map.on("style.load", draw);
    return () => { map.off("style.load", draw); };
  }, [map, norm, target, all, sel, secItems, bufferM, dark, showAll, hoverIt]);
  useEffect(() => () => { try { registerHoverSource(map, "query", [], () => null)(); onItem?.(null); for (const l of [...landmarkSymbolLayerIds("tk-qitems-lm"), "tk-q-hl", "tk-qitems", "tk-qarea-line", "tk-qarea-buffer", "tk-qarea-fill"]) if (map.getLayer(l)) map.removeLayer(l); for (const s of ["tk-qitems", "tk-q-hl", "tk-qarea"]) if (map.getSource(s)) map.removeSource(s); } catch { /* map gone */ } }, [map]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the host (vehicle ring) in sync with the selected result; clear it on Back or when the panel closes.
  useEffect(() => { onItem?.(sel ?? null); }, [sel]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = (it: AreaItem) => { push({ kind: "item", item: it }); setHoverIt(null); if (!onItem?.(it) && it.at) map.flyTo({ center: it.at, zoom: Math.max(map.getZoom(), 11), duration: 800 }); };
  const fitArea = () => {
    if (!norm) return;
    const [x0, y0, x1, y1] = norm.bbox;
    map.fitBounds([[x0, y0], [x1, y1]] as LngLatBoundsLike, { padding: 60, duration: 700, bearing: map.getBearing(), pitch: map.getPitch() });
  };
  // An overlay picked by click or from the list: show the whole shape once it has loaded.
  const fitted = useRef<string | null>(null);
  useEffect(() => { if (target?.overlay && norm && fitted.current !== key) { fitted.current = key; fitArea(); } }, [norm, key]); // eslint-disable-line react-hooks/exhaustive-deps


  const ask = async (text: string) => {
    const m = text.trim(); if (!m || asking || !target) return;
    setQ(""); setAsking(true); setChat((c) => [...c, { role: "user", text: m, at: new Date().toISOString() }]);
    const r = await fetch("/api/ai/copilot", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: sid, message: m, area: sid || !input ? undefined : { ...input, name: res?.area.label ?? target.label }, replay: replayContext() ?? undefined }) });
    const j = await r.json().catch(() => ({}));
    setAsking(false);
    if (!r.ok || !j.ok) { setChat((c) => [...c, { role: "assistant", text: j.error ?? "The assistant is not available right now.", at: new Date().toISOString(), refused: true }]); return; }
    setSid(j.session.id); setChat((c) => [...c.slice(0, -1), j.question, j.answer]);
  };
  const openChat = async () => {
    if (!target || !input) return;
    let id = sid;
    if (!id) {
      const r = await fetch("/api/ai/copilot/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ area: { ...input, name: res?.area.label ?? target.label }, replay: replayContext() ?? undefined }) });
      const j = await r.json().catch(() => ({})); if (!r.ok || !j.ok) { setErr(j.error ?? "Could not open the assistant."); return; }
      id = j.session.id as string; setSid(id);
    }
    setCopilot({ open: true, sessionId: id });
  };

  if (!target) return (
    <div className="mt-2" data-testid="area-query-empty">
      <p className="text-[12px] text-snow/60">Click a shape, a map zone or a park, or draw one:</p>
      <div className="mt-2 grid grid-cols-2 gap-1.5">
        {([["circle", "Circle"], ["polygon", "Polygon"], ["measure-area", "Measure area"], ["line", "Along a line"]] as const).map(([t, l]) => <button key={t} onClick={() => onDraw(t)} className="btn btn-sm btn-ghost">{l}</button>)}
      </div>
      {candidates.length > 0 && <ul className="mt-3 space-y-0.5">{candidates.map((c) => <li key={c.id}><button onClick={() => onPick(c)} className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left text-[12.5px] hover:bg-fg/5"><Crosshair className="h-3.5 w-3.5 text-snow/50" /><span className="truncate">{c.label}</span></button></li>)}</ul>}
      <OverlayPicker onPick={(h) => onPick(overlayCandidate(h))} />
    </div>
  );

  const sec = (id: string) => res?.sections.find((s) => s.id === id);
  const related = sel?.tripId ? all.filter((x) => x.tripId === sel.tripId && x.id !== sel.id && x.type !== "departure") : [];
  return (
    <div className="mt-2" data-testid="area-query">
      <div className="flex items-center gap-2 rounded-lg bg-mint/10 px-2.5 py-2 ring-1 ring-mint/25">
        <Crosshair className="h-4 w-4 shrink-0 text-mint" />
        <span className="min-w-0 flex-1"><span className="block truncate text-[12.5px] font-semibold">{res?.area.label ?? target.label}</span><span className="flex items-center gap-1 text-[11px] text-snow/55">{res?.area.size ?? "…"}<InfoTip text="Only what your role and organisation may see. Phone and NIN are masked; opening passengers is audited." doc="live-map#query-area" /></span></span>
        <button onClick={fitArea} className="rounded-md p-1 text-snow/60 hover:bg-fg/10 hover:text-snow" aria-label="Zoom to area" title="Zoom to area"><LocateFixed className="h-3.5 w-3.5" /></button>
        <button onClick={() => setTick((t) => t + 1)} className="rounded-md p-1 text-snow/60 hover:bg-fg/10 hover:text-snow" aria-label="Refresh" title="Refresh"><RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} /></button>
      </div>
      {res?.asOf && (
        <p className="mt-1.5 flex items-center gap-1.5 rounded-md bg-amber/10 px-2 py-1 text-[11px] font-medium text-amber ring-1 ring-amber/25" data-testid="area-asof">
          <span className="h-1.5 w-1.5 rounded-full bg-amber" />As at {fmtClock(Date.parse(res.asOf), false)} WAT · {fmtDay(Date.parse(res.asOf))} (replay)
        </p>
      )}
      {!target.overlay && target.input?.kind === "line" && (
        <label className="mt-1.5 flex items-center gap-2 text-[11px] text-snow/55">Either side<input type="range" min={250} max={10000} step={250} value={bufferM} onChange={(e) => setBufferM(Number(e.target.value))} className="flex-1 accent-mint" aria-label="Distance either side of the line" /><span className="w-12 text-right tabular">{fmtDist(bufferM)}</span></label>
      )}
      {err && <p className="mt-2 text-[12px] text-alert">{err}</p>}
      {res && (all.some((x) => needsQueryMarker(x.type)) || res.help.some((x) => needsQueryMarker(x.type))) && (
        <button type="button" onClick={() => setShowAll((v) => !v)} aria-pressed={showAll} data-testid="area-show-all"
          className={`mt-1.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium ${showAll ? "bg-mint/15 text-mint ring-1 ring-mint/30" : "text-snow/55 hover:bg-fg/10 hover:text-snow"}`}>
          {showAll ? "Showing all on the map" : "Show all on map"}
        </button>
      )}
      {busy && !res && <div className="mt-3 space-y-0.5">{[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-10 animate-pulse rounded-lg bg-fg/5" />)}</div>}

      {res && view.kind !== "overview" && (
        <button onClick={back} className="mt-2.5 flex items-center gap-1 text-[12px] font-medium text-snow/70 hover:text-snow" data-testid="area-back"><ChevronLeft className="h-4 w-4" />{stack.length > 2 ? "Back" : "All results"}</button>
      )}

      {res && view.kind === "overview" && (
        <>
          {layout === "cards" ? (
            <div className="mt-2.5 grid grid-cols-2 gap-1.5" data-testid="area-stats" data-layout="cards">
              {res.stats.map((s) => {
                const S = ICON[sec(s.section)?.icon ?? "pin"] ?? Landmark;
                return (
                  <button key={s.key} onClick={() => push({ kind: "section", id: s.section })} disabled={!sec(s.section)?.items.length} className="group rounded-xl bg-fg/[.04] px-2.5 py-2 text-left ring-1 ring-transparent transition hover:bg-fg/[.07] hover:ring-mint/30 disabled:cursor-default disabled:hover:bg-fg/[.04] disabled:hover:ring-transparent" data-testid="area-stat">
                    <div className="flex items-center gap-1.5"><span className="sc-ico sc-ico-sm" data-on={s.value > 0 ? "true" : undefined}><S /></span><span className={`tabular text-lg font-semibold ${countTone(s.tone)}`} title={s.value.toLocaleString("en-NG")}>{formatCompact(s.value)}</span></div>
                    <div className="mt-0.5 truncate text-[11px] font-medium text-snow/70">{s.label}</div>
                    {s.sub && <div className="truncate text-[10.5px] text-snow/45">{s.sub}</div>}
                  </button>
                );
              })}
            </div>
          ) : (
            <ul className="mt-2.5 space-y-0.5" data-testid="area-stats" data-layout="list">
              {res.stats.map((s) => {
                const S = ICON[sec(s.section)?.icon ?? "pin"] ?? Landmark;
                return <StatRow key={s.key} s={s} icon={S} disabled={!sec(s.section)?.items.length} onOpen={() => push({ kind: "section", id: s.section })} />;
              })}
            </ul>
          )}
          {res.help.length > 0 && (
            <div className="mt-2.5">
              <div className="text-[11px] uppercase tracking-wide text-snow/45">Nearest help</div>
              <ul className="mt-1 space-y-0.5">{res.help.map((h) => <Row key={h.id} it={h} onOpen={open} onHover={setHoverIt} />)}</ul>
            </div>
          )}
          {(sec("vehicles")?.by?.length ?? 0) > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-1">{sec("vehicles")!.by!.slice(0, 8).map((b) => <span key={b.label} className="rounded-full bg-fg/5 px-2 py-0.5 text-[11px] text-snow/70">{b.label} <b className="tabular">{b.n}</b></span>)}</div>
          )}
        </>
      )}

      {res && view.kind === "section" && (() => {
        const s = sec(view.id) as AreaSection;
        const S = ICON[s.icon] ?? Landmark;
        return (
          <div className="mt-1.5" data-testid="area-section">
            <div className="flex items-center gap-2"><span className="sc-ico sc-ico-sm" data-on="true"><S /></span><b className="text-[13px]">{s.title}</b><span className="ml-auto rounded-full bg-mint/15 px-2 py-0.5 text-[11px] font-semibold text-mint tabular">{s.total}</span></div>
            {s.by && s.by.length > 0 && <div className="mt-1.5 flex flex-wrap gap-1">{s.by.slice(0, 8).map((b) => <span key={b.label} className="rounded-full bg-fg/5 px-2 py-0.5 text-[11px] capitalize text-snow/70">{b.label} <b className="tabular">{b.n}</b></span>)}</div>}
            {s.note && <p className="mt-1.5 text-[11px] text-snow/50">{s.note}</p>}
            <ul className="mt-1.5 max-h-[38vh] space-y-0.5 overflow-y-auto">{s.items.map((it) => <Row key={it.id} it={it} onOpen={open} onHover={setHoverIt} />)}</ul>
            {s.items.length < s.total && <p className="mt-1 text-[11px] text-snow/45">Showing {s.items.length} of {s.total}.</p>}
          </div>
        );
      })()}

      {res && sel && (
        <div className="mt-1.5" data-testid="area-detail">
          <div className="rounded-xl bg-fg/[.04] p-2.5 ring-1 ring-fg/10">
            <div className="flex items-start gap-2"><span className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: TYPE_COLOR[sel.type] }} /><b className="min-w-0 flex-1 text-[13.5px] leading-snug">{sel.title}</b><Badge b={sel.badge} /></div>
            {sel.sub && <p className="mt-1 text-[12px] leading-snug text-snow/65">{sel.sub}</p>}
            <div className="mt-2 flex flex-wrap gap-1.5">
              {sel.at && <button onClick={() => { if (!onItem?.(sel)) map.flyTo({ center: sel.at!, zoom: 13, duration: 800 }); }} className="btn btn-sm btn-ghost"><LocateFixed className="h-3.5 w-3.5" />Show on map</button>}
              {sel.href && <a href={sel.href} className="btn btn-sm btn-mint" data-testid="area-open">Open<ArrowUpRight className="h-3.5 w-3.5" /></a>}
            </div>
          </div>
          {related.length > 0 && (
            <div className="mt-2.5">
              <div className="text-[11px] uppercase tracking-wide text-snow/45">On this trip</div>
              <ul className="mt-1 max-h-[30vh] space-y-0.5 overflow-y-auto">{related.map((it) => <Row key={it.id} it={it} onOpen={open} onHover={setHoverIt} />)}</ul>
            </div>
          )}
        </div>
      )}

      {res && (
        <div className="mt-3 border-t border-line pt-2.5" data-testid="area-ask">
          <div className="flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-snow/45"><Sparkles className="h-3.5 w-3.5 text-violet" />Ask AI about this area</div>
          {chat.length > 0 && (
            <div className="mt-1.5 max-h-56 space-y-2 overflow-y-auto">
              {chat.filter((m) => !m.area).map((m, i) => m.role === "user"
                ? <p key={i} className="ml-6 rounded-xl rounded-br-sm bg-violet/15 px-2.5 py-1.5 text-[12.5px] ring-1 ring-violet/25">{m.text}</p>
                : <div key={i} className="text-[12.5px] leading-relaxed" data-testid="area-answer"><p className={m.refused ? "text-amber" : ""}>{m.text.replace(/\*\*/g, "")}</p>
                  {m.result && m.result.rows.length > 1 && <table className="mt-1 w-full text-[11px]"><tbody>{m.result.rows.slice(0, 6).map((r, k) => <tr key={k} className="border-t border-line/60"><td className="py-0.5 pr-2">{r[0]}</td><td className="py-0.5 text-right tabular text-snow/75">{r[1]}</td></tr>)}</tbody></table>}
                </div>)}
              {asking && <p className="text-[12px] text-snow/50">Thinking…</p>}
            </div>
          )}
          <form onSubmit={(e) => { e.preventDefault(); ask(q); }} className="mt-1.5 flex items-center gap-1 rounded-xl bg-fg/5 p-1 ring-1 ring-fg/10 focus-within:ring-violet/50">
            <input value={q} onChange={(e) => setQ(e.target.value.slice(0, 600))} placeholder="e.g. Which operator has most vehicles here?" aria-label="Ask about this area" className="min-w-0 flex-1 bg-transparent px-2 py-1 text-[12.5px] outline-none placeholder:text-snow/40" data-testid="area-ask-input" />
            <button type="submit" disabled={asking || !q.trim()} className="grid h-7 w-7 place-items-center rounded-lg bg-violet text-white disabled:opacity-40" aria-label="Ask"><Send className="h-3.5 w-3.5" /></button>
          </form>
          <button onClick={openChat} className="mt-1.5 flex items-center gap-1.5 text-[12px] font-medium text-violet hover:underline" data-testid="area-open-chat"><MessageSquareText className="h-3.5 w-3.5" />Open in AI chat</button>
        </div>
      )}
    </div>
  );
}
