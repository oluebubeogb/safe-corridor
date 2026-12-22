import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import type { Viewer } from "./auth";
import { isCentral, tenantIdsWith } from "./permissions";
import { nearestTown } from "./towns";
import { addDays, lagosDate, lagosDateTime } from "./schedules";
import type { LngLat } from "./geo";

/** Operators the viewer may report on: null = all (super admin, central room), otherwise their own organisations as operator admin. */
export function reportScope(v: Viewer): string[] | null {
  return v.isSuperAdmin || isCentral(v) ? null : tenantIdsWith(v, ["owner_admin"]);
}

export interface Period { from: string; to: string; start: Date; end: Date; days: number }
/** A period of whole Lagos days, inclusive. Defaults to the last 30 days; capped at 366 days. */
export function periodOf(fromIn?: string | null, toIn?: string | null, now = new Date()): Period {
  const ok = (s?: string | null) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
  let to = ok(toIn) ? toIn! : lagosDate(now);
  let from = ok(fromIn) ? fromIn! : addDays(to, -29);
  if (from > to) [from, to] = [to, from];
  if (Date.parse(to) - Date.parse(from) > 365 * 86_400_000) from = addDays(to, -365);
  const start = lagosDateTime(from, "00:00"), end = lagosDateTime(addDays(to, 1), "00:00");
  return { from, to, start, end, days: Math.round((end.getTime() - start.getTime()) / 86_400_000) };
}

/** One entry per day of the period (zeros for days without trips), so the chart's x-axis is real time. */
export function fillDays(perDay: { day: string; trips: number; cancelled: number; revenueKobo?: number }[], from: string, to: string) {
  const byDay = new Map<string, { day: string; trips: number; cancelled: number; revenueKobo?: number }>(perDay.map((d) => [d.day, d]));
  const out: { day: string; trips: number; cancelled: number; revenueKobo: number }[] = [];
  for (let d = from; d <= to && out.length < 367; d = addDays(d, 1)) {
    const r = byDay.get(d);
    out.push(r ? { day: d, trips: r.trips, cancelled: r.cancelled, revenueKobo: r.revenueKobo ?? 0 } : { day: d, trips: 0, cancelled: 0, revenueKobo: 0 });
  }
  return out;
}

/** One entry per day of the period for alarms (zeros for days without alarms). */
export function fillAlarmDays(perDay: { day: string; alarms: number; falseAlarms: number }[], from: string, to: string) {
  const byDay = new Map(perDay.map((d) => [d.day, d]));
  const out: { day: string; alarms: number; falseAlarms: number }[] = [];
  for (let d = from; d <= to && out.length < 367; d = addDays(d, 1)) out.push(byDay.get(d) ?? { day: d, alarms: 0, falseAlarms: 0 });
  return out;
}

function scopeSql(col: SQL, scope: string[] | null, operator?: string | null) {
  const parts: SQL[] = [];
  if (scope !== null) parts.push(scope.length ? sql`${col} in (${sql.join(scope.map((s) => sql`${s}::uuid`), sql`, `)})` : sql`false`);
  if (operator && /^[0-9a-f-]{36}$/.test(operator)) parts.push(sql`${col} = ${operator}::uuid`);
  return parts.length ? sql.join(parts, sql` and `) : sql`true`;
}

const n = (x: unknown) => (x == null ? 0 : Number(x));
const nn = (x: unknown) => (x == null ? null : Number(x));

export async function tripReport(scope: string[] | null, p: Period, operator?: string | null) {
  const w = sql`t.scheduled_at >= ${p.start.toISOString()}::timestamptz and t.scheduled_at < ${p.end.toISOString()}::timestamptz and ${scopeSql(sql`t.tenant_id`, scope, operator)}`;
  const [tot] = await db.execute<Record<string, unknown>>(sql`
    select count(*)::int as trips, count(*) filter (where t.status = 'cancelled')::int as cancelled,
      count(t.departed_at)::int as departed, count(t.arrived_at)::int as arrived,
      count(*) filter (where t.departed_at is not null and t.departed_at <= t.scheduled_at + interval '15 minutes')::int as on_time,
      avg(greatest(0, extract(epoch from (t.departed_at - t.scheduled_at)) / 60)) filter (where t.departed_at is not null) as avg_delay_min,
      count(*) filter (where t.schedule_id is not null)::int as from_schedules,
      (select count(*)::int from passengers x join trips y on y.id = x.trip_id where y.scheduled_at >= ${p.start.toISOString()}::timestamptz and y.scheduled_at < ${p.end.toISOString()}::timestamptz and ${scopeSql(sql`y.tenant_id`, scope, operator)} and x.boarding_status = 'boarded') as passengers,
      (select coalesce(sum(coalesce(x.fare_paid_kobo, y.fare_kobo, r2.fare_kobo)),0)::bigint from passengers x join trips y on y.id = x.trip_id join routes r2 on r2.id = y.route_id where y.scheduled_at >= ${p.start.toISOString()}::timestamptz and y.scheduled_at < ${p.end.toISOString()}::timestamptz and ${scopeSql(sql`y.tenant_id`, scope, operator)} and x.boarding_status in ('booked','boarded')) as revenue_kobo,
      (select count(*)::int from passengers x join trips y on y.id = x.trip_id where y.scheduled_at >= ${p.start.toISOString()}::timestamptz and y.scheduled_at < ${p.end.toISOString()}::timestamptz and ${scopeSql(sql`y.tenant_id`, scope, operator)} and x.boarding_status in ('booked','boarded') and x.fare_paid_kobo is not null) as paying_passengers
    from trips t where ${w}`);
  const byRoute = await db.execute<Record<string, unknown>>(sql`
    select r.id as route_id, te.id as tenant_id, r.name as route, te.name as operator, count(*)::int as trips, count(*) filter (where t.status = 'cancelled')::int as cancelled,
      count(t.departed_at)::int as departed,
      count(*) filter (where t.departed_at is not null and t.departed_at <= t.scheduled_at + interval '15 minutes')::int as on_time,
      avg(greatest(0, extract(epoch from (t.departed_at - t.scheduled_at)) / 60)) filter (where t.departed_at is not null) as avg_delay_min,
      (select coalesce(sum(coalesce(x.fare_paid_kobo, t2.fare_kobo, r.fare_kobo)),0)::bigint from trips t2 join passengers x on x.trip_id = t2.id where t2.route_id = r.id and t2.tenant_id = te.id and t2.scheduled_at >= ${p.start.toISOString()}::timestamptz and t2.scheduled_at < ${p.end.toISOString()}::timestamptz and x.boarding_status in ('booked','boarded')) as revenue_kobo
    from trips t join routes r on r.id = t.route_id join tenants te on te.id = t.tenant_id where ${w}
    group by r.id, r.name, r.fare_kobo, te.id, te.name order by trips desc limit 50`);
  const perDay = await db.execute<Record<string, unknown>>(sql`
    with days as (
      select to_char(t.scheduled_at at time zone 'Africa/Lagos', 'YYYY-MM-DD') as day, count(*)::int as trips, count(*) filter (where t.status = 'cancelled')::int as cancelled
      from trips t where ${w} group by 1
    ), rev as (
      select to_char(t.scheduled_at at time zone 'Africa/Lagos', 'YYYY-MM-DD') as day, coalesce(sum(coalesce(x.fare_paid_kobo, t.fare_kobo, r.fare_kobo)),0)::bigint as revenue_kobo
      from trips t join passengers x on x.trip_id = t.id join routes r on r.id = t.route_id
      where ${w} and x.boarding_status in ('booked','boarded') group by 1
    )
    select d.day, d.trips, d.cancelled, coalesce(r.revenue_kobo, 0)::bigint as revenue_kobo from days d left join rev r on r.day = d.day order by 1`);
  return {
    trips: n(tot?.trips), cancelled: n(tot?.cancelled), departed: n(tot?.departed), arrived: n(tot?.arrived), onTime: n(tot?.on_time),
    avgDelayMin: nn(tot?.avg_delay_min), fromSchedules: n(tot?.from_schedules), passengers: n(tot?.passengers),
    revenueKobo: n(tot?.revenue_kobo), payingPassengers: n(tot?.paying_passengers),
    byRoute: byRoute.map((r) => ({ routeId: String(r.route_id), tenantId: String(r.tenant_id), route: String(r.route), operator: String(r.operator), trips: n(r.trips), cancelled: n(r.cancelled), departed: n(r.departed), onTime: n(r.on_time), avgDelayMin: nn(r.avg_delay_min), revenueKobo: n(r.revenue_kobo) })),
    perDay: perDay.map((r) => ({ day: String(r.day), trips: n(r.trips), cancelled: n(r.cancelled), revenueKobo: n(r.revenue_kobo) })),
  };
}

export async function alarmReport(scope: string[] | null, p: Period, operator?: string | null) {
  const w = sql`i.created_at >= ${p.start.toISOString()}::timestamptz and i.created_at < ${p.end.toISOString()}::timestamptz and ${scopeSql(sql`i.tenant_id`, scope, operator)}`;
  const [tot] = await db.execute<Record<string, unknown>>(sql`
    select count(*)::int as alarms, count(*) filter (where i.status = 'false_alarm')::int as false_alarms,
      count(*) filter (where i.status = 'confirmed' or (i.status = 'closed' and i.confirmed_at is not null))::int as confirmed,
      count(*) filter (where i.status in ('false_alarm', 'closed', 'confirmed'))::int as decided,
      count(*) filter (where i.escalation_level > 0)::int as escalated,
      count(*) filter (where i.ack_at is null and i.ack_deadline < now() or i.ack_at > i.ack_deadline)::int as ack_missed,
      percentile_cont(0.5) within group (order by extract(epoch from (i.ack_at - i.created_at))) filter (where i.ack_at is not null) as ack_p50,
      percentile_cont(0.9) within group (order by extract(epoch from (i.ack_at - i.created_at))) filter (where i.ack_at is not null) as ack_p90
    from incidents i where ${w}`);
  const byTrigger = await db.execute<Record<string, unknown>>(sql`
    select i.trigger, count(*)::int as n, count(*) filter (where i.status = 'false_alarm')::int as false_alarms,
      percentile_cont(0.5) within group (order by extract(epoch from (i.ack_at - i.created_at))) filter (where i.ack_at is not null) as ack_p50
    from incidents i where ${w} group by i.trigger order by n desc`);
  const perDay = await db.execute<Record<string, unknown>>(sql`
    select to_char(i.created_at at time zone 'Africa/Lagos', 'YYYY-MM-DD') as day, count(*)::int as alarms, count(*) filter (where i.status = 'false_alarm')::int as false_alarms
    from incidents i where ${w} group by 1 order by 1`);
  const points = await db.execute<Record<string, unknown>>(sql`select i.lat, i.lon, i.trigger, i.severity from incidents i where ${w} and i.lat is not null and i.lon is not null limit 20000`);
  const spots = new Map<string, { town: string; state: string; n: number; high: number; triggers: Record<string, number> }>();
  for (const r of points) {
    const t = nearestTown([Number(r.lon), Number(r.lat)] as LngLat);
    const k = `${t.name}|${t.state}`;
    const e = spots.get(k) ?? { town: t.name, state: t.state, n: 0, high: 0, triggers: {} };
    e.n++; if (r.severity === "high") e.high++; e.triggers[String(r.trigger)] = (e.triggers[String(r.trigger)] ?? 0) + 1;
    spots.set(k, e);
  }
  const decided = n(tot?.decided);
  return {
    alarms: n(tot?.alarms), falseAlarms: n(tot?.false_alarms), confirmed: n(tot?.confirmed), decided, escalated: n(tot?.escalated), ackMissed: n(tot?.ack_missed),
    falseAlarmRate: decided ? n(tot?.false_alarms) / decided : null, ackP50: nn(tot?.ack_p50), ackP90: nn(tot?.ack_p90),
    byTrigger: byTrigger.map((r) => ({ trigger: String(r.trigger), n: n(r.n), falseAlarms: n(r.false_alarms), ackP50: nn(r.ack_p50) })),
    perDay: perDay.map((r) => ({ day: String(r.day), alarms: n(r.alarms), falseAlarms: n(r.false_alarms) })),
    hotspots: [...spots.values()].sort((a, b) => b.n - a.n).slice(0, 15),
  };
}

// ---- CSV ----------------------------------------------------------------------------------------
/** CSV cell: quoted when needed, and a leading = + - @ (or tab/CR) is neutralised so spreadsheets do not run it as a formula. */
export function csvCell(v: unknown): string {
  if (v == null) return "";
  let s = v instanceof Date ? lagosIso(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export const toCsv = (head: string[], rows: unknown[][]) => "\uFEFF" + [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
export const lagosIso = (d: Date) => new Date(d.getTime() + 3_600_000).toISOString().slice(0, 19).replace("T", " ") + " WAT";

export async function tripsCsv(scope: string[] | null, p: Period, operator?: string | null) {
  const rows = await db.execute<Record<string, unknown>>(sql`
    select t.code, te.name as operator, r.name as route, r.origin, r.destination, v.plate, t.status, t.scheduled_at, t.delayed_until, t.delay_reason,
      t.departed_at, t.arrived_at, t.cancel_reason, (t.schedule_id is not null) as scheduled,
      (select count(*)::int from passengers x where x.trip_id = t.id and x.boarding_status = 'boarded') as passengers_boarded
    from trips t join tenants te on te.id = t.tenant_id join routes r on r.id = t.route_id join vehicles v on v.id = t.vehicle_id
    where t.scheduled_at >= ${p.start.toISOString()}::timestamptz and t.scheduled_at < ${p.end.toISOString()}::timestamptz and ${scopeSql(sql`t.tenant_id`, scope, operator)} order by t.scheduled_at limit 100000`);
  const d = (x: unknown) => (x ? new Date(String(x)) : null);
  return toCsv(["trip_code", "operator", "route", "origin", "destination", "vehicle_plate", "status", "scheduled_at", "delayed_until", "delay_reason", "departed_at", "arrived_at", "cancel_reason", "from_schedule", "passengers_boarded", "departure_delay_min"],
    rows.map((r) => [r.code, r.operator, r.route, r.origin, r.destination, r.plate, r.status, d(r.scheduled_at), d(r.delayed_until), r.delay_reason, d(r.departed_at), d(r.arrived_at), r.cancel_reason, r.scheduled ? "yes" : "no", r.passengers_boarded,
      r.departed_at ? Math.max(0, Math.round((Date.parse(String(r.departed_at)) - Date.parse(String(r.scheduled_at))) / 60_000)) : ""]));
}

export async function alarmsCsv(scope: string[] | null, p: Period, operator?: string | null) {
  const rows = await db.execute<Record<string, unknown>>(sql`
    select i.id, i.created_at, i.trigger, i.severity, i.status, i.owning_room, i.escalation_level, i.ack_at, i.ack_deadline, i.closed_at, i.lat, i.lon,
      te.name as operator, v.plate, t.code as trip_code, r.name as route
    from incidents i join tenants te on te.id = i.tenant_id join vehicles v on v.id = i.vehicle_id left join trips t on t.id = i.trip_id left join routes r on r.id = t.route_id
    where i.created_at >= ${p.start.toISOString()}::timestamptz and i.created_at < ${p.end.toISOString()}::timestamptz and ${scopeSql(sql`i.tenant_id`, scope, operator)} order by i.created_at limit 100000`);
  return toCsv(["alarm_id", "raised_at", "trigger", "severity", "status", "operator", "vehicle_plate", "trip_code", "route", "near_town", "state", "owning_room", "escalation_level", "ack_seconds", "acked_in_time", "closed_at"],
    rows.map((r) => {
      const town = r.lat != null && r.lon != null ? nearestTown([Number(r.lon), Number(r.lat)]) : null;
      const created = new Date(String(r.created_at)), ack = r.ack_at ? new Date(String(r.ack_at)) : null;
      return [r.id, created, r.trigger, r.severity, r.status, r.operator, r.plate, r.trip_code, r.route, town?.name, town?.state, r.owning_room, r.escalation_level,
        ack ? Math.round((ack.getTime() - created.getTime()) / 1000) : "", ack ? (ack <= new Date(String(r.ack_deadline)) ? "yes" : "no") : "no", r.closed_at ? new Date(String(r.closed_at)) : null];
    }));
}

export async function hotspotsCsv(scope: string[] | null, p: Period, operator?: string | null) {
  const a = await alarmReport(scope, p, operator);
  return toCsv(["near_town", "state", "alarms", "high_severity", "triggers"], a.hotspots.map((h) => [h.town, h.state, h.n, h.high, Object.entries(h.triggers).map(([k, v]) => `${k}:${v}`).join(" ")]));
}

export async function auditCsv(p: Period) {
  const rows = await db.execute<Record<string, unknown>>(sql`
    select a.at, u.username, a.action, a.entity, a.entity_id, a.reason from audit_log a left join users u on u.id = a.actor_user_id
    where a.at >= ${p.start.toISOString()}::timestamptz and a.at < ${p.end.toISOString()}::timestamptz order by a.at limit 200000`);
  return toCsv(["at", "actor_username", "action", "entity", "entity_id", "detail"], rows.map((r) => [new Date(String(r.at)), r.username ?? "system", r.action, r.entity, r.entity_id, r.reason]));
}

export async function revenueCsv(scope: string[] | null, p: Period, operator?: string | null) {
  const rows = await db.execute<Record<string, unknown>>(sql`
    select t.code, te.name as operator, r.name as route, r.origin, r.destination, v.plate, t.status,
      coalesce(t.fare_kobo, r.fare_kobo) as trip_fare_kobo,
      count(x.id) filter (where x.boarding_status in ('booked','boarded'))::int as passengers,
      coalesce(sum(coalesce(x.fare_paid_kobo, t.fare_kobo, r.fare_kobo)) filter (where x.boarding_status in ('booked','boarded')),0)::bigint as revenue_kobo,
      count(x.id) filter (where x.payment_method = 'cash' and x.boarding_status in ('booked','boarded'))::int as paid_cash,
      count(x.id) filter (where x.payment_method = 'transfer' and x.boarding_status in ('booked','boarded'))::int as paid_transfer,
      count(x.id) filter (where x.payment_method = 'card' and x.boarding_status in ('booked','boarded'))::int as paid_card
    from trips t join tenants te on te.id = t.tenant_id join routes r on r.id = t.route_id join vehicles v on v.id = t.vehicle_id
    left join passengers x on x.trip_id = t.id
    where t.scheduled_at >= ${p.start.toISOString()}::timestamptz and t.scheduled_at < ${p.end.toISOString()}::timestamptz and ${scopeSql(sql`t.tenant_id`, scope, operator)}
    group by t.id, te.name, r.name, r.origin, r.destination, v.plate, t.status, t.fare_kobo, r.fare_kobo
    order by t.scheduled_at limit 100000`);
  return toCsv(
    ["trip_code", "operator", "route", "origin", "destination", "vehicle_plate", "status", "fare_ngn", "passengers", "revenue_ngn", "paid_cash", "paid_transfer", "paid_card"],
    rows.map((r) => [r.code, r.operator, r.route, r.origin, r.destination, r.plate, r.status,
      r.trip_fare_kobo == null ? "" : (Number(r.trip_fare_kobo) / 100).toFixed(2),
      r.passengers, (Number(r.revenue_kobo) / 100).toFixed(2), r.paid_cash, r.paid_transfer, r.paid_card]),
  );
}

export async function paymentBreakdown(scope: string[] | null, p: Period, operator?: string | null) {
  const rows = await db.execute<Record<string, unknown>>(sql`
    select coalesce(x.payment_method, 'unspecified') as method,
      count(*)::int as n,
      coalesce(sum(coalesce(x.fare_paid_kobo, t.fare_kobo, r.fare_kobo)),0)::bigint as revenue_kobo
    from passengers x join trips t on t.id = x.trip_id join routes r on r.id = t.route_id
    where t.scheduled_at >= ${p.start.toISOString()}::timestamptz and t.scheduled_at < ${p.end.toISOString()}::timestamptz
      and ${scopeSql(sql`t.tenant_id`, scope, operator)} and x.boarding_status in ('booked','boarded')
    group by 1 order by revenue_kobo desc`);
  return rows.map((r) => ({ method: String(r.method), n: n(r.n), revenueKobo: n(r.revenue_kobo) }));
}
