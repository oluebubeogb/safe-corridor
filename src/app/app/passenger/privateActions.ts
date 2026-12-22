"use server";
import { revalidatePath } from "next/cache";
import { getActiveViewer } from "@/lib/guard";
import { hmac } from "@/lib/crypto";
import { getPassengerSession } from "@/lib/directory";
import { allowShared } from "@/lib/rateLimit";
import { getSettings } from "@/lib/settings";
import * as P from "@/lib/privateTrips";
import type { ActionResult } from "@/components/admin/ActionForm";

/** Who is travelling: the signed-in account's phone, or the phone-code session. Private trips are keyed on the phone. */
async function me(): Promise<{ phone: string; phoneHash: string } | null> {
  const v = await getActiveViewer();
  if (v?.user.phone) return { phone: v.user.phone, phoneHash: hmac(v.user.phone, "phone") };
  if (v) return null;
  const s = await getPassengerSession();
  return s ? { phone: s.phone, phoneHash: s.phoneHash } : null;
}
async function gate(): Promise<{ phone: string; phoneHash: string } | { error: string }> {
  if (!(await getSettings()).privateTripsEnabled) return { error: "Private trips are switched off on this platform right now." };
  const m = await me();
  if (!m) return { error: "Sign in with your phone number first." };
  if (!(await allowShared(`private:${m.phoneHash}`, 60, 60_000))) return { error: "Too many requests. Wait a minute." };
  return m;
}
const str = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const done = <T extends { error?: string; ok?: string }>(r: T): ActionResult => { if (!("error" in r && r.error)) revalidatePath("/app/passenger"); return { error: r.error, ok: r.ok }; };

export async function saveTravellerProfile(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const m = await gate(); if ("error" in m) return m;
  return done(await P.saveProfile(m.phone, { name: str(fd, "name"), nin: str(fd, "nin") || null, nokName: str(fd, "nokName") || null, nokPhone: str(fd, "nokPhone") || null, nokRelationship: str(fd, "nokRelationship") || null }));
}
export async function addMyVehicle(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const m = await gate(); if ("error" in m) return m;
  return done(await P.registerVehicle(m.phoneHash, { plate: str(fd, "plate"), make: str(fd, "make"), colour: str(fd, "colour"), seats: Number(str(fd, "seats")) || null }));
}
export async function removeMyVehicle(id: string): Promise<ActionResult> {
  const m = await gate(); if ("error" in m) return m;
  return done(await P.removeVehicle(m.phoneHash, id));
}
export async function addMyCompanion(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const m = await gate(); if ("error" in m) return m;
  return done(await P.addCompanion(m.phoneHash, { name: str(fd, "name"), nokName: str(fd, "nokName") || null, nokPhone: str(fd, "nokPhone") || null, relationship: str(fd, "relationship") || null, ageBand: str(fd, "ageBand") || null }));
}
export async function removeMyCompanion(id: string): Promise<ActionResult> {
  const m = await gate(); if ("error" in m) return m;
  return done(await P.removeCompanion(m.phoneHash, id));
}

/** "2026-12-04T18:30" from a datetime-local box is Lagos time (WAT, UTC+1, no daylight saving). */
const lagos = (s: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s) ? new Date(`${s}:00+01:00`) : new Date(NaN);
const place = (fd: FormData, p: string): P.PlaceInput => ({ state: str(fd, `${p}State`) || null, lga: str(fd, `${p}Lga`) || null, parkId: str(fd, `${p}Park`) || null });

export async function startMyTrip(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const m = await gate(); if ("error" in m) return m;
  return done(await P.startPrivateTrip(m.phone, {
    vehicleId: str(fd, "vehicleId"), origin: place(fd, "origin"), dest: place(fd, "dest"), expectedArrival: lagos(str(fd, "eta")),
    companionIds: fd.getAll("companion").map(String), checkinEveryMin: Number(str(fd, "checkinEvery")) || 60,
  }));
}

type At = { lat: number; lon: number } | null;
const okAt = (a: At): At => a && Number.isFinite(a.lat) && Number.isFinite(a.lon) && Math.abs(a.lat) <= 90 && Math.abs(a.lon) <= 180 ? { lat: a.lat, lon: a.lon } : null;

export async function endMyTrip(tripId: string): Promise<ActionResult> {
  const m = await gate(); if ("error" in m) return m;
  return done(await P.endPrivateTrip(m.phoneHash, tripId));
}
export async function checkInMyTrip(tripId: string, at: At): Promise<ActionResult> {
  const m = await gate(); if ("error" in m) return m;
  return done(await P.checkIn(m.phoneHash, tripId, okAt(at)));
}
export async function sosMyTrip(tripId: string, at: At, note?: string): Promise<ActionResult> {
  // SOS is never refused by the feature switch or the limiter: a trip already under way keeps its panic button.
  const who = await me();
  if (!who) return { error: "Sign in again, or call 112." };
  const r = await P.privateSos(who.phoneHash, tripId, okAt(at), note ?? null);
  return "error" in r ? { error: r.error } : { ok: r.ok, smart: r.smart };
}
export async function shareMyTrip(tripId: string): Promise<ActionResult> {
  const m = await gate(); if ("error" in m) return m;
  const r = await P.createShareLink(m.phoneHash, tripId);
  return "error" in r ? { error: r.error } : { ok: r.ok, secret: r.url, secretLabel: "Link for family. Expires 6 h after arrival." };
}
export async function textMyNok(tripId: string): Promise<ActionResult> {
  const m = await gate(); if ("error" in m) return m;
  return done(await P.sendShareToNok(m.phoneHash, tripId));
}
export async function unshareMyTrip(tripId: string): Promise<ActionResult> {
  const m = await gate(); if ("error" in m) return m;
  return done(await P.revokeShareLink(m.phoneHash, tripId));
}
