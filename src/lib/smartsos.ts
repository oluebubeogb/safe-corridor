import { createHmac, timingSafeEqual } from "crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db, schema } from "@/db";
import { appendEvent } from "./incidents";
import { isCentral, tenantIdsWith, OPERATOR_ROLES } from "@/lib/permissions";
import type { Viewer } from "@/lib/auth";
import type { Trigger } from "./rules";

/**
 * Smart SOS partner API (https://github.com/oluebubeogb/smart-sos).
 * Each SOS incident opens a Smart SOS session. The phone publishes live GPS, audio and video (LiveKit), the control
 * room watches it on the incident page, and saved clips are pulled from the feed. Every call here is best-effort:
 * a Smart SOS outage must never block or delay a Safe Corridor alarm.
 */

export const SMART_SOS_TRIGGERS: Trigger[] = ["panic", "duress", "passenger_panic"];
export const isSosTrigger = (t: string) => (SMART_SOS_TRIGGERS as string[]).includes(t);
/** Stable Smart SOS external_ref for an incident (same personal-data-free style as the agency feed). */
export const externalRefFor = (incidentId: string) => `sc-${incidentId}`;
export const SMART_SOS_PARTNER_PATH = "/api/partner/v1";
export const SMART_SOS_WEBHOOK_PATH = "/api/smartsos/webhook";

export type SmartsosConfig = { base: string; key: string; webhookSecret: string; configured: boolean };
export function smartsosConfig(): SmartsosConfig {
  const raw = (process.env.SSOS_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const key = (process.env.SSOS_API_KEY ?? "").trim();
  const webhookSecret = (process.env.SSOS_WEBHOOK_SECRET ?? "").trim();
  let base = "";
  try {
    const u = new URL(raw);
    const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(u.hostname);
    if (u.protocol === "https:" || (u.protocol === "http:" && local)) base = u.origin + u.pathname.replace(/\/+$/, "");
  } catch { base = ""; }
  return { base, key, webhookSecret, configured: !!(base && key) };
}
export const smartsosEnabled = () => smartsosConfig().configured;
export const webhookUrl = (appUrl = process.env.APP_URL ?? "") => {
  const a = appUrl.trim().replace(/\/+$/, "");
  return a.startsWith("https://") ? `${a}${SMART_SOS_WEBHOOK_PATH}` : null;
};

export type LivekitToken = { url: string; room: string; token: string; expiresAt?: number; ttlSeconds?: number; identity?: string };
export type SmartSosLocation = { lat: number; lng: number; acc?: number | null; ts?: number };
export type SmartSosSessionView = {
  sessionId: string; externalRef?: string | null; deviceId?: string; appId?: string; partner?: string | null;
  active: boolean; status: string; createdAt?: number; endedAt?: number | null; endedBy?: string | null;
  lastLocation?: SmartSosLocation | null; locationCount?: number; audioCount?: number; videoCount?: number;
  mediaUploadOpen?: boolean; mediaUploadUntil?: number | null; livekit?: LivekitToken; duplicate?: boolean;
};
export type SmartSosFeedView = SmartSosSessionView & {
  locations?: SmartSosLocation[];
  audio?: string[];
  video?: string[];
};

type FetchResult<T> = { ok: true; status: number; data: T } | { ok: false; status: number; error: string };

async function ssosFetch<T>(path: string, opts: { method?: string; body?: unknown; timeoutMs?: number; rawHeaders?: Record<string, string> } = {}): Promise<FetchResult<T>> {
  const { base, key } = smartsosConfig();
  if (!base || !key) return { ok: false, status: 0, error: "Smart SOS is not configured." };
  const headers: Record<string, string> = { "x-api-key": key, accept: "application/json", ...(opts.rawHeaders ?? {}) };
  let body: string | undefined;
  if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers["content-type"] = "application/json"; }
  try {
    const r = await fetch(base + path, { method: opts.method ?? (body !== undefined ? "POST" : "GET"), headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 7000), cache: "no-store" });
    const text = await r.text();
    let data: unknown = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!r.ok) {
      const err = data && typeof data === "object" && "error" in data ? String((data as { error: unknown }).error) : `HTTP ${r.status}`;
      return { ok: false, status: r.status, error: err };
    }
    return { ok: true, status: r.status, data: data as T };
  } catch (e) {
    const err = e as Error;
    return { ok: false, status: 0, error: err.name === "TimeoutError" || err.name === "AbortError" ? "Smart SOS timed out" : err.message };
  }
}

/** Quick key check: GET /ping. Used by the admin and tests. */
export async function pingSmartSos() {
  return ssosFetch<{ ok: boolean; partner: string; org: string }>("/ping");
}

const validPoint = (lat?: number | null, lon?: number | null): lat is number =>
  typeof lat === "number" && typeof lon === "number" && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

/** Body for POST /sessions. Pure so it can be tested. */
export function buildStartBody(a: {
  incidentId: string; deviceId: string; trigger: string; severity: string; lat?: number | null; lon?: number | null;
  source?: string | null; tripCode?: string | null; operatorName?: string | null; appUrl?: string | null;
}) {
  const point = validPoint(a.lat, a.lon);
  const callback = webhookUrl(a.appUrl ?? "");
  return {
    external_ref: externalRefFor(a.incidentId),
    device_id: a.deviceId.slice(0, 128),
    app_id: "safe-corridor",
    ...(point ? { lat: a.lat!, lng: a.lon! } : {}),
    user: { name: `Safe Corridor ${a.trigger.replace(/_/g, " ")}` },
    metadata: {
      incidentId: a.incidentId, trigger: a.trigger, severity: a.severity, source: a.source ?? null,
      tripCode: a.tripCode ?? null, operator: a.operatorName ?? null,
    },
    want_livekit: true,
    ...(callback ? { callback_url: callback } : {}),
  };
}

/** Verifies X-SSOS-Signature: sha256=<hex HMAC-SHA256 of the raw body>. */
export function verifyWebhookSignature(rawBody: string, header: string | null | undefined, secret: string): boolean {
  if (!secret || !header) return false;
  const expected = "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
  const got = header.trim().toLowerCase();
  if (got.length !== expected.length) return false;
  try { return timingSafeEqual(Buffer.from(expected), Buffer.from(got)); } catch { return false; }
}

export function isOperatorForIncident(v: Viewer, tenantId: string) {
  return v.isSuperAdmin || isCentral(v) || tenantIdsWith(v, OPERATOR_ROLES).includes(tenantId);
}

async function sessionRowForIncident(incidentId: string) {
  const [row] = await db.select().from(schema.smartSosSessions).where(eq(schema.smartSosSessions.incidentId, incidentId)).limit(1);
  return row ?? null;
}

/**
 * Starts a Smart SOS session for an SOS incident, or returns the active one. Safe to call more than once.
 * Never throws.
 */
export async function openForIncident(incidentId: string, source?: string | null, opts: { forceNew?: boolean } = {}) {
  if (!smartsosEnabled()) return null;
  try {
    const [row] = await db.select({ i: schema.incidents, tripCode: schema.trips.code, operator: schema.tenants.name })
      .from(schema.incidents).innerJoin(schema.tenants, eq(schema.tenants.id, schema.incidents.tenantId))
      .leftJoin(schema.trips, eq(schema.trips.id, schema.incidents.tripId))
      .where(eq(schema.incidents.id, incidentId)).limit(1);
    if (!row || !isSosTrigger(row.i.trigger)) return null;
    if (row.i.status === "false_alarm" || row.i.status === "closed") return null;
    const existing = await sessionRowForIncident(incidentId);
    // A row left "active" after a missed session.ended webhook must not block a new SOS; forceNew opens a fresh session.
    if (!opts.forceNew && existing && existing.status === "active") return existing;
    const deviceId = `sc-${incidentId.slice(0, 8)}`;
    const body = buildStartBody({
      incidentId, deviceId, trigger: row.i.trigger, severity: row.i.severity, lat: row.i.lat, lon: row.i.lon,
      source: source ?? row.i.reportedBy ?? null, tripCode: row.tripCode, operatorName: row.operator,
      appUrl: process.env.APP_URL,
    });
    const r = await ssosFetch<SmartSosSessionView>(`${SMART_SOS_PARTNER_PATH}/sessions`, {
      body: { ...body, ...(existing || opts.forceNew ? { force_new: true } : {}) }, timeoutMs: 5000,
    });
    const now = new Date();
    if (!r.ok) {
      await db.insert(schema.smartSosSessions).values({
        incidentId, sessionId: existing?.sessionId ?? "", externalRef: externalRefFor(incidentId), status: "error", deviceId, lastError: r.error.slice(0, 300), updatedAt: now,
      }).onConflictDoUpdate({ target: schema.smartSosSessions.incidentId, set: { status: "error", lastError: r.error.slice(0, 300), updatedAt: now } });
      await appendEvent(incidentId, "smart_sos", null, `Smart SOS session could not start: ${r.error}`).catch(() => undefined);
      console.error("[smart sos] start failed", incidentId, r.error);
      return null;
    }
    const s = r.data;
    const point = s.lastLocation ?? (validPoint(row.i.lat, row.i.lon) ? { lat: row.i.lat!, lng: row.i.lon! } : null);
    const [saved] = await db.insert(schema.smartSosSessions).values({
      incidentId, sessionId: s.sessionId, externalRef: externalRefFor(incidentId), status: "active", deviceId,
      livekitRoom: s.livekit?.room ?? null, lat: point?.lat ?? row.i.lat ?? null, lon: point?.lng ?? row.i.lon ?? null,
      lastLocationAt: point ? now : null, lastError: null, startedAt: now, endedAt: null, endedBy: null, updatedAt: now,
    }).onConflictDoUpdate({
      target: schema.smartSosSessions.incidentId,
      set: {
        sessionId: s.sessionId, status: "active", deviceId, livekitRoom: s.livekit?.room ?? null,
        lat: point?.lat ?? row.i.lat ?? null, lon: point?.lng ?? row.i.lon ?? null, lastLocationAt: point ? now : null,
        lastError: null, startedAt: now, endedAt: null, endedBy: null, updatedAt: now,
      },
    }).returning();
    await appendEvent(incidentId, "smart_sos", null, `Smart SOS live session started (${s.sessionId})`, { sessionId: s.sessionId }).catch(() => undefined);
    return saved;
  } catch (e) {
    console.error("[smart sos] open failed", incidentId, (e as Error).message);
    return null;
  }
}

/**
 * Publisher token for the phone that raised the SOS (creates the session if it is not open yet).
 * `reopen: false` is for token renewal only: when Smart SOS ended the session (for example an admin stopped it),
 * the phone must stop live audio/video and must not start a new SOS session by itself.
 */
export async function publisherForIncident(incidentId: string, deviceId: string, opts: { reopen?: boolean } = {}): Promise<LivekitToken | null> {
  if (!smartsosEnabled()) return null;
  try {
    const mint = (sessionId: string) => ssosFetch<LivekitToken>(
      `${SMART_SOS_PARTNER_PATH}/sessions/${encodeURIComponent(sessionId)}/livekit/publisher`,
      { body: { device_id: deviceId.slice(0, 64) } },
    );
    const markEnded = async (rowId: string) => {
      const now = new Date();
      await db.update(schema.smartSosSessions).set({ status: "ended", endedAt: now, endedBy: "smart-sos", updatedAt: now }).where(eq(schema.smartSosSessions.id, rowId));
    };
    if (opts.reopen === false) {
      const existing = await sessionRowForIncident(incidentId);
      if (!existing || existing.status !== "active" || !existing.sessionId) return null;
      const r0 = await mint(existing.sessionId);
      if (r0.ok) return r0.data;
      if (r0.status === 404 || r0.status === 409) await markEnded(existing.id);
      return null;
    }
    const row = await openForIncident(incidentId);
    if (!row || row.status !== "active" || !row.sessionId) return null;
    const r = await mint(row.sessionId);
    if (r.ok) return r.data;
    // A new SOS trigger: Smart SOS ended or lost the old session (for example an admin ended it and the webhook did not arrive).
    // The local row can still say "active", so open a fresh session now instead of leaving this SOS without live audio/video.
    if (r.status === 404 || r.status === 409) {
      const fresh = await openForIncident(incidentId, null, { forceNew: true });
      if (!fresh || fresh.status !== "active" || !fresh.sessionId) return null;
      const again = await mint(fresh.sessionId);
      return again.ok ? again.data : null;
    }
    return null;
  } catch (e) {
    console.error("[smart sos] publisher token failed", incidentId, (e as Error).message);
    return null;
  }
}

/** Viewer token for the control room (subscribe only). */
export async function viewerForIncident(incidentId: string, operatorId: string): Promise<{ ok: true; token: LivekitToken } | { ok: false; error: string }> {
  if (!smartsosEnabled()) return { ok: false, error: "Smart SOS is not configured." };
  const row = await sessionRowForIncident(incidentId);
  if (!row || row.status !== "active" || !row.sessionId) return { ok: false, error: "No live Smart SOS session for this incident." };
  const r = await ssosFetch<LivekitToken>(`${SMART_SOS_PARTNER_PATH}/sessions/${encodeURIComponent(row.sessionId)}/livekit/viewer`, {
    body: { operator_id: operatorId.slice(0, 64) },
  });
  return r.ok ? { ok: true, token: r.data } : { ok: false, error: r.error };
}

/**
 * Uploads one self-contained clip (about 60 s audio or video chunk) to the Smart SOS session of an incident.
 * LiveKit alone does not save clips: the partner must upload them. Smart SOS accepts clips for 15 min after the session
 * ends, so ended sessions are still tried. Never throws.
 */
export async function uploadClipForIncident(
  incidentId: string, kind: "audio" | "video", buf: ArrayBuffer, contentType: string, cam?: string | null,
  opts: { seq?: number | null; idempotencyKey?: string | null } = {},
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!smartsosEnabled()) return { ok: false, status: 0, error: "Smart SOS is not configured." };
  try {
    const row = await sessionRowForIncident(incidentId);
    if (!row || !row.sessionId) return { ok: false, status: 404, error: "No Smart SOS session for this incident." };
    const { base, key } = smartsosConfig();
    const headers: Record<string, string> = { "x-api-key": key, "content-type": contentType, accept: "application/json" };
    const idem = (opts.idempotencyKey ?? "").trim().slice(0, 120);
    if (idem) headers["Idempotency-Key"] = idem;
    const hasSeq = typeof opts.seq === "number" && Number.isInteger(opts.seq) && opts.seq >= 0;
    // `seq` keeps clips in capture order; `Idempotency-Key` makes a retry of the same clip a no-op instead of a duplicate.
    const send = async (withSeq: boolean) => {
      const qs = new URLSearchParams();
      if (withSeq && hasSeq) qs.set("seq", String(opts.seq));
      if (kind === "video" && cam) qs.set("cam", cam.slice(0, 32));
      const q = qs.size ? `?${qs.toString()}` : "";
      const r = await fetch(`${base}${SMART_SOS_PARTNER_PATH}/sessions/${encodeURIComponent(row.sessionId)}/${kind}${q}`, {
        method: "POST",
        headers,
        body: buf, signal: AbortSignal.timeout(25_000), cache: "no-store",
      });
      const text = await r.text();
      let data: unknown = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      const err = data && typeof data === "object" && "error" in data ? String((data as { error: unknown }).error) : `HTTP ${r.status}`;
      return { ok: r.ok, status: r.status, error: err };
    };
    let res = await send(hasSeq);
    // A stale clip number (for example after the page reloaded into a still-open session) must not stop clip saving:
    // retry once without seq so Smart SOS picks the next free number.
    if (!res.ok && hasSeq && res.status === 409 && res.error === "chunk_conflict") res = await send(false);
    if (res.ok) return { ok: true };
    return { ok: false, status: res.status, error: res.error.slice(0, 200) };
  } catch (e) {
    const err = e as Error;
    return { ok: false, status: 0, error: err.name === "TimeoutError" || err.name === "AbortError" ? "Smart SOS timed out" : err.message };
  }
}

/** Sends one location point to the active session of an incident. Never throws. */
export async function pushLocationForIncident(incidentId: string, lat: number, lon: number, acc?: number | null, minGapMs = 0): Promise<boolean> {
  if (!smartsosEnabled() || !validPoint(lat, lon)) return false;
  try {
    const row = await sessionRowForIncident(incidentId);
    if (!row || row.status !== "active" || !row.sessionId) return false;
    const now = new Date();
    if (minGapMs > 0 && row.lastLocationAt && now.getTime() - row.lastLocationAt.getTime() < minGapMs) return false;
    const r = await ssosFetch<{ ok: boolean }>(`${SMART_SOS_PARTNER_PATH}/sessions/${encodeURIComponent(row.sessionId)}/location`, {
      body: { lat, lng: lon, ...(typeof acc === "number" && Number.isFinite(acc) ? { acc } : {}) }, timeoutMs: 4000,
    });
    if (!r.ok) {
      // Smart SOS ended the session (for example an admin stop) and the webhook was missed: stop sending.
      if (r.status === 404 || r.status === 409) {
        await db.update(schema.smartSosSessions).set({ status: "ended", endedAt: now, endedBy: "smart-sos", updatedAt: now }).where(eq(schema.smartSosSessions.id, row.id));
      }
      return false;
    }
    await db.update(schema.smartSosSessions).set({ lat, lon, lastLocationAt: now, updatedAt: now }).where(eq(schema.smartSosSessions.id, row.id));
    return true;
  } catch { return false; }
}

/** Sends a location point to the active SOS session of a trip (if any). Used by phone fixes and the worker. */
export async function pushLocationForTrip(tripId: string, lat: number, lon: number, acc?: number | null, minGapMs = 0): Promise<number> {
  if (!smartsosEnabled() || !validPoint(lat, lon)) return 0;
  try {
    const rows = await db.select({ incidentId: schema.incidents.id })
      .from(schema.smartSosSessions)
      .innerJoin(schema.incidents, eq(schema.incidents.id, schema.smartSosSessions.incidentId))
      .where(and(eq(schema.incidents.tripId, tripId), eq(schema.smartSosSessions.status, "active"), inArray(schema.incidents.status, ["open", "acknowledged", "confirmed"])));
    let n = 0;
    for (const r of rows) if (await pushLocationForIncident(r.incidentId, lat, lon, acc, minGapMs)) n++;
    return n;
  } catch { return 0; }
}

/** Ends the Smart SOS session for an incident (control room or incident closed). Never throws. */
export async function endForIncident(incidentId: string, opts: { by?: string; actorUserId?: string | null; append?: boolean } = {}): Promise<boolean> {
  try {
    const row = await sessionRowForIncident(incidentId);
    if (!row || row.status !== "active" || !row.sessionId) return false;
    const by = opts.by ?? "safe-corridor";
    const r = await ssosFetch<SmartSosSessionView>(`${SMART_SOS_PARTNER_PATH}/sessions/${encodeURIComponent(row.sessionId)}/end`, { body: { reason: by } });
    const now = new Date();
    await db.update(schema.smartSosSessions).set({ status: "ended", endedAt: now, endedBy: by, updatedAt: now }).where(eq(schema.smartSosSessions.id, row.id));
    if (opts.append !== false) await appendEvent(incidentId, "smart_sos_ended", opts.actorUserId ?? null, `Smart SOS live session ended (${by})`, { sessionId: row.sessionId, ok: r.ok }).catch(() => undefined);
    return true;
  } catch (e) {
    console.error("[smart sos] end failed", incidentId, (e as Error).message);
    return false;
  }
}

/** Starts a session if missing and reports what the incident lives on (fresh or repeated alarm). Never throws. */
export async function ensureForIncident(incidentId: string) {
  try { return await openForIncident(incidentId); } catch { return null; }
}

/** Session status and clip list for the incident page (feed endpoint, server-side key). Never throws. */
export async function incidentSessionView(incidentId: string): Promise<{ row: typeof schema.smartSosSessions.$inferSelect | null; feed: SmartSosFeedView | null }> {
  let row: typeof schema.smartSosSessions.$inferSelect | null = null;
  try { row = await sessionRowForIncident(incidentId); } catch { row = null; }
  if (!row || !row.sessionId) return { row, feed: null };
  if (!smartsosEnabled()) return { row, feed: null };
  const r = await ssosFetch<SmartSosFeedView>(`${SMART_SOS_PARTNER_PATH}/feed/sessions/${encodeURIComponent(row.sessionId)}`);
  if (!r.ok) return { row, feed: null };
  // The feed lists each clip as a full media URL (`.../feed/sessions/<id>/media/<kind>/<file>`). Keep only the file
  // name; the media proxy route fetches the clip with the API key.
  const names = (list?: string[]) => (list ?? []).map((u) => {
    const clean = String(u).split(/[?#]/)[0]!.replace(/\/+$/, "");
    return clean.slice(clean.lastIndexOf("/") + 1);
  }).filter((f) => /^[A-Za-z0-9._-]{1,160}$/.test(f));
  return { row, feed: { ...r.data, audio: names(r.data.audio), video: names(r.data.video) } };
}

/** Streams one saved clip (audio or video) from Smart SOS. Returns null when unavailable. */
export async function openMedia(sessionId: string, kind: string, file: string): Promise<Response | null> {
  const { base, key } = smartsosConfig();
  if (!base || !key) return null;
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(sessionId) || !/^[A-Za-z0-9._-]{1,160}$/.test(file)) return null;
  if (kind !== "audio" && kind !== "video") return null;
  try {
    const r = await fetch(`${base}${SMART_SOS_PARTNER_PATH}/feed/sessions/${encodeURIComponent(sessionId)}/media/${kind}/${encodeURIComponent(file)}`, {
      headers: { "x-api-key": key }, signal: AbortSignal.timeout(20_000), cache: "no-store",
    });
    if (!r.ok || !r.body) return null;
    const headers = new Headers();
    const type = r.headers.get("content-type");
    if (type) headers.set("content-type", type);
    const len = r.headers.get("content-length");
    if (len) headers.set("content-length", len);
    headers.set("cache-control", "private, max-age=300");
    return new Response(r.body, { status: 200, headers });
  } catch { return null; }
}

/** Webhook handler (called after signature verification). Never throws. */
export async function processWebhookEvent(body: Record<string, unknown>): Promise<void> {
  const event = String(body.event ?? "");
  const session = (body.session && typeof body.session === "object" ? body.session : null) as SmartSosSessionView | null;
  const sessionId = String(session?.sessionId ?? body.sessionId ?? "").slice(0, 80);
  if (event === "usage.warning") {
    console.warn("[smart sos] usage warning", body.metric ?? "", body.percent ?? "", body.label ?? "");
    return;
  }
  if (!sessionId) return;
  const [row] = await db.select().from(schema.smartSosSessions).where(eq(schema.smartSosSessions.sessionId, sessionId)).limit(1);
  if (event === "session.ended" || (session && session.active === false)) {
    if (!row) return;
    if (row.status === "active") {
      const endedAt = typeof session?.endedAt === "number" ? new Date(session.endedAt) : new Date();
      const by = String(session?.endedBy ?? "smart-sos").slice(0, 120);
      await db.update(schema.smartSosSessions).set({ status: "ended", endedAt, endedBy: by, updatedAt: new Date() }).where(eq(schema.smartSosSessions.id, row.id));
      await appendEvent(row.incidentId, "smart_sos_ended", null, `Smart SOS live session ended (${by})`, { sessionId, via: "webhook" }).catch(() => undefined);
    }
    return;
  }
  if (event === "session.created") {
    if (row) return;
    const ref = String(session?.externalRef ?? body.externalRef ?? "");
    const incidentId = ref.startsWith("sc-") ? ref.slice(3) : "";
    if (!/^[0-9a-f-]{36}$/.test(incidentId)) return;
    const [inc] = await db.select({ id: schema.incidents.id }).from(schema.incidents).where(eq(schema.incidents.id, incidentId));
    if (!inc) return;
    const now = new Date();
    await db.insert(schema.smartSosSessions).values({
      incidentId, sessionId, externalRef: ref, status: session?.active === false ? "ended" : "active",
      deviceId: session?.deviceId ?? null, livekitRoom: session?.livekit?.room ?? null, lastLocationAt: session?.lastLocation ? now : null,
      lat: session?.lastLocation?.lat ?? null, lon: session?.lastLocation?.lng ?? null,
    }).onConflictDoNothing();
  }
}

/** Worker step: push trip location for active sessions that have no fresh phone fix, and close sessions of closed incidents. */
export async function runSmartSosTick(now = new Date()): Promise<number> {
  if (!smartsosEnabled()) return 0;
  const rows = await db.select({
    s: schema.smartSosSessions, incidentStatus: schema.incidents.status, tripId: schema.incidents.tripId,
    lat: schema.trips.lastLat, lon: schema.trips.lastLon, fixAt: schema.trips.lastFixAt,
  }).from(schema.smartSosSessions)
    .innerJoin(schema.incidents, eq(schema.incidents.id, schema.smartSosSessions.incidentId))
    .leftJoin(schema.trips, eq(schema.trips.id, schema.incidents.tripId))
    .where(eq(schema.smartSosSessions.status, "active"));
  let n = 0;
  for (const r of rows) {
    if (r.incidentStatus === "false_alarm" || r.incidentStatus === "closed") {
      if (await endForIncident(r.s.incidentId, { by: "incident closed" })) n++;
      continue;
    }
    if (!r.tripId || !validPoint(r.lat, r.lon)) continue;
    if (await pushLocationForIncident(r.s.incidentId, r.lat!, r.lon!, null, 15_000)) n++;
  }
  return n;
}
