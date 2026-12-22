import { createHash, randomBytes } from "crypto";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { decrypt, encrypt, hmac } from "./crypto";
import { normalizeNgPhone } from "./phone";
import { tripCode } from "./codes";
import { distanceToPath, haversineM, type LngLat } from "./geo";
import { placeCentre } from "./areas";
import { matchState, lgasOf, STATE_LABEL } from "./ngGeo";
import { nearestTown } from "./towns";
import { getSettings } from "./settings";
import { audit } from "./audit";
import { enqueue } from "./sms";
import { appendEvent, raiseIncident } from "./incidents";
import { computeLevel } from "./verification";

/**
 * Private interstate trips: a traveller in their own car (not through a park or operator) signs in with a phone code, registers the
 * car and companions, and starts a trip that the passenger app tracks. Each private trip is an ordinary trip row (kind = private)
 * in the platform-owned "Private travellers" organisation, so the control room, alarms, escalation, proximity, agency feed and
 * incident pages all work unchanged. That organisation's alarms go to the central 24/7 room; no operator room can see them.
 *
 * Personal data follows the manifest rules: the traveller and companions are passenger rows (names, phones, NIN and next of kin
 * AES-GCM encrypted), readable only through the incident-scoped manifest rules, and next of kin are messaged only on a confirmed
 * incident. The public map shows a private trip as "Private car" with no plate, code, name or exact position.
 */

export const PRIVATE_TENANT_SLUG = "private-travellers";
/** The Private trips group: shown like an operator in lists, filters, drill-downs, geofence scope and reports. */
export const PRIVATE_OPERATOR_LABEL = "Private trips";
export const PRIVATE_GROUP_NAME = PRIVATE_OPERATOR_LABEL;
export const PRIVATE_PUBLIC_PLATE = "Private car";
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const UUID = /^[0-9a-f-]{36}$/i;
type Err = { error: string };

let tenantCache: string | null = null;
/** The platform organisation that owns private cars and trips (created on first use; central 24/7 room). */
export async function privateTenantId(): Promise<string> {
  if (tenantCache) {
    const [still] = await db.select({ id: schema.tenants.id }).from(schema.tenants).where(eq(schema.tenants.id, tenantCache));
    if (still) return tenantCache;
  }
  const [row] = await db.insert(schema.tenants).values({ slug: PRIVATE_TENANT_SLUG, name: PRIVATE_GROUP_NAME, type: "fleet", groupKind: "private", controlRoom: "central" })
    .onConflictDoUpdate({ target: schema.tenants.slug, set: { controlRoom: "central", status: "active", groupKind: "private" } }).returning({ id: schema.tenants.id });
  tenantCache = row.id;
  return row.id;
}
export const isPrivateTenant = async (tenantId: string) => tenantId === (await privateTenantId());

/* ---------------- Profile, car and companions ---------------- */

export async function travellerProfile(phoneHash: string) {
  const [p] = await db.select().from(schema.privateTravellers).where(eq(schema.privateTravellers.phoneHash, phoneHash));
  if (!p) return null;
  const nin = decrypt(p.ninEnc);
  return { name: decrypt(p.nameEnc), phone: decrypt(p.phoneEnc), hasNin: !!nin, ninMasked: nin ? `•••••••${nin.slice(-4)}` : null, nokName: decrypt(p.nokNameEnc), nokPhone: decrypt(p.nokPhoneEnc), nokRelationship: p.nokRelationship };
}

export async function saveProfile(phone: string, input: { name: string; nin?: string | null; nokName?: string | null; nokPhone?: string | null; nokRelationship?: string | null }): Promise<Err | { ok: string }> {
  const name = input.name.trim().replace(/\s+/g, " ").slice(0, 80);
  if (name.length < 2) return { error: "Give your full name." };
  const nin = String(input.nin ?? "").replace(/\D/g, "");
  if (input.nin && nin.length !== 11) return { error: "NIN must be 11 digits, or leave it blank." };
  const nokPhone = input.nokPhone ? normalizeNgPhone(input.nokPhone) : null;
  if (input.nokPhone && !nokPhone) return { error: "Next-of-kin phone is not a valid Nigerian number." };
  const phoneHash = hmac(phone, "phone");
  const vals = {
    nameEnc: encrypt(name), phoneEnc: encrypt(phone),
    nokNameEnc: input.nokName?.trim() ? encrypt(input.nokName.trim().slice(0, 80)) : null, nokPhoneEnc: nokPhone ? encrypt(nokPhone) : null,
    nokRelationship: input.nokRelationship?.trim().slice(0, 30) || null, updatedAt: new Date(),
  };
  // A blank NIN box keeps the NIN already on file (it is never shown back in full).
  const ninVals = nin ? { ninEnc: encrypt(nin), ninHash: hmac(nin, "nin") } : {};
  await db.insert(schema.privateTravellers).values({ phoneHash, ...vals, ...ninVals }).onConflictDoUpdate({ target: schema.privateTravellers.phoneHash, set: { ...vals, ...ninVals } });
  return { ok: "Profile saved." };
}

export const normPlate = (p: string) => p.toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 12);

export async function myVehicles(phoneHash: string) {
  return db.select().from(schema.vehicles).where(and(eq(schema.vehicles.ownerPhoneHash, phoneHash), eq(schema.vehicles.active, true))).orderBy(schema.vehicles.plate);
}

export async function registerVehicle(phoneHash: string, input: { plate: string; make: string; colour: string; seats?: number | null }): Promise<Err | { ok: string; id: string }> {
  const plate = normPlate(input.plate);
  if (plate.replace(/-/g, "").length < 5) return { error: "Enter the plate number, e.g. LND-612-KJ." };
  const make = input.make.trim().slice(0, 40), colour = input.colour.trim().slice(0, 20);
  if (make.length < 2) return { error: "Give the make and model, e.g. Toyota Corolla." };
  if (colour.length < 3) return { error: "Give the colour, so responders can recognise the car." };
  const seats = Math.min(Math.max(Number(input.seats) || 5, 2), 18);
  const tid = await privateTenantId();
  const [hit] = await db.select().from(schema.vehicles).where(and(eq(schema.vehicles.tenantId, tid), eq(schema.vehicles.plate, plate)));
  if (hit && hit.ownerPhoneHash !== phoneHash) return { error: "This plate is already registered by another traveller. Call 112 or the help line if it is yours." };
  if (hit) { await db.update(schema.vehicles).set({ model: make, color: colour, seats, active: true }).where(eq(schema.vehicles.id, hit.id)); return { ok: "Car updated.", id: hit.id }; }
  const [v] = await db.insert(schema.vehicles).values({ tenantId: tid, plate, kind: "car", model: make, color: colour, seats, ownerPhoneHash: phoneHash }).returning({ id: schema.vehicles.id });
  return { ok: "Car registered.", id: v.id };
}

export async function removeVehicle(phoneHash: string, id: string): Promise<Err | { ok: string }> {
  if (!UUID.test(id)) return { error: "Not found." };
  const r = await db.update(schema.vehicles).set({ active: false }).where(and(eq(schema.vehicles.id, id), eq(schema.vehicles.ownerPhoneHash, phoneHash))).returning({ id: schema.vehicles.id });
  return r.length ? { ok: "Car removed." } : { error: "Not found." };
}

export async function myCompanions(phoneHash: string) {
  const rows = await db.select().from(schema.privateCompanions).where(eq(schema.privateCompanions.phoneHash, phoneHash)).orderBy(schema.privateCompanions.createdAt);
  return rows.map((c) => ({ id: c.id, name: decrypt(c.nameEnc), nokName: decrypt(c.nokNameEnc), nokPhone: decrypt(c.nokPhoneEnc), relationship: c.relationship, ageBand: c.ageBand }));
}

export async function addCompanion(phoneHash: string, input: { name: string; nokName?: string | null; nokPhone?: string | null; relationship?: string | null; ageBand?: string | null }): Promise<Err | { ok: string; id: string }> {
  const name = input.name.trim().replace(/\s+/g, " ").slice(0, 80);
  if (name.length < 2) return { error: "Give the companion's name." };
  const nokPhone = input.nokPhone ? normalizeNgPhone(input.nokPhone) : null;
  if (input.nokPhone && !nokPhone) return { error: "Next-of-kin phone is not a valid Nigerian number." };
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.privateCompanions).where(eq(schema.privateCompanions.phoneHash, phoneHash));
  if (n >= 12) return { error: "You can save up to 12 companions." };
  const ageBand = ["adult", "child", "infant"].includes(String(input.ageBand)) ? String(input.ageBand) : "adult";
  const [c] = await db.insert(schema.privateCompanions).values({
    phoneHash, nameEnc: encrypt(name), nokNameEnc: input.nokName?.trim() ? encrypt(input.nokName.trim().slice(0, 80)) : null,
    nokPhoneEnc: nokPhone ? encrypt(nokPhone) : null, relationship: input.relationship?.trim().slice(0, 30) || null, ageBand,
  }).returning({ id: schema.privateCompanions.id });
  return { ok: "Companion saved.", id: c.id };
}

export async function removeCompanion(phoneHash: string, id: string): Promise<Err | { ok: string }> {
  if (!UUID.test(id)) return { error: "Not found." };
  const r = await db.delete(schema.privateCompanions).where(and(eq(schema.privateCompanions.id, id), eq(schema.privateCompanions.phoneHash, phoneHash))).returning({ id: schema.privateCompanions.id });
  return r.length ? { ok: "Companion removed." } : { error: "Not found." };
}

/* ---------------- Places and the trip path ---------------- */

export type PlaceInput = { state?: string | null; lga?: string | null; parkId?: string | null; landmarkId?: string | null };
export type Place = { label: string; state: string | null; lga: string | null; at: LngLat; parkId: string | null };

/** A park, a landmark, or a state/LGA (validated against the bundled list), turned into a label and a point. */
export async function resolvePlace(p: PlaceInput): Promise<Place | null> {
  if (p.parkId && UUID.test(p.parkId)) {
    const [park] = await db.select().from(schema.parks).where(and(eq(schema.parks.id, p.parkId), eq(schema.parks.active, true)));
    if (park) return { label: park.name, state: park.state, lga: park.lga, at: [park.lon, park.lat], parkId: park.id };
  }
  if (p.landmarkId && UUID.test(p.landmarkId)) {
    const [l] = await db.select().from(schema.landmarks).where(and(eq(schema.landmarks.id, p.landmarkId), eq(schema.landmarks.active, true)));
    if (l) return { label: l.name, state: l.state, lga: l.lga, at: [l.lon, l.lat], parkId: null };
  }
  const state = matchState(p.state).value;
  if (!state) return null;
  const lga = p.lga ? lgasOf(state).find((x) => x.toLowerCase() === p.lga!.trim().toLowerCase()) ?? null : null;
  if (p.lga && !lga) return null;
  const at = placeCentre(state, lga);
  if (!at) return null;
  return { label: lga ? `${lga}, ${STATE_LABEL(state)}` : STATE_LABEL(state), state, lga, at, parkId: null };
}

/** Densified straight line (so progress and "near town" work), used when no known route joins the two places. */
export function straightPath(a: LngLat, b: LngLat, n = 24): LngLat[] {
  const out: LngLat[] = [];
  for (let i = 0; i <= n; i++) out.push([Number((a[0] + ((b[0] - a[0]) * i) / n).toFixed(5)), Number((a[1] + ((b[1] - a[1]) * i) / n).toFixed(5))]);
  return out;
}

/**
 * Borrows the road geometry of an existing route whose ends are near both places (either direction), so deviation and progress follow the
 * real highway. Otherwise a straight line with a wide buffer (a private car may take any road; only a big detour should alarm).
 */
export function choosePath(from: LngLat, to: LngLat, routes: { path: LngLat[] }[], endKm = 35): { path: LngLat[]; bufferM: number; matched: boolean } {
  let best: { path: LngLat[]; score: number } | null = null;
  for (const r of routes) {
    const p = r.path; if (!p || p.length < 2) continue;
    for (const path of [p, [...p].reverse()]) {
      const a = haversineM(from, path[0]), b = haversineM(to, path[path.length - 1]);
      if (a <= endKm * 1000 && b <= endKm * 1000 && (!best || a + b < best.score)) best = { path, score: a + b };
    }
  }
  if (best) return { path: [from, ...best.path, to], bufferM: 5000, matched: true };
  return { path: straightPath(from, to), bufferM: 25_000, matched: false };
}

/* ---------------- Trips ---------------- */

const LIVE = ["boarding", "departed"] as const;

export async function activePrivateTrip(phoneHash: string) {
  const [row] = await db.select({ t: schema.trips, p: schema.privateTrips, v: schema.vehicles }).from(schema.privateTrips)
    .innerJoin(schema.trips, eq(schema.trips.id, schema.privateTrips.tripId)).innerJoin(schema.vehicles, eq(schema.vehicles.id, schema.trips.vehicleId))
    .where(and(eq(schema.privateTrips.phoneHash, phoneHash), inArray(schema.trips.status, [...LIVE]))).orderBy(desc(schema.trips.createdAt)).limit(1);
  return row ?? null;
}

export async function myPrivateTrips(phoneHash: string, limit = 10) {
  return db.select({ t: schema.trips, p: schema.privateTrips, plate: schema.vehicles.plate }).from(schema.privateTrips)
    .innerJoin(schema.trips, eq(schema.trips.id, schema.privateTrips.tripId)).innerJoin(schema.vehicles, eq(schema.vehicles.id, schema.trips.vehicleId))
    .where(eq(schema.privateTrips.phoneHash, phoneHash)).orderBy(desc(schema.trips.createdAt)).limit(limit);
}

/** Own trip only: every traveller action goes through this ownership check. */
async function ownTrip(phoneHash: string, tripId: string) {
  if (!UUID.test(tripId)) return null;
  const [row] = await db.select({ t: schema.trips, p: schema.privateTrips }).from(schema.privateTrips).innerJoin(schema.trips, eq(schema.trips.id, schema.privateTrips.tripId))
    .where(and(eq(schema.privateTrips.tripId, tripId), eq(schema.privateTrips.phoneHash, phoneHash)));
  return row ?? null;
}

export interface StartInput { vehicleId: string; origin: PlaceInput; dest: PlaceInput; expectedArrival: Date; companionIds: string[]; checkinEveryMin?: number | null }

export async function startPrivateTrip(phone: string, input: StartInput, now = new Date()): Promise<Err | { ok: string; tripId: string; code: string }> {
  const s = await getSettings();
  if (!s.privateTripsEnabled) return { error: "Private trips are switched off on this platform right now." };
  const phoneHash = hmac(phone, "phone");
  const [prof] = await db.select().from(schema.privateTravellers).where(eq(schema.privateTravellers.phoneHash, phoneHash));
  if (!prof) return { error: "Save your profile (name and next of kin) first." };
  if (!UUID.test(input.vehicleId)) return { error: "Pick your car." };
  const [car] = await db.select().from(schema.vehicles).where(and(eq(schema.vehicles.id, input.vehicleId), eq(schema.vehicles.ownerPhoneHash, phoneHash), eq(schema.vehicles.active, true)));
  if (!car) return { error: "Pick one of your registered cars." };
  if (await activePrivateTrip(phoneHash)) return { error: "You already have a trip under way. End it before starting another." };
  const [busy] = await db.select({ id: schema.trips.id }).from(schema.trips).where(and(eq(schema.trips.vehicleId, car.id), inArray(schema.trips.status, [...LIVE])));
  if (busy) return { error: "This car is already on a trip." };
  const from = await resolvePlace(input.origin), to = await resolvePlace(input.dest);
  if (!from) return { error: "Pick where you are starting from (state and LGA, or a park)." };
  if (!to) return { error: "Pick where you are going (state and LGA, or a park)." };
  if (haversineM(from.at, to.at) < 5000) return { error: "Start and destination are the same place." };
  const eta = input.expectedArrival;
  if (!(eta instanceof Date) || Number.isNaN(eta.getTime()) || eta.getTime() < now.getTime() + 10 * 60_000) return { error: "Expected arrival must be at least 10 minutes from now." };
  if (eta.getTime() > now.getTime() + 48 * 3_600_000) return { error: "Expected arrival must be within 48 hours." };
  const ids = [...new Set(input.companionIds.filter((x) => UUID.test(x)))];
  const comps = ids.length ? await db.select().from(schema.privateCompanions).where(and(eq(schema.privateCompanions.phoneHash, phoneHash), inArray(schema.privateCompanions.id, ids))) : [];
  if (comps.length !== ids.length) return { error: "A companion was not found. Refresh and try again." };
  if (comps.length + 1 > car.seats) return { error: `This car has ${car.seats} seats.` };
  const every = Math.min(Math.max(Number(input.checkinEveryMin) || 60, 15), 240);

  const tid = await privateTenantId();
  const known = await db.select({ path: schema.routes.path }).from(schema.routes).where(and(eq(schema.routes.active, true), ne(schema.routes.source, "private"))).limit(1000);
  const chosen = choosePath(from.at, to.at, known.map((r) => ({ path: r.path as LngLat[] })));
  const minutes = Math.max(30, Math.round((eta.getTime() - now.getTime()) / 60_000));
  const [route] = await db.insert(schema.routes).values({
    tenantId: tid, name: `${from.label} → ${to.label} (private)`, origin: from.label, destination: to.label, originParkId: from.parkId, destParkId: to.parkId,
    path: chosen.path, bufferM: chosen.bufferM, expectedMinutes: minutes, source: "private", active: false,
  }).returning({ id: schema.routes.id });
  let code = tripCode();
  while ((await db.select({ id: schema.trips.id }).from(schema.trips).where(eq(schema.trips.code, code))).length) code = tripCode();
  const [trip] = await db.insert(schema.trips).values({
    tenantId: tid, vehicleId: car.id, routeId: route.id, parkId: from.parkId, destParkId: to.parkId, code, status: "departed", kind: "private",
    scheduledAt: now, departedAt: now, manifestClosedAt: now, lastLat: from.at[1], lastLon: from.at[0], progress: 0,
  }).returning();
  // The manifest: the traveller (seat 1) and the chosen companions. Same encrypted columns and rules as an operator manifest.
  const checks = { phoneOtp: { at: now.toISOString() }, phonePresent: true };
  const blank = encrypt("");
  await db.insert(schema.passengers).values({
    tripId: trip.id, seatNo: 1, nameEnc: prof.nameEnc, phoneEnc: prof.phoneEnc, phoneHash, nokNameEnc: prof.nokNameEnc ?? blank, nokPhoneEnc: prof.nokPhoneEnc ?? blank,
    nokRelationship: prof.nokRelationship, ninEnc: prof.ninEnc, ninHash: prof.ninHash, checks, verificationLevel: computeLevel({ passengerPhoneOtp: true }),
    boardingStatus: "boarded", boardedAt: now, source: "private", ageBand: "adult",
  });
  let seat = 2;
  for (const c of comps) {
    await db.insert(schema.passengers).values({
      tripId: trip.id, seatNo: seat++, nameEnc: c.nameEnc, nokNameEnc: c.nokNameEnc ?? blank, nokPhoneEnc: c.nokPhoneEnc ?? blank, nokRelationship: c.relationship,
      ageBand: c.ageBand, boardingStatus: "boarded", boardedAt: now, source: "private",
    });
  }
  await db.insert(schema.privateTrips).values({
    tripId: trip.id, phoneHash, originState: from.state, originLga: from.lga, originLabel: from.label, destState: to.state, destLga: to.lga, destLabel: to.label,
    destLat: to.at[1], destLon: to.at[0], expectedArrivalAt: eta, checkinEveryMin: every, lastCheckinAt: now,
  });
  await audit(null, "private_trip_start", "trip", trip.id, `${from.label} → ${to.label}, ${comps.length + 1} on board, ${chosen.matched ? "known road" : "straight line"}`, null);
  try { const { publishLive } = await import("./bus"); await publishLive("trip", { tripId: trip.id }); } catch { /* live push is best effort */ }
  return { ok: `Trip ${code} started. Keep this app open; we follow your phone's location.`, tripId: trip.id, code };
}

export type FixIn = { lat: number; lon: number; speed?: number | null; heading?: number | null; at?: Date };

/** Fixes from the traveller's phone. Only for their own trip that is under way. */
export async function recordPrivateFixes(phoneHash: string, tripId: string, fixes: FixIn[]) {
  const own = await ownTrip(phoneHash, tripId);
  if (!own) return { error: "Not your trip." } as const;
  if (own.t.status !== "departed") return { ok: true, ended: true, accepted: 0 } as const;
  const { processFix } = await import("./ingest");
  const sorted = [...fixes].sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0)).slice(-200);
  let arrived = false;
  for (const f of sorted) {
    const r = await processFix(own.t.vehicleId, { at: f.at ?? new Date(), lat: f.lat, lon: f.lon, speedKph: f.speed ?? null, heading: f.heading ?? null }, "phone");
    if ((r as { arrived?: boolean }).arrived) { arrived = true; break; }
  }
  return { ok: true, accepted: sorted.length, arrived } as const;
}

/** Arrival when the phone is within 2 km of the destination (parks use their own geofence through checkArrival). */
export async function checkPrivateArrival(tripId: string, lon: number, lat: number) {
  const [p] = await db.select().from(schema.privateTrips).where(eq(schema.privateTrips.tripId, tripId));
  if (!p || haversineM([lon, lat], [p.destLon, p.destLat]) > 2000) return false;
  return endTrip(tripId, "geofence");
}

async function endTrip(tripId: string, by: "geofence" | "traveller") {
  const r = await db.update(schema.trips).set({ status: "arrived", arrivedAt: new Date(), arrivedBy: by }).where(and(eq(schema.trips.id, tripId), eq(schema.trips.status, "departed"))).returning({ id: schema.trips.id });
  if (!r.length) return false;
  const ended = new Date();
  await db.update(schema.privateTrips).set({ endedAt: ended, shareExpiresAt: new Date(ended.getTime() + 6 * 3_600_000) }).where(eq(schema.privateTrips.tripId, tripId));
  const { expireFamilyLinksForTrip } = await import("./familyLinks");
  await expireFamilyLinksForTrip(tripId, ended);
  await audit(null, by === "geofence" ? "private_trip_arrive_geofence" : "private_trip_end", "trip", tripId, null, null);
  const open = await db.select({ id: schema.incidents.id }).from(schema.incidents).where(and(eq(schema.incidents.tripId, tripId), inArray(schema.incidents.status, ["open", "acknowledged", "confirmed"])));
  for (const i of open) await appendEvent(i.id, "note", null, by === "geofence" ? "Private car reached its destination (2 km geofence)." : "Traveller ended the trip in the app (arrived).");
  try { const { publishLive } = await import("./bus"); await publishLive("trip", { tripId }); } catch { /* best effort */ }
  return true;
}

export async function endPrivateTrip(phoneHash: string, tripId: string): Promise<Err | { ok: string }> {
  const own = await ownTrip(phoneHash, tripId);
  if (!own) return { error: "Not your trip." };
  if (own.t.status !== "departed") return { ok: "This trip has already ended." };
  await endTrip(tripId, "traveller");
  return { ok: "Welcome. Your trip has ended and tracking has stopped." };
}

export async function checkIn(phoneHash: string, tripId: string, at?: { lat: number; lon: number } | null): Promise<Err | { ok: string }> {
  const own = await ownTrip(phoneHash, tripId);
  if (!own || own.t.status !== "departed") return { error: "No trip under way." };
  await db.update(schema.privateTrips).set({ lastCheckinAt: new Date(), checkinPromptedAt: null }).where(eq(schema.privateTrips.tripId, tripId));
  if (at) await recordPrivateFixes(phoneHash, tripId, [{ lat: at.lat, lon: at.lon }]);
  return { ok: "Checked in. Thank you." };
}

/** SOS from the traveller: an ordinary panic alarm on the trip (not silent), owned by the central 24/7 room. */
export async function privateSos(phoneHash: string, tripId: string, at?: { lat: number; lon: number } | null, note?: string | null) {
  const own = await ownTrip(phoneHash, tripId);
  if (!own || own.t.status !== "departed") return { error: "SOS works while your trip is under way. In an emergency call 112." } as const;
  if (at) await recordPrivateFixes(phoneHash, tripId, [{ lat: at.lat, lon: at.lon }]).catch(() => null);
  const r = await raiseIncident({
    tripId, vehicleId: own.t.vehicleId, tenantId: own.t.tenantId, trigger: "panic", silent: false,
    lat: at?.lat ?? own.t.lastLat, lon: at?.lon ?? own.t.lastLon, data: { source: "private_traveller", via: "sos", note: note?.slice(0, 200) ?? null },
  });
  const { publisherForIncident } = await import("./smartsos");
  const smart = await publisherForIncident(r.incident.id, `private-${phoneHash.slice(0, 12)}`);
  return { ok: "SOS sent. The 24/7 control room has your position and is responding. If you can, call 112.", incidentId: r.incident.id, created: r.created, smart } as const;
}

/* ---------------- Share link for next of kin ---------------- */

export const shareUrl = (token: string) => `${(process.env.APP_URL ?? "").replace(/\/$/, "")}/share/${token}`;

/** A new link (the previous one stops working). Family see the live position of this car only. */
export async function createShareLink(phoneHash: string, tripId: string): Promise<Err | { ok: string; token: string; url: string }> {
  const own = await ownTrip(phoneHash, tripId);
  if (!own || own.t.status !== "departed") return { error: "Share works while your trip is under way." };
  const { ensureFamilyLink } = await import("./familyLinks");
  const link = await ensureFamilyLink(tripId, null);
  await db.update(schema.privateTrips).set({ shareTokenHash: sha(link.token), shareExpiresAt: link.expiresAt }).where(eq(schema.privateTrips.tripId, tripId));
  await audit(null, "private_trip_share", "trip", tripId, "share link created by the traveller", null);
  return { ok: "Link ready. Family see the live position of your car only.", token: link.token, url: link.url };
}

export async function revokeShareLink(phoneHash: string, tripId: string): Promise<Err | { ok: string }> {
  const own = await ownTrip(phoneHash, tripId);
  if (!own) return { error: "Not your trip." };
  await db.update(schema.privateTrips).set({ shareTokenHash: null, shareExpiresAt: null }).where(eq(schema.privateTrips.tripId, tripId));
  await audit(null, "private_trip_share_revoke", "trip", tripId, null, null);
  return { ok: "Link switched off." };
}

/** Texts the share link to the traveller's own next of kin (the traveller asks for it; nobody else can). */
export async function sendShareToNok(phoneHash: string, tripId: string): Promise<Err | { ok: string }> {
  const [prof] = await db.select().from(schema.privateTravellers).where(eq(schema.privateTravellers.phoneHash, phoneHash));
  const nok = decrypt(prof?.nokPhoneEnc);
  if (!nok) return { error: "Add a next-of-kin phone to your profile first." };
  const link = await createShareLink(phoneHash, tripId);
  if ("error" in link) return link;
  const own = await ownTrip(phoneHash, tripId);
  const first = decrypt(prof!.nameEnc).split(" ")[0] || "Your relative";
  await enqueue({ to: nok, purpose: "private_share", body: `Safe Corridor: ${first} is travelling ${own!.p.originLabel} to ${own!.p.destLabel} and shared the journey with you: ${link.url}` });
  return { ok: "Link sent to your next of kin by SMS." };
}

/** What the share page may show: first name, places, live position of this car only, and trip notes. */
export async function shareView(token: string) {
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(token)) return null;
  const [row] = await db.select({ t: schema.trips, p: schema.privateTrips, r: schema.routes, nameEnc: schema.privateTravellers.nameEnc }).from(schema.privateTrips)
    .innerJoin(schema.trips, eq(schema.trips.id, schema.privateTrips.tripId)).innerJoin(schema.routes, eq(schema.routes.id, schema.trips.routeId))
    .leftJoin(schema.privateTravellers, eq(schema.privateTravellers.phoneHash, schema.privateTrips.phoneHash))
    .where(eq(schema.privateTrips.shareTokenHash, sha(token)));
  if (!row || !row.p.shareExpiresAt || row.p.shareExpiresAt.getTime() < Date.now()) return null;
  const pos: LngLat | null = row.t.lastLat != null && row.t.lastLon != null ? [row.t.lastLon, row.t.lastLat] : null;
  const town = pos ? nearestTown(pos) : null;
  const [confirmed] = await db.select({ id: schema.incidents.id }).from(schema.incidents).where(and(eq(schema.incidents.tripId, row.t.id), eq(schema.incidents.status, "confirmed")));
  const progress = pos ? distanceToPath(pos, row.r.path as LngLat[]).progress : 0;
  const hour = 3_600_000, eta = row.p.expectedArrivalAt.getTime();
  return {
    first: decrypt(row.nameEnc).split(" ")[0] || "Your relative", origin: row.p.originLabel, destination: row.p.destLabel,
    status: row.t.status === "arrived" ? "arrived" as const : "on_the_way" as const, near: town ? `${town.name}, ${town.state}` : null,
    progress: Math.round(Math.min(1, Math.max(0, progress)) * 20) * 5, updatedAt: row.t.lastFixAt?.toISOString() ?? null,
    etaFrom: new Date(Math.floor(eta / hour) * hour).toISOString(), etaTo: new Date(Math.floor(eta / hour) * hour + hour).toISOString(),
    emergency: !!confirmed,
    live: true as const, lon: pos ? pos[0] : null, lat: pos ? pos[1] : null, heading: row.t.lastHeading ?? null,
    speedKph: row.t.lastSpeedKph ?? null, plate: null, code: null, operator: null, path: (row.r.path as LngLat[]) ?? [],
    private: true, notes: await (await import("./tripNotes")).notesForFamily(row.t.id),
    expiresAt: row.p.shareExpiresAt.toISOString(),
  };
}

/* ---------------- Worker: overdue and check-in prompts ---------------- */

/**
 * Overdue: not arrived `privateGraceMin` after the expected arrival AND no signal for `privateSignalMin` (a phone still sending
 * fixes is probably just slow). Raises an ordinary overdue alarm (central room) once per trip. Check-in prompts: when the traveller
 * has not checked in for their chosen interval, one SMS reminder until they check in again.
 */
export async function runPrivateTrips(now = new Date()) {
  const s = await getSettings();
  const rows = await db.select({ t: schema.trips, p: schema.privateTrips }).from(schema.privateTrips).innerJoin(schema.trips, eq(schema.trips.id, schema.privateTrips.tripId))
    .where(eq(schema.trips.status, "departed"));
  let overdue = 0, prompts = 0;
  for (const { t, p } of rows) {
    const late = now.getTime() > p.expectedArrivalAt.getTime() + s.privateGraceMin * 60_000;
    const silent = !t.lastFixAt || now.getTime() - t.lastFixAt.getTime() > s.privateSignalMin * 60_000;
    if (late && silent && !p.overdueRaisedAt) {
      const r = await raiseIncident({
        tripId: t.id, vehicleId: t.vehicleId, tenantId: t.tenantId, trigger: "overdue", lat: t.lastLat, lon: t.lastLon, silent: false,
        data: { source: "private_trip", expectedArrival: p.expectedArrivalAt.toISOString(), graceMin: s.privateGraceMin, noSignalMin: s.privateSignalMin, lastFixAt: t.lastFixAt?.toISOString() ?? null },
      });
      await db.update(schema.privateTrips).set({ overdueRaisedAt: now }).where(eq(schema.privateTrips.tripId, t.id));
      if (r.created) overdue++;
    }
    const due = (p.lastCheckinAt ?? p.createdAt).getTime() + p.checkinEveryMin * 60_000;
    if (now.getTime() > due && !p.checkinPromptedAt) {
      const [pax] = await db.select({ phoneEnc: schema.passengers.phoneEnc }).from(schema.passengers).where(and(eq(schema.passengers.tripId, t.id), eq(schema.passengers.seatNo, 1)));
      const to = decrypt(pax?.phoneEnc);
      if (to) await enqueue({ to, purpose: "private_checkin", body: `Safe Corridor: time to check in on trip ${t.code}. Open the app and tap "I'm OK". If you are in danger, tap SOS or call 112.` });
      await db.update(schema.privateTrips).set({ checkinPromptedAt: now }).where(eq(schema.privateTrips.tripId, t.id));
      prompts++;
    }
  }
  return { overdue, prompts };
}

/** Count of private trips on the road (for the dashboard and the assistant). */
export async function privateTripCounts() {
  const [r] = await db.select({
    onRoad: sql<number>`count(*) filter (where ${schema.trips.status} = 'departed')::int`,
    today: sql<number>`count(*) filter (where ${schema.trips.createdAt} > now() - interval '24 hours')::int`,
  }).from(schema.trips).where(eq(schema.trips.kind, "private"));
  return r ?? { onRoad: 0, today: 0 };
}
