-- External agency platforms: an agency tenant can have one or more targets (for example NPF bearer tokens per command scope).
CREATE TABLE IF NOT EXISTS "agency_integrations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "agency_tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "provider" text NOT NULL DEFAULT 'npf',
  "base_url" text NOT NULL,
  "token_enc" text NOT NULL,
  "coverage_states" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "active" boolean NOT NULL DEFAULT true,
  "created_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agency_integrations_agency" ON "agency_integrations" ("agency_tenant_id", "active");
--> statement-breakpoint
-- One outbound post of an incident to an agency platform. Unique per incident and target, so retries are safe.
CREATE TABLE IF NOT EXISTS "agency_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "incident_id" uuid NOT NULL REFERENCES "incidents"("id") ON DELETE CASCADE,
  "integration_id" uuid NOT NULL REFERENCES "agency_integrations"("id") ON DELETE CASCADE,
  "agency_tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "external_id" text NOT NULL,
  "request_body" jsonb NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "attempts" integer NOT NULL DEFAULT 0,
  "next_attempt_at" timestamptz NOT NULL DEFAULT now(),
  "http_status" integer,
  "remote_id" text,
  "remote_ref" text,
  "response" jsonb,
  "last_error" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "sent_at" timestamptz
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agency_deliveries_incident_target" ON "agency_deliveries" ("incident_id", "integration_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agency_deliveries_due" ON "agency_deliveries" ("status", "next_attempt_at");
