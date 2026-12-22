import { createHash } from "crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { decrypt } from "./crypto";
import { maskNin } from "./directory";
import { starName, starPhone } from "./manifestPii";
import { textPdf, type PdfLine } from "./pdf";
import { audit } from "./audit";
import { checksDone, levelInfo } from "./verification";
import { getSettings } from "./settings";
import { lagosDate } from "./schedules";

const fmt = (d: Date | null | undefined) => (d ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos" }).format(d) + " WAT" : "-");
const naira = (k: number | null | undefined) => (k == null ? "-" : `N${(k / 100).toLocaleString("en-NG")}`);
export const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** Builds the sealed manifest PDF for a trip. Names, phones, NIN and next of kin are masked. */
export async function buildManifestPdf(tripId: string, closedAt: Date, closedByName: string | null, opts?: { watermark?: string }) {
  const [row] = await db.select({ t: schema.trips, r: schema.routes, plate: schema.vehicles.plate, model: schema.vehicles.model, tenant: schema.tenants.name, driver: schema.users.displayName })
    .from(schema.trips).innerJoin(schema.routes, eq(schema.routes.id, schema.trips.routeId)).innerJoin(schema.vehicles, eq(schema.vehicles.id, schema.trips.vehicleId))
    .innerJoin(schema.tenants, eq(schema.tenants.id, schema.trips.tenantId)).leftJoin(schema.users, eq(schema.users.id, schema.trips.driverUserId)).where(eq(schema.trips.id, tripId));
  if (!row) throw new Error("Trip not found");
  const pax = await db.select().from(schema.passengers).where(eq(schema.passengers.tripId, tripId)).orderBy(asc(schema.passengers.seatNo));
  const L: PdfLine[] = [
    { text: "Safe Corridor - sealed passenger manifest", size: 15, bold: true },
    { text: `${row.t.code}  ${row.r.origin} -> ${row.r.destination}`, size: 11, bold: true, gap: 4 },
    { text: `Operator: ${row.tenant}   Vehicle: ${row.plate}${row.model ? ` (${row.model})` : ""}   Driver: ${row.driver ?? "not assigned"}` },
    { text: `Scheduled: ${fmt(row.t.scheduledAt)}   Departed: ${fmt(row.t.departedAt ?? closedAt)}   Closed: ${fmt(closedAt)} by ${closedByName ?? "system"}` },
    { text: `Passengers: ${pax.filter((p) => p.boardingStatus !== "no_show").length} (no-shows ${pax.filter((p) => p.boardingStatus === "no_show").length})`, gap: 2 },
    { text: "Seat  Name / phone / NIN                          Next of kin                       Fare        Level  Checks", bold: true, gap: 8 },
  ];
  for (const p of pax) {
    const nin = p.ninEnc ? maskNin(decrypt(p.ninEnc)) : "-";
    const phone = p.phoneEnc ? starPhone(decrypt(p.phoneEnc)) : "-";
    const name = starName(decrypt(p.nameEnc)).slice(0, 30).padEnd(30);
    const nok = starName(decrypt(p.nokNameEnc)).slice(0, 22);
    const nokPh = starPhone(decrypt(p.nokPhoneEnc));
    L.push({ text: `${String(p.seatNo).padEnd(5)} ${name}  NOK ${nok} ${nokPh}  ${naira(p.farePaidKobo)}  ${levelInfo(p.verificationLevel).code}  ${p.boardingStatus}`, gap: 3 });
    L.push({ text: `      phone ${phone}  NIN ${nin}  ${p.nokRelationship ?? ""}  ${checksDone(p.checks ?? {}, !!p.ninEnc).join(", ")}${p.paymentMethod ? `  paid ${p.paymentMethod}` : ""}`, size: 8 });
  }
  L.push({ text: "This PDF is the record of the manifest at departure. Its SHA-256 is stored by the platform; recompute it to check the file is unaltered.", size: 8, gap: 12 });
  return textPdf(L, { title: `Manifest ${row.t.code}`, watermark: opts?.watermark });
}

/** Closes the manifest: timestamp, PDF snapshot, SHA-256, revenue shares, audit. Idempotent. */
export async function closeManifest(tripId: string, userId: string | null, ip?: string | null) {
  const [t] = await db.select().from(schema.trips).where(eq(schema.trips.id, tripId));
  if (!t) throw new Error("Trip not found");
  if (t.manifestClosedAt) {
    const sealed = await ensureSealedPdf(tripId);
    return { closedAt: t.manifestClosedAt, sha256: "hash" in sealed ? sealed.hash : t.manifestSha256, already: true };
  }
  const closedAt = new Date();
  const [u] = userId ? await db.select({ n: schema.users.displayName }).from(schema.users).where(eq(schema.users.id, userId)) : [];
  const pdf = await buildManifestPdf(tripId, closedAt, u?.n ?? null);
  const hash = sha256(pdf);
  const r = await db.update(schema.trips).set({ manifestClosedAt: closedAt, manifestClosedBy: userId, manifestPdf: pdf, manifestSha256: hash })
    .where(and(eq(schema.trips.id, tripId), isNull(schema.trips.manifestClosedAt))).returning({ id: schema.trips.id });
  if (!r.length) { const [again] = await db.select().from(schema.trips).where(eq(schema.trips.id, tripId)); return { closedAt: again.manifestClosedAt, sha256: again.manifestSha256, already: true }; }
  await recordRevenueShares(tripId);
  await audit(userId, "manifest_close", "trip", tripId, `sha256=${hash}`, ip);
  try { const { dispatchManifest } = await import("./manifestAccess"); await dispatchManifest(tripId); } catch (e) { console.error("[manifest] dispatch failed", e); }
  return { closedAt, sha256: hash, already: false };
}

/** One revenue-share row per paid, boarded fare at manifest close. The fee rate (bps) is captured on the row. */
export async function recordRevenueShares(tripId: string) {
  const [t] = await db.select().from(schema.trips).where(eq(schema.trips.id, tripId));
  const { feeBps } = await getSettings();
  const pax = await db.select().from(schema.passengers).where(eq(schema.passengers.tripId, tripId));
  const day = lagosDate(t.departedAt ?? t.manifestClosedAt ?? new Date());
  let n = 0;
  for (const p of pax) {
    if (p.boardingStatus === "no_show" || !p.farePaidKobo || p.farePaidKobo <= 0) continue;
    const fee = Math.round((p.farePaidKobo * feeBps) / 10_000);
    const ins = await db.insert(schema.revenueShares).values({
      tenantId: t.tenantId, tripId, passengerId: p.id, serviceDate: day, channel: p.bookingId || p.paymentMethod === "online" ? "online" : "cash",
      grossKobo: p.farePaidKobo, feeBps, feeKobo: fee, operatorKobo: p.farePaidKobo - fee,
    }).onConflictDoNothing().returning({ id: schema.revenueShares.id });
    n += ins.length;
  }
  return n;
}

/**
 * Creates the missing revenue shares for trips that departed or arrived without them (seeded and simulated trips).
 * Same rules as recordRevenueShares: one row per paid fare that is not a no-show. Idempotent.
 */
export async function backfillRevenueShares() {
  const [todo] = await db.execute<{ n: number }>(sql`
    select 1::int as n from trips t join passengers p on p.trip_id = t.id
    where t.status in ('departed', 'arrived') and p.fare_paid_kobo > 0 and p.boarding_status <> 'no_show'
      and not exists (select 1 from revenue_shares s where s.passenger_id = p.id)
    limit 1`);
  if (!todo) return 0;
  const { feeBps } = await getSettings();
  const [r] = await db.execute<{ n: number }>(sql`
    with ins as (
      insert into revenue_shares (tenant_id, trip_id, passenger_id, service_date, channel, gross_kobo, fee_bps, fee_kobo, operator_kobo)
      select t.tenant_id, t.id, p.id,
        to_char(coalesce(t.departed_at, t.manifest_closed_at, t.scheduled_at) at time zone 'Africa/Lagos', 'YYYY-MM-DD'),
        case when p.booking_id is not null or p.payment_method = 'online' then 'online' else 'cash' end,
        p.fare_paid_kobo, ${feeBps},
        round(p.fare_paid_kobo::numeric * ${feeBps} / 10000)::int,
        p.fare_paid_kobo - round(p.fare_paid_kobo::numeric * ${feeBps} / 10000)::int
      from trips t join passengers p on p.trip_id = t.id
      where t.status in ('departed', 'arrived') and p.fare_paid_kobo > 0 and p.boarding_status <> 'no_show'
      on conflict (passenger_id) do nothing
      returning 1
    )
    select count(*)::int as n from ins`);
  return r?.n ?? 0;
}

export async function verifyManifestPdf(tripId: string) {
  const [t] = await db.select({ pdf: schema.trips.manifestPdf, hash: schema.trips.manifestSha256 }).from(schema.trips).where(eq(schema.trips.id, tripId));
  if (!t?.pdf || !t.hash) return null;
  return sha256(t.pdf) === t.hash;
}

function asBuf(b: Buffer | Uint8Array | null | undefined): Buffer | null {
  if (!b || !b.length) return null;
  return Buffer.isBuffer(b) ? b : Buffer.from(b);
}

/**
 * Return the sealed PDF, rebuilding it from the passenger record when the stored file is missing
 * (retention, a seed, or a close path that only set the timestamp). The original SHA-256 is kept
 * when it already exists, so a format change does not overwrite the proof of what was first sealed.
 */
export async function ensureSealedPdf(tripId: string): Promise<{ pdf: Buffer; hash: string; rebuilt: boolean; intact: boolean } | { error: "not_found" | "not_closed" }> {
  const [t] = await db.select().from(schema.trips).where(eq(schema.trips.id, tripId));
  if (!t) return { error: "not_found" };
  if (!t.manifestClosedAt && !t.manifestSha256) return { error: "not_closed" };
  const existing = asBuf(t.manifestPdf);
  if (existing && t.manifestSha256) {
    return { pdf: existing, hash: t.manifestSha256, rebuilt: false, intact: sha256(existing) === t.manifestSha256 };
  }
  const [u] = t.manifestClosedBy ? await db.select({ n: schema.users.displayName }).from(schema.users).where(eq(schema.users.id, t.manifestClosedBy)) : [];
  const pdf = await buildManifestPdf(tripId, t.manifestClosedAt ?? new Date(), u?.n ?? null);
  const newHash = sha256(pdf);
  const hash = t.manifestSha256 ?? newHash;
  const intact = !t.manifestSha256 || newHash === t.manifestSha256;
  await db.update(schema.trips).set({ manifestPdf: pdf, manifestSha256: hash }).where(eq(schema.trips.id, tripId));
  return { pdf, hash, rebuilt: true, intact };
}

