import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { apiViewer, json } from "@/lib/apiHelpers";
import { allowShared } from "@/lib/rateLimit";
import { activeIncidentIdForTrip } from "@/lib/sosMedia";
import { publisherForIncident } from "@/lib/smartsos";

export const dynamic = "force-dynamic";
const UUID = /^[0-9a-f-]{36}$/i;

/** Fresh LiveKit publisher token for the rider's phone (cab ride SOS). */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const a = await apiViewer(req); if ("res" in a) return a.res;
  const id = (await params).id;
  if (!UUID.test(id)) return json({ error: "Not found" }, 404);
  const [r] = await db.select({ tripId: schema.rideRequests.tripId }).from(schema.rideRequests)
    .where(and(eq(schema.rideRequests.id, id), eq(schema.rideRequests.riderUserId, a.v.user.id)));
  if (!r?.tripId) return json({ error: "Not found" }, 404);
  if (!(await allowShared(`rsostoken:${a.v.user.id}`, 30, 10 * 60_000))) return json({ ok: false, error: "Too many requests" }, 429);
  const incidentId = await activeIncidentIdForTrip(r.tripId);
  if (!incidentId) return json({ error: "No open SOS" }, 404);
  const smart = await publisherForIncident(incidentId, `ride-${a.v.user.id.slice(0, 8)}`, { reopen: false });
  if (!smart) return json({ error: "Live stream is not available." }, 409);
  return json({ ok: true, livekit: smart });
}
