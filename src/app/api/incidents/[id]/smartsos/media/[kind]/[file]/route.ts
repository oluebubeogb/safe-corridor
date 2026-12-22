import { NextResponse } from "next/server";
import { apiViewer, json } from "@/lib/apiHelpers";
import { isOperatorForIncident, openMedia } from "@/lib/smartsos";
import { db, schema } from "@/db";
import { eq } from "drizzle-orm";

export const dynamic = "force-dynamic";

/** Streams one saved Smart SOS clip (audio or video) to the control room without exposing the API key to the browser. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string; kind: string; file: string }> }) {
  const a = await apiViewer(req); if ("res" in a) return a.res;
  const { id, kind, file } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "Not found" }, 404);
  const [inc] = await db.select({ id: schema.incidents.id, tenantId: schema.incidents.tenantId }).from(schema.incidents).where(eq(schema.incidents.id, id));
  if (!inc) return json({ error: "Not found" }, 404);
  if (!isOperatorForIncident(a.v, inc.tenantId)) return json({ error: "Forbidden" }, 403);
  const [row] = await db.select().from(schema.smartSosSessions).where(eq(schema.smartSosSessions.incidentId, id)).limit(1);
  if (!row?.sessionId) return json({ error: "Not found" }, 404);
  const res = await openMedia(row.sessionId, kind, file);
  if (!res) return NextResponse.json({ error: "Clip not available" }, { status: 404 });
  return res;
}
