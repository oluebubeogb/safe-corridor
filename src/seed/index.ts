import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { schema } from "@/db";
import { seedBase } from "./base";

/**
 * Boot seed (CLI). Uses its own single connection with statement and lock timeouts, so a stuck query fails fast with a clear
 * Postgres error instead of hanging the container start. The web server repeats seedBase at startup (src/instrumentation.ts) as a backstop.
 */
console.log("[seed] start");
const timer = setTimeout(() => { console.error("[seed] timed out after 240s; continuing without seeding (the web server retries at startup)"); process.exit(1); }, 240_000);
timer.unref();
const client = postgres(process.env.DATABASE_URL ?? "postgres://app:app@localhost:5432/safecorridor", {
  max: 1, prepare: false, connect_timeout: 15, idle_timeout: 5, onnotice: () => {},
  connection: { application_name: "safecorridor-seed", statement_timeout: 20_000, lock_timeout: 10_000 },
});
try {
  await seedBase(drizzle(client, { schema }) as unknown as Parameters<typeof seedBase>[0]);
  // Empty demo trips (the map simulation) get a realistic manifest; leftover "Next of kin of …" names are rewritten.
  const { seedDemoManifests } = await import("@/lib/demo/fillManifests");
  await seedDemoManifests();
  const { backfillRevenueShares } = await import("@/lib/manifest");
  const shares = await backfillRevenueShares();
  if (shares) console.log(`[seed] revenue shares: added ${shares}`);
  if ((process.env.SEED_DEMO ?? "false") === "true") { const { seedDemo } = await import("./demo"); await seedDemo(); }
  console.log("[seed] done");
} catch (e) {
  const err = e as { code?: string; message?: string };
  console.error(`[seed] failed: ${err.code ?? ""} ${err.message ?? e}`);
  process.exitCode = 1;
} finally {
  await client.end({ timeout: 5 });
  // The imported app modules share one pool; close it so the script exits at once instead of waiting on idle sockets.
  try { const { sql } = await import("@/db"); await sql.end({ timeout: 5 }); } catch {}
}
