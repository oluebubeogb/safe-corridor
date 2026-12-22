import { describe, it, expect } from "vitest";
import { createHmac } from "crypto";
import { buildStartBody, externalRefFor, isSosTrigger, verifyWebhookSignature, webhookUrl, SMART_SOS_WEBHOOK_PATH } from "@/lib/smartsos";

describe("Smart SOS integration helpers", () => {
  it("opens sessions only for SOS triggers", () => {
    expect(isSosTrigger("panic")).toBe(true);
    expect(isSosTrigger("duress")).toBe(true);
    expect(isSosTrigger("passenger_panic")).toBe(true);
    expect(isSosTrigger("deviation")).toBe(false);
    expect(isSosTrigger("long_stop")).toBe(false);
  });

  it("uses a stable, data-free external reference", () => {
    expect(externalRefFor("123e4567-e89b-12d3-a456-426614174000")).toBe("sc-123e4567-e89b-12d3-a456-426614174000");
  });

  it("builds the start body with location, LiveKit and a callback URL only when https", () => {
    const base = {
      incidentId: "123e4567-e89b-12d3-a456-426614174000", deviceId: "ticket-1234", trigger: "passenger_panic",
      severity: "high", source: "ticket", tripCode: "SC-42", operatorName: "ABC Lines", appUrl: "https://sc.example.ng/",
    };
    const withPoint = buildStartBody({ ...base, lat: 6.83, lon: 3.64 });
    expect(withPoint).toMatchObject({
      external_ref: "sc-123e4567-e89b-12d3-a456-426614174000", device_id: "ticket-1234", app_id: "safe-corridor",
      lat: 6.83, lng: 3.64, want_livekit: true, callback_url: "https://sc.example.ng" + SMART_SOS_WEBHOOK_PATH,
    });
    expect(withPoint.metadata).toMatchObject({ incidentId: base.incidentId, trigger: "passenger_panic", tripCode: "SC-42" });
    const noPoint = buildStartBody({ ...base, lat: null, lon: null, appUrl: "http://localhost:3000" });
    expect("lat" in noPoint).toBe(false);
    expect("callback_url" in noPoint).toBe(false);
    expect(webhookUrl("http://insecure.example")).toBeNull();
  });

  it("verifies the signed webhook body and rejects tampering or a missing signature", () => {
    const secret = "whsec_test";
    const body = JSON.stringify({ event: "session.ended", session: { sessionId: "abc12345" } });
    const sig = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
    expect(verifyWebhookSignature(body, sig, secret)).toBe(true);
    expect(verifyWebhookSignature(body, sig.toUpperCase(), secret)).toBe(true);
    expect(verifyWebhookSignature(body + " ", sig, secret)).toBe(false);
    expect(verifyWebhookSignature(body, sig, "other-secret")).toBe(false);
    expect(verifyWebhookSignature(body, null, secret)).toBe(false);
    expect(verifyWebhookSignature(body, sig, "")).toBe(false);
  });
});
