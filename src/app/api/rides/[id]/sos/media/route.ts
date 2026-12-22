import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { apiViewer } from "@/lib/apiHelpers";
import { allowShared } from "@/lib/rateLimit";
import { activeIncidentIdForTrip, uploadClipFromForm } from "@/lib/sosMedia";

export const dynamic = "force-dynamic";
const UUID = /^[0-9a-f-]{36}$/i;

/** Saved audio/video clips from the rider's phone while a cab ride SOS is active (Smart SOS media). */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const a = await apiViewer(req); if ("res" in a) return a.res;
  const id = (await params).id;
  if (!UUID.test(id)) return NextResponse.json({ ok: false, error: "Not found" }, { status: 404 });
  const [r] = await db.select({ tripId: schema.rideRequests.tripId }).from(schema.rideRequests)
    .where(and(eq(schema.rideRequests.id, id), eq(schema.rideRequests.riderUserId, a.v.user.id)));
  if (!r?.tripId) return NextResponse.json({ ok: false, error: "Not found" }, { status: 404 });
  if (!(await allowShared(`rsosmedia:${a.v.user.id}`, 60, 10 * 60_000))) return NextResponse.json({ ok: false, error: "Too many requests" }, { status: 429 });
  const incidentId = await activeIncidentIdForTrip(r.tripId);
  if (!incidentId) return NextResponse.json({ ok: false, error: "No open SOS" }, { status: 404 });
  const form = await req.formData().catch(() => null);
  if (!form) return NextResponse.json({ ok: false, error: "Bad request" }, { status: 400 });
  return uploadClipFromForm(incidentId, form, new URL(req.url).searchParams.get("cam"));
}
