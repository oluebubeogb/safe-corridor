import Link from "next/link";
import { sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { requireViewer } from "@/lib/guard";
import { canSeeDashboard } from "@/lib/permissions";
import { AdminPage, Panel, Badge } from "@/components/admin/ui";
import { DrillCard, DrillNumber } from "@/components/ui/Drill";
import { StackedBars, AreaTrend, BarList, CHART_COLORS, shortDay } from "@/components/charts/Charts";
import { drillHref } from "@/lib/drill";
import { periodOf, tripReport, alarmReport, fillDays, fillAlarmDays, reportScope as scopeOf } from "@/lib/reports";
import { complianceReport } from "@/lib/compliance";
import { ZONE_LABEL, ZONES } from "@/lib/zones";
import { formatNaira, formatNairaCompact, formatCompact } from "@/lib/money";
import { addDays, lagosDate } from "@/lib/schedules";

export const dynamic = "force-dynamic";
export const metadata = { title: "Operations dashboard" };

export default async function DashboardPage() {
  const v = await requireViewer((x) => canSeeDashboard(x), "/dashboard");
  const scope = scopeOf(v);
  const today = lagosDate(new Date());
  const p = periodOf(today, today);
  const p14 = periodOf(addDays(today, -13), today);
  const month = periodOf(today.slice(0, 8) + "01", today);
  const [trips, alarms, comp, parkZones, activeTrips, openInc, trips14, alarms14] = await Promise.all([
    tripReport(scope, p),
    alarmReport(scope, p),
    complianceReport(scope),
    db.execute<{ zone: string | null; n: number }>(sql`select coalesce(zone, '—') as zone, count(*)::int as n from parks where active = true group by 1 order by 1`),
    db.select({ n: sql<number>`count(*)::int` }).from(schema.trips).then(() => db.execute<{ n: number }>(sql`select count(*)::int as n from trips where status in ('boarding','departed') ${scope === null ? sql`` : scope.length ? sql`and tenant_id in (${sql.join(scope.map((s) => sql`${s}::uuid`), sql`, `)})` : sql`and false`}`)),
    db.execute<{ n: number }>(sql`select count(*)::int as n from incidents where status in ('open','acknowledged','confirmed') ${scope === null ? sql`` : scope.length ? sql`and tenant_id in (${sql.join(scope.map((s) => sql`${s}::uuid`), sql`, `)})` : sql`and false`}`),
    tripReport(scope, p14),
    alarmReport(scope, p14),
  ]);
  const days14 = fillDays(trips14.perDay, p14.from, p14.to);
  const alarmDays14 = fillAlarmDays(alarms14.perDay, p14.from, p14.to);
  const ZONE_COLORS = [CHART_COLORS.mint, CHART_COLORS.sky, CHART_COLORS.violet, CHART_COLORS.amber, CHART_COLORS.cyan, CHART_COLORS.pink];
  const monthTrips = await tripReport(scope, month);
  const active = Number(activeTrips[0]?.n ?? 0);
  const open = Number(openInc[0]?.n ?? 0);
  const zoneMap = new Map(parkZones.map((z) => [z.zone, z.n]));
  return (
    <AdminPage v={v} active="/dashboard" title="Operations dashboard" wide
      actions={<div className="flex gap-2"><Link href="/control" className="btn btn-ghost btn-sm">Control room</Link><Link href="/reports" className="btn btn-ghost btn-sm">Reports</Link></div>}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <DrillCard icon="Activity" label="Active trips" value={formatCompact(active)} title={active.toLocaleString("en-NG")} href={drillHref("trips", { status: "boarding,departed" })} />
        <DrillCard icon="Siren" label="Open alerts" value={formatCompact(open)} title={open.toLocaleString("en-NG")} href={drillHref("incidents", { status: "open,acknowledged,confirmed" })} tone={open ? "text-amber" : ""} />
        <DrillCard icon="CalendarClock" label="Departures today" value={formatCompact(trips.trips)} title={trips.trips.toLocaleString("en-NG")} href={drillHref("trips", { from: today, to: today })}
          hint={<span><DrillNumber value={trips.departed} href={drillHref("trips", { from: today, to: today, departed: 1 })}>{formatCompact(trips.departed)}</DrillNumber> left · <DrillNumber value={trips.onTime} href={drillHref("trips", { from: today, to: today, onTime: 1 })}>{formatCompact(trips.onTime)}</DrillNumber> on time</span>} />
        <DrillCard icon="Timer" label="On-time today" value={trips.departed ? `${Math.round((trips.onTime / trips.departed) * 100)}%` : "—"} href={drillHref("trips", { from: today, to: today, onTime: 1 })} hint={trips.departed ? `${formatCompact(trips.onTime)} of ${formatCompact(trips.departed)} departures` : undefined} />
        <DrillCard icon="ShieldCheck" label="Compliance" value={`${comp.score}%`} href={drillHref("compliance")} hint={comp.flags.length ? `${comp.flags.length} flag(s)` : "All clear"} tone={comp.score < 80 ? "text-amber" : "text-mint"} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel icon="Activity" title="Trips, last 14 days" info={{ text: "Trips per day, split into normal trips and cancelled trips. Click a bar to open the trips behind it.", doc: "reports" }}>
          <StackedBars ariaLabel="Trips, last 14 days"
            series={[{ key: "completed", label: "Trips", color: CHART_COLORS.mint }, { key: "cancelled", label: "Cancelled", color: CHART_COLORS.orange }]}
            rows={days14.map((d) => ({
              key: d.day, label: shortDay(d.day), values: { completed: Math.max(0, d.trips - d.cancelled), cancelled: d.cancelled },
              links: { completed: drillHref("trips", { from: d.day, to: d.day, status: "scheduled,boarding,departed,arrived" }), cancelled: drillHref("trips", { from: d.day, to: d.day, status: "cancelled" }) },
              tip: `${d.day}: ${d.trips} trip${d.trips === 1 ? "" : "s"} · ${d.cancelled} cancelled · ${formatNaira(d.revenueKobo)}`,
            }))} />
          <p className="mt-2 text-[11px] text-snow/40 tabular">{trips14.trips} trip{trips14.trips === 1 ? "" : "s"} · {trips14.passengers} passenger{trips14.passengers === 1 ? "" : "s"} boarded · {formatNaira(trips14.revenueKobo)}</p>
        </Panel>
        <Panel icon="Siren" title="Alerts, last 14 days" info={{ text: "Alarms raised per day. Click a point to open the alerts behind it.", doc: "reports" }}>
          <AreaTrend id="dash-alerts" color={CHART_COLORS.orange} ariaLabel="Alerts, last 14 days"
            points={alarmDays14.map((d) => ({
              key: d.day, label: shortDay(d.day), value: d.alarms, href: drillHref("incidents", { from: d.day, to: d.day }),
              tip: `${d.day}: ${d.alarms} alert${d.alarms === 1 ? "" : "s"} · ${d.falseAlarms} false`,
            }))} />
          <p className="mt-2 text-[11px] text-snow/40 tabular">{alarms14.alarms} alert{alarms14.alarms === 1 ? "" : "s"} · {alarms14.falseAlarms} false · {alarms14.ackMissed} missed ack deadline</p>
        </Panel>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel icon="Clock" title="Today" hint="This Lagos day">
          <ul className="space-y-1 text-sm">
            <li className="flex justify-between"><span>Passengers boarded</span><DrillNumber value={trips.passengers} href={`/passengers?from=${today}&to=${today}&status=boarded`}>{formatCompact(trips.passengers)}</DrillNumber></li>
            <li className="flex justify-between" title={formatNaira(trips.revenueKobo)}><span>Revenue recorded</span><DrillNumber value={trips.revenueKobo} href={drillHref("trips", { from: today, to: today, revenue: 1 })}>{formatNairaCompact(trips.revenueKobo)}</DrillNumber></li>
            <li className="flex justify-between"><span>Alarms</span><span className="tabular"><DrillNumber value={alarms.alarms} href={drillHref("incidents", { from: today, to: today })}>{formatCompact(alarms.alarms)}</DrillNumber> · <DrillNumber value={alarms.falseAlarms} href={drillHref("incidents", { from: today, to: today, status: "false_alarm" })}>{formatCompact(alarms.falseAlarms)}</DrillNumber> false</span></li>
            <li className="flex justify-between"><span>This month's trips</span><DrillNumber value={monthTrips.trips} href={drillHref("trips", { from: month.from, to: month.to })}>{formatCompact(monthTrips.trips)}</DrillNumber></li>
          </ul>
        </Panel>
        <Panel icon="MapPinned" title="Parks by zone">
          <BarList ariaLabel="Parks by zone" items={ZONES.map((z, i) => ({ key: z, label: ZONE_LABEL[z], value: zoneMap.get(z) ?? 0, color: ZONE_COLORS[i % ZONE_COLORS.length]!, href: drillHref("parks", { zone: z }) }))} />
        </Panel>
      </div>
      <Panel icon="ShieldCheck" title="Compliance flags" hint="Documents and NIN" right={<span className="flex gap-3 text-xs"><Link href={drillHref("compliance")} className="text-mint">All flags</Link><Link href="/reports" className="text-mint">Full report</Link></span>}>
        {comp.flags.length === 0 ? <p className="text-sm text-snow/50">Nothing flagged.</p> : (
          <ul className="space-y-1 text-sm">{comp.flags.slice(0, 12).map((f, i) => (
            <li key={i} className="flex flex-wrap gap-2"><Link href={drillHref("compliance", { kind: f.kind === "driver_nin" ? "nin" : f.kind })} data-drill=""><Badge tone="warn">{f.kind}</Badge></Link><span>{f.subject}</span><span className="text-snow/50">{f.operator} · {f.detail}</span></li>
          ))}</ul>
        )}
      </Panel>
    </AdminPage>
  );
}
