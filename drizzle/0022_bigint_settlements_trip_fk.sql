-- Settlement money columns use bigint: a busy day can pass the 32-bit integer limit (about ₦21.4M in kobo).
ALTER TABLE "settlements" ALTER COLUMN "online_gross_kobo" TYPE bigint;
--> statement-breakpoint
ALTER TABLE "settlements" ALTER COLUMN "cash_gross_kobo" TYPE bigint;
--> statement-breakpoint
ALTER TABLE "settlements" ALTER COLUMN "fee_kobo" TYPE bigint;
--> statement-breakpoint
ALTER TABLE "settlements" ALTER COLUMN "net_payout_kobo" TYPE bigint;
--> statement-breakpoint
-- Deleting an old simulated trip must not fail because an incident points to it. Keep the incident, clear the trip link.
ALTER TABLE "incidents" DROP CONSTRAINT IF EXISTS "incidents_trip_id_trips_id_fk";
--> statement-breakpoint
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "trips"("id") ON DELETE SET NULL;
