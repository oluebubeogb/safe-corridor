import { and, eq, inArray, isNull, like, lt, notLike, or, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { bearing, pointAlong, type LngLat } from "@/lib/geo";
import { tripCode } from "@/lib/codes";
import { TOWNS } from "@/lib/towns";
import CORRIDORS from "./routes.json";
import { getSettings } from "@/lib/settings";
import { generateScheduledTrips } from "@/lib/schedules";
import { fillEmptyDemoManifests } from "./fillManifests";
import { backfillRevenueShares, recordRevenueShares } from "@/lib/manifest";
import { routePaths } from "@/lib/routePaths";

/**
 * One-click demo activity. Everything it creates hangs off tenants with is_demo = true (plus is_demo risk corridors),
 * so removeDemo() can never touch real operators, trips or corridors.
 */

type Corridor = { stops: string[]; km: number; minutes: number; path: LngLat[] };
const ROUTES = CORRIDORS as unknown as Corridor[];

/** Hours of simulated movement kept for map replay. */
export const SIM_HISTORY_HOURS = () => Math.min(72, Math.max(1, Number(process.env.SIM_HISTORY_HOURS ?? 24)));
export const DEMO_TIME_SCALE = () => Math.max(1, Number(process.env.DEMO_TIME_SCALE ?? 5));
const PUBLIC_DELAY = async () => (await getSettings()).publicDelayMin;

const OPERATORS = [
  { name: "Kogo Express", slug: "demo-kogo", state: "Lagos" },
  { name: "Atlantic Line", slug: "demo-atlantic", state: "Lagos" },
  { name: "Savannah Coaches", slug: "demo-savannah", state: "Kano" },
  { name: "Delta Movers", slug: "demo-delta", state: "Rivers" },
  { name: "Crossroads Transit", slug: "demo-crossroads", state: "Enugu" },
  { name: "Plateau Eagle Motors", slug: "demo-plateau", state: "FCT" },
  { name: "Harmattan Express", slug: "demo-harmattan", state: "Kaduna" },
  { name: "Lagoon City Shuttle", slug: "demo-lagoon", state: "Lagos" },
];
/** corridor index → [operator indexes, vehicles per direction] */
const ASSIGN: [number[], number][] = [
  [[0, 7], 5], [[0, 1, 5], 5], [[1, 4], 5], [[2, 6], 4], [[3, 4], 3], [[5, 1], 3], [[4, 5], 3], [[5], 2], [[0], 2],
  [[3], 2], [[3], 2], [[7], 2], [[3], 1], [[2], 2], [[5], 2], [[1], 1], [[4], 1],
];
const PLATE_PREFIX: Record<string, string[]> = {
  Lagos: ["LSR", "KJA", "EKY", "AGL"], Abuja: ["ABJ", "BWR", "KUJ"], Enugu: ["ENU", "AGU"], Kano: ["KAN", "DAL"], "Port Harcourt": ["PHC", "RSH"],
  Ibadan: ["IBD", "OYO"], Calabar: ["CAL"], "Benin City": ["BEN"], Akure: ["AKR"],
};
const KINDS = [
  { kind: "minibus", model: "Toyota Hiace", seats: 14 }, { kind: "minibus", model: "Toyota Hiace", seats: 14 }, { kind: "bus", model: "Innoson IVM Caro", seats: 18 },
  { kind: "coach", model: "Marcopolo coach", seats: 52 }, { kind: "car", model: "Toyota Sienna", seats: 7 }, { kind: "minibus", model: "Mercedes Sprinter", seats: 18 },
];
const ALPHA = "ABCDEFGHJKLMNPRSTUVWXYZ";

/** Deterministic 0–1 value from a string, so a trip keeps the same pace on every tick. */
export function hash01(s: string) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return ((h >>> 0) % 10000) / 10000; }
const paceOf = (tripId: string) => 0.82 + hash01(tripId) * 0.3;
const town = (n: string) => TOWNS.find((t) => t.name === n)!;

function band(a: LngLat, b: LngLat, w = 0.08): LngLat[] {
  const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
  const nx = (-dy / len) * w, ny = (dx / len) * w;
  const r = (p: number[]) => [Number(p[0].toFixed(5)), Number(p[1].toFixed(5))] as LngLat;
  return [r([a[0] + nx, a[1] + ny]), r([b[0] + nx, b[1] + ny]), r([b[0] - nx, b[1] - ny]), r([a[0] - nx, a[1] - ny])];
}

/**
 * Tenants of the map demo (home-map Demo button and `db:seed:demo-map`). The walkthrough accounts from `npm run db:seed:demo`
 * (slugs "sc-demo-*") are also is_demo but are excluded here: the mover must not depart, move or delete their trips (the
 * walkthrough drives them by hand), and "Remove demo" must not delete them (they are disabled from Admin → Staff instead).
 */
export const WALKTHROUGH_SLUG_PREFIX = "sc-demo-";
export async function demoTenantIds(): Promise<string[]> {
  return (await db.select({ id: schema.tenants.id }).from(schema.tenants).where(and(eq(schema.tenants.isDemo, true), notLike(schema.tenants.slug, `${WALKTHROUGH_SLUG_PREFIX}%`)))).map((t) => t.id);
}
export async function demoActive() { return (await demoTenantIds()).length > 0; }

export type SimulationStatus = { on: boolean; operators: number; vehicles: number; tripsOnRoad: number };
/** What the simulation is doing right now (walkthrough sample accounts are not part of it). */
export async function simulationStatus(): Promise<SimulationStatus> {
  const ids = await demoTenantIds();
  if (!ids.length) return { on: false, operators: 0, vehicles: 0, tripsOnRoad: 0 };
  const [veh] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.vehicles).where(inArray(schema.vehicles.tenantId, ids));
  const [trips] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.trips).where(and(inArray(schema.trips.tenantId, ids), inArray(schema.trips.status, ["boarding", "departed"])));
  return { on: true, operators: ids.length, vehicles: veh?.n ?? 0, tripsOnRoad: trips?.n ?? 0 };
}

let switching = false;
/** Turn the simulation on or off (idempotent). One change at a time; everything it touches is flagged is_demo. */
export async function switchSimulation(on: boolean): Promise<{ changed: boolean; status: SimulationStatus; result: unknown }> {
  if (switching) throw new Error("Another simulation change is running");
  switching = true;
  try {
    const before = await simulationStatus();
    if (before.on === on) return { changed: false, status: before, result: null };
    const result = on ? await addDemo() : await removeDemo();
    return { changed: true, status: await simulationStatus(), result };
  } finally { switching = false; }
}

async function uniqueCodes(n: number): Promise<string[]> {
  const out = new Set<string>();
  while (out.size < n) out.add(tripCode());
  const taken = new Set((await db.select({ c: schema.trips.code }).from(schema.trips).where(inArray(schema.trips.code, [...out]))).map((r) => r.c));
  return [...out].filter((c) => !taken.has(c)).concat(taken.size ? await uniqueCodes(taken.size) : []);
}

/** Adds demo operators, parks, routes, vehicles and moving trips. Idempotent: does nothing while demo data exists. */
export async function addDemo(now = new Date()) {
  const mine = await db.select({ id: schema.tenants.id }).from(schema.tenants).where(and(eq(schema.tenants.isDemo, true), like(schema.tenants.slug, "demo-%"))).limit(1);
  if (mine.length) return { added: false, trips: 0 };
  const scale = DEMO_TIME_SCALE();
  const ops = await db.insert(schema.tenants).values(OPERATORS.map((o, i) => ({ name: o.name, slug: o.slug, type: "company" as const, state: o.state, phone: `23480300090${String(i).padStart(2, "0")}`, isDemo: true }))).returning();

  const parkRows: (typeof schema.parks.$inferInsert)[] = [];
  const seen = new Set<string>();
  ASSIGN.forEach(([opIdx], ci) => {
    const c = ROUTES[ci];
    for (const end of [c.stops[0], c.stops[c.stops.length - 1]]) for (const oi of opIdx) {
      const k = `${oi}:${end}`; if (seen.has(k)) continue; seen.add(k);
      const t = town(end); const j = hash01(k) * 0.02 - 0.01;
      parkRows.push({ tenantId: ops[oi].id, name: `${ops[oi].name} terminal, ${end}`, lat: t.at[1] + j, lon: t.at[0] - j, radiusM: 400 });
    }
  });
  const parks = await db.insert(schema.parks).values(parkRows).returning();
  const parkFor = (tenantId: string, townName: string) => parks.find((p) => p.tenantId === tenantId && p.name.endsWith(`, ${townName}`))?.id ?? null;

  const routeRows: (typeof schema.routes.$inferInsert)[] = [];
  ASSIGN.forEach(([opIdx], ci) => {
    const c = ROUTES[ci];
    for (const oi of opIdx) for (const dir of [1, -1]) {
      const stops = dir === 1 ? c.stops : [...c.stops].reverse();
      routeRows.push({ tenantId: ops[oi].id, name: `${stops[0]} – ${stops[stops.length - 1]}`, origin: stops[0], destination: stops[stops.length - 1], path: dir === 1 ? c.path : [...c.path].reverse(), bufferM: 1500, expectedMinutes: Math.max(50, Math.round(c.minutes / scale)), source: "demo" });
    }
  });
  const routes = await db.insert(schema.routes).values(routeRows).returning();

  const vehRows: (typeof schema.vehicles.$inferInsert)[] = [];
  const plan: { routeId: string; tenantId: string; v: number }[] = [];
  let n = 0;
  ASSIGN.forEach(([opIdx, per], ci) => {
    const c = ROUTES[ci];
    const long = c.km > 400;
    for (const r of routes.filter((r) => r.name === `${c.stops[0]} – ${c.stops[c.stops.length - 1]}` || r.name === `${c.stops[c.stops.length - 1]} – ${c.stops[0]}`)) {
      if (!opIdx.some((oi) => ops[oi].id === r.tenantId)) continue;
      const count = Math.max(1, Math.round(per / Math.max(1, opIdx.length / 1.5)));
      for (let k = 0; k < count; k++) {
        n++;
        const kinds = long ? [KINDS[3], KINDS[2], KINDS[0], KINDS[5]] : [KINDS[0], KINDS[1], KINDS[4], KINDS[2], KINDS[5]];
        const kd = kinds[n % kinds.length];
        const pre = (PLATE_PREFIX[r.origin] ?? ["NGR"])[n % (PLATE_PREFIX[r.origin]?.length ?? 1)];
        const plate = `${pre}-${String(100 + ((n * 137) % 900))}-${ALPHA[(n * 7) % ALPHA.length]}${ALPHA[(n * 11 + 3) % ALPHA.length]}`;
        vehRows.push({ tenantId: r.tenantId, plate, kind: kd.kind, model: kd.model, seats: kd.seats });
        plan.push({ routeId: r.id, tenantId: r.tenantId, v: vehRows.length - 1 });
      }
    }
  });
  const vehicles = await db.insert(schema.vehicles).values(vehRows).returning();
  const codes = await uniqueCodes(plan.length);

  const tripRows: (typeof schema.trips.$inferInsert)[] = [];
  const nowMs = now.getTime();
  plan.forEach((p, i) => {
    const r = routes.find((x) => x.id === p.routeId)!;
    const durMs = r.expectedMinutes * 60_000;
    const roll = hash01(codes[i]);
    const base = { tenantId: p.tenantId, vehicleId: vehicles[p.v].id, routeId: r.id, parkId: parkFor(p.tenantId, r.origin), code: codes[i] };
    if (roll < 0.1) { tripRows.push({ ...base, status: "boarding", scheduledAt: new Date(nowMs + (1 + roll * 30) * 60_000), progress: 0 }); return; }
    if (roll < 0.17) {
      const arrivedAt = new Date(nowMs - (2 + roll * 40) * 60_000);
      const end = r.path[r.path.length - 1];
      tripRows.push({ ...base, status: "arrived", scheduledAt: new Date(arrivedAt.getTime() - durMs), departedAt: new Date(arrivedAt.getTime() - durMs), arrivedAt, progress: 1, lastLat: end[1], lastLon: end[0], lastFixAt: arrivedAt });
      return;
    }
    const prog = 0.03 + hash01(codes[i] + "p") * 0.92;
    // Pace is keyed on the trip id, which we only know after insert; use the nominal pace for the start time.
    const departedAt = new Date(nowMs - prog * durMs);
    tripRows.push({ ...base, status: "departed", scheduledAt: departedAt, departedAt, progress: prog });
  });
  const trips = await db.insert(schema.trips).values(tripRows).returning();

  // Back-fill a position history so the delayed public view has something to show straight away.
  const pos: (typeof schema.positions.$inferInsert)[] = [];
  const windowStart = nowMs - ((await PUBLIC_DELAY()) + 20) * 60_000;
  for (const t of trips) {
    if (t.status !== "departed" || !t.departedAt) continue;
    const r = routes.find((x) => x.id === t.routeId)!;
    const durMs = r.expectedMinutes * 60_000 / paceOf(t.id);
    // Re-anchor so the trip's own pace gives the planned progress now.
    const anchored = nowMs - (t.progress ?? 0) * durMs;
    await db.update(schema.trips).set({ departedAt: new Date(anchored), scheduledAt: new Date(anchored) }).where(eq(schema.trips.id, t.id));
    for (let at = Math.max(anchored, windowStart); at <= nowMs; at += 60_000) {
      const f = Math.min(1, (at - anchored) / durMs);
      const p = pointAlong(r.path as LngLat[], f), ahead = pointAlong(r.path as LngLat[], Math.min(1, f + 0.005));
      pos.push({ vehicleId: t.vehicleId, tripId: t.id, at: new Date(at), lat: p[1], lon: p[0], speedKph: 68 + hash01(t.id + at) * 30, heading: bearing(p, ahead), source: "demo" });
    }
  }
  for (let i = 0; i < pos.length; i += 2000) await db.insert(schema.positions).values(pos.slice(i, i + 2000));

  await renameLegacySimulation();
  const existing = new Set((await db.select({ name: schema.riskCorridors.name }).from(schema.riskCorridors)).map((c) => c.name));
  const corr = [
    { name: "Abuja–Kaduna highway", severity: "high" as const, polygon: band([7.33, 9.33], [7.42, 10.18], 0.09), signalLossMin: 5, longStopMin: 5, notes: "Simulated risk zone." },
    { name: "Okene–Lokoja stretch", severity: "high" as const, polygon: band(town("Okene").at, town("Lokoja").at), signalLossMin: 8, longStopMin: 8, activeFromHour: 17, activeToHour: 7, notes: "Simulated risk zone. Night travel." },
    { name: "Benin–Ore expressway", severity: "medium" as const, polygon: band(town("Benin City").at, town("Ore").at), signalLossMin: 10, longStopMin: 12, notes: "Simulated risk zone." },
  ].filter((c) => !existing.has(c.name)).map((c) => ({ ...c, isDemo: true }));
  if (corr.length) await db.insert(schema.riskCorridors).values(corr);
  await addDemoMapData();
  await addDemoSchedules(now);

  await advanceDemo(now);
  await fillEmptyDemoManifests();
  await backfillRevenueShares().catch((e) => console.error("[demo] revenue shares", e));
  return { added: true, trips: trips.length };
}

/** Deletes every demo row: demo tenants (cascading to their parks, routes, vehicles, trips, positions), demo corridors and demo users. */
export async function removeDemo() {
  const ids = await demoTenantIds();
  if (ids.length) {
    const tripIds = (await db.select({ id: schema.trips.id }).from(schema.trips).where(inArray(schema.trips.tenantId, ids))).map((t) => t.id);
    await db.delete(schema.incidents).where(or(inArray(schema.incidents.tenantId, ids), inArray(schema.incidents.agencyTenantId, ids), tripIds.length ? inArray(schema.incidents.tripId, tripIds) : sql`false`));
    await db.delete(schema.trips).where(inArray(schema.trips.tenantId, ids));
  }
  // Demo users: anyone (never a super admin) whose memberships are all in demo tenants, e.g. the logins from `npm run db:seed:demo-map` (never the walkthrough accounts, see demoTenantIds).
  const onlyDemo = ids.length ? (await db.execute<{ id: string }>(sql`select m.user_id as id from memberships m join users u on u.id = m.user_id where u.is_super_admin = false group by m.user_id having bool_and(m.tenant_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}))`)).map((r) => r.id) : [];
  const users = [...new Set(onlyDemo)];
  if (users.length) {
    await db.update(schema.auditLog).set({ actorUserId: null }).where(inArray(schema.auditLog.actorUserId, users));
    await db.update(schema.incidentEvents).set({ actorUserId: null }).where(inArray(schema.incidentEvents.actorUserId, users));
    await db.update(schema.incidents).set({ assignedUserId: null }).where(inArray(schema.incidents.assignedUserId, users));
    await db.update(schema.riskCorridors).set({ updatedBy: null }).where(inArray(schema.riskCorridors.updatedBy, users));
    await db.update(schema.corridorVersions).set({ changedBy: null }).where(inArray(schema.corridorVersions.changedBy, users));
    await db.update(schema.passengers).set({ createdBy: null }).where(inArray(schema.passengers.createdBy, users));
    await db.update(schema.trips).set({ driverUserId: null }).where(inArray(schema.trips.driverUserId, users));
    await db.update(schema.agencyGrants).set({ grantedBy: null }).where(inArray(schema.agencyGrants.grantedBy, users));
    await db.delete(schema.users).where(inArray(schema.users.id, users));
  }
  if (ids.length) await db.delete(schema.tenants).where(inArray(schema.tenants.id, ids));
  const corr = await db.delete(schema.riskCorridors).where(eq(schema.riskCorridors.isDemo, true)).returning({ id: schema.riskCorridors.id });
  const lm = await db.delete(schema.landmarks).where(eq(schema.landmarks.isDemo, true)).returning({ id: schema.landmarks.id });
  const adv = await db.delete(schema.advisories).where(eq(schema.advisories.isDemo, true)).returning({ id: schema.advisories.id });
  return { tenants: ids.length, users: users.length, corridors: corr.length, landmarks: lm.length, advisories: adv.length };
}

/**
 * Made-up advisories so the advisory layers have something to show in a demo (flagged is_demo; removeDemo() deletes them).
 * Landmarks are no longer invented: the "nearest help" panel uses real OpenStreetMap places from the committed snapshot.
 */
/**
 * Older simulations labelled rows "… (demo)" / "DEMO …". Renames them in place. Only is_demo rows are touched, so real
 * corridors, landmarks and advisories never change. Called when the simulation starts and by `npm run db:seed:demo`.
 */
export async function renameLegacySimulation() {
  await db.execute(sql`update risk_corridors set name = regexp_replace(name, ' \(demo\)$', ''), notes = 'Simulated risk zone.' where is_demo = true and name like '% (demo)'
    and not exists (select 1 from risk_corridors r2 where r2.name = regexp_replace(risk_corridors.name, ' \(demo\)$', ''))`);
  await db.execute(sql`update landmarks set name = regexp_replace(name, '^DEMO ', ''), notes = 'Simulated facility. Not a real place.', source = 'Simulation (invented)' where is_demo = true and name like 'DEMO %'`);
  await db.execute(sql`update advisories set title = regexp_replace(title, '^DEMO ', ''), details = regexp_replace(details, '^Demo advisory\.', 'Simulated advisory.') where is_demo = true and title like 'DEMO %'`);
  await db.execute(sql`update schedules set notes = 'Simulated schedule' where notes = 'Demo schedule' and tenant_id in (select id from tenants where is_demo = true)`).catch(() => null);
}

export async function addDemoMapData() {
  await renameLegacySimulation();
  // No invented landmarks any more: real ones come from OpenStreetMap (npm run landmarks:import -- --apply). Old simulated rows go.
  await db.delete(schema.landmarks).where(and(eq(schema.landmarks.isDemo, true), isNull(schema.landmarks.osmId)));
  const advHave = await db.select({ id: schema.advisories.id }).from(schema.advisories).where(eq(schema.advisories.isDemo, true)).limit(1);
  const lok = town("Lokoja"), oke = town("Okene");
  if (!advHave.length && lok && oke) {
    const mid: LngLat = [(lok.at[0] + oke.at[0]) / 2, (lok.at[1] + oke.at[1]) / 2];
    const sq = (c: LngLat, d: number) => [[c[0] - d, c[1] - d], [c[0] + d, c[1] - d], [c[0] + d, c[1] + d], [c[0] - d, c[1] + d], [c[0] - d, c[1] - d]];
    await db.insert(schema.advisories).values([
      { kind: "flood", title: "Flooding on the Lokoja approach", details: "Simulated advisory. Water over one lane.", severity: "medium", isDemo: true, centerLon: lok.at[0] + 0.02, centerLat: lok.at[1] - 0.03, area: "Lokoja",
        shapes: { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "Polygon", coordinates: [sq([lok.at[0] + 0.02, lok.at[1] - 0.03], 0.015)] }, properties: { tool: "polygon", color: "#4EA8FF" } }] } },
      { kind: "roadblock", title: "Checkpoint queue", details: "Simulated advisory. Expect 30 minute delays.", severity: "low", isDemo: true, centerLon: mid[0], centerLat: mid[1], area: "Okene – Lokoja",
        shapes: { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "Point", coordinates: mid }, properties: { tool: "marker", marker: "barricade", color: "#F59E3B", text: "Checkpoint" } }] } },
    ]);
  }
}

/** A few recurring demo departures so the departures board and schedules page have something to show. Removed with the demo tenants. */
export async function addDemoSchedules(now = new Date()) {
  const ids = await demoTenantIds();
  if (!ids.length) return 0;
  const have = await db.select({ id: schema.schedules.id }).from(schema.schedules).where(inArray(schema.schedules.tenantId, ids)).limit(1);
  if (have.length) return 0;
  const today = new Date(now.getTime() + 3_600_000).toISOString().slice(0, 10);
  const values: (typeof schema.schedules.$inferInsert)[] = [];
  for (const tid of ids.slice(0, 5)) {
    const routes = await db.select().from(schema.routes).where(eq(schema.routes.tenantId, tid)).limit(2);
    const vehicles = await db.select().from(schema.vehicles).where(eq(schema.vehicles.tenantId, tid)).limit(4);
    const parks = await db.select().from(schema.parks).where(eq(schema.parks.tenantId, tid));
    routes.forEach((r, i) => ["06:30", "09:00", "13:30", "17:00"].forEach((tm, k) => {
      const veh = vehicles[(i * 2 + k) % Math.max(1, vehicles.length)];
      if (veh) values.push({ tenantId: tid, routeId: r.id, vehicleId: veh.id, parkId: parks.find((p) => p.name.endsWith(", " + r.origin))?.id ?? null, departTime: tm, days: k === 3 ? "12345" : "1234567", validFrom: today, notes: "Simulated schedule" });
    }));
  }
  if (values.length) await db.insert(schema.schedules).values(values);
  return generateScheduledTrips(now);
}

/** The walkthrough trips that drive along their road in real time (the hand-driven scenario: panic near Okene, proximity alert). */
const WALKTHROUGH_MOVERS = ["sc-demo-lines", "sc-demo-shuttle"];
/** They stop here, so a long session never runs the scenario off the end of its route. */
const WALKTHROUGH_MAX_PROGRESS = 0.85;
let lastWalkthroughHistoryAt = 0;

/**
 * Keeps the walkthrough trips alive over time so map replay has a progressive history for them too: each departed trip
 * advances at its route's nominal pace from its own last position (both trips move at the same rate, so the gap that triggers
 * the proximity alert stays the same), and a position row is written every tick while watched, otherwise every 30 s.
 * A trip with an open alarm stays where the alarm happened (it is written as stopped). Re-running the walkthrough seed puts
 * the trips back at their starting places.
 */
export async function advanceWalkthrough(now = new Date(), opts: { watched?: boolean } = {}) {
  const nowMs = now.getTime();
  const rows = await db.execute<{ id: string; vehicle_id: string; route_id: string; progress: number | null; fix: Date | string | null; mins: number; alarm: boolean; last_lat: number | null; last_lon: number | null; heading: number | null }>(sql`
    select t.id::text, t.vehicle_id::text, t.route_id::text, t.progress, t.last_fix_at as fix, r.expected_minutes as mins,
      exists (select 1 from incidents i where i.trip_id = t.id and i.status in ('open','acknowledged','confirmed')) as alarm,
      t.last_lat, t.last_lon, t.last_heading as heading
    from trips t join tenants tn on tn.id = t.tenant_id join routes r on r.id = t.route_id
    where t.status = 'departed' and tn.slug in (${sql.join(WALKTHROUGH_MOVERS.map((s) => sql`${s}`), sql`, `)})`);
  if (!rows.length) return 0;
  const write = opts.watched === true || nowMs - lastWalkthroughHistoryAt >= HISTORY_EVERY_MS;
  const paths = await routePaths([...new Set(rows.map((r) => r.route_id))]);
  const posRows: (typeof schema.positions.$inferInsert)[] = [];
  let n = 0;
  for (const r of rows) {
    const p = paths.get(r.route_id) ?? [];
    if (p.length < 2 || r.last_lat == null || r.last_lon == null) continue;
    const fixMs = r.fix ? new Date(r.fix).getTime() : nowMs;
    let prog = r.progress ?? 0, lat = r.last_lat, lon = r.last_lon, hd = r.heading ?? 0, speed = 0;
    if (!r.alarm && prog < WALKTHROUGH_MAX_PROGRESS) {
      const dt = Math.min(3 * 60_000, Math.max(0, nowMs - fixMs));
      prog = Math.min(WALKTHROUGH_MAX_PROGRESS, prog + dt / (r.mins * 60_000));
      const pos = pointAlong(p, prog), ahead = pointAlong(p, Math.min(1, prog + 0.004));
      lat = pos[1]; lon = pos[0]; hd = bearing(pos, ahead); speed = 72;
      await db.update(schema.trips).set({ lastLat: lat, lastLon: lon, lastHeading: hd, lastSpeedKph: speed, lastFixAt: now, progress: prog }).where(eq(schema.trips.id, r.id));
      n++;
    }
    if (write) posRows.push({ vehicleId: r.vehicle_id, tripId: r.id, at: now, lat, lon, speedKph: speed, heading: hd, source: "phone" });
  }
  if (posRows.length) { lastWalkthroughHistoryAt = nowMs; await db.insert(schema.positions).values(posRows); }
  return n;
}

/** Last time simulated positions were written to the history table, and last retention sweep (worker process only). */
let lastHistoryAt = 0;
let lastPruneAt = 0;
/** One position row per vehicle at most this often. The live map reads trips.last_*, so this only sets replay detail. */
const HISTORY_EVERY_MS = 30_000;
const PRUNE_EVERY_MS = 10 * 60_000;

/**
 * Called by the worker every tick: moves demo trips along their roads, lands them, and turns vehicles around.
 * Cheap by design: route geometry comes from an in-memory cache, all moving trips are updated in one statement, history
 * rows are written every tick while someone watches and every 30 s otherwise, and the retention sweep runs every 10 minutes.
 */
export async function advanceDemo(now = new Date(), opts: { watched?: boolean } = {}) {
  const ids = await demoTenantIds();
  if (!ids.length) return 0;
  const nowMs = now.getTime();
  const rows = await db.select({
    t: { id: schema.trips.id, tenantId: schema.trips.tenantId, vehicleId: schema.trips.vehicleId, routeId: schema.trips.routeId, status: schema.trips.status, scheduledAt: schema.trips.scheduledAt, departedAt: schema.trips.departedAt, arrivedAt: schema.trips.arrivedAt },
    mins: schema.routes.expectedMinutes, origin: schema.routes.origin, destination: schema.routes.destination,
  })
    .from(schema.trips).innerJoin(schema.routes, eq(schema.routes.id, schema.trips.routeId))
    .where(and(inArray(schema.trips.tenantId, ids), inArray(schema.trips.status, ["boarding", "departed", "arrived"])));
  const needPath = rows.filter(({ t }) => (t.status === "boarding" && t.scheduledAt.getTime() <= nowMs) || t.status === "departed").map(({ t }) => t.routeId);
  const paths = needPath.length ? await routePaths(needPath) : new Map<string, LngLat[]>();
  // Someone has a map open: a position row every tick so vehicles can drive and replay stays smooth. Unwatched: thinned.
  const writeHistory = opts.watched === true || nowMs - lastHistoryAt >= HISTORY_EVERY_MS;
  const posRows: (typeof schema.positions.$inferInsert)[] = [];
  const busy = new Set(rows.filter((r) => r.t.status !== "arrived").map((r) => r.t.vehicleId));
  let moved = 0;
  const updates: Promise<unknown>[] = [];
  const moves: { id: string; lat: number; lon: number; hd: number; sp: number; pr: number }[] = [];
  // Scheduled demo departures: start boarding 20 minutes before departure when the vehicle is free, otherwise post a delay.
  const due = await db.select({ id: schema.trips.id, vehicleId: schema.trips.vehicleId, scheduledAt: schema.trips.scheduledAt, delayedUntil: schema.trips.delayedUntil }).from(schema.trips).where(and(inArray(schema.trips.tenantId, ids), eq(schema.trips.status, "scheduled"), lt(schema.trips.scheduledAt, new Date(nowMs + 20 * 60_000))));
  for (const t of due) {
    const at = t.delayedUntil ?? t.scheduledAt;
    if (at.getTime() > nowMs + 20 * 60_000) continue;
    if (!busy.has(t.vehicleId)) { busy.add(t.vehicleId); updates.push(db.update(schema.trips).set({ status: "boarding", scheduledAt: at.getTime() < nowMs ? new Date(nowMs + 10 * 60_000) : at }).where(eq(schema.trips.id, t.id))); }
    else if (!t.delayedUntil || t.delayedUntil.getTime() < nowMs) updates.push(db.update(schema.trips).set({ delayedUntil: new Date(Math.max(nowMs, t.scheduledAt.getTime()) + 45 * 60_000), delayReason: "Vehicle not ready" }).where(eq(schema.trips.id, t.id)));
  }
  for (const { t, mins, origin, destination } of rows) {
    const p = paths.get(t.routeId) ?? [];
    if (t.status === "boarding" && t.scheduledAt.getTime() <= nowMs) {
      if (!p.length) continue;
      updates.push((async () => {
        const moved = await db.update(schema.trips).set({ status: "departed", departedAt: now, progress: 0, lastLat: p[0][1], lastLon: p[0][0], lastFixAt: now })
          .where(and(eq(schema.trips.id, t.id), eq(schema.trips.status, "boarding"))).returning({ id: schema.trips.id });
        if (moved.length) await recordRevenueShares(t.id).catch((e) => console.error("[demo] revenue shares", t.id, e));
      })());
      continue;
    }
    if (t.status === "departed" && t.departedAt) {
      if (!p.length) continue;
      const durMs = mins * 60_000 / paceOf(t.id);
      const f = (nowMs - t.departedAt.getTime()) / durMs;
      if (f >= 1) {
        const end = p[p.length - 1];
        updates.push(db.update(schema.trips).set({ status: "arrived", arrivedAt: now, progress: 1, lastLat: end[1], lastLon: end[0], lastFixAt: now, lastSpeedKph: 0 }).where(eq(schema.trips.id, t.id)));
        continue;
      }
      const pos = pointAlong(p, f), ahead = pointAlong(p, Math.min(1, f + 0.005));
      const speed = Math.round(66 + hash01(t.id + Math.floor(nowMs / 60_000)) * 34), hd = bearing(pos, ahead);
      moves.push({ id: t.id, lat: pos[1], lon: pos[0], hd, sp: speed, pr: f });
      if (writeHistory) posRows.push({ vehicleId: t.vehicleId, tripId: t.id, at: now, lat: pos[1], lon: pos[0], speedKph: speed, heading: hd, source: "demo" });
      moved++;
      continue;
    }
    if (t.status === "arrived" && t.arrivedAt && nowMs - t.arrivedAt.getTime() > 4 * 60_000 && !busy.has(t.vehicleId)) {
      // Turn the vehicle around on the operator's return route.
      const [back] = await db.select().from(schema.routes).where(and(eq(schema.routes.tenantId, t.tenantId), eq(schema.routes.origin, destination), eq(schema.routes.destination, origin))).limit(1);
      if (!back) continue;
      busy.add(t.vehicleId);
      const [code] = await uniqueCodes(1);
      const [park] = await db.select({ id: schema.parks.id }).from(schema.parks).where(and(eq(schema.parks.tenantId, t.tenantId), sql`${schema.parks.name} like ${"%, " + back.origin}`)).limit(1);
      updates.push(db.insert(schema.trips).values({ tenantId: t.tenantId, vehicleId: t.vehicleId, routeId: back.id, parkId: park?.id ?? null, code, status: "boarding", scheduledAt: new Date(nowMs + (1 + hash01(code) * 3) * 60_000), progress: 0 }));
    }
  }
  await Promise.all(updates);
  // All moving trips in one statement (was one UPDATE per trip per tick).
  for (let i = 0; i < moves.length; i += 400) {
    const chunk = moves.slice(i, i + 400);
    await db.execute(sql`update trips as t set last_lat = v.lat, last_lon = v.lon, last_heading = v.hd, last_speed_kph = v.sp, last_fix_at = ${now.toISOString()}::timestamptz,
      progress = v.pr, off_route_m = 15, stopped_since = null
      from (values ${sql.join(chunk.map((m) => sql`(${m.id}::uuid, ${m.lat}::float8, ${m.lon}::float8, ${m.hd}::float8, ${m.sp}::float8, ${m.pr}::float8)`), sql`, `)}) as v(id, lat, lon, hd, sp, pr)
      where t.id = v.id`);
  }
  if (posRows.length) { lastHistoryAt = nowMs; await db.insert(schema.positions).values(posRows); }
  // Keep simulated history to the replay window (SIM_HISTORY_HOURS, default 24), and drop finished simulated trips after
  // the same time so the tables stay small but map replay still has something to play back.
  if (nowMs - lastPruneAt >= PRUNE_EVERY_MS) {
    lastPruneAt = nowMs;
    const keepMs = SIM_HISTORY_HOURS() * 3_600_000;
    const vIds = db.select({ id: schema.vehicles.id }).from(schema.vehicles).where(inArray(schema.vehicles.tenantId, ids));
    await db.delete(schema.positions).where(and(inArray(schema.positions.vehicleId, vIds), lt(schema.positions.at, new Date(nowMs - Math.max(keepMs, ((await PUBLIC_DELAY()) + 60) * 60_000)))));
    const oldTrips = db.select({ id: schema.trips.id }).from(schema.trips).where(and(inArray(schema.trips.tenantId, ids), eq(schema.trips.status, "arrived"), lt(schema.trips.arrivedAt, new Date(nowMs - Math.max(3 * 3_600_000, keepMs)))));
    // Incidents keep their history when the simulated trip is removed.
    await db.update(schema.incidents).set({ tripId: null }).where(inArray(schema.incidents.tripId, oldTrips));
    await db.delete(schema.trips).where(inArray(schema.trips.id, oldTrips));
  }
  // New return legs and scheduled departures that just started boarding arrive with no passengers; fill them now.
  await fillEmptyDemoManifests();
  return moved;
}
