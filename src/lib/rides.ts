/**
 * Get a ride: verified drivers who switched "Available for rides" on, sorted by distance and route ETA. A request is
 * offered to one driver at a time for 30 s and cascades to the next nearest automatically. Once accepted it becomes a
 * tracked Safe Corridor trip (kind "cab") with SOS, a family share link, masked phones and an arrival confirmation.
 * Payment is cash or transfer for now (payment_ref is kept for a Paystack integration later).
 */
import { and, desc, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import type { Viewer } from "@/lib/auth";
import { encrypt } from "@/lib/crypto";
import { audit } from "@/lib/audit";
import { notify } from "@/lib/notifications";
import { haversineM, type LngLat } from "@/lib/geo";
import { routeEta, estimateEta } from "@/lib/routing";
import { tripCode } from "@/lib/codes";
import { maskPhone } from "@/lib/phone";
import { firstName } from "@/lib/movement/server";
import { pushWake } from "@/lib/webpush";

export const OFFER_MS = 30_000;
export const MAX_OFFERS = 6;
export const SEARCH_KM = 15;
export const FRESH_MS = 3 * 60_000;
export const DEFAULT_FARE = { baseKobo: 50_000, perKmKobo: 15_000, minKobo: 70_000 };
const ACTIVE = ["accepted", "arrived", "in_progress"] as const;
const OPEN = ["searching", "offered", ...ACTIVE] as const;

/** Rounded to the nearest ₦50. */
export function fareKobo(distanceM: number, f: { baseKobo: number; perKmKobo: number; minKobo: number } = DEFAULT_FARE) {
  const raw = f.baseKobo + (distanceM / 1000) * f.perKmKobo;
  return Math.max(f.minKobo, Math.round(raw / 5000) * 5000);
}

export function verification(d: { ninVerified: boolean; licenseNo: string | null; licenseExpires: string | null } | null, today = new Date().toISOString().slice(0, 10)) {
  if (!d) return { verified: false, level: 0, label: "Not verified" };
  const lic = !!d.licenseNo && (!d.licenseExpires || d.licenseExpires >= today);
  if (d.ninVerified && lic) return { verified: true, level: 2, label: "NIN + licence" };
  if (d.ninVerified) return { verified: true, level: 1, label: "NIN verified" };
  if (lic) return { verified: true, level: 1, label: "Licence checked" };
  return { verified: false, level: 0, label: "Not verified" };
}

export { deepLinks } from "./rides.labels";
import { deepLinks } from "./rides.labels";

async function fareRow(tenantId: string | null) {
  if (!tenantId) return DEFAULT_FARE;
  const [f] = await db.select().from(schema.rideFares).where(eq(schema.rideFares.tenantId, tenantId));
  return f ?? DEFAULT_FARE;
}

export async function setFare(v: Viewer, tenantId: string, f: { baseKobo: number; perKmKobo: number; minKobo: number }) {
  if (!v.isSuperAdmin && !v.memberships.some((m) => m.tenantId === tenantId && m.role === "owner_admin")) return { error: "Only the operator's admin can set fares." };
  if (![f.baseKobo, f.perKmKobo, f.minKobo].every((n) => Number.isInteger(n) && n >= 0 && n <= 10_000_000)) return { error: "Enter amounts in naira." };
  await db.insert(schema.rideFares).values({ tenantId, ...f, updatedBy: v.user.id }).onConflictDoUpdate({ target: schema.rideFares.tenantId, set: { ...f, updatedBy: v.user.id, updatedAt: new Date() } });
  await audit(v.user.id, "ride_fare_set", "tenant", tenantId, `${f.baseKobo}+${f.perKmKobo}/km min ${f.minKobo}`, null);
  return { ok: true as const };
}

/* ---------------- Driver side ---------------- */

async function driverVehicle(userId: string, tenantId: string) {
  const [rd] = await db.select({ v: schema.rideDrivers.vehicleId }).from(schema.rideDrivers).where(eq(schema.rideDrivers.userId, userId));
  if (rd?.v) return rd.v;
  const [t] = await db.select({ v: schema.trips.vehicleId }).from(schema.trips).where(and(eq(schema.trips.driverUserId, userId), eq(schema.trips.tenantId, tenantId))).orderBy(desc(schema.trips.scheduledAt)).limit(1);
  return t?.v ?? null;
}

export async function rideDriverState(userId: string) {
  const [r] = await db.select().from(schema.rideDrivers).where(eq(schema.rideDrivers.userId, userId));
  return r ?? null;
}

/** Switch "Available for rides". Only verified drivers with a vehicle can go on. */
export async function setAvailability(v: Viewer, on: boolean, pos?: { lat: number; lon: number; heading?: number | null } | null) {
  const m = v.memberships.find((x) => x.role === "driver");
  if (!m) return { error: "Only drivers can take rides." };
  if (on) {
    const [d] = await db.select().from(schema.drivers).where(eq(schema.drivers.userId, v.user.id));
    if (!verification(d ?? null).verified) return { error: "Your operator must verify your licence or NIN first." };
  }
  const vehicleId = await driverVehicle(v.user.id, m.tenantId);
  if (on && !vehicleId) return { error: "Ask your operator to assign you a vehicle first." };
  const now = new Date();
  const loc = pos ? { lastLat: pos.lat, lastLon: pos.lon, lastHeading: pos.heading ?? null, lastAt: now } : {};
  await db.insert(schema.rideDrivers).values({ userId: v.user.id, tenantId: m.tenantId, vehicleId, available: on, availableSince: on ? now : null, ...loc })
    .onConflictDoUpdate({ target: schema.rideDrivers.userId, set: { available: on, availableSince: on ? now : null, vehicleId, updatedAt: now, ...loc } });
  await audit(v.user.id, on ? "ride_available_on" : "ride_available_off", "user", v.user.id, null, null);
  return { ok: true as const, available: on };
}

export async function driverPing(userId: string, pos: { lat: number; lon: number; heading?: number | null }) {
  await db.update(schema.rideDrivers).set({ lastLat: pos.lat, lastLon: pos.lon, lastHeading: pos.heading ?? null, lastAt: new Date(), updatedAt: new Date() }).where(eq(schema.rideDrivers.userId, userId));
}

/* ---------------- Finding drivers ---------------- */

export type NearbyDriver = { userId: string; first: string; initials: string; plate: string | null; vehicle: string | null; operator: string | null; level: string; rating: number | null; trips: number; etaMin: number; distanceM: number; fareKobo: number; at: LngLat; tenantId: string; vehicleId: string | null };

export async function nearbyDrivers(pickup: LngLat, drop: LngLat | null, opts: { exclude?: string[]; limit?: number; now?: number } = {}): Promise<NearbyDriver[]> {
  const now = opts.now ?? Date.now();
  const dLat = SEARCH_KM / 110, dLon = dLat / Math.max(0.3, Math.cos((pickup[1] * Math.PI) / 180));
  const rows = await db.select({ r: schema.rideDrivers, name: schema.users.displayName, d: schema.drivers, plate: schema.vehicles.plate, model: schema.vehicles.model, color: schema.vehicles.color, op: schema.tenants.name })
    .from(schema.rideDrivers)
    .innerJoin(schema.users, eq(schema.users.id, schema.rideDrivers.userId))
    .leftJoin(schema.drivers, eq(schema.drivers.userId, schema.rideDrivers.userId))
    .leftJoin(schema.vehicles, eq(schema.vehicles.id, schema.rideDrivers.vehicleId))
    .innerJoin(schema.tenants, eq(schema.tenants.id, schema.rideDrivers.tenantId))
    .where(and(eq(schema.rideDrivers.available, true), eq(schema.users.status, "active"), isNotNull(schema.rideDrivers.lastLat),
      sql`${schema.rideDrivers.lastLat} between ${pickup[1] - dLat} and ${pickup[1] + dLat}`, sql`${schema.rideDrivers.lastLon} between ${pickup[0] - dLon} and ${pickup[0] + dLon}`,
      sql`(${schema.rideDrivers.seedKey} is not null or ${schema.rideDrivers.lastAt} > ${new Date(now - FRESH_MS).toISOString()}::timestamptz)`,
      sql`not exists (select 1 from ride_requests q where q.driver_user_id = ${schema.rideDrivers.userId} and q.status in ('accepted','arrived','in_progress'))`));
  const ex = new Set(opts.exclude ?? []);
  const tripM = drop ? estimateEta(pickup, drop, "drive").distanceM : 0;
  const fares = new Map<string, Awaited<ReturnType<typeof fareRow>>>();
  const list: NearbyDriver[] = [];
  for (const x of rows) {
    if (ex.has(x.r.userId) || !verification(x.d ?? null).verified) continue;
    const at: LngLat = [x.r.lastLon!, x.r.lastLat!];
    const dist = haversineM(at, pickup);
    if (dist > SEARCH_KM * 1000) continue;
    if (!fares.has(x.r.tenantId)) fares.set(x.r.tenantId, await fareRow(x.r.tenantId));
    const e = estimateEta(at, pickup, "drive"), first = firstName(x.name);
    list.push({ userId: x.r.userId, first, initials: first.slice(0, 1).toUpperCase(), plate: x.plate ?? null, vehicle: [x.color, x.model].filter(Boolean).join(" ") || null, operator: x.op, level: verification(x.d ?? null).label,
      rating: x.r.ratingCount ? Math.round((x.r.ratingSum / x.r.ratingCount) * 10) / 10 : null, trips: x.r.ratingCount, etaMin: Math.max(1, Math.round(e.minutes)), distanceM: Math.round(dist),
      fareKobo: fareKobo(tripM, fares.get(x.r.tenantId)!), at, tenantId: x.r.tenantId, vehicleId: x.r.vehicleId });
  }
  list.sort((a, b) => a.distanceM - b.distanceM);
  const top = list.slice(0, opts.limit ?? 8);
  // Route ETA for the closest few when a router is configured (estimate otherwise), then order by ETA.
  if (process.env.OSRM_URL) await Promise.all(top.slice(0, 5).map(async (d) => { const r = await routeEta(d.at, pickup, "drive"); d.etaMin = Math.max(1, Math.round(r.minutes)); }));
  return top.sort((a, b) => a.etaMin - b.etaMin || a.distanceM - b.distanceM);
}

/* ---------------- Requests and the 30 s cascade ---------------- */

export type RideIn = { pickup: LngLat; pickupLabel: string; drop: LngLat; dropLabel: string; payment: "cash" | "transfer"; driverUserId?: string | null };

export async function requestRide(riderId: string, input: RideIn) {
  const [open] = await db.select({ id: schema.rideRequests.id }).from(schema.rideRequests).where(and(eq(schema.rideRequests.riderUserId, riderId), inArray(schema.rideRequests.status, [...OPEN])));
  if (open) return { id: open.id };
  if (haversineM(input.pickup, input.drop) < 150) return { error: "Pickup and destination are the same place." };
  const eta = await routeEta(input.pickup, input.drop, "drive");
  const [row] = await db.insert(schema.rideRequests).values({
    riderUserId: riderId, pickupLat: input.pickup[1], pickupLon: input.pickup[0], pickupLabel: input.pickupLabel.slice(0, 120) || "Pickup",
    dropLat: input.drop[1], dropLon: input.drop[0], dropLabel: input.dropLabel.slice(0, 120) || "Destination", distanceM: eta.distanceM, payment: input.payment,
  }).returning();
  await audit(riderId, "ride_request", "ride", row.id, null, null);
  await advance(row.id, input.driverUserId ?? null);
  return { id: row.id };
}

/** Offers the request to the next driver when nobody holds it (first call, decline, or 30 s timeout). */
export async function advance(id: string, preferred: string | null = null, now = Date.now()) {
  const [r] = await db.select().from(schema.rideRequests).where(eq(schema.rideRequests.id, id));
  if (!r || !["searching", "offered"].includes(r.status)) return r ?? null;
  if (r.status === "offered" && r.offerExpiresAt && r.offerExpiresAt.getTime() > now) return r;
  const tried = [...new Set([...(r.tried ?? []), ...(r.offerDriverUserId ? [r.offerDriverUserId] : [])])];
  if (tried.length >= MAX_OFFERS) return expire(r.id, tried);
  const list = await nearbyDrivers([r.pickupLon, r.pickupLat], [r.dropLon, r.dropLat], { exclude: [...tried, r.riderUserId], now });
  const next = (preferred && list.find((d) => d.userId === preferred)) || list[0];
  if (!next) return expire(r.id, tried);
  // Only the request state we read may move on (a driver accepting at the same moment wins).
  const [u] = await db.update(schema.rideRequests).set({ status: "offered", offerDriverUserId: next.userId, offerExpiresAt: new Date(now + OFFER_MS), tried, fareKobo: next.fareKobo, tenantId: next.tenantId, vehicleId: next.vehicleId, updatedAt: new Date(now) })
    .where(and(eq(schema.rideRequests.id, r.id), eq(schema.rideRequests.status, r.status), r.offerDriverUserId ? eq(schema.rideRequests.offerDriverUserId, r.offerDriverUserId) : sql`${schema.rideRequests.offerDriverUserId} is null`)).returning();
  if (u) {
    await notify(next.userId, "Ride request", `${r.pickupLabel} → ${r.dropLabel}`, { href: "/app/driver", kind: "ride" });
    void pushWake(next.userId, 30).catch(() => 0);
  }
  return u ?? r;
}

async function expire(id: string, tried: string[]) {
  const [u] = await db.update(schema.rideRequests).set({ status: "expired", offerDriverUserId: null, offerExpiresAt: null, tried, updatedAt: new Date() }).where(eq(schema.rideRequests.id, id)).returning();
  return u;
}

/** Moves on any offers whose 30 s ran out (called from the driver and rider polls). */
export async function sweepOffers(now = Date.now()) {
  const stale = await db.select({ id: schema.rideRequests.id }).from(schema.rideRequests)
    .where(and(eq(schema.rideRequests.status, "offered"), lt(schema.rideRequests.offerExpiresAt, new Date(now)))).limit(20);
  for (const s of stale) await advance(s.id, null, now);
}

export async function currentOffer(driverId: string) {
  await sweepOffers();
  const [r] = await db.select({ r: schema.rideRequests, name: schema.users.displayName }).from(schema.rideRequests).innerJoin(schema.users, eq(schema.users.id, schema.rideRequests.riderUserId))
    .where(and(eq(schema.rideRequests.offerDriverUserId, driverId), eq(schema.rideRequests.status, "offered"))).orderBy(desc(schema.rideRequests.updatedAt)).limit(1);
  if (!r || !r.r.offerExpiresAt || r.r.offerExpiresAt.getTime() <= Date.now()) return null;
  const [me] = await db.select().from(schema.rideDrivers).where(eq(schema.rideDrivers.userId, driverId));
  const toPickup = me?.lastLat != null ? haversineM([me.lastLon!, me.lastLat], [r.r.pickupLon, r.r.pickupLat]) : null;
  return { id: r.r.id, rider: firstName(r.name), pickup: r.r.pickupLabel, drop: r.r.dropLabel, distanceM: r.r.distanceM, fareKobo: r.r.fareKobo, payment: r.r.payment, expiresAt: r.r.offerExpiresAt.toISOString(), toPickupM: toPickup == null ? null : Math.round(toPickup) };
}

export async function declineRide(driverId: string, id: string) {
  const [r] = await db.update(schema.rideRequests).set({ offerExpiresAt: new Date(0), updatedAt: new Date() })
    .where(and(eq(schema.rideRequests.id, id), eq(schema.rideRequests.offerDriverUserId, driverId), eq(schema.rideRequests.status, "offered"))).returning();
  if (r) await advance(id);
  return { ok: true as const };
}

/** Accept: becomes a tracked Safe Corridor trip (kind "cab") with this driver and vehicle. */
export async function acceptRide(v: Viewer, id: string) {
  const now = new Date();
  const [r] = await db.update(schema.rideRequests).set({ status: "accepted", driverUserId: v.user.id, acceptedAt: now, offerExpiresAt: null, updatedAt: now })
    .where(and(eq(schema.rideRequests.id, id), eq(schema.rideRequests.offerDriverUserId, v.user.id), eq(schema.rideRequests.status, "offered"), sql`${schema.rideRequests.offerExpiresAt} > now()`)).returning();
  if (!r) return { error: "This request is no longer available." };
  const [rd] = await db.select().from(schema.rideDrivers).where(eq(schema.rideDrivers.userId, v.user.id));
  const tenantId = rd?.tenantId ?? r.tenantId!, vehicleId = rd?.vehicleId ?? r.vehicleId!;
  const fare = fareKobo(r.distanceM, await fareRow(tenantId));
  const way = await routeEta([r.pickupLon, r.pickupLat], [r.dropLon, r.dropLat], "drive");
  const [route] = await db.insert(schema.routes).values({ tenantId, name: `${r.pickupLabel} → ${r.dropLabel} (cab)`, origin: r.pickupLabel, destination: r.dropLabel, path: way.path.length > 1 ? way.path : [[r.pickupLon, r.pickupLat], [r.dropLon, r.dropLat]], bufferM: 800, expectedMinutes: Math.max(10, Math.round(way.minutes * 1.5) + 10), source: "cab", active: false }).returning({ id: schema.routes.id });
  let code = tripCode();
  while ((await db.select({ id: schema.trips.id }).from(schema.trips).where(eq(schema.trips.code, code))).length) code = tripCode();
  const [trip] = await db.insert(schema.trips).values({ tenantId, vehicleId, routeId: route.id, driverUserId: v.user.id, code, status: "boarding", kind: "cab", scheduledAt: now, manifestClosedAt: now, fareKobo: fare,
    lastLat: rd?.lastLat ?? r.pickupLat, lastLon: rd?.lastLon ?? r.pickupLon, progress: 0 }).returning();
  const [rider] = await db.select().from(schema.users).where(eq(schema.users.id, r.riderUserId));
  const blank = encrypt("");
  await db.insert(schema.passengers).values({ tripId: trip.id, seatNo: 1, nameEnc: encrypt(rider?.displayName ?? "Rider"), phoneEnc: rider?.phone ? encrypt(rider.phone) : null, nokNameEnc: blank, nokPhoneEnc: blank, source: "cab", boardingStatus: "booked" });
  await db.update(schema.rideRequests).set({ tripId: trip.id, tenantId, vehicleId, fareKobo: fare }).where(eq(schema.rideRequests.id, id));
  await notify(r.riderUserId, "Driver on the way", `${firstName(v.user.displayName)} accepted your ride.`, { href: `/ride/${id}`, kind: "ride" });
  void pushWake(r.riderUserId, 120).catch(() => 0);
  await audit(v.user.id, "ride_accept", "ride", id, code, null);
  try { const { publishLive } = await import("./bus"); await publishLive("trip", { tripId: trip.id }); } catch { /* best effort */ }
  return { ok: true as const, tripId: trip.id };
}

type Step = "arrived" | "in_progress" | "completed";
/** Driver steps: at the pickup → passenger on board (trip departs) → arrived (trip arrives). */
export async function driverStep(driverId: string, id: string, step: Step) {
  const from: Record<Step, string[]> = { arrived: ["accepted"], in_progress: ["accepted", "arrived"], completed: ["in_progress"] };
  const now = new Date();
  const [r] = await db.update(schema.rideRequests).set({ status: step, updatedAt: now, ...(step === "in_progress" ? { pickedUpAt: now } : step === "completed" ? { completedAt: now } : {}) })
    .where(and(eq(schema.rideRequests.id, id), eq(schema.rideRequests.driverUserId, driverId), inArray(schema.rideRequests.status, from[step]))).returning();
  if (!r) return { error: "This ride has moved on. Refresh." };
  if (r.tripId) {
    if (step === "in_progress") { await db.update(schema.trips).set({ status: "departed", departedAt: now }).where(eq(schema.trips.id, r.tripId)); await db.update(schema.passengers).set({ boardingStatus: "boarded", boardedAt: now }).where(eq(schema.passengers.tripId, r.tripId)); }
    if (step === "completed") await db.update(schema.trips).set({ status: "arrived", arrivedAt: now }).where(eq(schema.trips.id, r.tripId));
  }
  const text = step === "arrived" ? "Your driver is at the pickup." : step === "in_progress" ? "Ride started. Share it with family from the ride screen." : "You have arrived. Confirm and rate your driver.";
  await notify(r.riderUserId, "Your ride", text, { href: `/ride/${id}`, kind: "ride" });
  try { const { publishLive } = await import("./bus"); await publishLive("trip", { tripId: r.tripId }); } catch { /* best effort */ }
  return { ok: true as const };
}

export async function cancelRide(v: Viewer, id: string, reason = "") {
  const [r] = await db.select().from(schema.rideRequests).where(eq(schema.rideRequests.id, id));
  if (!r || (r.riderUserId !== v.user.id && r.driverUserId !== v.user.id)) return { error: "Not found." };
  if (!["searching", "offered", "accepted", "arrived"].includes(r.status)) return { error: "This ride can no longer be cancelled here." };
  await db.update(schema.rideRequests).set({ status: "cancelled", cancelReason: (reason || (r.riderUserId === v.user.id ? "rider" : "driver")).slice(0, 120), offerExpiresAt: null, updatedAt: new Date() }).where(eq(schema.rideRequests.id, id));
  if (r.tripId) await db.update(schema.trips).set({ status: "cancelled", cancelledAt: new Date(), cancelReason: "Cab ride cancelled" }).where(eq(schema.trips.id, r.tripId));
  const other = r.riderUserId === v.user.id ? r.driverUserId ?? r.offerDriverUserId : r.riderUserId;
  if (other) await notify(other, "Ride cancelled", `${r.pickupLabel} → ${r.dropLabel}`, { href: r.riderUserId === v.user.id ? "/app/driver" : `/ride/${id}`, kind: "ride" });
  await audit(v.user.id, "ride_cancel", "ride", id, null, null);
  return { ok: true as const };
}

/** The rider confirms arrival (from the ride screen) and optionally rates 1–5. */
export async function confirmArrival(riderId: string, id: string, rating: number | null) {
  const [r] = await db.select().from(schema.rideRequests).where(and(eq(schema.rideRequests.id, id), eq(schema.rideRequests.riderUserId, riderId)));
  if (!r || !["in_progress", "completed"].includes(r.status)) return { error: "Not found." };
  const now = new Date();
  if (r.status === "in_progress") await db.update(schema.rideRequests).set({ status: "completed", completedAt: now }).where(eq(schema.rideRequests.id, id));
  if (r.tripId) await db.update(schema.trips).set({ status: "arrived", arrivedAt: now }).where(and(eq(schema.trips.id, r.tripId), sql`${schema.trips.status} <> 'arrived'`));
  if (rating != null && r.rating == null && r.driverUserId && rating >= 1 && rating <= 5) {
    await db.update(schema.rideRequests).set({ rating: Math.round(rating) }).where(eq(schema.rideRequests.id, id));
    await db.update(schema.rideDrivers).set({ ratingSum: sql`${schema.rideDrivers.ratingSum} + ${Math.round(rating)}`, ratingCount: sql`${schema.rideDrivers.ratingCount} + 1` }).where(eq(schema.rideDrivers.userId, r.driverUserId));
  }
  return { ok: true as const };
}

export async function rideSos(riderId: string, id: string, pos?: { lat: number; lon: number } | null) {
  const [r] = await db.select().from(schema.rideRequests).where(and(eq(schema.rideRequests.id, id), eq(schema.rideRequests.riderUserId, riderId)));
  if (!r?.tripId || !r.vehicleId || !r.tenantId) return { error: "SOS works once a driver has accepted." };
  const { raiseIncident } = await import("@/lib/incidents");
  const { incident } = await raiseIncident({ tripId: r.tripId, vehicleId: r.vehicleId, tenantId: r.tenantId, trigger: "passenger_panic", lat: pos?.lat ?? null, lon: pos?.lon ?? null, actorUserId: riderId, silent: true, severity: "high", data: { source: "cab_ride", rideId: id } });
  const { publisherForIncident } = await import("@/lib/smartsos");
  const smart = await publisherForIncident(incident.id, `ride-${riderId.slice(0, 8)}`);
  return { ok: true as const, smart };
}

/* ---------------- Views ---------------- */

export async function riderView(riderId: string, id: string) {
  await advance(id);
  const [r] = await db.select().from(schema.rideRequests).where(and(eq(schema.rideRequests.id, id), eq(schema.rideRequests.riderUserId, riderId)));
  if (!r) return null;
  let driver: null | { first: string; initials: string; plate: string | null; vehicle: string | null; operator: string | null; level: string; rating: number | null; phone: string | null; at: LngLat | null; etaMin: number | null } = null;
  let share: string | null = null;
  if (r.driverUserId) {
    const [d] = await db.select({ name: schema.users.displayName, phone: schema.users.phone, dr: schema.drivers, rd: schema.rideDrivers, plate: schema.vehicles.plate, model: schema.vehicles.model, color: schema.vehicles.color, op: schema.tenants.name })
      .from(schema.users).leftJoin(schema.drivers, eq(schema.drivers.userId, schema.users.id)).leftJoin(schema.rideDrivers, eq(schema.rideDrivers.userId, schema.users.id))
      .leftJoin(schema.vehicles, eq(schema.vehicles.id, r.vehicleId ?? sql`null`)).leftJoin(schema.tenants, eq(schema.tenants.id, schema.vehicles.tenantId)).where(eq(schema.users.id, r.driverUserId));
    const [t] = r.tripId ? await db.select().from(schema.trips).where(eq(schema.trips.id, r.tripId)) : [];
    const at: LngLat | null = t?.lastLat != null && t.lastLon != null ? [t.lastLon, t.lastLat] : d?.rd?.lastLat != null ? [d.rd.lastLon!, d.rd.lastLat] : null;
    const target: LngLat = r.status === "in_progress" ? [r.dropLon, r.dropLat] : [r.pickupLon, r.pickupLat];
    const first = firstName(d?.name);
    driver = { first, initials: first.slice(0, 1).toUpperCase(), plate: d?.plate ?? null, vehicle: [d?.color, d?.model].filter(Boolean).join(" ") || null, operator: d?.op ?? null, level: verification(d?.dr ?? null).label,
      rating: d?.rd?.ratingCount ? Math.round((d.rd.ratingSum / d.rd.ratingCount) * 10) / 10 : null, phone: d?.phone ? maskPhone(d.phone) : null, at, etaMin: at ? Math.max(1, Math.round(estimateEta(at, target, "drive").minutes)) : null };
    if (r.tripId && ["accepted", "arrived", "in_progress"].includes(r.status)) {
      try { const { ensureFamilyLink } = await import("@/lib/familyLinks"); share = (await ensureFamilyLink(r.tripId)).url; } catch { share = null; }
    }
  }
  return {
    id: r.id, status: r.status, pickup: { label: r.pickupLabel, at: [r.pickupLon, r.pickupLat] as LngLat }, drop: { label: r.dropLabel, at: [r.dropLon, r.dropLat] as LngLat },
    distanceM: r.distanceM, fareKobo: r.fareKobo, payment: r.payment, offerExpiresAt: r.offerExpiresAt?.toISOString() ?? null, tried: (r.tried ?? []).length, driver, share, rating: r.rating,
    links: deepLinks([r.pickupLon, r.pickupLat], [r.dropLon, r.dropLat], r.dropLabel),
  };
}
export type RiderView = NonNullable<Awaited<ReturnType<typeof riderView>>>;

/** The driver's current accepted ride (for navigation to the pickup and the step buttons). */
export async function driverRide(driverId: string) {
  const [x] = await db.select({ r: schema.rideRequests, name: schema.users.displayName, phone: schema.users.phone }).from(schema.rideRequests).innerJoin(schema.users, eq(schema.users.id, schema.rideRequests.riderUserId))
    .where(and(eq(schema.rideRequests.driverUserId, driverId), inArray(schema.rideRequests.status, [...ACTIVE]))).orderBy(desc(schema.rideRequests.acceptedAt)).limit(1);
  if (!x) return null;
  return { id: x.r.id, status: x.r.status, rider: firstName(x.name), riderPhone: x.phone ? maskPhone(x.phone) : null, pickup: x.r.pickupLabel, pickupAt: [x.r.pickupLon, x.r.pickupLat] as LngLat, drop: x.r.dropLabel, dropAt: [x.r.dropLon, x.r.dropLat] as LngLat, fareKobo: x.r.fareKobo, payment: x.r.payment };
}

/** Cab rides of an operator's vehicles (or all, for the platform), newest first. */
export async function ridesForOperator(v: Viewer, limit = 100) {
  const ids = v.memberships.filter((m) => ["owner_admin", "control_operator"].includes(m.role)).map((m) => m.tenantId);
  if (!v.isSuperAdmin && !ids.length) return [];
  const rows = await db.select({ r: schema.rideRequests, plate: schema.vehicles.plate, drv: schema.users.displayName, code: schema.trips.code }).from(schema.rideRequests)
    .leftJoin(schema.vehicles, eq(schema.vehicles.id, schema.rideRequests.vehicleId)).leftJoin(schema.users, eq(schema.users.id, schema.rideRequests.driverUserId)).leftJoin(schema.trips, eq(schema.trips.id, schema.rideRequests.tripId))
    .where(v.isSuperAdmin ? sql`true` : inArray(schema.rideRequests.tenantId, ids)).orderBy(desc(schema.rideRequests.createdAt)).limit(limit);
  return rows.map(({ r, plate, drv, code }) => ({ id: r.id, status: r.status, from: r.pickupLabel, to: r.dropLabel, plate, driver: drv ? firstName(drv) : null, code, fareKobo: r.fareKobo, payment: r.payment, at: r.createdAt.toISOString(), tripId: r.tripId }));
}

/** Ride status per trip id (Control room pill). */
export async function rideStatusByTrip(tripIds: string[]) {
  if (!tripIds.length) return new Map<string, string>();
  const rows = await db.select({ t: schema.rideRequests.tripId, s: schema.rideRequests.status }).from(schema.rideRequests).where(inArray(schema.rideRequests.tripId, tripIds));
  return new Map(rows.filter((r) => r.t).map((r) => [r.t!, r.s]));
}

export { RIDE_STATUS } from "./rides.labels";
