import { apiViewer, json } from "@/lib/apiHelpers";
import { isOperatorForIncident, incidentSessionView, smartsosEnabled } from "@/lib/smartsos";
import { db, schema } from "@/db";
import { eq } from "drizzle-orm";

export const dynamic = "force-dynamic";

/** Smart SOS state for the incident page: session status, last fix and saved clips. Operator rooms only. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const a = await apiViewer(req); if ("res" in a) return a.res;
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "Not found" }, 404);
  const [inc] = await db.select({ id: schema.incidents.id, tenantId: schema.incidents.tenantId }).from(schema.incidents).where(eq(schema.incidents.id, id));
  if (!inc) return json({ error: "Not found" }, 404);
  if (!isOperatorForIncident(a.v, inc.tenantId)) return json({ error: "Forbidden" }, 403);
  const configured = smartsosEnabled();
  const { row, feed } = await incidentSessionView(id);
  if (!row) return json({ configured, session: null });
  const ended = row.status === "ended" || (!row.status.startsWith("active") && row.status !== "error");
  const endedAtMs = feed?.endedAt ?? (row.endedAt ? row.endedAt.getTime() : null);
  return json({
    configured,
    session: {
      sessionId: row.sessionId || null, status: row.status, active: row.status === "active",
      livekitRoom: row.livekitRoom, lat: row.lat, lon: row.lon,
      lastLocation: feed?.lastLocation ?? null, locationCount: feed?.locationCount ?? null,
      lastLocationAt: row.lastLocationAt?.toISOString() ?? null,
      endedAt: endedAtMs ? new Date(endedAtMs).toISOString() : null,
      endedBy: row.endedBy ?? feed?.endedBy ?? null, lastError: row.lastError,
      mediaUploadOpen: feed?.mediaUploadOpen ?? false, mediaUploadUntil: feed?.mediaUploadUntil ?? null,
      audio: feed?.audio ?? [], video: feed?.video ?? [],
      endedReason: ended ? (row.endedBy ?? null) : null,
    },
  });
}
