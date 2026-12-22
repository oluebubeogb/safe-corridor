import { createHash } from "crypto";
import { db, schema } from "@/db";
import { and, asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { SEVERITY, settingsOf, nextEscalation, type Trigger } from "./rules";
import { TRIGGER_LABEL, type ReportedBy } from "./incidentMeta";
export type { Trigger };
import { decrypt } from "./crypto";
import { enqueue } from "./sms";
import { nearestTown } from "./towns";
import { getSettings } from "./settings";

const ACTIVE = ["open", "acknowledged", "confirmed"] as const;

export { TRIGGER_LABEL, MANUAL_TRIGGERS, REPORTED_BY, REPORTED_BY_LABEL, type ReportedBy } from "./incidentMeta";

/** Key-sorted JSON so the hash survives Postgres jsonb re-ordering keys. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonical(o[k])).join(",") + "}";
}

function chainHash(prev: string, e: { incidentId: string; type: string; actorUserId: string | null; note: string | null; data: unknown; at: string }) {
  return createHash("sha256").update(prev + "|" + canonical(e)).digest("hex");
}

export async function appendEvent(incidentId: string, type: string, actorUserId: string | null, note?: string | null, data?: unknown, when?: Date) {
  const [last] = await db.select({ hash: schema.incidentEvents.hash }).from(schema.incidentEvents)
    .where(eq(schema.incidentEvents.incidentId, incidentId)).orderBy(desc(schema.incidentEvents.id)).limit(1);
  const prevHash = last?.hash ?? "genesis";
  const at = when ?? new Date();
  const clean = data == null ? null : JSON.parse(JSON.stringify(data));
  const payload = { incidentId, type, actorUserId, note: note ?? null, data: clean, at: at.toISOString() };
  await db.insert(schema.incidentEvents).values({ incidentId, type, actorUserId, note: note ?? null, data: clean, at, prevHash, hash: chainHash(prevHash, payload) });
}

/** Re-computes the hash chain. False means a row was edited or removed after the fact. */
export async function verifyChain(incidentId: string) {
  const rows = await db.select().from(schema.incidentEvents).where(eq(schema.incidentEvents.incidentId, incidentId)).orderBy(asc(schema.incidentEvents.id));
  let prev = "genesis";
  for (const r of rows) {
    const h = chainHash(prev, { incidentId, type: r.type, actorUserId: r.actorUserId, note: r.note, data: r.data, at: r.at.toISOString() });
    if (r.prevHash !== prev || r.hash !== h) return false;
    prev = r.hash;
  }
  return true;
}

async function tenantHasOperators(tenantId: string) {
  const rows = await db.select({ id: schema.memberships.id }).from(schema.memberships)
    .where(and(eq(schema.memberships.tenantId, tenantId), eq(schema.memberships.role, "control_operator"))).limit(1);
  return rows.length > 0;
}

/** Which room gets a new alarm: the organisation's choice, or (auto) its own room only if it has control operators. */
export async function owningRoomFor(controlRoom: string, tenantId: string): Promise<"operator" | "central"> {
  if (controlRoom === "central") return "central";
  if (controlRoom === "own") return "operator";
  return (await tenantHasOperators(tenantId)) ? "operator" : "central";
}

/** Creates an incident, or adds to the open one for the same trip and trigger (no duplicate alarms). */
export async function raiseIncident(a: { tripId: string | null; vehicleId: string; tenantId: string; trigger: Trigger; lat?: number | null; lon?: number | null; data?: Record<string, unknown>; actorUserId?: string | null; silent?: boolean; severity?: "low" | "medium" | "high"; description?: string | null }) {
  const conds = [eq(schema.incidents.vehicleId, a.vehicleId), eq(schema.incidents.trigger, a.trigger), inArray(schema.incidents.status, [...ACTIVE])];
  const [existing] = await db.select().from(schema.incidents).where(and(...conds)).limit(1);
  if (existing) {
    await appendEvent(existing.id, "repeat", a.actorUserId ?? null, "Trigger fired again", { ...a.data, lat: a.lat, lon: a.lon });
    return { incident: existing, created: false };
  }
  const [tenant] = await db.select().from(schema.tenants).where(eq(schema.tenants.id, a.tenantId));
  const ps = await getSettings();
  const s = settingsOf(tenant?.settings, ps.defaultAckSeconds);
  const owningRoom = await owningRoomFor(tenant?.controlRoom ?? "auto", a.tenantId);
  const silent = a.silent ?? (a.trigger === "duress" || a.trigger === "panic");
  const [inc] = await db.insert(schema.incidents).values({
    tenantId: a.tenantId, tripId: a.tripId, vehicleId: a.vehicleId, trigger: a.trigger, severity: a.severity ?? SEVERITY[a.trigger],
    silent, owningRoom, ackDeadline: new Date(Date.now() + s.ackSeconds * 1000), lat: a.lat ?? null, lon: a.lon ?? null, description: a.description ?? null,
  }).returning();
  await appendEvent(inc.id, "raised", a.actorUserId ?? null, TRIGGER_LABEL[a.trigger], { ...a.data, owningRoom, lat: a.lat, lon: a.lon });
  await afterIncident(inc.id, true);
  return { incident: inc, created: true };
}

async function getIncident(id: string) {
  const [i] = await db.select().from(schema.incidents).where(eq(schema.incidents.id, id));
  if (!i) throw new Error("Incident not found");
  return i;
}

export async function acknowledge(id: string, userId: string) {
  const i = await getIncident(id);
  if (i.status !== "open") return i;
  await db.update(schema.incidents).set({ status: "acknowledged", ackAt: new Date(), assignedUserId: userId }).where(eq(schema.incidents.id, id));
  await appendEvent(id, "acknowledged", userId, null);
  return getIncident(id);
}

export async function confirm(id: string, userId: string, note?: string) {
  const i = await getIncident(id);
  if (!["open", "acknowledged"].includes(i.status)) return i;
  await db.update(schema.incidents).set({ status: "confirmed", confirmedAt: new Date(), ackAt: i.ackAt ?? new Date(), assignedUserId: i.assignedUserId ?? userId, legalHold: true }).where(eq(schema.incidents.id, id));
  await appendEvent(id, "confirmed", userId, note ?? null);
  await notifyNextOfKin(id, userId);
  await afterIncident(id, false);
  return getIncident(id);
}

/** Follow-ups that must never break raising an alarm: live push, proximity warnings, automatic agency feed, Smart SOS. */
async function afterIncident(id: string, fresh: boolean) {
  try { const { publishLive } = await import("./bus"); await publishLive("incident", { incidentId: id }); } catch (e) { console.error("[incident] live push failed", e); }
  try { const { runProximity } = await import("./proximity"); await runProximity(id, { force: true }); } catch (e) { console.error("[incident] proximity failed", e); }
  if (fresh) { try { const { autoFeedAgencies } = await import("./agency"); await autoFeedAgencies(id); } catch (e) { console.error("[incident] agency feed failed", e); }
  // Smart SOS: open a live session for SOS triggers (panic, duress, passenger panic). Skipped when not configured.
  try { const { ensureForIncident } = await import("./smartsos"); await ensureForIncident(id); } catch (e) { console.error("[incident] smart sos failed", e); }
}
}

/** Next of kin are contacted only for a confirmed emergency, with a calm message and no live location. */
export async function notifyNextOfKin(id: string, actorUserId: string | null) {
  const i = await getIncident(id);
  if (!i.tripId) return 0;
  const [trip] = await db.select({ code: schema.trips.code, kind: schema.trips.kind, tenantName: schema.tenants.name, phone: schema.tenants.phone }).from(schema.trips)
    .innerJoin(schema.tenants, eq(schema.tenants.id, schema.trips.tenantId)).where(eq(schema.trips.id, i.tripId));
  const pax = await db.select().from(schema.passengers).where(and(eq(schema.passengers.tripId, i.tripId), notInArray(schema.passengers.boardingStatus, ["no_show"])));
  let n = 0;
  for (const p of pax) {
    const nok = decrypt(p.nokPhoneEnc);
    if (!nok) continue;
    const name = decrypt(p.nameEnc).split(" ")[0] || "your relative";
    await enqueue({
      to: nok, purpose: "nok_emergency", incidentId: id,
      body: trip?.kind === "private"
        ? `Safe Corridor: private journey ${trip.code} with ${name} has an emergency. Responders are on it. Emergency: 112.`
        : `Safe Corridor: ${trip?.tenantName ?? "transport"} trip ${trip?.code ?? ""} with ${name} has an emergency. Responders are on it. Enquiries: ${trip?.phone ?? "the operator"}.`,
    });
    n++;
  }
  await appendEvent(id, "nok_notified", actorUserId, `${n} next-of-kin contact(s) messaged`, { count: n });
  return n;
}

export async function falseAlarm(id: string, userId: string, reason: string) {
  await db.update(schema.incidents).set({ status: "false_alarm", closedAt: new Date(), outcome: reason, ackAt: new Date() }).where(eq(schema.incidents.id, id));
  await appendEvent(id, "false_alarm", userId, reason);
  try { const { endForIncident } = await import("./smartsos"); await endForIncident(id, { by: "false alarm", actorUserId: userId }); } catch (e) { console.error("[incident] smart sos end failed", e); }
}

export async function handoff(id: string, agencyTenantId: string, userId: string, note?: string) {
  const i = await getIncident(id);
  const [ag] = await db.select().from(schema.tenants).where(and(eq(schema.tenants.id, agencyTenantId), eq(schema.tenants.type, "agency")));
  if (!ag) throw new Error("Agency not found");
  await db.insert(schema.agencyGrants).values({ incidentId: id, agencyTenantId, grantedBy: userId, expiresAt: new Date(Date.now() + 48 * 3_600_000) }).onConflictDoNothing();
  await db.update(schema.incidents).set({ agencyTenantId }).where(eq(schema.incidents.id, id));
  const where = i.lat != null && i.lon != null ? nearestTown([i.lon, i.lat]) : null;
  await appendEvent(id, "agency_handoff", userId, note ?? `Handed to ${ag.name}`, { agency: ag.name, near: where ? `${where.name}, ${where.state}` : null });
  if (ag.phone) await enqueue({ to: ag.phone, purpose: "agency_handoff", incidentId: id, body: `Safe Corridor incident ${id.slice(0, 8)} handed to ${ag.name}${where ? ` near ${where.name}` : ""}. Open the agency room.` });
  try { const { queueAgencyIntegrations } = await import("./integrations"); await queueAgencyIntegrations(id, agencyTenantId); } catch (e) { console.error("[incident] external platform queue failed", e); }
}

export async function closeIncident(id: string, userId: string, outcome: string) {
  await db.update(schema.incidents).set({ status: "closed", closedAt: new Date(), outcome }).where(eq(schema.incidents.id, id));
  await appendEvent(id, "closed", userId, outcome);
  try { const { endForIncident } = await import("./smartsos"); await endForIncident(id, { by: "incident closed", actorUserId: userId }); } catch (e) { console.error("[incident] smart sos end failed", e); }
}

export async function addNote(id: string, userId: string, note: string) { await appendEvent(id, "note", userId, note); }

/** Worker step: climb the escalation ladder for unacknowledged incidents. */
export async function runEscalations(now = new Date()) {
  const open = await db.select({ i: schema.incidents, settings: schema.tenants.settings, phone: schema.tenants.phone, tenantName: schema.tenants.name })
    .from(schema.incidents).innerJoin(schema.tenants, eq(schema.tenants.id, schema.incidents.tenantId)).where(eq(schema.incidents.status, "open"));
  let n = 0;
  const ps = await getSettings();
  for (const row of open) {
    const step = nextEscalation(row.i, now, settingsOf(row.settings, ps.defaultAckSeconds).ackSeconds, ps);
    if (!step) continue;
    await db.update(schema.incidents).set({ escalationLevel: step.level, ackDeadline: step.nextDeadline, owningRoom: step.action === "escalate_central" ? "central" : row.i.owningRoom }).where(eq(schema.incidents.id, row.i.id));
    if (step.action === "escalate_central") await appendEvent(row.i.id, "escalated", null, "Not acknowledged in time. Central 24/7 room now owns this incident.");
    else {
      await appendEvent(row.i.id, step.action === "page_managers" ? "paged_managers" : "reminder", null, step.action === "page_managers" ? "Still not acknowledged. Duty managers paged." : "Still not acknowledged. Reminder sent.");
      if (row.phone) await enqueue({ to: row.phone, purpose: "page_manager", incidentId: row.i.id, body: `Safe Corridor ALERT for ${row.tenantName}: ${TRIGGER_LABEL[row.i.trigger]} not acknowledged. Open the control room now.` });
    }
    n++;
  }
  return n;
}

/** Staff-logged incident. Uses the same creation path as device alarms (ack deadline, escalation, hash chain). */
export async function raiseManual(a: {
  tripId: string; trigger: Trigger; reportedBy: ReportedBy; description?: string | null;
  reporterPhone?: string | null; actorUserId: string; lat?: number | null; lon?: number | null;
}) {
  const { encrypt } = await import("./crypto");
  const [trip] = await db.select().from(schema.trips).where(eq(schema.trips.id, a.tripId));
  if (!trip) throw new Error("Trip not found");
  const r = await raiseIncident({
    tripId: trip.id, vehicleId: trip.vehicleId, tenantId: trip.tenantId, trigger: a.trigger,
    lat: a.lat ?? trip.lastLat, lon: a.lon ?? trip.lastLon, actorUserId: a.actorUserId, silent: false, description: a.description ?? null,
    data: { reportedBy: a.reportedBy, description: a.description ?? null, manual: true },
  });
  if (r.created) {
    await db.update(schema.incidents).set({
      reportedBy: a.reportedBy,
      reporterPhoneEnc: a.reporterPhone ? encrypt(a.reporterPhone) : null,
      description: a.description ?? null,
    }).where(eq(schema.incidents.id, r.incident.id));
  }
  return r;
}

/** Worker rule: a departed trip that has gone well past its expected time, and has not arrived, raises an overdue incident. */
export async function runOverdue(now = new Date()) {
  const { overduePercent } = await getSettings();
  // Only trips already past their limit come back (usually none), instead of every trip on the road on every tick.
  const rows = await db.select({
    t: { id: schema.trips.id, vehicleId: schema.trips.vehicleId, tenantId: schema.trips.tenantId, departedAt: schema.trips.departedAt, lastLat: schema.trips.lastLat, lastLon: schema.trips.lastLon },
    expected: schema.routes.expectedMinutes,
  }).from(schema.trips)
    .innerJoin(schema.routes, eq(schema.routes.id, schema.trips.routeId))
    .where(and(eq(schema.trips.status, "departed"), eq(schema.trips.kind, "operator"),
      sql`${schema.trips.departedAt} + (${schema.routes.expectedMinutes} * ${overduePercent}::float8 / 100) * interval '1 minute' <= ${now.toISOString()}::timestamptz`));
  let n = 0;
  // Private trips have their own rule (expected arrival + grace, and no signal): runPrivateTrips in lib/privateTrips.
  for (const { t, expected } of rows) {
    if (!t.departedAt || !expected) continue;
    const due = t.departedAt.getTime() + expected * (overduePercent / 100) * 60_000;
    if (now.getTime() < due) continue;
    const r = await raiseIncident({
      tripId: t.id, vehicleId: t.vehicleId, tenantId: t.tenantId, trigger: "overdue",
      lat: t.lastLat, lon: t.lastLon, silent: false,
      data: { expectedMinutes: expected, overduePercent, departedAt: t.departedAt.toISOString() },
    });
    if (r.created) n++;
  }
  return n;
}
