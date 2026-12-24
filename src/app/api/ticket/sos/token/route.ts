import { NextResponse } from "next/server";
import { z } from "zod";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, schema } from "@/db";
import { checkTicketToken } from "@/lib/crypto";
import { allowShared } from "@/lib/rateLimit";
import { requestIp } from "@/lib/net";
import { publisherForIncident } from "@/lib/smartsos";

export const dynamic = "force-dynamic";

const Body = z.object({ pid: z.string().uuid(), t: z.string().min(10).max(64) });

/** Fresh LiveKit publisher token for the phone (the 15 min token expired or the live link dropped). */
export async function POST(req: Request) {
  if (!(await allowShared(`sostoken:${requestIp(req)}`, 30, 10 * 60_000))) return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success || !checkTicketToken(b.data.pid, b.data.t)) return NextResponse.json({ error: "Invalid ticket" }, { status: 401 });
  const [row] = await db.select({ tripId: schema.trips.id }).from(schema.passengers).innerJoin(schema.trips, eq(schema.trips.id, schema.passengers.tripId)).where(eq(schema.passengers.id, b.data.pid));
  if (!row) return NextResponse.json({ error: "Invalid ticket" }, { status: 401 });
  const active = await db.select({ id: schema.incidents.id }).from(schema.incidents)
    .where(and(eq(schema.incidents.tripId, row.tripId), eq(schema.incidents.trigger, "passenger_panic"), inArray(schema.incidents.status, ["open", "acknowledged", "confirmed"])))
    .orderBy(desc(schema.incidents.createdAt)).limit(1);
  if (!active.length) return NextResponse.json({ error: "No open SOS" }, { status: 404 });
  const smart = await publisherForIncident(active[0]!.id, `ticket-${b.data.pid.slice(0, 8)}`, { reopen: false });
  if (!smart) return NextResponse.json({ error: "Live stream is not available." }, { status: 409 });
  return NextResponse.json({ ok: true, livekit: smart });
}
