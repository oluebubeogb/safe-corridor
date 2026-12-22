/** Runs once when the web server starts. Repeats the idempotent base seed in case the boot seed script could not finish. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.SEED_ON_START === "false") return;
  setTimeout(async () => {
    try {
      const { seedBase } = await import("./seed/base"); await seedBase();
      const { seedDemoManifests } = await import("./lib/demo/fillManifests"); await seedDemoManifests();
      const { backfillRevenueShares } = await import("./lib/manifest"); const shares = await backfillRevenueShares();
      console.log(`[startup] base seed ok${shares ? `, revenue shares added ${shares}` : ""}`);
    }
    catch (e) { console.error("[startup] base seed failed:", (e as Error).message); }
  }, 1500);
}
