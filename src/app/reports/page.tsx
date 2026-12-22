import { and, asc, inArray } from "drizzle-orm";
import { db, schema } from "@/db";
import { requireViewer } from "@/lib/guard";
import { canSeeReports } from "@/lib/permissions";
import Link from "next/link";
import type { ReactNode } from "react";
import { AdminPage, Panel, Empty, Badge, StatCard, CardHeader } from "@/components/admin/ui";
import { TRIGGER_LABEL } from "@/lib/incidents";
import type { Trigger } from "@/lib/rules";
import { addDays, lagosDate } from "@/lib/schedules";
import { alarmReport, fillDays, periodOf, reportScope, tripReport, paymentBreakdown } from "@/lib/reports";
import { complianceReport } from "@/lib/compliance";
import { formatNaira, formatNairaCompact, formatCompact } from "@/lib/money";
import { drillHref, type DrillKind } from "@/lib/drill";
import { DrillCard, DrillNumber } from "@/components/ui/Drill";
import { StackedBars, AreaTrend, BarList, Donut, CHART_COLORS, shortDay } from "@/components/charts/Charts";
import { Pagination } from "@/components/ui/Pagination";
import { pagingFor } from "@/lib/paging.server";
import { pageSlice } from "@/lib/paging";

export const dynamic = "force-dynamic";
export const metadata = { title: "Reports" };
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");
const secs = (s: number | null) => (s == null ? "—" : s < 90 ? `${Math.round(s)} s` : `${(s / 60).toFixed(1)} min`);
const mins = (m: number | null) => (m == null ? "—" : `${Math.round(m)} min`);

const KPI_ICONS: [RegExp, string][] = [[/revenue/i, "Banknote"], [/passengers boarded/i, "Users"], [/scheduled/i, "CalendarRange"], [/departed/i, "Bus"], [/on-time/i, "Timer"], [/delay/i, "Hourglass"], [/cancel/i, "CircleCheck"],
  [/false-alarm/i, "Scale"], [/acknowledge|ack/i, "Clock"], [/escalat/i, "Siren"], [/alarm/i, "Siren"], [/score/i, "ShieldCheck"], [/insurance|roadworth|licence/i, "FileText"], [/nin/i, "Fingerprint"]];
function Kpi({ label, value, hint, tone = "", href, title }: { label: string; value: string | number; hint?: ReactNode; tone?: string; href?: string; title?: string }) {
  const icon = KPI_ICONS.find(([re]) => re.test(label))?.[1] ?? "Gauge";
  const shown = typeof value === "number" ? formatCompact(value) : value;
  const exact = title ?? (typeof value === "number" ? value.toLocaleString("en-NG") : undefined);
  return href ? <DrillCard icon={icon} label={label} value={shown} title={exact} hint={hint} tone={tone} href={href} /> : <StatCard icon={icon} label={label} value={shown} title={exact} hint={hint} tone={tone} />;
}

export default async function ReportsPage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string; operator?: string; range?: string; page?: string; size?: string; routes_page?: string; flags_page?: string }> }) {
  const v = await requireViewer(canSeeReports, "/reports");
  const sp = await searchParams;
  const routePaging = await pagingFor(v, sp, "routes"), flagPaging = await pagingFor(v, sp, "flags");
  const today = lagosDate(new Date());
  const range = Number(sp.range) || 0;
  const p = range ? periodOf(addDays(today, -(range - 1)), today) : periodOf(sp.from, sp.to);
  const scope = reportScope(v);
  const operators = await db.select({ id: schema.tenants.id, name: schema.tenants.name }).from(schema.tenants)
    .where(and(inArray(schema.tenants.type, ["company", "fleet"]), scope === null ? undefined : inArray(schema.tenants.id, scope.length ? scope : ["00000000-0000-0000-0000-000000000000"]))).orderBy(asc(schema.tenants.name));
  const operator = sp.operator && operators.some((o) => o.id === sp.operator) ? sp.operator : null;
  const [trips, alarms, pay, comp] = await Promise.all([tripReport(scope, p, operator), alarmReport(scope, p, operator), paymentBreakdown(scope, p, operator), complianceReport(scope)]);
  const qs = new URLSearchParams({ from: p.from, to: p.to, ...(operator ? { operator } : {}) }).toString();
  const base = { from: p.from, to: p.to, operator: operator ?? undefined };
  const D = (kind: DrillKind, extra: Record<string, string | number | boolean | undefined> = {}) => drillHref(kind, { ...base, ...extra });
  const days = fillDays(trips.perDay, p.from, p.to);
  const payTotal = pay.reduce((a, r) => a + r.revenueKobo, 0);
  const PAY_COLORS: Record<string, string> = { cash: CHART_COLORS.amber, transfer: CHART_COLORS.sky, card: CHART_COLORS.mint, unspecified: CHART_COLORS.violet };
  const TRIGGER_COLORS = [CHART_COLORS.violet, CHART_COLORS.pink, CHART_COLORS.sky, CHART_COLORS.orange, CHART_COLORS.cyan, CHART_COLORS.alert];
  const paxHref = (extra: Record<string, string> = {}) => `/passengers?${new URLSearchParams({ from: p.from, to: p.to, ...(operator ? { operator } : {}), ...extra }).toString()}`;
  const opName = operator ? operators.find((o) => o.id === operator)?.name : scope === null ? "All operators" : operators.map((o) => o.name).join(", ");
  return (
    <AdminPage v={v} active="/reports" title="Reports" wide
      actions={<div className="flex flex-wrap gap-2">
        <a className="btn btn-ghost btn-sm" href={`/api/reports/trips.csv?${qs}`}>Trips CSV</a>
        <a className="btn btn-ghost btn-sm" href={`/api/reports/alarms.csv?${qs}`}>Alarms CSV</a>
        <a className="btn btn-ghost btn-sm" href={`/api/reports/hotspots.csv?${qs}`}>Hotspots CSV</a>
        <a className="btn btn-ghost btn-sm" href={`/api/reports/revenue.csv?${qs}`}>Revenue CSV</a>
        {v.isSuperAdmin && <a className="btn btn-ghost btn-sm" href={`/api/reports/audit.csv?${qs}`}>Audit CSV</a>}
      </div>}>
      <form className="mb-4 flex flex-wrap items-end gap-2 text-sm">
        {[7, 30, 90].map((d) => <a key={d} href={`?range=${d}${operator ? `&operator=${operator}` : ""}`} className={`btn btn-sm ${range === d || (!range && !sp.from && d === 30) ? "btn-mint" : "btn-ghost"}`}>Last {d} days</a>)}
        <label className="ml-2 text-xs text-snow/55">From<input type="date" name="from" defaultValue={p.from} className="dark-field mt-1 !py-1" /></label>
        <label className="text-xs text-snow/55">To<input type="date" name="to" defaultValue={p.to} className="dark-field mt-1 !py-1" /></label>
        {operators.length > 1 && <label className="text-xs text-snow/55">Operator<select name="operator" defaultValue={operator ?? ""} className="dark-field mt-1 !py-1"><option value="">All</option>{operators.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>}
        <button className="btn btn-ghost btn-sm">Apply</button>
      </form>

      <div className=""><CardHeader icon="Activity" title="Trips" /></div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Trips scheduled" value={trips.trips} href={D("trips")} hint={<DrillHint href={D("trips", { scheduled: 1 })} n={trips.fromSchedules} text="from recurring schedules" />} />
        <Kpi label="Departed" value={trips.departed} href={D("trips", { departed: 1 })} hint={<DrillHint href={D("trips", { arrived: 1 })} n={trips.arrived} text="arrived" />} />
        <Kpi label="On-time departures" value={pct(trips.onTime, trips.departed)} href={D("trips", { onTime: 1 })} hint={`${formatCompact(trips.onTime)} of ${formatCompact(trips.departed)} · ≤15 min late`} tone="text-mint" />
        <Kpi label="Average departure delay" value={mins(trips.avgDelayMin)} href={D("trips", { late: 1 })} hint="Late departures" />
        <Kpi label="Cancelled" value={trips.cancelled} hint={pct(trips.cancelled, trips.trips) + " of trips"} tone={trips.cancelled ? "text-amber" : ""} href={D("trips", { status: "cancelled" })} />
        <Kpi label="Passengers boarded" value={trips.passengers} href={paxHref({ status: "boarded" })} />
        <Kpi label="Revenue recorded" value={formatNairaCompact(trips.revenueKobo)} title={formatNaira(trips.revenueKobo)} href={D("trips", { revenue: 1 })} hint={<DrillHint href={paxHref({ paid: "1" })} n={trips.payingPassengers} text="with a fare entered" />} />
      </div>
      <div className="mt-3 grid gap-4 lg:grid-cols-2">
        <Panel title="Trips per day">
          {trips.perDay.length === 0 ? <Empty>No trips in this period.</Empty> : (
            <StackedBars ariaLabel="Trips per day"
              series={[{ key: "completed", label: "Trips", color: CHART_COLORS.mint }, { key: "cancelled", label: "Cancelled", color: CHART_COLORS.orange }]}
              rows={days.map((d) => ({
                key: d.day, label: shortDay(d.day), values: { completed: Math.max(0, d.trips - d.cancelled), cancelled: d.cancelled },
                links: { completed: drillHref("trips", { from: d.day, to: d.day, operator, status: "scheduled,boarding,departed,arrived" }), cancelled: drillHref("trips", { from: d.day, to: d.day, operator, status: "cancelled" }) },
                tip: `${d.day}: ${d.trips} trip${d.trips === 1 ? "" : "s"} · ${d.cancelled} cancelled`,
              }))} />
          )}
          <p className="mt-2 text-[11px] text-snow/40 tabular">{trips.perDay.length} of {p.days} days with trips · click a bar to open the trips</p>
        </Panel>
        <Panel title="Revenue per day">
          {trips.perDay.length === 0 ? <Empty>No trips in this period.</Empty> : (
            <AreaTrend id="report-rev" color={CHART_COLORS.sky} format={formatNairaCompact} ariaLabel="Revenue per day"
              points={days.map((d) => ({
                key: d.day, label: shortDay(d.day), value: d.revenueKobo, href: drillHref("trips", { from: d.day, to: d.day, operator, revenue: 1 }),
                tip: `${d.day}: ${formatNaira(d.revenueKobo)} recorded`,
              }))} />
          )}
        </Panel>
      </div>

      <div className="mt-6"><CardHeader icon="Siren" title="Alarms" /></div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Alarms" value={alarms.alarms} href={D("incidents")} hint={<DrillHint href={D("incidents", { confirmed: 1 })} n={alarms.confirmed} text="confirmed emergencies" />} />
        <Kpi label="False-alarm rate" value={alarms.falseAlarmRate == null ? "—" : `${Math.round(alarms.falseAlarmRate * 100)}%`} hint={`${formatCompact(alarms.falseAlarms)} of ${formatCompact(alarms.decided)} decided`} href={D("incidents", { status: "false_alarm" })} />
        <Kpi label="Median time to acknowledge" value={secs(alarms.ackP50)} tone="text-mint" href={D("incidents")} />
        <Kpi label="90th percentile ack time" value={secs(alarms.ackP90)} href={D("incidents")} />
        <Kpi label="Missed ack deadline" value={alarms.ackMissed} tone={alarms.ackMissed ? "text-amber" : ""} href={D("incidents", { ackMissed: 1 })} />
        <Kpi label="Escalated" value={alarms.escalated} hint="Moved up the ladder" href={D("incidents", { escalated: 1 })} />
      </div>
      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <Panel title="By trigger">
          {alarms.byTrigger.length === 0 ? <Empty>No alarms in this period.</Empty> : (
            <BarList ariaLabel="Alarms by trigger" items={alarms.byTrigger.map((t, i) => {
              const label = TRIGGER_LABEL[t.trigger as Trigger] ?? t.trigger;
              return {
                key: t.trigger, label, value: t.n, color: TRIGGER_COLORS[i % TRIGGER_COLORS.length]!,
                sub: `${t.falseAlarms} false · ack ${secs(t.ackP50)}`, href: D("incidents", { trigger: t.trigger }),
                tip: `${label}: ${t.n} alarm${t.n === 1 ? "" : "s"} · ${t.falseAlarms} false alarm${t.falseAlarms === 1 ? "" : "s"} · median ack ${secs(t.ackP50)}`,
              };
            })} />
          )}
        </Panel>
        <Panel title="Hotspots" >
          {alarms.hotspots.length === 0 ? <Empty>No located alarms.</Empty> : (
            <table className="sc-table w-full text-sm"><thead><tr><th>Near</th><th>Alarms</th><th>High</th><th>Main trigger</th></tr></thead>
              <tbody>{alarms.hotspots.map((h) => { const top = Object.entries(h.triggers).sort((a, b) => b[1] - a[1])[0]; return (
                <tr key={h.town + h.state}><td>{h.town}<span className="text-snow/45">, {h.state}</span></td><td><DrillNumber href={D("incidents", { town: h.town, state: h.state })}>{h.n}</DrillNumber></td><td><DrillNumber value={h.high} href={D("incidents", { town: h.town, state: h.state, severity: "high" })}>{h.high}</DrillNumber></td><td>{top ? TRIGGER_LABEL[top[0] as Trigger] ?? top[0] : "—"}</td></tr>); })}</tbody></table>
          )}
        </Panel>
      </div>

      <Panel title="Routes" className="mt-3">
        {trips.byRoute.length === 0 ? <Empty>No trips in this period.</Empty> : (
          <div className="overflow-x-auto"><table className="sc-table w-full text-sm"><thead><tr><th>Route</th>{scope === null && !operator && <th>Operator</th>}<th>Trips</th><th>Departed</th><th>On time</th><th>Avg delay</th><th>Cancelled</th><th>Revenue</th></tr></thead>
            <tbody>{pageSlice(trips.byRoute, routePaging).map((r) => { const RD = (extra: Record<string, string | number> = {}) => D("trips", { route: r.routeId, operator: r.tenantId, ...extra }); return (
              <tr key={r.route + r.operator}><td><Link href={RD()} data-drill="" className="hover:text-mint hover:underline">{r.route}</Link></td>{scope === null && !operator && <td className="text-snow/70">{r.operator}</td>}<td><DrillNumber href={RD()}>{r.trips}</DrillNumber></td><td><DrillNumber value={r.departed} href={RD({ departed: 1 })}>{r.departed}</DrillNumber></td><td><DrillNumber value={r.onTime} href={RD({ onTime: 1 })}>{pct(r.onTime, r.departed)}</DrillNumber></td><td className="tabular">{mins(r.avgDelayMin)}</td><td><DrillNumber value={r.cancelled} href={RD({ status: "cancelled" })}>{r.cancelled}</DrillNumber></td><td><DrillNumber value={r.revenueKobo} href={RD({ revenue: 1 })}>{formatNaira(r.revenueKobo)}</DrillNumber></td></tr>); })}</tbody></table>
            <Pagination name="routes" total={trips.byRoute.length} page={routePaging.page} size={routePaging.size} className="mt-3" /></div>
        )}
      </Panel>
      <div className="mt-6"><CardHeader icon="Banknote" title="Revenue by payment method" /></div>
      <Panel>
        {pay.length === 0 ? <Empty>No fares recorded.</Empty> : (
          <Donut ariaLabel="Revenue by payment method" centerLabel="Total" centerValue={formatNairaCompact(payTotal)} exact={formatNaira(payTotal)} format={formatNairaCompact}
            slices={pay.map((r) => ({
              key: r.method, label: r.method === "unspecified" ? "Unspecified" : r.method.charAt(0).toUpperCase() + r.method.slice(1),
              value: r.revenueKobo, color: PAY_COLORS[r.method] ?? CHART_COLORS.cyan, href: paxHref({ method: r.method, paid: "1" }),
              tip: `${r.n} passenger${r.n === 1 ? "" : "s"} · ${formatNaira(r.revenueKobo)}`,
            }))} />
        )}
      </Panel>
      <div className="mt-6"><CardHeader icon="ShieldCheck" title="Compliance" /></div>
      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Kpi label="Score" value={`${comp.score}%`} tone={comp.score < 80 ? "text-amber" : "text-mint"} href={drillHref("compliance", { operator })} hint={<span><DrillNumber href={drillHref("vehicles", { operator })}>{comp.vehicles}</DrillNumber> vehicles · <DrillNumber href={drillHref("drivers", { operator })}>{comp.drivers}</DrillNumber> drivers</span>} />
        <Kpi label="Expired insurance" value={comp.expiredInsurance} tone={comp.expiredInsurance ? "text-amber" : ""} href={drillHref("vehicles", { operator, expired: "insurance" })} />
        <Kpi label="Expired roadworthiness" value={comp.expiredRoadworthiness} tone={comp.expiredRoadworthiness ? "text-amber" : ""} href={drillHref("vehicles", { operator, expired: "roadworthiness" })} />
        <Kpi label="Expired licences" value={comp.expiredLicenses} tone={comp.expiredLicenses ? "text-amber" : ""} href={drillHref("drivers", { operator, licence: "expired" })} />
        <Kpi label="Unverified driver NIN" value={comp.unverifiedDriverNin} tone={comp.unverifiedDriverNin ? "text-amber" : ""} href={drillHref("drivers", { operator, nin: "unverified" })} />
        <Kpi label="Unverified passenger NIN" value={comp.unverifiedPassengerNin} tone={comp.unverifiedPassengerNin ? "text-amber" : ""} href={`/passengers?${new URLSearchParams({ from: addDays(today, -89), to: today, nin: "unverified", ...(operator ? { operator } : {}) }).toString()}`} />
      </div>
      {comp.flags.length > 0 && (
        <Panel title="Flagged items" className="mt-3">
          <>
          <ul className="space-y-1 text-sm">{pageSlice(comp.flags, flagPaging).map((f, i) => (
            <li key={i} className="flex flex-wrap gap-2"><Link href={drillHref("compliance", { operator, kind: f.kind === "driver_nin" ? "nin" : f.kind })} data-drill=""><Badge tone="warn">{f.kind}</Badge></Link><span>{f.subject}</span><span className="text-snow/50">{f.operator} · {f.detail}</span></li>
          ))}</ul>
          <Pagination name="flags" total={comp.flags.length} page={flagPaging.page} size={flagPaging.size} className="mt-3" />
          </>
        </Panel>
      )}
    </AdminPage>
  );
}

/** A small count inside a card hint that opens its own list. */
function DrillHint({ href, n, text }: { href: string; n: number; text: string }) {
  return <span><DrillNumber value={n} href={href}>{formatCompact(n)}</DrillNumber> {text}</span>;
}
