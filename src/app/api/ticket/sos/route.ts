import { NextResponse } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { checkTicketToken } from "@/lib/crypto";
import { raiseIncident } from "@/lib/incidents";
import { allowShared } from "@/lib/rateLimit";
import { requestIp } from "@/lib/net";
import { publisherForIncident } from "@/lib/smartsos";

const Body = z.object({ pid: z.string().uuid(), t: z.string().min(10).max(64), lat: z.number().min(-90).max(90).nullable().optional(), lon: z.number().min(-180).max(180).nullable().optional() });

export async function POST(req: Request) {
  // Ticket SOS is public (token in the ticket link); cap repeats per address so it cannot flood the control room.
  if (!(await allowShared(`sos:${requestIp(req)}`, 10, 10 * 60_000))) return NextResponse.json({ error: "Too many requests. If you are in danger, call 112." }, { status: 429 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success || !checkTicketToken(b.data.pid, b.data.t)) return NextResponse.json({ error: "Invalid ticket" }, { status: 401 });
  const [row] = await db.select({ p: schema.passengers, trip: schema.trips }).from(schema.passengers).innerJoin(schema.trips, eq(schema.trips.id, schema.passengers.tripId)).where(eq(schema.passengers.id, b.data.pid));
  if (!row || row.trip.status !== "departed") return NextResponse.json({ error: "SOS works while your trip is on the road" }, { status: 400 });
  const { incident } = await raiseIncident({
    tripId: row.trip.id, vehicleId: row.trip.vehicleId, tenantId: row.trip.tenantId, trigger: "passenger_panic", silent: true,
    lat: b.data.lat ?? row.trip.lastLat, lon: b.data.lon ?? row.trip.lastLon, data: { seat: row.p.seatNo, phoneLocation: b.data.lat != null },
  });
  // Smart SOS: when configured, the phone gets a publisher token so the control room can listen and watch live.
  const smart = await publisherForIncident(incident.id, `ticket-${row.p.id.slice(0, 8)}`);
  return NextResponse.json({ ok: true, ref: incident.id.slice(0, 8).toUpperCase(), smart });
}
