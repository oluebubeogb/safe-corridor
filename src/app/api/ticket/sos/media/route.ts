import { NextResponse } from "next/server";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, schema } from "@/db";
import { checkTicketToken } from "@/lib/crypto";
import { allowShared } from "@/lib/rateLimit";
import { requestIp } from "@/lib/net";
import { uploadClipFromForm } from "@/lib/sosMedia";

export const dynamic = "force-dynamic";

/** Saved audio/video clips from the passenger's phone while a ticket SOS is active (Smart SOS media). */
export async function POST(req: Request) {
  if (!(await allowShared(`sosmedia:${requestIp(req)}`, 60, 10 * 60_000))) return NextResponse.json({ ok: false, error: "Too many requests" }, { status: 429 });
  const form = await req.formData().catch(() => null);
  const pid = form ? String(form.get("pid") ?? "") : "";
  const t = form ? String(form.get("t") ?? "") : "";
  if (!form || !checkTicketToken(pid, t)) return NextResponse.json({ ok: false, error: "Invalid ticket" }, { status: 401 });
  const [row] = await db.select({ trip: schema.trips }).from(schema.passengers).innerJoin(schema.trips, eq(schema.trips.id, schema.passengers.tripId)).where(eq(schema.passengers.id, pid));
  if (!row) return NextResponse.json({ ok: false, error: "Invalid ticket" }, { status: 401 });
  const active = await db.select({ id: schema.incidents.id }).from(schema.incidents)
    .where(and(eq(schema.incidents.tripId, row.trip.id), eq(schema.incidents.trigger, "passenger_panic"), inArray(schema.incidents.status, ["open", "acknowledged", "confirmed"])))
    .orderBy(desc(schema.incidents.createdAt)).limit(1);
  if (!active.length) return NextResponse.json({ ok: false, error: "No open SOS" }, { status: 404 });
  return uploadClipFromForm(active[0]!.id, form, new URL(req.url).searchParams.get("cam"));
}
