import { NextResponse } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { db, schema } from "@/db";
import { uploadClipForIncident } from "@/lib/smartsos";

/** Open SOS incident on a trip, if any. */
export async function activeIncidentIdForTrip(tripId: string): Promise<string | null> {
  const [row] = await db.select({ id: schema.incidents.id }).from(schema.incidents)
    .where(and(eq(schema.incidents.tripId, tripId), inArray(schema.incidents.status, ["open", "acknowledged", "confirmed"]))).limit(1);
  return row?.id ?? null;
}

/**
 * Forwards one recorded phone clip (multipart field `clip`, field `kind`) to the Smart SOS session of an incident.
 * The Smart SOS API key stays on this server. Callers have already checked who may upload.
 * The phone sends `seq` (clip number per kind) and `idempotency_key` (same on retries), so Smart SOS keeps the clips
 * in order and never saves the same clip twice.
 */
export async function uploadClipFromForm(incidentId: string, form: FormData, cam: string | null) {
  const kind = form.get("kind") === "video" ? "video" : "audio";
  const clip = form.get("clip");
  if (!(clip instanceof Blob) || !clip.size) return NextResponse.json({ ok: false, error: "No clip" }, { status: 400 });
  // Smart SOS limits: audio max 25 MB, video max 40 MB.
  const maxBytes = (kind === "video" ? 40 : 25) * 1024 * 1024;
  if (clip.size > maxBytes) return NextResponse.json({ ok: false, error: `Clip too large (max ${kind === "video" ? 40 : 25} MB)` }, { status: 413 });
  const type = (clip.type || (kind === "video" ? "video/webm" : "audio/webm")).split(";")[0]!.trim().toLowerCase();
  if (!/^(audio|video)\/[a-z0-9.+-]+$/.test(type)) return NextResponse.json({ ok: false, error: "Bad clip type" }, { status: 400 });
  const seqRaw = String(form.get("seq") ?? "").trim();
  const seq = /^\d{1,9}$/.test(seqRaw) ? parseInt(seqRaw, 10) : null;
  const idempotencyKey = String(form.get("idempotency_key") ?? "").trim().slice(0, 120) || null;
  const buf = await clip.arrayBuffer();
  const r = await uploadClipForIncident(incidentId, kind, buf, type, kind === "video" ? cam : null, { seq, idempotencyKey });
  if (r.ok) return NextResponse.json({ ok: true });
  console.warn("[smart sos] clip upload failed", incidentId, kind, r.status ?? 0, r.error);
  const status = r.status === 402 || r.status === 409 ? r.status : 502;
  return NextResponse.json({ ok: false, error: r.error }, { status });
}
