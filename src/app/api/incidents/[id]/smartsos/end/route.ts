import { apiViewer, json } from "@/lib/apiHelpers";
import { endForIncident, isOperatorForIncident } from "@/lib/smartsos";
import { db, schema } from "@/db";
import { eq } from "drizzle-orm";

export const dynamic = "force-dynamic";

/** Ends the live Smart SOS session from the control room. Operator rooms only. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const a = await apiViewer(req); if ("res" in a) return a.res;
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "Not found" }, 404);
  const [inc] = await db.select({ id: schema.incidents.id, tenantId: schema.incidents.tenantId }).from(schema.incidents).where(eq(schema.incidents.id, id));
  if (!inc) return json({ error: "Not found" }, 404);
  if (!isOperatorForIncident(a.v, inc.tenantId)) return json({ error: "Forbidden" }, 403);
  const ok = await endForIncident(id, { by: `control room (${a.v.user.displayName})`, actorUserId: a.v.user.id });
  return json({ ok }, ok ? 200 : 409);
}
