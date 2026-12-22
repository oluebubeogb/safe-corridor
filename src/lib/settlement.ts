import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { paymentProvider } from "./payments";
import { audit } from "./audit";
import { addDays, lagosDate } from "./schedules";

/**
 * Daily settlement (client doc step 11): for the service day, every pending revenue share is grouped per operator.
 * Online fares are held by the platform: the operator is owed online gross − fee. Cash fares are already with the operator, so their fee
 * is netted against the online payout. A negative net is carried forward (the operator owes the platform). Payout is mock unless a real
 * provider's payout is wired (Paystack/Monnify payouts are stubs that return "manual").
 */
export async function runSettlement(day: string, actorUserId: string | null = null) {
  const rows = await db.select({
    tenantId: schema.revenueShares.tenantId,
    fares: sql<number>`count(*)::int`,
    online: sql<string>`coalesce(sum(case when ${schema.revenueShares.channel} = 'online' then ${schema.revenueShares.grossKobo} end), 0)::bigint`,
    cash: sql<string>`coalesce(sum(case when ${schema.revenueShares.channel} = 'cash' then ${schema.revenueShares.grossKobo} end), 0)::bigint`,
    fee: sql<string>`coalesce(sum(${schema.revenueShares.feeKobo}), 0)::bigint`,
  }).from(schema.revenueShares).where(and(eq(schema.revenueShares.serviceDate, day), eq(schema.revenueShares.status, "pending"))).groupBy(schema.revenueShares.tenantId);
  const p = paymentProvider();
  const out = [];
  for (const r of rows) {
    const fares = Number(r.fares), online = Number(r.online), cash = Number(r.cash), fee = Number(r.fee);
    const net = online - fee;
    const [existing] = await db.select().from(schema.settlements).where(and(eq(schema.settlements.tenantId, r.tenantId), eq(schema.settlements.serviceDate, day)));
    const vals = { fares: (existing?.fares ?? 0) + fares, onlineGrossKobo: (existing?.onlineGrossKobo ?? 0) + online, cashGrossKobo: (existing?.cashGrossKobo ?? 0) + cash, feeKobo: (existing?.feeKobo ?? 0) + fee, netPayoutKobo: (existing?.netPayoutKobo ?? 0) + net };
    const [s] = existing
      ? await db.update(schema.settlements).set(vals).where(eq(schema.settlements.id, existing.id)).returning()
      : await db.insert(schema.settlements).values({ tenantId: r.tenantId, serviceDate: day, ...vals }).returning();
    await db.update(schema.revenueShares).set({ status: "settled", settlementId: s.id }).where(and(eq(schema.revenueShares.tenantId, r.tenantId), eq(schema.revenueShares.serviceDate, day), eq(schema.revenueShares.status, "pending")));
    let status = "carried", ref: string | null = null;
    // Pay only this run's net (a re-run for the same day adds late fares without paying the earlier part twice).
    if (net > 0) {
      const po = await p.payout({ tenantId: r.tenantId, amountKobo: net, reference: `STL-${day}-${s.id.slice(0, 8)}` }).catch(() => ({ status: "failed" as const, reference: null }));
      status = po.status === "paid" ? "paid" : po.status === "manual" ? "pending" : "failed"; ref = po.reference;
    }
    await db.update(schema.settlements).set({ status, payoutRef: ref, paidAt: status === "paid" ? new Date() : null }).where(eq(schema.settlements.id, s.id));
    out.push({ ...s, status, payoutRef: ref });
  }
  await audit(actorUserId, "settlement_run", "settlement", day, `${out.length} operator(s) via ${p.name}`, null);
  return out;
}

/** Worker: settle yesterday once a day after 02:00 WAT. */
let lastRunDay = "";
export async function runDailySettlement(now = new Date()) {
  const lagosHour = (now.getUTCHours() + 1) % 24;
  const today = lagosDate(now);
  if (lagosHour < 2 || lastRunDay === today) return null;
  lastRunDay = today;
  return runSettlement(addDays(today, -1));
}

export async function statements(tenantIds: string[] | null, limit = 60) {
  return db.select({ s: schema.settlements, operator: schema.tenants.name }).from(schema.settlements).innerJoin(schema.tenants, eq(schema.tenants.id, schema.settlements.tenantId))
    .where(tenantIds ? inArray(schema.settlements.tenantId, tenantIds.length ? tenantIds : ["00000000-0000-0000-0000-000000000000"]) : undefined)
    .orderBy(desc(schema.settlements.serviceDate)).limit(limit);
}

/** One page of statements plus the total count (newest first). */
export async function statementsPage(tenantIds: string[] | null, paging: { page: number; size: number }) {
  const where = tenantIds ? inArray(schema.settlements.tenantId, tenantIds.length ? tenantIds : ["00000000-0000-0000-0000-000000000000"]) : undefined;
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.settlements).where(where);
  const last = Math.max(1, Math.ceil(n / paging.size)), page = Math.min(paging.page, last);
  const rows = await db.select({ s: schema.settlements, operator: schema.tenants.name }).from(schema.settlements).innerJoin(schema.tenants, eq(schema.tenants.id, schema.settlements.tenantId))
    .where(where).orderBy(desc(schema.settlements.serviceDate)).limit(paging.size).offset((page - 1) * paging.size);
  return { rows, total: n, page };
}

/** Daily revenue shares and channel split for the finance charts (days with no fares are filled with zeros). */
export async function ledgerSeries(tenantIds: string[] | null, fromDay: string, toDay: string) {
  const scope = tenantIds ? (tenantIds.length ? inArray(schema.revenueShares.tenantId, tenantIds) : sql`false`) : undefined;
  const where = and(scope, gte(schema.revenueShares.serviceDate, fromDay), lte(schema.revenueShares.serviceDate, toDay));
  const [dayRows, chRows] = await Promise.all([
    db.select({
      day: schema.revenueShares.serviceDate,
      gross: sql<string>`coalesce(sum(${schema.revenueShares.grossKobo}),0)::bigint`,
      fee: sql<string>`coalesce(sum(${schema.revenueShares.feeKobo}),0)::bigint`,
      operator: sql<string>`coalesce(sum(${schema.revenueShares.operatorKobo}),0)::bigint`,
      fares: sql<number>`count(*)::int`,
    }).from(schema.revenueShares).where(where).groupBy(schema.revenueShares.serviceDate),
    db.select({
      channel: schema.revenueShares.channel,
      gross: sql<string>`coalesce(sum(${schema.revenueShares.grossKobo}),0)::bigint`,
      fee: sql<string>`coalesce(sum(${schema.revenueShares.feeKobo}),0)::bigint`,
      fares: sql<number>`count(*)::int`,
    }).from(schema.revenueShares).where(where).groupBy(schema.revenueShares.channel),
  ]);
  const byDay = new Map(dayRows.map((r) => [r.day, r]));
  const days: { day: string; gross: number; fee: number; operator: number; fares: number }[] = [];
  for (let d = fromDay; d <= toDay && days.length < 367; d = addDays(d, 1)) {
    const r = byDay.get(d);
    days.push({ day: d, gross: Number(r?.gross ?? 0), fee: Number(r?.fee ?? 0), operator: Number(r?.operator ?? 0), fares: Number(r?.fares ?? 0) });
  }
  return {
    days,
    channels: chRows.map((r) => ({ channel: r.channel, gross: Number(r.gross), fee: Number(r.fee), fares: Number(r.fares) })),
  };
}

export async function ledgerTotals(tenantIds: string[] | null) {
  const where = tenantIds ? inArray(schema.revenueShares.tenantId, tenantIds.length ? tenantIds : ["00000000-0000-0000-0000-000000000000"]) : undefined;
  // Sums use bigint: the total can pass the 32-bit integer limit (about ₦21.4M in kobo).
  const [r] = await db.select({
    fares: sql<number>`count(*)::int`, gross: sql<string>`coalesce(sum(${schema.revenueShares.grossKobo}),0)::bigint`, fee: sql<string>`coalesce(sum(${schema.revenueShares.feeKobo}),0)::bigint`,
    pending: sql<string>`coalesce(sum(case when ${schema.revenueShares.status}='pending' then ${schema.revenueShares.feeKobo} end),0)::bigint`,
  }).from(schema.revenueShares).where(where);
  return { fares: Number(r?.fares ?? 0), gross: Number(r?.gross ?? 0), fee: Number(r?.fee ?? 0), pending: Number(r?.pending ?? 0) };
}
