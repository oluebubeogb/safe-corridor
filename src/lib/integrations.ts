import { randomUUID } from "crypto";
import { and, eq, lte, lt } from "drizzle-orm";
import { db, schema } from "@/db";
import { decrypt } from "./crypto";
import { appendEvent } from "./incidents";
import { TRIGGER_LABEL } from "./incidentMeta";
import { nearestTown, TOWNS } from "./towns";
import type { Trigger } from "./rules";

/**
 * Outbound incident dispatch to agencies that run their own external platform.
 * An agency tenant can have one or more targets (one per command scope, for example one NPF bearer token per state command).
 * When an incident is shared with that agency (automatic feed or manual handoff), it is queued once per matching target and
 * posted by the worker. The external ID is stable ("sc-" + incident id) and the exact same JSON is reused on retries, so the
 * remote platform can treat a repeated request as the same incident. No passenger names, phones, NIN, payment or manifest are sent.
 */

export type IntegrationProvider = "npf" | "webhook";
export const INTEGRATION_PROVIDERS: Record<IntegrationProvider, string> = {
  npf: "Nigeria Police (NPF ERP)",
  webhook: "Other agency platform (webhook)",
};
/** NPF partner intake path (append to the API origin). */
export const NPF_INTAKE_PATH = "/integrations/v1/incidents";

export type OutCategory = "SECURITY" | "CRASH" | "MEDICAL" | "FIRE" | "MISSING_PERSON" | "OTHER";
export type OutSeverity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

/** Safe Corridor trigger -> category used by NPF and other agency platforms. */
export function categoryForTrigger(trigger: string): OutCategory {
  switch (trigger) {
    case "panic": case "duress": case "passenger_panic": case "security": case "tamper": case "signal_loss":
      return "SECURITY";
    case "crash": case "accident":
      return "CRASH";
    case "missing_passenger":
      return "MISSING_PERSON";
    default:
      return "OTHER";
  }
}

/** Safe Corridor has low, medium and high; NPF also has CRITICAL. High stays HIGH (police P2), not CRITICAL (P1). */
export function severityFor(severity: string): OutSeverity {
  return severity === "high" ? "HIGH" : severity === "medium" ? "MEDIUM" : "LOW";
}

/** Stable ID the remote platform sees for this incident. Reused on every retry; always under the 120-character limit. */
export const externalIncidentId = (incidentId: string) => `sc-${incidentId}`;

/** Validates a platform address. HTTPS only (HTTP only for localhost). For NPF the API origin is stored; the intake path is added. */
export function normalizeIntegrationUrl(raw: string, provider: IntegrationProvider): { ok: true; value: string } | { ok: false; error: string } {
  const s = raw.trim();
  if (!s) return { ok: false, error: provider === "npf" ? "Enter the NPF API address, e.g. https://api.npf.beuden.com.ng" : "Enter the platform URL." };
  let u: URL;
  try { u = new URL(s); } catch { return { ok: false, error: "That is not a valid URL." }; }
  const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return { ok: false, error: "Use an HTTPS address." };
  if (u.username || u.password) return { ok: false, error: "Keep credentials out of the URL. Put the token in the token field." };
  if (provider === "npf") {
    const path = u.pathname.replace(/\/+$/, "").replace(/\/integrations\/v1\/incidents$/i, "");
    return { ok: true, value: u.origin + path };
  }
  u.hash = "";
  return { ok: true, value: u.toString() };
}

/** Full URL the worker posts to. */
export function integrationEndpoint(ig: { provider: string; baseUrl: string }): string {
  if (ig.provider === "npf") return `${ig.baseUrl.replace(/\/+$/, "")}${NPF_INTAKE_PATH}`;
  return ig.baseUrl;
}

/**
 * Which incidents a target covers: "state" (listed state), "national" (no states listed; for NPF, FCT also means the
 * national command scope), or null (not covered).
 */
export function integrationCoverage(ig: { provider: string; coverageStates?: string[] | null }, state: string | null): "state" | "national" | null {
  const cov = (ig.coverageStates ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!cov.length) return "national";
  if (ig.provider === "npf" && cov.includes("fct")) return "national";
  if (state && cov.includes(state.trim().toLowerCase())) return "state";
  return null;
}

/** Targets for an incident: state-specific targets win; if none match, national targets are used. Inactive targets are ignored. */
export function selectIntegrations<T extends { provider: string; coverageStates?: string[] | null; active?: boolean }>(list: T[], state: string | null): T[] {
  const matched = list
    .filter((x) => x.active !== false)
    .map((ig) => ({ ig, level: integrationCoverage(ig, state) }))
    .filter((x): x is { ig: T; level: "state" | "national" } => x.level !== null);
  const specific = matched.filter((x) => x.level === "state").map((x) => x.ig);
  return specific.length ? specific : matched.map((x) => x.ig);
}

export interface IncidentLike {
  id: string; trigger: string; severity: string; status?: string; description?: string | null;
  lat: number | null; lon: number | null; createdAt?: Date | string | null;
}
export interface IncidentContext {
  operatorName?: string | null; operatorState?: string | null; plate?: string | null;
  tripCode?: string | null; routeOrigin?: string | null; routeDestination?: string | null;
  townName?: string | null; townState?: string | null;
}
export type BuiltPayload = { ok: true; payload: Record<string, unknown> } | { ok: false; error: string };

/** Police description: enough to act on, with no passenger names, phones or NIN. Always 3–2000 characters. */
export function describeIncident(i: IncidentLike, ctx: IncidentContext): string {
  const label = TRIGGER_LABEL[i.trigger as Trigger] ?? i.trigger;
  const route = ctx.routeOrigin && ctx.routeDestination ? `${ctx.routeOrigin} to ${ctx.routeDestination}` : null;
  const where = ctx.townName ? `${ctx.townName}${ctx.townState ? `, ${ctx.townState}` : ""}` : ctx.operatorState ?? null;
  const report = (i.description ?? "").trim();
  const parts = [
    `Safe Corridor alert: ${label} (${i.severity} severity).`,
    ctx.operatorName ? `Operator: ${ctx.operatorName}.` : null,
    ctx.tripCode ? `Trip ${ctx.tripCode}${route ? ` (${route})` : ""}.` : route ? `Route: ${route}.` : null,
    ctx.plate ? `Vehicle: ${ctx.plate}.` : null,
    where ? `Location: ${where}.` : null,
    report ? `Report: ${report}` : null,
    `Ref: ${i.id.slice(0, 8)}.`,
  ];
  const text = parts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  return text.length <= 2000 ? text : text.slice(0, 1999).trimEnd() + "…";
}

function addressFor(ctx: IncidentContext): string | null {
  const town = ctx.townName ? `${ctx.townName}${ctx.townState ? `, ${ctx.townState}` : ""}` : null;
  const route = ctx.routeOrigin && ctx.routeDestination ? `${ctx.routeOrigin} to ${ctx.routeDestination}` : null;
  const a = town ?? route ?? ctx.operatorState ?? null;
  return a ? a.slice(0, 300) : null;
}

/** JSON body for a platform. NPF gets only its documented fields; webhook targets get the same core plus a little context. */
export function buildIncidentPayload(i: IncidentLike, ctx: IncidentContext, provider: IntegrationProvider): BuiltPayload {
  const hasPoint = typeof i.lat === "number" && Number.isFinite(i.lat) && typeof i.lon === "number" && Number.isFinite(i.lon);
  const address = addressFor(ctx);
  if (!hasPoint && !address) return { ok: false, error: "The incident has no coordinates or address to send." };
  const payload: Record<string, unknown> = {
    externalIncidentId: externalIncidentId(i.id),
    category: categoryForTrigger(i.trigger),
    severity: severityFor(i.severity),
    description: describeIncident(i, ctx),
  };
  if (hasPoint) { payload.latitude = i.lat; payload.longitude = i.lon; }
  if (address) payload.address = address;
  payload.locationEstimated = !hasPoint;
  if (provider === "webhook") {
    payload.incidentId = i.id;
    payload.trigger = i.trigger;
    payload.status = i.status ?? "open";
    if (i.createdAt) payload.createdAt = i.createdAt instanceof Date ? i.createdAt.toISOString() : String(i.createdAt);
  }
  return { ok: true, payload };
}

/** Town used by a test incident: the first covered state, or Abuja (FCT) for national coverage. */
export function testTownFor(coverageStates?: string[] | null) {
  const first = (coverageStates ?? []).map((s) => s.trim().toLowerCase()).find(Boolean);
  const match = first ? TOWNS.find((t) => t.state.toLowerCase() === first) : undefined;
  return match ?? TOWNS.find((t) => t.name === "Abuja")!;
}

/** Test incident body: LOW/OTHER, clearly marked as a test, placed in the target's covered state. */
export function buildTestIncidentPayload(provider: string, coverageStates: string[] | null | undefined, id: string, at = new Date()): Record<string, unknown> | null {
  if (provider !== "npf" && provider !== "webhook") return null;
  const town = testTownFor(coverageStates);
  const [lon, lat] = town.at;
  const payload: Record<string, unknown> = {
    externalIncidentId: `sc-test-${id}`,
    category: "OTHER",
    severity: "LOW",
    description: `Safe Corridor TEST incident (connection check). No action is needed. Location: ${town.name}, ${town.state}. Ref: test-${id.slice(0, 8)}.`,
    latitude: lat, longitude: lon, address: `${town.name}, ${town.state}`, locationEstimated: false,
  };
  if (provider === "webhook") {
    payload.incidentId = `test-${id}`;
    payload.trigger = "other";
    payload.status = "open";
    payload.createdAt = at.toISOString();
  }
  return payload;
}

type IncidentRow = {
  id: string; tenantId: string; vehicleId: string; tripId: string | null; trigger: string; severity: string;
  status: string; description: string | null; lat: number | null; lon: number | null; createdAt: Date;
};

async function loadContext(i: IncidentRow): Promise<{ state: string | null; ctx: IncidentContext }> {
  const town = i.lat != null && i.lon != null ? nearestTown([i.lon, i.lat]) : null;
  const [op] = await db.select({ name: schema.tenants.name, state: schema.tenants.state }).from(schema.tenants).where(eq(schema.tenants.id, i.tenantId));
  const [veh] = await db.select({ plate: schema.vehicles.plate }).from(schema.vehicles).where(eq(schema.vehicles.id, i.vehicleId));
  let trip: { code: string; origin: string | null; destination: string | null } | undefined;
  if (i.tripId) {
    [trip] = await db.select({ code: schema.trips.code, origin: schema.routes.origin, destination: schema.routes.destination })
      .from(schema.trips).leftJoin(schema.routes, eq(schema.routes.id, schema.trips.routeId)).where(eq(schema.trips.id, i.tripId));
  }
  return {
    state: town?.state ?? null,
    ctx: {
      operatorName: op?.name ?? null, operatorState: op?.state ?? null, plate: veh?.plate ?? null,
      tripCode: trip?.code ?? null, routeOrigin: trip?.origin ?? null, routeDestination: trip?.destination ?? null,
      townName: town?.name ?? null, townState: town?.state ?? null,
    },
  };
}

/**
 * Queue an incident for every active platform target of an agency (state targets first; national if none).
 * Idempotent per incident and target. The worker posts pending rows and retries with backoff.
 */
export async function queueAgencyIntegrations(incidentId: string, agencyTenantId: string): Promise<number> {
  const [i] = await db.select().from(schema.incidents).where(eq(schema.incidents.id, incidentId));
  if (!i) return 0;
  const integrations = await db.select().from(schema.agencyIntegrations)
    .where(and(eq(schema.agencyIntegrations.agencyTenantId, agencyTenantId), eq(schema.agencyIntegrations.active, true)));
  if (!integrations.length) return 0;
  const { state, ctx } = await loadContext(i);
  const targets = selectIntegrations(integrations, state);
  if (!targets.length) return 0;
  let n = 0;
  for (const ig of targets) {
    const provider: IntegrationProvider | null = ig.provider === "npf" ? "npf" : ig.provider === "webhook" ? "webhook" : null;
    const built: BuiltPayload = provider ? buildIncidentPayload(i, ctx, provider) : { ok: false, error: `Unknown platform type: ${ig.provider}` };
    if (!built.ok) {
      await db.insert(schema.agencyDeliveries).values({
        incidentId, integrationId: ig.id, agencyTenantId, externalId: externalIncidentId(i.id), requestBody: {},
        status: "failed", lastError: built.error,
      }).onConflictDoNothing();
      continue;
    }
    const [row] = await db.insert(schema.agencyDeliveries).values({
      incidentId, integrationId: ig.id, agencyTenantId, externalId: externalIncidentId(i.id), requestBody: built.payload,
    }).onConflictDoNothing().returning({ id: schema.agencyDeliveries.id });
    if (row) n++;
  }
  return n;
}

const MAX_ATTEMPTS = 6;
const BACKOFF_SECONDS = [30, 120, 600, 1800, 3600, 3600];

function retryableStatus(status: number) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

async function addPostEvent(
  d: { incidentId: string }, ig: { id: string; name: string; provider: string },
  type: "agency_posted" | "agency_post_failed", note: string, data: Record<string, unknown>,
) {
  try { await appendEvent(d.incidentId, type, null, note, { integrationId: ig.id, provider: ig.provider, ...data }); }
  catch (e) { console.error("[integrations] timeline event failed", e); }
}

/** Posts one queued delivery. Network errors, 429 and 5xx retry with backoff; 400/401/409 are final failures. */
export async function deliverAgencyDelivery(deliveryId: string): Promise<"sent" | "failed" | "pending" | "skipped"> {
  const [d] = await db.update(schema.agencyDeliveries).set({ status: "sending", updatedAt: new Date() })
    .where(and(eq(schema.agencyDeliveries.id, deliveryId), eq(schema.agencyDeliveries.status, "pending"))).returning();
  if (!d) return "skipped";
  const attempts = d.attempts + 1;
  const [ig] = await db.select().from(schema.agencyIntegrations).where(eq(schema.agencyIntegrations.id, d.integrationId));

  const finishFailed = async (status: number | null, msg: string, response: unknown): Promise<"failed" | "pending"> => {
    const retry = (status === null || retryableStatus(status)) && attempts < MAX_ATTEMPTS;
    const nextAttemptAt = new Date(Date.now() + BACKOFF_SECONDS[Math.min(attempts - 1, BACKOFF_SECONDS.length - 1)]! * 1000);
    await db.update(schema.agencyDeliveries).set({
      status: retry ? "pending" : "failed", attempts, httpStatus: status, lastError: msg.slice(0, 300),
      response: response ?? null, nextAttemptAt, updatedAt: new Date(),
    }).where(eq(schema.agencyDeliveries.id, d.id));
    if (ig && !retry) await addPostEvent(d, ig, "agency_post_failed", `${ig.name}: ${msg.slice(0, 160)}`, { httpStatus: status, error: msg.slice(0, 300), attempts });
    return retry ? "pending" : "failed";
  };

  if (!ig || !ig.active) return finishFailed(null, !ig ? "Platform was removed." : "Platform is switched off.", null);
  if (ig.provider !== "npf" && ig.provider !== "webhook") return finishFailed(null, `Unknown platform type: ${ig.provider}`, null);

  let token = "";
  try { token = decrypt(ig.tokenEnc); } catch { token = ""; }
  if (!token) return finishFailed(null, "The stored token cannot be read. Check DATA_ENCRYPTION_KEY and save the token again.", null);

  let res: Response | null = null;
  let error = "";
  try {
    res = await fetch(integrationEndpoint(ig), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(d.requestBody),
      signal: AbortSignal.timeout(12_000),
    });
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  if (!res) return finishFailed(null, error || "Network error", null);

  const text = await res.text().catch(() => "");
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  const storedResponse = parsed ?? (text ? { text: text.slice(0, 500) } : null);

  if (res.ok) {
    const body = (parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {});
    const remoteRef = typeof body.reference === "string" ? body.reference.slice(0, 120) : null;
    const remoteId = typeof body.incidentId === "string" ? body.incidentId.slice(0, 120) : null;
    const duplicate = body.duplicate === true;
    await db.update(schema.agencyDeliveries).set({
      status: "sent", attempts, httpStatus: res.status, remoteRef, remoteId, response: storedResponse, lastError: null,
      sentAt: new Date(), updatedAt: new Date(),
    }).where(eq(schema.agencyDeliveries.id, d.id));
    await addPostEvent(d, ig, "agency_posted", `${ig.name}: ${duplicate ? "already accepted" : "posted"}${remoteRef ? ` (${remoteRef})` : ""}`, { remoteRef, remoteId, duplicate, httpStatus: res.status });
    return "sent";
  }
  return finishFailed(res.status, `HTTP ${res.status}${text ? `: ${text.replace(/\s+/g, " ").trim().slice(0, 180)}` : ""}`, storedResponse);
}

export type TestIncidentResult =
  | { ok: true; status: number; duplicate: boolean; reference: string | null; town: string }
  | { ok: false; error: string };

function remoteMessage(body: Record<string, unknown>, text: string): string {
  const m = body.message;
  const raw = Array.isArray(m) ? m.map(String).join("; ") : typeof m === "string" ? m : typeof body.error === "string" ? body.error : text.replace(/<[^>]*>/g, " ");
  return raw.replace(/\s+/g, " ").trim().slice(0, 200);
}

/** Sends one test incident to a target now (not queued) and returns the platform's answer. */
export async function sendTestIncident(ig: { provider: string; baseUrl: string; tokenEnc: string; coverageStates?: string[] | null }): Promise<TestIncidentResult> {
  const payload = buildTestIncidentPayload(ig.provider, ig.coverageStates, randomUUID());
  if (!payload) return { ok: false, error: `Unknown platform type: ${ig.provider}` };
  const town = testTownFor(ig.coverageStates);
  const where = `${town.name}, ${town.state}`;
  let token = "";
  try { token = decrypt(ig.tokenEnc); } catch { token = ""; }
  if (!token) return { ok: false, error: "The stored token cannot be read. Check DATA_ENCRYPTION_KEY and save the token again." };
  let res: Response;
  try {
    res = await fetch(integrationEndpoint(ig), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12_000),
    });
  } catch (e) {
    return { ok: false, error: `Could not reach the platform: ${e instanceof Error ? e.message : String(e)}` };
  }
  const text = await res.text().catch(() => "");
  let body: Record<string, unknown> = {};
  try { const parsed = text ? JSON.parse(text) : null; if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>; } catch { /* not JSON */ }
  if (!res.ok) {
    const detail = remoteMessage(body, text);
    return { ok: false, error: `Platform refused the test (HTTP ${res.status})${detail ? `: ${detail}` : ""}` };
  }
  const reference = typeof body.reference === "string" ? body.reference.slice(0, 120) : typeof body.incidentId === "string" ? body.incidentId.slice(0, 120) : null;
  return { ok: true, status: res.status, duplicate: body.duplicate === true, reference, town: where };
}

/** Worker step: re-queue stale claims, then post due deliveries. Returns how many were processed. */
export async function flushAgencyDeliveries(limit = 20): Promise<number> {
  const now = new Date();
  // A claim older than 5 minutes means the sender died mid-request; the external ID makes re-posting safe.
  await db.update(schema.agencyDeliveries).set({ status: "pending", updatedAt: now })
    .where(and(eq(schema.agencyDeliveries.status, "sending"), lt(schema.agencyDeliveries.updatedAt, new Date(now.getTime() - 5 * 60_000))));
  const due = await db.select({ id: schema.agencyDeliveries.id }).from(schema.agencyDeliveries)
    .where(and(eq(schema.agencyDeliveries.status, "pending"), lte(schema.agencyDeliveries.nextAttemptAt, now), lt(schema.agencyDeliveries.attempts, MAX_ATTEMPTS)))
    .limit(limit);
  let n = 0;
  for (const row of due) {
    const out = await deliverAgencyDelivery(row.id);
    if (out !== "skipped") n++;
  }
  return n;
}
