import { apiViewer, json } from "@/lib/apiHelpers";
import { isOperatorForIncident, viewerForIncident } from "@/lib/smartsos";
import { db, schema } from "@/db";
import { eq } from "drizzle-orm";

export const dynamic = "force-dynamic";

/** LiveKit viewer token for the control room (subscribe-only). Operator rooms only; every watch is logged on the timeline. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const a = await apiViewer(req); if ("res" in a) return a.res;
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "Not found" }, 404);
  const [inc] = await db.select({ id: schema.incidents.id, tenantId: schema.incidents.tenantId }).from(schema.incidents).where(eq(schema.incidents.id, id));
  if (!inc) return json({ error: "Not found" }, 404);
  if (!isOperatorForIncident(a.v, inc.tenantId)) return json({ error: "Forbidden" }, 403);
  const r = await viewerForIncident(id, `sc-${a.v.user.id.slice(0, 8)}`);
  if (!r.ok) return json({ error: r.error }, 409);
  const { appendEvent } = await import("@/lib/incidents");
  await appendEvent(id, "smart_sos_watch", a.v.user.id, "Control room opened the live Smart SOS stream").catch(() => undefined);
  return json({ ok: true, livekit: r.token });
}
