import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { getActiveViewer } from "@/lib/guard";
import { hmac } from "@/lib/crypto";
import { getPassengerSession } from "@/lib/directory";
import { sameOrigin } from "@/lib/net";
import { allowShared } from "@/lib/rateLimit";
import { activeIncidentIdForTrip, uploadClipFromForm } from "@/lib/sosMedia";

export const dynamic = "force-dynamic";
const UUID = /^[0-9a-f-]{36}$/i;

/** Saved audio/video clips from the traveller's phone while a private trip SOS is active (Smart SOS media). */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ ok: false, error: "Bad origin" }, { status: 403 });
  const form = await req.formData().catch(() => null);
  const tripId = form ? String(form.get("tripId") ?? "") : "";
  if (!form || !UUID.test(tripId)) return NextResponse.json({ ok: false, error: "Bad request" }, { status: 400 });
  const v = await getActiveViewer();
  const phoneHash = v?.user.phone ? hmac(v.user.phone, "phone") : v ? null : (await getPassengerSession())?.phoneHash ?? null;
  if (!phoneHash) return NextResponse.json({ ok: false, error: "Sign in" }, { status: 401 });
  if (!(await allowShared(`psosmedia:${phoneHash}`, 60, 10 * 60_000))) return NextResponse.json({ ok: false, error: "Too many requests" }, { status: 429 });
  const [own] = await db.select({ id: schema.privateTrips.tripId }).from(schema.privateTrips)
    .where(and(eq(schema.privateTrips.tripId, tripId), eq(schema.privateTrips.phoneHash, phoneHash)));
  if (!own) return NextResponse.json({ ok: false, error: "Not found" }, { status: 404 });
  const incidentId = await activeIncidentIdForTrip(tripId);
  if (!incidentId) return NextResponse.json({ ok: false, error: "No open SOS" }, { status: 404 });
  return uploadClipFromForm(incidentId, form, new URL(req.url).searchParams.get("cam"));
}
