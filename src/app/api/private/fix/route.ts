import { NextResponse } from "next/server";
import { getActiveViewer } from "@/lib/guard";
import { hmac } from "@/lib/crypto";
import { getPassengerSession } from "@/lib/directory";
import { sameOrigin } from "@/lib/net";
import { allowShared } from "@/lib/rateLimit";
import { recordPrivateFixes, type FixIn } from "@/lib/privateTrips";

export const dynamic = "force-dynamic";

/** Location fixes from a private traveller's phone (their own trip only). Batched, so fixes buffered offline are sent on reconnect. */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ ok: false, error: "Bad origin" }, { status: 403 });
  const v = await getActiveViewer();
  const phoneHash = v?.user.phone ? hmac(v.user.phone, "phone") : v ? null : (await getPassengerSession())?.phoneHash ?? null;
  if (!phoneHash) return NextResponse.json({ ok: false, error: "Sign in" }, { status: 401 });
  if (!(await allowShared(`pfix:${phoneHash}`, 30, 60_000))) return NextResponse.json({ ok: false, error: "Slow down" }, { status: 429 });
  const body = await req.json().catch(() => null) as { tripId?: unknown; fixes?: unknown } | null;
  if (!body || typeof body.tripId !== "string" || !Array.isArray(body.fixes)) return NextResponse.json({ ok: false, error: "Bad request" }, { status: 400 });
  const now = Date.now();
  const fixes: FixIn[] = [];
  for (const f of body.fixes.slice(-200) as Record<string, unknown>[]) {
    const lat = Number(f?.lat), lon = Number(f?.lon), at = f?.at ? new Date(String(f.at)) : new Date();
    // Nigeria's bounding box with a margin; a fix from the future or more than 6 hours old is dropped.
    if (!(lat > 3 && lat < 15 && lon > 2 && lon < 15.5) || Number.isNaN(at.getTime()) || at.getTime() > now + 60_000 || at.getTime() < now - 6 * 3_600_000) continue;
    const speed = Number(f.speed), heading = Number(f.heading);
    fixes.push({ lat, lon, at, speed: Number.isFinite(speed) && speed >= 0 && speed < 250 ? speed : null, heading: Number.isFinite(heading) ? heading : null });
  }
  if (!fixes.length) return NextResponse.json({ ok: true, accepted: 0 });
  const r = await recordPrivateFixes(phoneHash, body.tripId, fixes);
  if ("error" in r) return NextResponse.json({ ok: false, error: r.error }, { status: 403 });
  // Live Smart SOS trail: forward the newest fix when an SOS is open on this trip.
  const lastFix = fixes[fixes.length - 1]!;
  try { const { pushLocationForTrip } = await import("@/lib/smartsos"); await pushLocationForTrip(body.tripId, lastFix.lat, lastFix.lon, null, 8_000); } catch { /* best effort */ }
  return NextResponse.json(r);
}
