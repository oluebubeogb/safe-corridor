import { runEscalations, runOverdue } from "@/lib/incidents";
import { runRuleTick } from "@/lib/ingest";
import { flushOutbox } from "@/lib/sms";
import { runRetention } from "@/lib/retention";
import { sql as client } from "@/db";
import { advanceDemo, advanceWalkthrough } from "@/lib/demo";
import { generateScheduledTrips } from "@/lib/schedules";
import { runProximityTick } from "@/lib/proximity";
import { runMissingPassengers } from "@/lib/arrival";
import { expireHolds } from "@/lib/bookings";
import { runDailySettlement } from "@/lib/settlement";
import { onLive, publishLive } from "@/lib/bus";
import { hasRealWork, isWatched } from "@/lib/watch";
import { redisConfigured } from "@/lib/redis";
import { hasPostgis, hasTimescale } from "@/lib/geoDb";
import { runAiTick } from "@/lib/ai/worker";
import { runPrivateTrips } from "@/lib/privateTrips";
import { escalateTravellerAlerts, pruneZoneState, runGeofenceTick } from "@/lib/geofence";
import { flushAgencyDeliveries } from "@/lib/integrations";
import { runSmartSosTick } from "@/lib/smartsos";

const TICK_MS = Number(process.env.WORKER_TICK_MS ?? 10_000);
/** Tick length when nobody is watching and nothing real is happening (WORKER_IDLE_TICK_MS, default 60 s, never below TICK_MS). */
const IDLE_TICK_MS = Math.max(TICK_MS, Number(process.env.WORKER_IDLE_TICK_MS ?? 60_000));
/** A wake-up from the web (new incident, trip change, message) still lets at least this long pass since the last tick. */
const MIN_GAP_MS = 4_000;
let stopping = false;
let lastRetention = 0;
let lastSchedules = 0;
let lastZonePrune = 0;

/** Each step is isolated so one failing rule cannot stop the others (alarms keep escalating even if, say, settlement fails). */
async function step<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
  try { return await fn(); } catch (e) { console.error(`[worker] ${name} failed`, e); return null; }
}

async function tick(watched: boolean) {
  await step("demo", () => advanceDemo(new Date(), { watched }));
  await step("walkthrough trips", () => advanceWalkthrough(new Date(), { watched }));
  const esc = await step("escalations", () => runEscalations());
  const overdue = await step("overdue", () => runOverdue());
  const priv = await step("private trips", () => runPrivateTrips());
  if (priv?.overdue || priv?.prompts) console.log(`[worker] private trips overdue=${priv.overdue} checkin_prompts=${priv.prompts}`);
  const rules = await step("rules", () => runRuleTick());
  const prox = await step("proximity", () => runProximityTick());
  const dwell = await step("geofences", () => runGeofenceTick());
  if (dwell) console.log(`[worker] geofence dwell alerts=${dwell}`);
  const unacked = await step("traveller zone warnings", () => escalateTravellerAlerts());
  if (unacked) console.log(`[worker] unacknowledged traveller zone warnings escalated=${unacked}`);
  if (Date.now() - lastZonePrune > 10 * 60_000) { lastZonePrune = Date.now(); await step("zone state prune", () => pruneZoneState()); }
  const missing = await step("missing passengers", () => runMissingPassengers());
  await step("holds", () => expireHolds());
  const sent = await step("outbox", () => flushOutbox());
  const posted = await step("agency platforms", () => flushAgencyDeliveries());
  if (posted) console.log(`[worker] agency platform deliveries processed=${posted}`);
  const sosLoc = await step("smart sos", () => runSmartSosTick());
  if (sosLoc) console.log(`[worker] smart sos location/close updates=${sosLoc}`);
  const stl = await step("settlement", () => runDailySettlement());
  if (Date.now() - lastSchedules > 5 * 60_000) { lastSchedules = Date.now(); const n = await step("schedules", () => generateScheduledTrips()); if (n) console.log(`[worker] scheduled trips created=${n}`); }
  if (Date.now() - lastRetention > 6 * 3_600_000) { lastRetention = Date.now(); const r = await step("retention", () => runRetention()); console.log("[worker] retention", r); }
  const ai = await step("ai", () => runAiTick());
  if (ai) console.log("[worker] ai", ai);
  if (watched) await step("live push", () => publishLive("tick"));
  if (esc || overdue || rules || sent || prox?.sent || prox?.sms || missing || stl?.length) console.log(`[worker] escalations=${esc} overdue=${overdue} new_alerts=${rules} proximity=${prox?.sent ?? 0}/${prox?.sms ?? 0}sms missing=${missing} messages=${sent}${stl?.length ? ` settled=${stl.length}` : ""}`);
}

let wakeNow: (() => void) | null = null;
/** Sleeps for ms, or less when the web side reports a change (incident, trip, message) over Redis. */
function nap(ms: number, since: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); wakeNow = null; resolve(); };
    const timer = setTimeout(finish, ms);
    wakeNow = () => { const wait = Math.max(0, MIN_GAP_MS - (Date.now() - since)); clearTimeout(timer); setTimeout(finish, wait); };
  });
}

async function main() {
  const { logReadiness } = await import("../lib/ready");
  logReadiness("worker");
  console.log(`[worker] started, tick ${TICK_MS} ms, sms driver ${process.env.SMS_DRIVER ?? "log"}, redis ${redisConfigured() ? "on" : "off"}, postgis ${await hasPostgis() ? "on" : "off"}, timescaledb ${await hasTimescale() ? "on" : "off"}, payments ${process.env.PAYMENT_PROVIDER ?? "mock"}`);
  // Wake early on real changes. The worker's own "tick" events are ignored so it does not wake itself.
  if (redisConfigured()) await onLive((e) => { if (e.kind !== "tick" && e.kind !== "fix" && wakeNow) wakeNow(); }).catch(() => undefined);
  let mode = "";
  while (!stopping) {
    const started = Date.now();
    const watched = await isWatched();
    try { await tick(watched); } catch (e) { console.error("[worker] tick failed", e); }
    // Short tick while someone watches or something real is going on; otherwise (no Redis = never) a slow one.
    const fast = !redisConfigured() || watched || (await hasRealWork());
    const next = fast ? TICK_MS : IDLE_TICK_MS;
    const m = fast ? (watched ? "watched" : "active") : "idle";
    if (m !== mode) { mode = m; console.log(`[worker] mode ${m}, next tick in ${Math.round(next / 1000)} s`); }
    await nap(next, started);
  }
  await client.end({ timeout: 5 });
}
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => { stopping = true; });
main();
