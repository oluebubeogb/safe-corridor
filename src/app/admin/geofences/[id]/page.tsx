import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { requireViewer } from "@/lib/guard";
import { pagingFor } from "@/lib/paging.server";
import { mapClientConfig } from "@/lib/map/config";
import { AdminPage, Panel, Badge, Empty } from "@/components/admin/ui";
import { StackedBars, CHART_COLORS, shortDay } from "@/components/charts/Charts";
import MapView from "@/components/MapView";
import { ZoneHistory } from "@/components/geofence/ZoneHistory";
import { canEditZone, canSeeZone, zoneEventWhere } from "@/lib/geofence/access";
import { windowLabel, ZONE_KIND_COLOR, ZONE_KIND_LABEL, isZoneKind } from "@/lib/geofence/core";
import { drillHref } from "@/lib/drill";
import { fmtArea } from "@/lib/mapTools";
import { formatCompact } from "@/lib/money";
import { addDays, lagosDate } from "@/lib/schedules";
import { polygonAreaM2, type LngLat } from "@/lib/geo";
import { getArea } from "@/lib/areas";
import { canUseControlRoom } from "@/lib/nav";
import { History } from "lucide-react";

export const dynamic = "force-dynamic";
export const metadata = { title: "Geofence" };

export default async function GeofencePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const v = await requireViewer(undefined, `/admin/geofences/${id}`);
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const [row] = await db.select({ g: schema.geofences, owner: schema.tenants.name }).from(schema.geofences).leftJoin(schema.tenants, eq(schema.tenants.id, schema.geofences.tenantId)).where(eq(schema.geofences.id, id));
  if (!row) notFound();
  const g = row.g;
  if (!canSeeZone(v, g)) redirect("/forbidden");
  const paging = await pagingFor(v, await searchParams);
  const [stats] = await db.execute<{ d7: number; enters: number; alarms: number; inside: number }>(sql`
    select
      (select count(*)::int from zone_events e where e.geofence_id = ${id}::uuid and e.at > now() - interval '7 days' and ${zoneEventWhere(v, "e")}) as d7,
      (select count(*)::int from zone_events e where e.geofence_id = ${id}::uuid and e.event = 'enter' and e.at > now() - interval '30 days' and ${zoneEventWhere(v, "e")}) as enters,
      (select count(*)::int from zone_events e where e.geofence_id = ${id}::uuid and e.outcome = 'alarm' and e.at > now() - interval '30 days' and ${zoneEventWhere(v, "e")}) as alarms,
      (select count(*)::int from zone_state s join vehicles vh on vh.id = s.vehicle_id where s.zone_key = ${`g:${id}`} and s.inside) as inside`);
  const eventDays = await db.execute<{ day: string; event: string; n: number }>(sql`
    select to_char(e.at at time zone 'Africa/Lagos', 'YYYY-MM-DD') as day, e.event, count(*)::int as n
    from zone_events e where e.geofence_id = ${id}::uuid and e.at >= now() - interval '30 days' and ${zoneEventWhere(v, "e")}
    group by 1, 2 order by 1`);
  const today = lagosDate(new Date()), from30 = addDays(today, -29);
  const eventMap = new Map<string, Record<string, number>>();
  for (const r of eventDays) { const m = eventMap.get(r.day) ?? {}; m[r.event] = Number(r.n); eventMap.set(r.day, m); }
  const eventRows = [];
  for (let d = from30; d <= today; d = addDays(d, 1)) {
    const m = eventMap.get(d) ?? {};
    eventRows.push({
      key: d, label: shortDay(d), values: { enter: m.enter ?? 0, exit: m.exit ?? 0, dwell: m.dwell ?? 0, depart: m.depart ?? 0 },
      links: { enter: drillHref("zone_events", { geofence: id, from: d, to: d, event: "enter" }), exit: drillHref("zone_events", { geofence: id, from: d, to: d, event: "exit" }), dwell: drillHref("zone_events", { geofence: id, from: d, to: d, event: "dwell" }), depart: drillHref("zone_events", { geofence: id, from: d, to: d, event: "depart" }) },
      tip: `${d}: ${(m.enter ?? 0)} entered · ${(m.exit ?? 0)} left · ${(m.dwell ?? 0)} stayed · ${(m.depart ?? 0)} departed`,
    });
  }
  const hasEvents = eventRows.some((r) => Object.values(r.values).some((x) => x > 0));
  const [route] = g.appliesRouteId ? await db.select({ name: schema.routes.name }).from(schema.routes).where(eq(schema.routes.id, g.appliesRouteId)) : [];
  const [op] = g.appliesTenantId ? await db.select({ name: schema.tenants.name }).from(schema.tenants).where(eq(schema.tenants.id, g.appliesTenantId)) : [];
  const kind = isZoneKind(g.kind) ? g.kind : "custom";
  const color = ZONE_KIND_COLOR[kind];
  const ring = g.ring as LngLat[];
  const size = g.radiusM ? `${fmtArea(Math.PI * g.radiusM * g.radiusM)} · ${g.radiusM >= 1000 ? `${(g.radiusM / 1000).toFixed(1)} km` : `${g.radiusM} m`} radius` : fmtArea(polygonAreaM2(ring));
  const area = g.areaRef ? getArea(g.areaRef) : null;
  const shapeLabel = g.shape === "circle" ? "Circle" : g.shape === "area" ? `${area?.name ?? "Boundary"} (${area?.level === "senatorial" ? "senatorial district" : area?.level ?? "boundary"})` : `Drawn area, ${ring.length} corners`;
  const alerts = [g.alertEnter && "on enter", g.alertExit && "on exit", g.dwellMin && `after ${g.dwellMin} min inside`].filter(Boolean).join(", ") || "none (log only)";
  // Replay: the control room for accounts that open it, otherwise the staff live map; scoped to this zone and its surroundings.
  const replayBase = canUseControlRoom(v) ? "/control" : "/";
  const replayHref = (at?: Date) => `${replayBase}?replay=${at ? encodeURIComponent(at.toISOString()) : "1"}&zone=${g.id}`;
  const revisions = await db.execute<{ rev: number; valid_from: Date; valid_to: Date | null; name: string; kind: string; active: boolean | null; radius_m: number | null; shape: string }>(sql`
    select r.rev, r.valid_from, r.valid_to, r.snapshot->>'name' as name, r.snapshot->>'kind' as kind, (r.snapshot->>'active')::boolean as active, (r.snapshot->>'radius_m')::int as radius_m, r.snapshot->>'shape' as shape
    from geofence_revisions r where r.geofence_id = ${id}::uuid order by r.rev desc limit 20`).catch(() => []);
  const wat = (d: Date | string) => new Intl.DateTimeFormat("en-NG", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Lagos" }).format(new Date(d));
  const stat = (label: string, n: number, href?: string) => (
    <div className="card p-4 text-center"><div className="text-2xl font-semibold tabular" title={n.toLocaleString("en-NG")}>{href ? <Link href={href} data-drill="" className="hover:text-mint hover:underline">{formatCompact(n)}</Link> : formatCompact(n)}</div><div className="text-xs text-snow/50">{label}</div></div>
  );
  return (
    <AdminPage v={v} active="/admin/geofences" title={g.name} icon="Hexagon" wide back={{ fallback: "/admin/geofences", label: "Geofences" }}
      actions={<div className="flex items-center gap-2">
        <Link href={replayHref()} className="btn btn-ghost !py-1.5 text-sm" data-testid="zone-replay" title="Replay what happened in and around this zone"><History className="mr-1.5 inline h-4 w-4 text-amber" aria-hidden />Replay</Link>
        {canEditZone(v, g) && <Link href={`/admin/geofences?edit=${g.id}`} className="btn btn-ghost !py-1.5 text-sm">Edit zone</Link>}
      </div>}>
      <div className="-mt-2 flex flex-wrap items-center gap-2">
        <span className="pill" style={{ background: `${color}22`, color }}>{ZONE_KIND_LABEL[kind]}</span>
        <Badge tone={g.active ? "ok" : "mute"}>{g.active ? "Active" : "Disabled"}</Badge>
        <Badge tone={g.severity === "high" ? "bad" : g.severity === "medium" ? "warn" : "mute"}>{g.severity} severity</Badge>
        <span className="text-xs text-snow/50">{row.owner ?? "Platform zone"}</span>
      </div>
      <section className="grid gap-3 sm:grid-cols-4" data-testid="zone-stats">
        {stat("Events, last 7 days", Number(stats?.d7 ?? 0), drillHref("zone_events", { geofence: id }))}
        {stat("Entries, last 30 days", Number(stats?.enters ?? 0), drillHref("zone_events", { geofence: id, event: "enter" }))}
        {stat("Alarms, last 30 days", Number(stats?.alarms ?? 0), drillHref("zone_events", { geofence: id }))}
        {stat("Vehicles inside now", Number(stats?.inside ?? 0))}
      </section>
      <Panel title="Events, last 30 days" info={{ text: "Entries, exits, stays and departures logged per day. Click a part of a bar to open those events.", doc: "geofences#history" }}>
        {hasEvents ? (
          <StackedBars ariaLabel="Zone events, last 30 days"
            series={[{ key: "enter", label: "Enters", color: CHART_COLORS.mint }, { key: "exit", label: "Exits", color: CHART_COLORS.sky }, { key: "dwell", label: "Stayed", color: CHART_COLORS.violet }, { key: "depart", label: "Departed", color: CHART_COLORS.orange }]}
            rows={eventRows} />
        ) : <Empty>No events in the last 30 days.</Empty>}
      </Panel>
      <div className="grid gap-5 lg:grid-cols-[1fr_1.2fr]">
        <Panel title="Zone">
          <dl className="grid grid-cols-[130px_1fr] gap-x-3 gap-y-2 text-sm">
            <dt className="text-snow/50">Shape</dt><dd>{shapeLabel} · {size}</dd>
            <dt className="text-snow/50">Alerts</dt><dd>{alerts}</dd>
            <dt className="text-snow/50">When it fires</dt><dd>{g.action === "alarm" ? "Raises a geofence alarm in the control room" : "Notifies the control room (no alarm)"}{(kind === "no_go" || kind === "restricted") ? "; the driver is warned on entry" : ""}</dd>
            <dt className="text-snow/50">Active hours</dt><dd>{windowLabel(g)}</dd>
            <dt className="text-snow/50">Applies to</dt><dd>{g.appliesTo === "route" ? `Route: ${route?.name ?? "—"}` : g.appliesTo === "operator" ? `Operator: ${op?.name ?? "—"}` : row.owner ? `All ${row.owner} vehicles` : "All vehicles"}</dd>
            {g.notes && <><dt className="text-snow/50">Notes</dt><dd className="whitespace-pre-wrap">{g.notes}</dd></>}
            <dt className="text-snow/50">Updated</dt><dd>{new Intl.DateTimeFormat("en-NG", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Lagos" }).format(g.updatedAt)} WAT</dd>
          </dl>
        </Panel>
        <div className="relative h-[320px] overflow-hidden rounded-2xl ring-1 ring-line" data-testid="zone-map">
          <MapView config={mapClientConfig({ staff: true })} fitTo={ring} showToggle={false}
            data={{ shapes: { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "Polygon", coordinates: [[...ring, ring[0]]] }, properties: { id: g.id, zone: 1, title: g.name, kind: ZONE_KIND_LABEL[kind], severity: g.severity, area: windowLabel(g), color } }] } }} />
        </div>
      </div>
      {revisions.length > 0 && (
        <Panel title="Revision history" info={{ text: "Every saved change to this zone's shape or settings. Replay draws the zone as it was at the time. Times are WAT.", doc: "geofences#replay" }}>
          <ul className="divide-y divide-line text-sm" data-testid="zone-revisions">
            {[...revisions].map((r) => (
              <li key={r.rev} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                <span className="w-12 font-semibold tabular">Rev {r.rev}</span>
                <span className="text-snow/70">{wat(r.valid_from)} → {r.valid_to ? wat(r.valid_to) : "now"}</span>
                <span className="text-xs text-snow/50">{r.name} · {(r.kind ?? "").replace(/_/g, "-")} · {r.shape === "circle" && r.radius_m ? `${r.radius_m} m circle` : r.shape}{r.active === false ? " · disabled" : ""}</span>
                <Link href={replayHref(new Date(r.valid_to ? Math.min(new Date(r.valid_to).getTime() - 60_000, Date.now() - 60_000) : Date.now() - 3_600_000))} className="ml-auto text-xs font-semibold text-mint hover:underline">Replay</Link>
              </li>
            ))}
          </ul>
        </Panel>
      )}
      <Panel title="Entry and exit history" info={{ text: "Every time a vehicle on a live trip entered, left or stayed in this zone. Times are WAT.", doc: "geofences#history" }}>
        <ZoneHistory v={v} filter={{ geofence: id }} paging={paging} hide={["zone"]} empty="No vehicle has entered this zone yet." />
      </Panel>
    </AdminPage>
  );
}
