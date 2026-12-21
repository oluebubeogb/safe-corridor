import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import type { Viewer } from "./auth";
import { agencyIds } from "./permissions";
import { appendEvent, TRIGGER_LABEL } from "./incidents";
import { enqueue } from "./sms";
import { getSettings } from "./settings";
import { nearestTown } from "./towns";
import type { Trigger } from "./rules";

export const AGENCY_KINDS = { nscdc: "NSCDC", police: "Nigeria Police", frsc: "FRSC", nema: "NEMA", other: "Other agency" } as const;
export type AgencyKind = keyof typeof AGENCY_KINDS;

/**
 * Automatic agency alert feed (client doc): security alerts go to Police and NSCDC; crashes to FRSC and NEMA; missing passengers to Police.
 * Only high-severity incidents feed automatically, and only to commands covering the incident's state (or national commands).
 * Each feed is an ordinary incident-scoped grant (48 h), so manifests still open only during that incident.
 */
export const FEED: Partial<Record<Trigger, AgencyKind[]>> = {
  panic: ["police", "nscdc"], duress: ["police", "nscdc"], passenger_panic: ["police", "nscdc"], security: ["police", "nscdc"],
  crash: ["frsc", "nema"], accident: ["frsc", "nema"], missing_passenger: ["police"], tamper: ["police"], signal_loss: ["nscdc"],
};

export function feedTargets<A extends { id: string; agencyKind: string | null; coverageStates: string[] }>(trigger: string, severity: string, state: string | null, agencies: A[]): A[] {
  if (severity !== "high") return [];
  const kinds = FEED[trigger as Trigger] ?? [];
  return agencies.filter((a) => a.agencyKind && kinds.includes(a.agencyKind as AgencyKind) && (!a.coverageStates?.length || (!!state && a.coverageStates.map((s) => s.toLowerCase()).includes(state.toLowerCase()))));
}

export async function autoFeedAgencies(incidentId: string) {
  const [i] = await db.select().from(schema.incidents).where(eq(schema.incidents.id, incidentId));
  if (!i) return 0;
  // FRSC critical corridors are always covered: alarms there go to FRSC straight away (government convoys keep their own room).
  const corridor = await incidentCorridor(i);
  if (corridor && i.frscCorridor !== corridor.key) await db.update(schema.incidents).set({ frscCorridor: corridor.key }).where(eq(schema.incidents.id, incidentId));
  const autoFeed = (await getSettings()).agencyAutoFeed;
  if (!autoFeed && !corridor) return 0;
  const town = i.lat != null && i.lon != null ? nearestTown([i.lon, i.lat]) : null;
  const agencies = await db.select().from(schema.tenants).where(and(eq(schema.tenants.type, "agency"), eq(schema.tenants.status, "active")));
  const targets = autoFeed ? feedTargets(i.trigger, i.severity, town?.state ?? null, agencies) : [];
  if (corridor) for (const a of agencies) if (a.agencyKind === "frsc" && !targets.some((t) => t.id === a.id)) targets.push(a);
  let n = 0;
  const fed: string[] = [];
  for (const a of targets) {
    const ins = await db.insert(schema.agencyGrants).values({ incidentId, agencyTenantId: a.id, grantedBy: null, source: "auto", expiresAt: new Date(Date.now() + 48 * 3_600_000) }).onConflictDoNothing().returning();
    if (!ins.length) continue;
    n++;
    fed.push(a.id);
    if (!i.agencyTenantId) await db.update(schema.incidents).set({ agencyTenantId: a.id }).where(eq(schema.incidents.id, incidentId));
    const onCorridor = corridor && a.agencyKind === "frsc" ? ` (FRSC critical corridor ${corridor.n}: ${corridor.name})` : "";
    await appendEvent(incidentId, "agency_feed", null, `Automatic alert to ${a.name}${onCorridor}`, { agency: a.name, kind: a.agencyKind, near: town ? `${town.name}, ${town.state}` : null, corridor: corridor?.key ?? null });
    if (a.phone) await enqueue({ to: a.phone, purpose: "agency_feed", incidentId, body: `Safe Corridor ${TRIGGER_LABEL[i.trigger as Trigger]} (${i.severity})${town ? ` near ${town.name}, ${town.state}` : ""}${corridor ? ` on critical corridor ${corridor.n}` : ""}. Ref ${incidentId.slice(0, 8)}. Open the agency room.` });
  }
  // Queue the same incident for any external platform this agency runs (for example the NPF ERP). The worker posts it.
  for (const agencyId of fed) {
    try { const { queueAgencyIntegrations } = await import("./integrations"); await queueAgencyIntegrations(incidentId, agencyId); }
    catch (e) { console.error("[agency] external platform queue failed", e); }
  }
  return n;
}

/** The FRSC critical corridor an alarm is on: its position first, else its trip's route. Never for government convoys. */
export async function incidentCorridor(i: { lat: number | null; lon: number | null; tripId: string | null }) {
  const { corridorAt, routeCorridor } = await import("./frsc/corridors");
  let path: [number, number][] | null = null;
  if (i.tripId) {
    const [t] = await db.select({ convoyId: schema.trips.convoyId, path: schema.routes.path }).from(schema.trips).innerJoin(schema.routes, eq(schema.routes.id, schema.trips.routeId)).where(eq(schema.trips.id, i.tripId));
    if (t?.convoyId) return null;
    path = (t?.path as [number, number][] | undefined) ?? null;
  }
  if (i.lat != null && i.lon != null) { const c = corridorAt([i.lon, i.lat]); if (c) return c; }
  return path ? routeCorridor(path) : null;
}

const sqlAgencyName = sql<string>`(select name from tenants a where a.id = ${schema.agencyGrants.agencyTenantId})`;

/** Incidents shared with this agency officer (live grants only). */
export async function agencyIncidents(v: Viewer) {
  const ag = agencyIds(v);
  if (!ag.length) return [];
  return db.select({ g: schema.agencyGrants, i: schema.incidents, plate: schema.vehicles.plate, operator: schema.tenants.name, agency: sqlAgencyName })
    .from(schema.agencyGrants).innerJoin(schema.incidents, eq(schema.incidents.id, schema.agencyGrants.incidentId))
    .innerJoin(schema.vehicles, eq(schema.vehicles.id, schema.incidents.vehicleId)).innerJoin(schema.tenants, eq(schema.tenants.id, schema.incidents.tenantId))
    .where(and(inArray(schema.agencyGrants.agencyTenantId, ag), gt(schema.agencyGrants.expiresAt, new Date()))).orderBy(desc(schema.incidents.createdAt)).limit(100);
}

async function grantFor(v: Viewer, incidentId: string) {
  const ag = agencyIds(v);
  if (!ag.length) return null;
  const [g] = await db.select().from(schema.agencyGrants).where(and(eq(schema.agencyGrants.incidentId, incidentId), inArray(schema.agencyGrants.agencyTenantId, ag), gt(schema.agencyGrants.expiresAt, new Date())));
  return g ?? null;
}

export async function agencyAcknowledge(v: Viewer, incidentId: string) {
  const g = await grantFor(v, incidentId);
  if (!g) return { error: "This incident is not shared with your agency." };
  if (g.ackAt) return { ok: "Already acknowledged." };
  await db.update(schema.agencyGrants).set({ ackAt: new Date(), ackBy: v.user.id }).where(and(eq(schema.agencyGrants.incidentId, incidentId), eq(schema.agencyGrants.agencyTenantId, g.agencyTenantId)));
  const [a] = await db.select({ name: schema.tenants.name }).from(schema.tenants).where(eq(schema.tenants.id, g.agencyTenantId));
  await appendEvent(incidentId, "agency_ack", v.user.id, `${a?.name ?? "Agency"} acknowledged`);
  return { ok: "Acknowledged." };
}

export async function dispatchUnit(v: Viewer, incidentId: string, unit: string, etaMin: number | null, notes: string | null) {
  const g = await grantFor(v, incidentId);
  if (!g) return { error: "This incident is not shared with your agency." };
  const u = unit.trim().slice(0, 80);
  if (u.length < 2) return { error: "Name the unit (e.g. Patrol 3, Lokoja division)." };
  const [d] = await db.insert(schema.dispatches).values({ incidentId, agencyTenantId: g.agencyTenantId, unit: u, etaMin, notes: notes?.slice(0, 300) || null, createdBy: v.user.id }).returning();
  if (!g.ackAt) await agencyAcknowledge(v, incidentId);
  await appendEvent(incidentId, "dispatch", v.user.id, `Dispatched ${u}${etaMin ? `, ETA ${etaMin} min` : ""}`, { dispatchId: d.id, unit: u, etaMin });
  return { ok: `${u} dispatched.` };
}

export async function updateDispatch(v: Viewer, dispatchId: string, status: "on_scene" | "cleared") {
  const [d] = await db.select().from(schema.dispatches).where(eq(schema.dispatches.id, dispatchId));
  if (!d || !(await grantFor(v, d.incidentId)) && !v.isSuperAdmin) return { error: "Not allowed." };
  await db.update(schema.dispatches).set({ status, updatedAt: new Date() }).where(eq(schema.dispatches.id, dispatchId));
  await appendEvent(d.incidentId, "dispatch_update", v.user.id, `${d.unit}: ${status.replace("_", " ")}`);
  return { ok: "Updated." };
}

/** Comms thread: hash-chained incident events of type "comms", readable by everyone who can open the incident. */
export async function postComms(v: Viewer, incidentId: string, body: string, canOperate: boolean) {
  const text = body.trim().slice(0, 1000);
  if (!text) return { error: "Write a message." };
  const g = await grantFor(v, incidentId);
  if (!g && !canOperate) return { error: "Not allowed." };
  const from = g ? (await db.select({ name: schema.tenants.name }).from(schema.tenants).where(eq(schema.tenants.id, g.agencyTenantId)))[0]?.name : "Control room";
  await appendEvent(incidentId, "comms", v.user.id, text, { from });
  return { ok: "Posted." };
}

export async function dispatchesFor(incidentId: string) {
  return db.select({ d: schema.dispatches, agency: schema.tenants.name }).from(schema.dispatches).innerJoin(schema.tenants, eq(schema.tenants.id, schema.dispatches.agencyTenantId)).where(and(eq(schema.dispatches.incidentId, incidentId), eq(schema.dispatches.kind, "agency"))).orderBy(desc(schema.dispatches.createdAt));
}
export async function grantsFor(incidentId: string) {
  return db.select({ g: schema.agencyGrants, agency: schema.tenants.name, kind: schema.tenants.agencyKind }).from(schema.agencyGrants).innerJoin(schema.tenants, eq(schema.tenants.id, schema.agencyGrants.agencyTenantId)).where(eq(schema.agencyGrants.incidentId, incidentId));
}

/** True while one of the viewer's agencies holds a live grant for this incident (manual handoff or automatic feed). */
export async function agencyGranted(v: Viewer, incidentId: string) {
  const ag = agencyIds(v);
  if (!ag.length) return false;
  const g = await db.select({ id: schema.agencyGrants.incidentId }).from(schema.agencyGrants)
    .where(and(eq(schema.agencyGrants.incidentId, incidentId), inArray(schema.agencyGrants.agencyTenantId, ag), gt(schema.agencyGrants.expiresAt, new Date())));
  return g.length > 0;
}
