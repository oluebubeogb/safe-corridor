import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { getActiveViewer } from "@/lib/guard";
import { hmac } from "@/lib/crypto";
import { getPassengerSession } from "@/lib/directory";
import { sameOrigin } from "@/lib/net";
import { allowShared } from "@/lib/rateLimit";
import { activeIncidentIdForTrip } from "@/lib/sosMedia";
import { publisherForIncident } from "@/lib/smartsos";

export const dynamic = "force-dynamic";
const UUID = /^[0-9a-f-]{36}$/i;

/** Fresh LiveKit publisher token for the traveller's phone (private trip SOS). */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ ok: false, error: "Bad origin" }, { status: 403 });
  const body = await req.json().catch(() => null) as { tripId?: unknown } | null;
  const tripId = typeof body?.tripId === "string" ? body.tripId : "";
  if (!UUID.test(tripId)) return NextResponse.json({ ok: false, error: "Bad request" }, { status: 400 });
  const v = await getActiveViewer();
  const phoneHash = v?.user.phone ? hmac(v.user.phone, "phone") : v ? null : (await getPassengerSession())?.phoneHash ?? null;
  if (!phoneHash) return NextResponse.json({ ok: false, error: "Sign in" }, { status: 401 });
  if (!(await allowShared(`psostoken:${phoneHash}`, 30, 10 * 60_000))) return NextResponse.json({ ok: false, error: "Too many requests" }, { status: 429 });
  const [own] = await db.select({ id: schema.privateTrips.tripId }).from(schema.privateTrips)
    .where(and(eq(schema.privateTrips.tripId, tripId), eq(schema.privateTrips.phoneHash, phoneHash)));
  if (!own) return NextResponse.json({ ok: false, error: "Not found" }, { status: 404 });
  const incidentId = await activeIncidentIdForTrip(tripId);
  if (!incidentId) return NextResponse.json({ ok: false, error: "No open SOS" }, { status: 404 });
  const smart = await publisherForIncident(incidentId, `private-${phoneHash.slice(0, 12)}`, { reopen: false });
  if (!smart) return NextResponse.json({ ok: false, error: "Live stream is not available." }, { status: 409 });
  return NextResponse.json({ ok: true, livekit: smart });
}
