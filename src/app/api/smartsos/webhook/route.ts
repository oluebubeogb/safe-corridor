import { NextResponse } from "next/server";
import { processWebhookEvent, smartsosConfig, verifyWebhookSignature } from "@/lib/smartsos";

export const dynamic = "force-dynamic";

/**
 * Smart SOS webhooks: session.created, session.ended, ping, usage.warning.
 * The raw body is checked against X-SSOS-Signature (sha256= HMAC-SHA256 with SSOS_WEBHOOK_SECRET).
 */
export async function POST(req: Request) {
  const raw = await req.text();
  const { webhookSecret } = smartsosConfig();
  if (!webhookSecret) return NextResponse.json({ error: "Smart SOS webhook secret is not configured" }, { status: 503 });
  if (!verifyWebhookSignature(raw, req.headers.get("x-ssos-signature"), webhookSecret)) {
    return NextResponse.json({ error: "Bad signature" }, { status: 401 });
  }
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return NextResponse.json({ error: "Bad body" }, { status: 400 });
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Bad JSON" }, { status: 400 });
  }
  try { await processWebhookEvent(body); } catch (e) { console.error("[smart sos] webhook failed", e); }
  return NextResponse.json({ ok: true });
}
