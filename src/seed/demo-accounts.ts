/**
 * Demo accounts for the end-to-end walkthrough (docs/test-walkthrough.md): `npm run db:seed:demo`.
 *
 * - Every account uses ONE password read from DEMO_ACCOUNT_PASSWORD. It is never stored in the repo and never printed.
 *   The script refuses to run without it (and with one shorter than 10 characters).
 * - Idempotent: re-running updates the same accounts (and re-sets the password hash, so changing the variable and re-running
 *   changes the password). Accounts are flagged is_demo, so Admin → Staff accounts can disable them all in one click.
 * - Demo accounts are not forced to change the password. If REQUIRE_2FA is on, staff roles that need two-step sign-in will
 *   still be asked to set it up on first sign-in (that rule is not relaxed for demo accounts).
 * - All people are fictional; phone numbers are in a synthetic range. No real passenger data.
 * - Data lives in its own demo organisations and demo parks (slug prefix sc-demo-), so real parks and operators are untouched.
 * - People, operators, parks, plates and trip codes use ordinary Nigerian names (no "Demo …" text in the product). Rows are
 *   found by stable keys, never by display name: users by username, organisations by slug, parks/routes/vehicles/trips by
 *   seed_key. Re-running adopts rows created by older versions of this script (matched inside the demo organisations by
 *   their old names/plates/codes), stamps their seed_key and renames them. Nothing outside the sc-demo-* organisations changes.
 */
import { nokNameFor } from "./nok-names";
import { and, eq, inArray, isNull, like } from "drizzle-orm";
import { randomInt } from "crypto";
import { db, schema, sql as pg } from "@/db";
import { tripCode } from "@/lib/codes";
import { hashPassword, passwordProblem } from "@/lib/auth";
import { encrypt, hmac } from "@/lib/crypto";
import { pointAlong, bearing, pathLengthM, type LngLat } from "@/lib/geo";
import { TOWNS } from "@/lib/towns";
import { seedBase } from "./base";
import type { Role } from "@/lib/auth";
import { toE164Ng } from "@/lib/phone";


export const DEMO_DOMAIN = "collab.name.ng";
const mail = (short: string) => `${short}.sc@${DEMO_DOMAIN}`;

type Acc = { short: string; name: string; tenant?: string; role?: Role; superAdmin?: boolean; passenger?: boolean; phone?: string };
/** shortname → role. Emails are <short>.sc@collab.name.ng; usernames are <short>.sc. */
export const DEMO_ACCOUNTS: Acc[] = [
  { short: "superadmin", name: "Adaeze Okonkwo", tenant: "platform", role: "corridor_admin", superAdmin: true },
  { short: "central", name: "Ibrahim Musa", tenant: "platform", role: "central_operator" },
  { short: "corridor", name: "Funmilayo Adeyemi", tenant: "platform", role: "corridor_admin" },
  { short: "finance", name: "Chukwuemeka Eze", tenant: "platform", role: "finance" },
  { short: "owner", name: "Ngozi Okafor", tenant: "sc-demo-lines", role: "owner_admin" },
  { short: "control", name: "Tunde Bakare", tenant: "sc-demo-lines", role: "control_operator" },
  { short: "clerk", name: "Blessing Amadi", tenant: "sc-demo-lines", role: "park_clerk" },
  { short: "parkmgr", name: "Aisha Bello", tenant: "sc-demo-utako-authority", role: "park_manager" },
  { short: "driver1", name: "Emeka Nwosu", tenant: "sc-demo-lines", role: "driver", phone: "2348030009001" },
  { short: "driver2", name: "Yakubu Danjuma", tenant: "sc-demo-lines", role: "driver", phone: "2348030009002" },
  { short: "driver3", name: "Chinedu Obi", tenant: "sc-demo-shuttle", role: "driver", phone: "2348030009003" },
  { short: "nscdc", name: "Halima Yusuf", tenant: "sc-demo-nscdc", role: "agency_officer" },
  { short: "police", name: "Segun Ogunleye", tenant: "sc-demo-police", role: "agency_officer" },
  { short: "frsc", name: "Kelechi Uzor", tenant: "sc-demo-frsc", role: "agency_officer" },
  { short: "nema", name: "Zainab Abdullahi", tenant: "sc-demo-nema", role: "agency_officer" },
  { short: "govadmin", name: "Bukola Adewale", tenant: "sc-demo-gov", role: "owner_admin" },
  { short: "govdesk", name: "Abdullahi Sani", tenant: "sc-demo-gov", role: "control_operator" },
  { short: "govdriver1", name: "Peter Okoro", tenant: "sc-demo-gov", role: "driver", phone: "2348030009601" },
  { short: "govdriver2", name: "Musa Ibrahim", tenant: "sc-demo-gov", role: "driver", phone: "2348030009602" },
  { short: "govdriver3", name: "Chidi Anyanwu", tenant: "sc-demo-gov", role: "driver", phone: "2348030009603" },
  { short: "govdriver4", name: "Yusuf Abubakar", tenant: "sc-demo-gov", role: "driver", phone: "2348030009604" },
  { short: "frscliaison", name: "Aminu Danladi", tenant: "sc-demo-frsc", role: "agency_officer" },
  { short: "passenger1", name: "Amaka Nnadi", passenger: true, phone: "2348030009101" },
  { short: "passenger2", name: "Oluwaseun Afolabi", passenger: true, phone: "2348030009102" },
];

const TENANTS: { slug: string; name: string; type: "company" | "park" | "agency" | "fleet"; groupKind?: string; agencyKind?: string; controlRoom?: string; state?: string }[] = [
  { slug: "sc-demo-lines", name: "Garden City Motors", type: "company", controlRoom: "own", state: "Rivers" },
  { slug: "sc-demo-shuttle", name: "Onitsha Express Shuttle", type: "company", controlRoom: "central", state: "Anambra" },
  { slug: "sc-demo-utako-authority", name: "Utako Park Authority", type: "park", state: "FCT" },
  { slug: "sc-demo-nscdc", name: "NSCDC FCT Command", type: "agency", agencyKind: "nscdc" },
  { slug: "sc-demo-police", name: "Nigeria Police, FCT Command", type: "agency", agencyKind: "police" },
  { slug: "sc-demo-frsc", name: "FRSC Sector Command, Lokoja", type: "agency", agencyKind: "frsc" },
  { slug: "sc-demo-nema", name: "NEMA North Central Zonal Office", type: "agency", agencyKind: "nema" },
  // Government trips group (fictional): convoys managed by its own convoy admin and desk.
  { slug: "sc-demo-gov", name: "Government trips", type: "fleet", groupKind: "government", controlRoom: "own", state: "FCT" },
];

/** Display names, plates and codes. Older versions of this script used the LEGACY values; they are adopted and renamed. */
export const DEMO_NAMES = {
  garrison: "Garrison Motor Park, Port Harcourt", utako: "Utako Motor Park, Abuja",
  route: "Port Harcourt – Abuja (Utako)",
  plates: { v1: "RSH-482-XA", v2: "RSH-517-XA", v3: "AWK-233-KD" },
  dupPlate: "RSH 517 XA",
  reportPlate: "ABJ-771-KY",
  riders: ["Amaka Nnadi", "Ifeanyi Ugwu", "Hadiza Lawal", "Bolaji Ojo", "Nkechi Eze", "Musa Garba"],
  shuttleRiders: ["Obinna Okeke", "Kemi Alade", "Uche Nwankwo", "Fatima Sani"],
  licence: { driver1: "RIV-DL-48213", driver2: "RIV-DL-50927", driver3: "ANA-DL-31644", govdriver1: "FCT-DL-22817", govdriver2: "FCT-DL-23904", govdriver3: "FCT-DL-24561", govdriver4: "FCT-DL-25078" },
} as const;
const LEGACY = {
  garrison: "Garrison Park (demo)", utako: "Utako Motor Park (demo)", route: "Garrison – Utako (demo)",
  plates: { v1: "DEMO-101-SC", v2: "DEMO-102-SC", v3: "DEMO-201-SC" }, dupPlate: "DEMO 102 SC", reportPlate: "DEMO-999-XX", tripPrefix: "SC-DEMO-",
} as const;
/** Old walkthrough trip codes looked like SC-DEMO-1234 (and SC-DEMO-H001 for history); new ones are ordinary SC-XXXXX codes. */
export const LEGACY_TRIP_PREFIX = LEGACY.tripPrefix;

const GARRISON: LngLat = [7.0498, 4.8156];
const UTAKO: LngLat = [7.4951, 9.0579];
const town = (n: string) => TOWNS.find((t) => t.name === n)!.at as LngLat;
/** Garrison (Port Harcourt) → Owerri → Onitsha → Auchi → Okene → Lokoja → Abuja (Utako). Waypoints only, no routing service needed. */
export const DEMO_PATH: LngLat[] = [GARRISON, town("Owerri"), town("Onitsha"), town("Auchi"), town("Okene"), town("Lokoja"), UTAKO];

export async function seedDemoAccounts(env: Record<string, string | undefined> = process.env) {
  const pw = env.DEMO_ACCOUNT_PASSWORD ?? "";
  if (!pw) throw new Error("DEMO_ACCOUNT_PASSWORD is not set. Set it (in Coolify: Environment Variables) and run again. Nothing was changed.");
  const weak = passwordProblem(pw);
  if (weak) throw new Error(`DEMO_ACCOUNT_PASSWORD is too weak: ${weak}`);
  await seedBase();
  const [platform] = await db.select().from(schema.tenants).where(eq(schema.tenants.slug, "platform"));
  const tid: Record<string, string> = { platform: platform.id };
  for (const t of TENANTS) {
    const [row] = await db.insert(schema.tenants).values({ slug: t.slug, name: t.name, type: t.type, groupKind: t.groupKind ?? "operator", isDemo: true, agencyKind: t.agencyKind ?? null, coverageStates: [], controlRoom: t.controlRoom ?? "auto", state: t.state ?? null })
      .onConflictDoUpdate({ target: schema.tenants.slug, set: { name: t.name, type: t.type, groupKind: t.groupKind ?? "operator", isDemo: true, agencyKind: t.agencyKind ?? null, status: "active", state: t.state ?? null } }).returning();
    tid[t.slug] = row.id;
  }

  const hash = await hashPassword(pw);
  const uid: Record<string, string> = {};
  const freshCode = async () => {
    for (;;) {
      const c = tripCode();
      if (!(await db.select({ id: schema.trips.id }).from(schema.trips).where(eq(schema.trips.code, c))).length) return c;
    }
  };
  for (const a of DEMO_ACCOUNTS) {
    const email = mail(a.short), username = `${a.short}.sc`;
    const e164 = a.phone ? toE164Ng(a.phone) : null;
    const [clash] = e164 ? await db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users).where(eq(schema.users.phone, e164)) : [];
    const phone = e164 && (!clash || clash.email === email) ? e164 : null;
    const [u] = await db.insert(schema.users).values({ username, email, displayName: a.name, passwordHash: hash, isSuperAdmin: !!a.superAdmin, isDemo: true, mustChangePassword: false, accountType: a.passenger ? "passenger" : "staff", phone })
      .onConflictDoUpdate({ target: schema.users.username, set: { email, displayName: a.name, passwordHash: hash, isSuperAdmin: !!a.superAdmin, isDemo: true, mustChangePassword: false, status: "active", phone } }).returning();
    uid[a.short] = u.id;
    if (a.tenant && a.role) await db.insert(schema.memberships).values({ userId: u.id, tenantId: tid[a.tenant], role: a.role }).onConflictDoNothing();
  }

  // Demo parks (own rows; the Utako one belongs to the demo park authority, so scan-out and missing-passenger checks apply only to demo trips).
  // Found by seed_key; rows from older seeds (same demo tenant, old or new name) are adopted and renamed.
  const park = async (key: string, name: string, legacy: string, at: LngLat, state: string, lga: string, authority: string | null) => {
    const [byKey] = await db.select().from(schema.parks).where(eq(schema.parks.seedKey, key));
    const [hit] = byKey ? [byKey] : await db.select().from(schema.parks).where(and(eq(schema.parks.tenantId, tid["sc-demo-lines"]), inArray(schema.parks.name, [legacy, name])));
    const vals = { seedKey: key, name, authorityTenantId: authority, lat: at[1], lon: at[0], radiusM: 400, state, lga };
    if (hit) { await db.update(schema.parks).set(vals).where(eq(schema.parks.id, hit.id)); return hit.id; }
    const [p] = await db.insert(schema.parks).values({ tenantId: tid["sc-demo-lines"], ...vals, zone: state === "FCT" ? "NC" : "SS" }).returning();
    return p.id;
  };
  const garrison = await park("demo-park-garrison", DEMO_NAMES.garrison, LEGACY.garrison, GARRISON, "Rivers", "Port-Harcourt", null);
  const utako = await park("demo-park-utako", DEMO_NAMES.utako, LEGACY.utako, UTAKO, "FCT", "Abuja Municipal", tid["sc-demo-utako-authority"]);

  const route = async (tenant: string) => {
    const key = `demo-route-${tenant}`;
    const [byKey] = await db.select().from(schema.routes).where(eq(schema.routes.seedKey, key));
    const [hit] = byKey ? [byKey] : await db.select().from(schema.routes).where(and(eq(schema.routes.tenantId, tid[tenant]), eq(schema.routes.originParkId, garrison), eq(schema.routes.destParkId, utako)));
    const vals = { seedKey: key, tenantId: tid[tenant], name: DEMO_NAMES.route, origin: "Port Harcourt", destination: "Abuja", originParkId: garrison, destParkId: utako, path: DEMO_PATH, bufferM: 3000, expectedMinutes: 600, fareKobo: 4_500_000, source: "waypoints" };
    if (hit) { await db.update(schema.routes).set(vals).where(eq(schema.routes.id, hit.id)); return hit.id; }
    return (await db.insert(schema.routes).values(vals).returning())[0].id;
  };
  const routeA = await route("sc-demo-lines"), routeB = await route("sc-demo-shuttle");

  const vehicle = async (key: "v1" | "v2" | "v3", tenant: string, model: string, seats: number) => {
    const plate = DEMO_NAMES.plates[key], legacy = LEGACY.plates[key], sk = `demo-vehicle-${key}`;
    const [byKey] = await db.select().from(schema.vehicles).where(eq(schema.vehicles.seedKey, sk));
    const [hit] = byKey ? [byKey] : await db.select().from(schema.vehicles).where(and(eq(schema.vehicles.tenantId, tid[tenant]), inArray(schema.vehicles.plate, [legacy, plate])));
    if (hit) { await db.update(schema.vehicles).set({ seedKey: sk, plate }).where(eq(schema.vehicles.id, hit.id)); return hit.id; }
    const y = new Date().getFullYear() + 1;
    return (await db.insert(schema.vehicles).values({ seedKey: sk, tenantId: tid[tenant], plate, model, seats, kind: "bus", color: "White", year: y - 3, insuranceExpires: `${y}-12-31`, roadworthinessExpires: `${y}-12-31` }).returning())[0].id;
  };
  const v1 = await vehicle("v1", "sc-demo-lines", "Toyota Hiace", 14);
  const v2 = await vehicle("v2", "sc-demo-lines", "Toyota Hiace", 14);
  const v3 = await vehicle("v3", "sc-demo-shuttle", "Toyota Coaster", 18);
  // The typed-twice duplicate (for Admin → Duplicates) follows the same plate.
  await db.update(schema.vehicles).set({ plate: DEMO_NAMES.dupPlate }).where(and(eq(schema.vehicles.tenantId, tid["sc-demo-lines"]), eq(schema.vehicles.plate, LEGACY.dupPlate)));

  // Old trip codes (SC-DEMO-1234, SC-DEMO-H001) in the demo organisations get ordinary codes; history trips keep a seed_key.
  const demoTids = Object.entries(tid).filter(([k]) => k.startsWith("sc-demo-")).map(([, id]) => id);
  const old = await db.select({ id: schema.trips.id, code: schema.trips.code, seedKey: schema.trips.seedKey }).from(schema.trips)
    .where(and(inArray(schema.trips.tenantId, demoTids), like(schema.trips.code, `${LEGACY.tripPrefix}%`)));
  for (const t of old) {
    const hist = /^SC-DEMO-H(\d+)$/.exec(t.code);
    await db.update(schema.trips).set({ code: await freshCode(), seedKey: t.seedKey ?? (hist ? `hist-${hist[1]}` : null) }).where(eq(schema.trips.id, t.id));
  }

  // Driver records. PINs: from DEMO_CANCEL_PIN / DEMO_DURESS_PIN if set; otherwise random, set once on creation and printed once.
  const printed: string[] = [];
  for (const [short, tenant] of [["driver1", "sc-demo-lines"], ["driver2", "sc-demo-lines"], ["driver3", "sc-demo-shuttle"], ["govdriver1", "sc-demo-gov"], ["govdriver2", "sc-demo-gov"], ["govdriver3", "sc-demo-gov"], ["govdriver4", "sc-demo-gov"]] as const) {
    const [hit] = await db.select().from(schema.drivers).where(eq(schema.drivers.userId, uid[short]));
    const envCancel = env.DEMO_CANCEL_PIN, envDuress = env.DEMO_DURESS_PIN;
    for (const p of [envCancel, envDuress]) if (p && !/^\d{4,6}$/.test(p)) throw new Error("DEMO_CANCEL_PIN / DEMO_DURESS_PIN must be 4–6 digits.");
    if (envCancel && envDuress && envCancel === envDuress) throw new Error("DEMO_CANCEL_PIN and DEMO_DURESS_PIN must differ.");
    const y = new Date().getFullYear() + 2;
    if (!hit) {
      const cancel = envCancel ?? String(randomInt(1000, 9999)); let duress = envDuress ?? String(randomInt(1000, 9999));
      while (duress === cancel) duress = String(randomInt(1000, 9999));
      await db.insert(schema.drivers).values({ userId: uid[short], tenantId: tid[tenant], licenseNo: DEMO_NAMES.licence[short], licenseExpires: `${y}-06-30`, bloodGroup: "O+", cancelPinHash: await hashPassword(cancel), duressPinHash: await hashPassword(duress) });
      if (!envCancel || !envDuress) printed.push(`${mail(short)}: cancel PIN ${cancel}, duress PIN ${duress}`);
    } else if (hit.licenseNo?.startsWith("DEMO-LIC-")) {
      await db.update(schema.drivers).set({ licenseNo: DEMO_NAMES.licence[short] }).where(eq(schema.drivers.userId, uid[short]));
    }
    if (hit && envCancel && envDuress) {
      await db.update(schema.drivers).set({ cancelPinHash: await hashPassword(envCancel), duressPinHash: await hashPassword(envDuress) }).where(eq(schema.drivers.userId, uid[short]));
    }
  }

  // Trips. Trip 1 (driver1) is the walkthrough trip: boarding at Garrison, ready for passengers. A new one is created when the
  // previous demo trip has departed. Trips 2 and 3 are already on the road near Okene, 2–3 km apart, so a panic on trip 2 warns trip 3.
  const now = Date.now();
  const openDemo = await db.select().from(schema.trips).where(and(eq(schema.trips.vehicleId, v1), inArray(schema.trips.status, ["scheduled", "boarding"]), isNull(schema.trips.manifestClosedAt)));
  let trip1 = openDemo[0];
  if (!trip1) {
    [trip1] = await db.insert(schema.trips).values({ tenantId: tid["sc-demo-lines"], routeId: routeA, vehicleId: v1, driverUserId: uid.driver1, parkId: garrison, destParkId: utako, fareKobo: 4_500_000, code: await freshCode(), scheduledAt: new Date(now + 90 * 60_000), status: "boarding" }).returning();
  }
  const onRoad = async (vehicleId: string, tenant: string, routeId: string, driver: string, progress: number) => {
    const live = await db.select().from(schema.trips).where(and(eq(schema.trips.vehicleId, vehicleId), eq(schema.trips.status, "departed")));
    const pos = pointAlong(DEMO_PATH, progress), next = pointAlong(DEMO_PATH, Math.min(1, progress + 0.005));
    const vals = { lastLat: pos[1], lastLon: pos[0], lastHeading: bearing(pos, next), lastSpeedKph: 72, lastFixAt: new Date(), progress, offRouteM: 30 };
    if (live[0]) { await db.update(schema.trips).set(vals).where(eq(schema.trips.id, live[0].id)); return live[0]; }
    const departedAt = new Date(now - Math.round(600 * progress) * 60_000);
    const [t] = await db.insert(schema.trips).values({ tenantId: tid[tenant], routeId, vehicleId, driverUserId: uid[driver], parkId: garrison, destParkId: utako, fareKobo: 4_500_000, code: await freshCode(), scheduledAt: departedAt, departedAt, status: "departed", ...vals }).returning();
    const pts = [];
    for (let k = 0; k <= 12; k++) { const p = pointAlong(DEMO_PATH, (progress * k) / 12); pts.push({ vehicleId, tripId: t.id, at: new Date(departedAt.getTime() + ((now - departedAt.getTime()) * k) / 12), lat: p[1], lon: p[0], speedKph: 70, heading: vals.lastHeading, source: "phone" }); }
    await db.insert(schema.positions).values(pts);
    return t;
  };
  const len = pathLengthM(DEMO_PATH);
  const trip2 = await onRoad(v2, "sc-demo-lines", routeA, "driver2", 0.66);
  const trip3 = await onRoad(v3, "sc-demo-shuttle", routeB, "driver3", 0.66 - 2500 / len);

  // Passengers (fictional). passenger1 rides trip 2 (on the road: ticket + SOS). passenger2 has a self-reported travel.
  const pax = async (tripId: string, seat: number, name: string, phone: string | null, extra: Partial<typeof schema.passengers.$inferInsert> = {}) => {
    const [hit] = await db.select({ id: schema.passengers.id }).from(schema.passengers).where(and(eq(schema.passengers.tripId, tripId), eq(schema.passengers.seatNo, seat)));
    // Re-run: keep the row, update the (fictional) name so older "Demo Rider" names are replaced.
    if (hit) { await db.update(schema.passengers).set({ nameEnc: encrypt(name), nokNameEnc: encrypt(nokNameFor(name)) }).where(eq(schema.passengers.id, hit.id)); return hit.id; }
    const nok = `23480300099${String(seat).padStart(2, "0")}`;
    const [p] = await db.insert(schema.passengers).values({ tripId, seatNo: seat, nameEnc: encrypt(name), phoneEnc: phone ? encrypt(phone) : null, phoneHash: phone ? hmac(phone, "phone") : null, nokNameEnc: encrypt(nokNameFor(name)), nokPhoneEnc: encrypt(nok), nokRelationship: "sibling", ageBand: "adult", verificationLevel: 1, checks: phone ? { phonePresent: true } : {}, boardingStatus: "boarded", boardedAt: new Date(), farePaidKobo: 4_500_000, paymentMethod: "cash", source: "staff", ...extra }).returning({ id: schema.passengers.id });
    return p.id;
  };
  await pax(trip2.id, 1, DEMO_NAMES.riders[0], "2348030009101");
  for (let s = 2; s <= 6; s++) await pax(trip2.id, s, DEMO_NAMES.riders[s - 1]!, `234803000920${s}`);
  for (let s = 1; s <= 4; s++) await pax(trip3.id, s, DEMO_NAMES.shuttleRiders[s - 1]!, `234803000930${s}`);
  const p2 = "2348030009102";
  const [report] = await db.select({ id: schema.travelReports.id }).from(schema.travelReports).where(eq(schema.travelReports.phoneHash, hmac(p2, "phone")));
  if (report) await db.update(schema.travelReports).set({ nameEnc: encrypt("Oluwaseun Afolabi"), nokNameEnc: encrypt("Folake Afolabi"), plate: DEMO_NAMES.reportPlate }).where(and(eq(schema.travelReports.id, report.id), inArray(schema.travelReports.plate, [LEGACY.reportPlate, DEMO_NAMES.reportPlate])));
  if (report) await db.update(schema.travelReports).set({ notes: "Self-reported travel (park not on the platform)." }).where(eq(schema.travelReports.id, report.id));
  if (!report) await db.insert(schema.travelReports).values({ phoneHash: hmac(p2, "phone"), nameEnc: encrypt("Oluwaseun Afolabi"), phoneEnc: encrypt(p2), nokNameEnc: encrypt("Folake Afolabi"), nokPhoneEnc: encrypt("2348030009988"), plate: DEMO_NAMES.reportPlate, travelDate: new Date(now - 86_400_000).toISOString().slice(0, 10), seat: "5", notes: "Self-reported travel (park not on the platform)." });

  // Rows left by older live-map simulations ("DEMO …", "… (demo)") get plain names too (is_demo rows only).
  const { renameLegacySimulation } = await import("@/lib/demo");
  await renameLegacySimulation();
  const { seedDemoAi } = await import("./demo-ai");
  await seedDemoAi({ tid, uid, routeA, routeB, v1, v2, v3, garrison, utako, trip2, trip3, path: DEMO_PATH });
  const { seedDemoPrivate } = await import("./demo-private");
  const priv = await seedDemoPrivate(hash, mail);
  console.log(`[demo-accounts] private traveller traveller.sc: trip ${priv.activeTrip.code} under way Ikeja → Abuja with 2 companions; ambulance crew ambulance.sc (Lokoja).`);
  console.log(`[demo-accounts] ${DEMO_ACCOUNTS.length + 2} demo accounts ready (emails <name>.sc@${DEMO_DOMAIN}); password = DEMO_ACCOUNT_PASSWORD (not printed).`);
  console.log(`[demo-accounts] walkthrough trip ${trip1.code} is boarding at ${DEMO_NAMES.garrison} → ${DEMO_NAMES.utako}. On the road: ${trip2.code} (driver2) and ${trip3.code} (driver3, ~2.5 km behind).`);
  if (printed.length) console.log(`[demo-accounts] driver PINs (shown once; set DEMO_CANCEL_PIN and DEMO_DURESS_PIN to choose them):\n  ${printed.join("\n  ")}`);
  const { seedDemoGov } = await import("./demo-gov");
  const gov = await seedDemoGov(tid["sc-demo-gov"], { d1: uid.govdriver1, d2: uid.govdriver2, d3: uid.govdriver3, d4: uid.govdriver4, admin: uid.govadmin });
  console.log(`[demo-accounts] government trips: convoy ${gov.moving} on the move Abuja → Lokoja (govadmin.sc, govdesk.sc, govdriver1.sc, govdriver2.sc); ${gov.planned} planned.`);
  console.log(`[demo-accounts] critical corridor convoys: ${gov.corridor.join(", ")} (govdriver3.sc, govdriver4.sc). FRSC liaison: frscliaison.sc.`);
  const { seedDemoGeofences } = await import("./geofences");
  await seedDemoGeofences();
  const { backfillRevenueShares } = await import("@/lib/manifest");
  await backfillRevenueShares();
  return { tenants: tid, users: uid, trips: { boarding: trip1.id, onRoad: trip2.id, behind: trip3.id }, codes: { boarding: trip1.code, onRoad: trip2.code, behind: trip3.code } };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try { await seedDemoAccounts(); }
  catch (e) { console.error(`[demo-accounts] ${(e as Error).message}`); process.exitCode = 1; }
  finally { await pg.end({ timeout: 5 }); }
}
