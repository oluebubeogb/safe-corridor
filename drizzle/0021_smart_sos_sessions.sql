-- Smart SOS live sessions linked to incidents.
CREATE TABLE IF NOT EXISTS "smart_sos_sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "incident_id" uuid NOT NULL REFERENCES "incidents"("id") ON DELETE CASCADE,
  "session_id" text NOT NULL,
  "external_ref" text NOT NULL,
  "status" text NOT NULL DEFAULT 'starting',
  "device_id" text,
  "livekit_room" text,
  "lat" double precision,
  "lon" double precision,
  "last_location_at" timestamptz,
  "last_error" text,
  "started_at" timestamptz NOT NULL DEFAULT now(),
  "ended_at" timestamptz,
  "ended_by" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "smart_sos_session_incident" ON "smart_sos_sessions" ("incident_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "smart_sos_session_status" ON "smart_sos_sessions" ("status");
