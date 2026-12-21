import { describe, it, expect } from "vitest";
import {
  categoryForTrigger, severityFor, externalIncidentId, normalizeIntegrationUrl, integrationEndpoint,
  integrationCoverage, selectIntegrations, buildIncidentPayload, describeIncident, NPF_INTAKE_PATH,
  testTownFor, buildTestIncidentPayload,
} from "@/lib/integrations";

describe("agency external platforms: mapping", () => {
  it("maps Safe Corridor triggers and severity to the police categories", () => {
    expect(categoryForTrigger("panic")).toBe("SECURITY");
    expect(categoryForTrigger("duress")).toBe("SECURITY");
    expect(categoryForTrigger("security")).toBe("SECURITY");
    expect(categoryForTrigger("crash")).toBe("CRASH");
    expect(categoryForTrigger("accident")).toBe("CRASH");
    expect(categoryForTrigger("missing_passenger")).toBe("MISSING_PERSON");
    expect(categoryForTrigger("breakdown")).toBe("OTHER");
    expect(severityFor("high")).toBe("HIGH");
    expect(severityFor("medium")).toBe("MEDIUM");
    expect(severityFor("low")).toBe("LOW");
    expect(externalIncidentId("123e4567-e89b-12d3-a456-426614174000")).toBe("sc-123e4567-e89b-12d3-a456-426614174000");
  });

  it("validates addresses: HTTPS only (HTTP only for localhost), token never in the URL", () => {
    expect(normalizeIntegrationUrl("https://api.npf.beuden.com.ng/", "npf")).toEqual({ ok: true, value: "https://api.npf.beuden.com.ng" });
    expect(normalizeIntegrationUrl("https://api.npf.beuden.com.ng/integrations/v1/incidents", "npf")).toEqual({ ok: true, value: "https://api.npf.beuden.com.ng" });
    expect(normalizeIntegrationUrl("http://api.npf.beuden.com.ng", "npf").ok).toBe(false);
    expect(normalizeIntegrationUrl("http://127.0.0.1:4000", "npf")).toEqual({ ok: true, value: "http://127.0.0.1:4000" });
    expect(normalizeIntegrationUrl("https://user:pass@api.example.ng", "webhook").ok).toBe(false);
    expect(normalizeIntegrationUrl("", "webhook").ok).toBe(false);
    expect(integrationEndpoint({ provider: "npf", baseUrl: "https://api.npf.beuden.com.ng" })).toBe("https://api.npf.beuden.com.ng" + NPF_INTAKE_PATH);
    expect(integrationEndpoint({ provider: "webhook", baseUrl: "https://agency.example.ng/api/incidents" })).toBe("https://agency.example.ng/api/incidents");
  });

  it("selects targets by state, with empty coverage and NPF FCT meaning national; a state match wins over national", () => {
    const list = [
      { id: "nat", provider: "npf", coverageStates: [] as string[], active: true },
      { id: "fct", provider: "npf", coverageStates: ["FCT"], active: true },
      { id: "lag", provider: "npf", coverageStates: ["Lagos"], active: true },
      { id: "kogi", provider: "webhook", coverageStates: ["Kogi"], active: true },
      { id: "off", provider: "npf", coverageStates: ["Lagos"], active: false },
    ];
    expect(integrationCoverage(list[1]!, "Kano")).toBe("national");
    expect(selectIntegrations(list, "Lagos").map((x) => x.id)).toEqual(["lag"]);
    expect(selectIntegrations(list, "Kogi").map((x) => x.id)).toEqual(["kogi"]);
    expect(selectIntegrations(list, "Kano").map((x) => x.id)).toEqual(["nat", "fct"]);
    expect(selectIntegrations([{ id: "kogi-only", provider: "webhook", coverageStates: ["Kogi"], active: true }], "Lagos")).toEqual([]);
    expect(selectIntegrations(list, null).map((x) => x.id)).toEqual(["nat", "fct"]);
  });

  it("builds the NPF payload: stable id, coordinates, location flag", () => {
    const inc = { id: "123e4567-e89b-12d3-a456-426614174000", trigger: "security", severity: "high", description: "Passenger reported a security threat", lat: 9.0765, lon: 7.3986 };
    const ctx = { operatorName: "ABC Lines", plate: "ABC-123", tripCode: "T-42", routeOrigin: "Lagos", routeDestination: "Abuja", townName: "Abuja", townState: "FCT" };
    const built = buildIncidentPayload(inc, ctx, "npf");
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.payload).toMatchObject({
      externalIncidentId: "sc-123e4567-e89b-12d3-a456-426614174000", category: "SECURITY", severity: "HIGH",
      latitude: 9.0765, longitude: 7.3986, locationEstimated: false,
    });
    expect(String(built.payload.description)).toContain("Security concern");
    expect(String(built.payload.description)).toContain("ABC Lines");
    expect(String(built.payload.description).length).toBeGreaterThanOrEqual(3);
    expect(String(built.payload.description).length).toBeLessThanOrEqual(2000);
    expect(Object.keys(built.payload)).not.toContain("trigger");
  });

  it("address-only incidents send an address and mark the location estimated; webhook adds context fields", () => {
    const inc = { id: "i1", trigger: "missing_passenger", severity: "high", description: null as string | null, lat: null as number | null, lon: null as number | null };
    const ctx = { routeOrigin: "Lokoja", routeDestination: "Abuja" };
    const npf = buildIncidentPayload(inc, ctx, "npf");
    expect(npf.ok).toBe(true);
    if (npf.ok) {
      expect(npf.payload.address).toBe("Lokoja to Abuja");
      expect(npf.payload.locationEstimated).toBe(true);
      expect(npf.payload).not.toHaveProperty("latitude");
      expect(npf.payload.category).toBe("MISSING_PERSON");
    }
    const hook = buildIncidentPayload({ ...inc, status: "acknowledged", createdAt: new Date("2026-01-02T03:04:05Z") }, ctx, "webhook");
    expect(hook.ok).toBe(true);
    if (hook.ok) expect(hook.payload).toMatchObject({ trigger: "missing_passenger", status: "acknowledged", createdAt: "2026-01-02T03:04:05.000Z", incidentId: "i1" });
    expect(buildIncidentPayload(inc, {}, "npf").ok).toBe(false);
    expect(describeIncident({ ...inc, description: "x".repeat(3000) }, ctx).length).toBeLessThanOrEqual(2000);
  });

  it("places a test incident in the covered state, or Abuja for national coverage", () => {
    expect(testTownFor(["Lagos"]).state).toBe("Lagos");
    expect(testTownFor(["FCT"]).name).toBe("Abuja");
    expect(testTownFor([]).name).toBe("Abuja");
    expect(testTownFor(null).name).toBe("Abuja");
    const npf = buildTestIncidentPayload("npf", ["Kogi"], "123e4567-e89b-12d3-a456-426614174000", new Date("2026-01-02T03:04:05Z"));
    expect(npf).toMatchObject({
      externalIncidentId: "sc-test-123e4567-e89b-12d3-a456-426614174000", category: "OTHER", severity: "LOW",
      address: "Lokoja, Kogi", latitude: 7.8023, longitude: 6.7333, locationEstimated: false,
    });
    expect(String(npf?.description)).toContain("TEST");
    expect(npf).not.toHaveProperty("trigger");
    const hook = buildTestIncidentPayload("webhook", ["Lagos"], "123e4567-e89b-12d3-a456-426614174000", new Date("2026-01-02T03:04:05Z"));
    expect(hook).toMatchObject({ incidentId: "test-123e4567-e89b-12d3-a456-426614174000", trigger: "other", status: "open", createdAt: "2026-01-02T03:04:05.000Z" });
    expect(buildTestIncidentPayload("other", [], "x")).toBeNull();
  });
});
