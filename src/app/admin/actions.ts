"use server";
import { checkStateLga } from "@/lib/ngGeo";
import { getActiveViewer } from "@/lib/guard";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { clientIp, hashPassword, revokeSessions, tempPassword, type Role, type Viewer } from "@/lib/auth";
import { canAdminTenant, canAssignRole, canManageUser, isSuper, type TenantType } from "@/lib/permissions";
import { audit } from "@/lib/audit";
import { normalizeNgPhone } from "@/lib/phone";
import { checkLoginIds } from "@/lib/loginIdent";
import { drawRolesOr, LIMITS, SETTING_SWITCHES, saveSettings, getSettings, getVerificationSettings, parseVerification, VERIFICATION_STEPS, STEP_MODES, type StepMode } from "@/lib/settings";
import { ninProviderConfigured } from "@/lib/verification";
import { switchSimulation } from "@/lib/demo";
import { invalidateFeed } from "@/lib/liveMap";
import type { ActionResult } from "@/components/admin/ActionForm";
import { ATTRIBUTION_MAX, sanitizeAttribution } from "@/lib/map/attribution";
import { encrypt } from "@/lib/crypto";
import { normalizeIntegrationUrl, sendTestIncident } from "@/lib/integrations";

const ROLES = ["owner_admin", "control_operator", "park_clerk", "driver", "agency_officer", "central_operator", "corridor_admin", "park_manager", "finance"] as const;
/** "government" creates a Government trips group: a fleet organisation with its own staff, vehicles, trips and convoys. */
const TYPES = ["company", "park", "fleet", "agency", "government"] as const;

async function viewer(): Promise<Viewer> {
  const v = await getActiveViewer();
  if (!v) throw new Error("Not signed in");
  if (v.user.mustChangePassword) throw new Error("Change your password first");
  return v;
}
const fail = (error: string): ActionResult => ({ error });
const slugify = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "org";
const phoneOrNull = (raw: unknown) => { const s = String(raw ?? "").trim(); if (!s) return { ok: true as const, value: null }; const n = normalizeNgPhone(s); return n ? { ok: true as const, value: n } : { ok: false as const }; };

/* ---------------- Organisations ---------------- */

const Org = z.object({
  name: z.string().trim().min(3, "Name needs at least 3 characters").max(80),
  type: z.enum(TYPES).optional(),
  state: z.string().trim().max(40).optional(),
  phone: z.string().optional(),
  controlRoom: z.enum(["auto", "own", "central"]).optional(),
});

export async function createOrg(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can create organisations.");
  const p = Org.safeParse(Object.fromEntries(fd));
  if (!p.success || !p.data.type) return fail(p.success ? "Pick a type." : p.error.issues[0].message);
  const ph = phoneOrNull(p.data.phone); if (!ph.ok) return fail("Duty phone is not a valid Nigerian number.");
  const geo = checkStateLga(p.data.state); if (!geo.ok) return fail(geo.error);
  p.data.state = geo.state ?? undefined;
  let slug = slugify(p.data.name);
  const clash = await db.select({ s: schema.tenants.slug }).from(schema.tenants).where(sql`${schema.tenants.slug} like ${slug + "%"}`);
  if (clash.some((c) => c.s === slug)) slug = `${slug}-${clash.length + 1}`;
  const gov = p.data.type === "government";
  const [t] = await db.insert(schema.tenants).values({ name: p.data.name, slug, type: p.data.type === "government" ? "fleet" : p.data.type, groupKind: gov ? "government" : "operator", state: p.data.state || null, phone: ph.value, controlRoom: p.data.type === "agency" ? "auto" : p.data.controlRoom ?? (gov ? "own" : "auto") }).returning();
  await audit(v.user.id, "org_create", "tenant", t.id, `${gov ? "government" : t.type}: ${t.name}`, await clientIp());
  revalidatePath("/admin/orgs");
  return { ok: `${t.name} created.` };
}

export async function updateOrg(id: string, _: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!canAdminTenant(v, id)) return fail("You cannot edit this organisation.");
  const p = Org.safeParse(Object.fromEntries(fd));
  if (!p.success) return fail(p.error.issues[0].message);
  const ph = phoneOrNull(p.data.phone); if (!ph.ok) return fail("Duty phone is not a valid Nigerian number.");
  const geo = checkStateLga(p.data.state); if (!geo.ok) return fail(geo.error);
  p.data.state = geo.state ?? undefined;
  const [cur] = await db.select().from(schema.tenants).where(eq(schema.tenants.id, id));
  if (!cur) return fail("Not found.");
  await db.update(schema.tenants).set({ name: p.data.name, state: p.data.state || null, phone: ph.value, controlRoom: cur.type === "agency" || cur.type === "platform" ? cur.controlRoom : p.data.controlRoom ?? cur.controlRoom, updatedAt: new Date() }).where(eq(schema.tenants.id, id));
  await audit(v.user.id, "org_update", "tenant", id, `control room: ${p.data.controlRoom ?? cur.controlRoom}`, await clientIp());
  revalidatePath("/admin/orgs"); revalidatePath(`/admin/orgs/${id}`);
  return { ok: "Saved." };
}

export async function savePilot(id: string, _: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!canAdminTenant(v, id)) return fail("You cannot edit this organisation.");
  const rawMax = String(fd.get("pilotMaxVehicles") ?? "").trim();
  const rawEnd = String(fd.get("pilotEndsAt") ?? "").trim();
  const maxVehicles = rawMax === "" ? null : Number(rawMax);
  if (maxVehicles != null && (!Number.isInteger(maxVehicles) || maxVehicles < 1 || maxVehicles > 500)) return fail("Pilot vehicle cap must be 1–500, or blank to end the pilot.");
  let endsAt: Date | null = null;
  if (rawEnd) {
    const d = new Date(rawEnd + (rawEnd.length === 10 ? "T23:59:59+01:00" : ""));
    if (Number.isNaN(d.getTime())) return fail("Enter a valid pilot end date.");
    endsAt = d;
  }
  const { setPilot } = await import("@/lib/pilot");
  await setPilot(id, maxVehicles, endsAt);
  await audit(v.user.id, "org_pilot_update", "tenant", id, `max=${maxVehicles} ends=${endsAt?.toISOString() ?? ""}`, await clientIp());
  revalidatePath(`/admin/orgs/${id}`);
  return { ok: "Pilot settings saved." };
}

export async function setOrgStatus(id: string, status: "active" | "suspended", _: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can suspend organisations.");
  const [cur] = await db.select().from(schema.tenants).where(eq(schema.tenants.id, id));
  if (!cur) return fail("Not found.");
  if (cur.type === "platform") return fail("The platform organisation cannot be suspended.");
  const reason = String(fd.get("reason") ?? "").trim().slice(0, 200) || null;
  await db.update(schema.tenants).set({ status, updatedAt: new Date() }).where(eq(schema.tenants.id, id));
  await audit(v.user.id, status === "suspended" ? "org_suspend" : "org_reactivate", "tenant", id, reason, await clientIp());
  revalidatePath("/admin/orgs"); revalidatePath(`/admin/orgs/${id}`);
  return { ok: status === "suspended" ? "Suspended. Its staff lose access to it until it is reactivated." : "Reactivated." };
}

const Rules = z.object({
  ackSeconds: z.coerce.number().int().min(30).max(1800), longStopMin: z.coerce.number().int().min(3).max(240),
  signalLossMin: z.coerce.number().int().min(3).max(240), deviationM: z.coerce.number().int().min(200).max(20000), minVerification: z.coerce.number().int().min(0).max(3),
  blockExpiredDocs: z.preprocess((v) => v === "on" || v === true || v === "true", z.boolean()).optional(),
});
export async function saveTenantRules(id: string, _: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!canAdminTenant(v, id)) return fail("You cannot edit this organisation.");
  const raw = Object.fromEntries(fd);
  raw.blockExpiredDocs = fd.get("blockExpiredDocs") === "on" ? "on" : "";
  const p = Rules.safeParse(raw);
  if (!p.success) return fail("Check the values: ack 30–1800 s, stops and silence 3–240 min, buffer 200–20000 m, verification 0–3.");
  const platformMin = (await getVerificationSettings()).minLevel;
  if (p.data.minVerification < platformMin) return fail(`The platform minimum is L${platformMin}. Operators can raise it, not lower it.`);
  await db.update(schema.tenants).set({ settings: { ...p.data, blockExpiredDocs: fd.get("blockExpiredDocs") === "on" }, updatedAt: new Date() }).where(eq(schema.tenants.id, id));
  await audit(v.user.id, "org_rules_update", "tenant", id, JSON.stringify({ ...p.data, blockExpiredDocs: fd.get("blockExpiredDocs") === "on" }), await clientIp());
  revalidatePath(`/admin/orgs/${id}`); revalidatePath("/console");
  return { ok: "Saved." };
}

/* ---------------- Staff accounts ---------------- */

const Username = z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{3,30}$/, "Username: 3–30 letters, digits, dot, dash or underscore");
const NewStaff = z.object({
  displayName: z.string().trim().min(3, "Full name needs at least 3 characters").max(80), username: Username,
  phone: z.string().optional(), email: z.string().optional(), tenantId: z.string().uuid("Pick an organisation"), role: z.enum(ROLES),
});

/** The role picker sends "tenantId|role". */
function withPick(fd: FormData) {
  const o = Object.fromEntries(fd) as Record<string, string>;
  const pick = String(fd.get("pick") ?? "");
  if (pick.includes("|")) { const [tenantId, role] = pick.split("|"); o.tenantId = tenantId; o.role = role; }
  return o;
}

async function tenantById(id: string) { const [t] = await db.select().from(schema.tenants).where(eq(schema.tenants.id, id)); return t; }
async function targetUser(id: string) {
  const [u] = await db.select().from(schema.users).where(eq(schema.users.id, id));
  if (!u) return null;
  const memberships = await db.select().from(schema.memberships).where(eq(schema.memberships.userId, id));
  return { ...u, memberships };
}

export async function createStaff(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  const p = NewStaff.safeParse(withPick(fd));
  if (!p.success) return fail(p.error.issues[0].message);
  const t = await tenantById(p.data.tenantId);
  if (!t) return fail("Organisation not found.");
  if (p.data.role === "driver") return fail("Add drivers on the Fleet & routes page, where their PINs are set.");
  if (!canAssignRole(v, { id: t.id, type: t.type as TenantType }, p.data.role)) return fail("You cannot give that role in that organisation.");
  const ids = await checkLoginIds({ username: p.data.username, email: p.data.email, phone: p.data.phone });
  if (!ids.ok) return fail(ids.error);
  const pw = tempPassword();
  try {
    const [u] = await db.insert(schema.users).values({ username: ids.username ?? p.data.username, displayName: p.data.displayName, phone: ids.phone, email: ids.email, passwordHash: await hashPassword(pw), mustChangePassword: true, createdBy: v.user.id }).returning();
    await db.insert(schema.memberships).values({ userId: u.id, tenantId: t.id, role: p.data.role });
    await audit(v.user.id, "staff_create", "user", u.id, `${p.data.role} @ ${t.name}`, await clientIp());
  } catch { return fail("That username, email or phone number is already in use."); }
  revalidatePath("/admin/staff");
  return { ok: `Account @${p.data.username} created as ${p.data.role.replace(/_/g, " ")} at ${t.name}.`, secret: pw, secretLabel: "Temporary password, shown once. Share in person, not by SMS or chat." };
}

export async function updateStaff(userId: string, _: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  const u = await targetUser(userId);
  if (!u || !canManageUser(v, u)) return fail("You cannot edit this account.");
  const name = String(fd.get("displayName") ?? "").trim();
  if (name.length < 3 || name.length > 80) return fail("Full name needs 3–80 characters.");
  const ids = await checkLoginIds({ email: String(fd.get("email") ?? ""), phone: String(fd.get("phone") ?? "") }, userId);
  if (!ids.ok) return fail(ids.error);
  await db.update(schema.users).set({ displayName: name, phone: ids.phone, email: ids.email }).where(eq(schema.users.id, userId));
  await audit(v.user.id, "staff_update", "user", userId, null, await clientIp());
  revalidatePath("/admin/staff");
  return { ok: "Saved." };
}

export async function addRole(userId: string, _: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  const u = await targetUser(userId);
  if (!u || u.isSuperAdmin) return fail("Account not found.");
  if (!v.isSuperAdmin && !canManageUser(v, u)) return fail("This person also works for another organisation. Ask the super admin.");
  const o = withPick(fd);
  const role = String(o.role) as Role;
  const t = /^[0-9a-f-]{36}$/.test(String(o.tenantId)) ? await tenantById(String(o.tenantId)) : undefined;
  if (!t || !(ROLES as readonly string[]).includes(role)) return fail("Pick an organisation and a role.");
  if (role === "driver") return fail("Drivers are added on the Fleet & routes page.");
  if (!canAssignRole(v, { id: t.id, type: t.type as TenantType }, role)) return fail("You cannot give that role in that organisation.");
  await db.insert(schema.memberships).values({ userId, tenantId: t.id, role }).onConflictDoNothing();
  await audit(v.user.id, "role_grant", "user", userId, `${role} @ ${t.name}`, await clientIp());
  revalidatePath("/admin/staff");
  return { ok: "Role added." };
}

export async function removeRole(membershipId: string, _: ActionResult): Promise<ActionResult> {
  const v = await viewer();
  const [m] = await db.select({ m: schema.memberships, t: schema.tenants }).from(schema.memberships).innerJoin(schema.tenants, eq(schema.tenants.id, schema.memberships.tenantId)).where(eq(schema.memberships.id, membershipId));
  if (!m) return fail("Not found.");
  if (!canAdminTenant(v, m.t.id)) return fail("You cannot change roles in that organisation.");
  if (m.m.userId === v.user.id && !v.isSuperAdmin) return fail("You cannot remove your own role. Ask another admin.");
  if (m.m.role === "owner_admin" && !v.isSuperAdmin) {
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.memberships).where(and(eq(schema.memberships.tenantId, m.t.id), eq(schema.memberships.role, "owner_admin")));
    if (n <= 1) return fail("This is the organisation's last admin.");
  }
  const [target] = await db.select({ s: schema.users.isSuperAdmin }).from(schema.users).where(eq(schema.users.id, m.m.userId));
  if (target?.s && m.t.type === "platform" && m.m.role === "corridor_admin") return fail("The super admin keeps the platform role.");
  await db.delete(schema.memberships).where(eq(schema.memberships.id, membershipId));
  await audit(v.user.id, "role_revoke", "user", m.m.userId, `${m.m.role} @ ${m.t.name}`, await clientIp());
  revalidatePath("/admin/staff");
  return { ok: "Role removed." };
}

export async function resetStaffPassword(userId: string, _: ActionResult): Promise<ActionResult> {
  const v = await viewer();
  const u = await targetUser(userId);
  if (!u || !canManageUser(v, u)) return fail("You cannot reset this account.");
  const pw = tempPassword();
  await db.update(schema.users).set({ passwordHash: await hashPassword(pw), mustChangePassword: true }).where(eq(schema.users.id, userId));
  await revokeSessions(userId);
  await audit(v.user.id, "password_reset", "user", userId, "temporary password issued; sessions signed out", await clientIp());
  revalidatePath("/admin/staff");
  return { ok: `New temporary password for @${u.username}.`, secret: pw };
}

/** Super admin only: clear someone's two-step sign-in (lost phone). They are signed out and set it up again. */
export async function resetStaff2fa(userId: string, _: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can reset two-step sign-in.");
  const u = await targetUser(userId);
  if (!u || u.id === v.user.id) return fail("You cannot reset this account here.");
  const reason = String(fd.get("reason") ?? "").trim().slice(0, 200);
  if (reason.length < 4) return fail("Say why (for the audit log).");
  await db.update(schema.users).set({ totpSecretEnc: null, totpPendingEnc: null, totpEnabledAt: null, totpLastStep: null, totpRecovery: null }).where(eq(schema.users.id, userId));
  await revokeSessions(userId);
  await audit(v.user.id, "2fa_reset", "user", userId, reason, await clientIp());
  revalidatePath("/admin/staff");
  return { ok: `Two-step cleared for @${u.username}.` };
}

export async function setStaffStatus(userId: string, status: "active" | "suspended", _: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  const u = await targetUser(userId);
  if (!u || !canManageUser(v, u)) return fail("You cannot change this account.");
  const reason = String(fd.get("reason") ?? "").trim().slice(0, 200) || null;
  await db.update(schema.users).set({ status }).where(eq(schema.users.id, userId));
  if (status !== "active") await revokeSessions(userId);
  await audit(v.user.id, status === "active" ? "user_reactivate" : "user_suspend", "user", userId, reason, await clientIp());
  revalidatePath("/admin/staff");
  return { ok: status === "active" ? "Reactivated." : "Suspended and signed out." };
}

/* ---------------- Platform settings ---------------- */

export async function savePlatformSettings(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can change platform settings.");
  const num = (k: keyof typeof LIMITS) => {
    const raw = String(fd.get(k) ?? "").trim();
    if (raw === "") return { v: null as number | null };
    const n = Number(raw); const [lo, hi] = LIMITS[k];
    return Number.isInteger(n) && n >= lo && n <= hi ? { v: n } : { err: `${k}: enter a whole number from ${lo} to ${hi}, or leave blank for the default.` };
  };
  const vals: Record<string, unknown> = {};
  for (const k of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) { const r = num(k); if ("err" in r) return fail(r.err!); vals[k] = r.v; }
  const driver = String(fd.get("smsDriver") ?? "");
  vals.smsDriver = driver === "termii" || driver === "log" ? driver : null;
  const sender = String(fd.get("smsSenderId") ?? "").trim();
  if (sender && !/^[A-Za-z0-9 ]{3,11}$/.test(sender)) return fail("Sender ID: 3–11 letters or digits (an NCC-registered ID).");
  vals.smsSenderId = sender || null;
  for (const k of SETTING_SWITCHES) vals[k] = fd.get(k) === "on";
  if (fd.get("liveDrawRolesShown") === "1") vals.liveDrawRoles = drawRolesOr(fd.getAll("liveDrawRoles").map(String), []);
  await saveSettings(vals, v.user.id);
  await audit(v.user.id, "settings_update", "platform_settings", null, JSON.stringify(vals), await clientIp());
  revalidatePath("/admin/settings"); revalidatePath("/about");
  return { ok: "Saved." };
}

/** Map attribution (bottom-right on every map): sanitised HTML, its own form. Blank or "reset" restores the default. */
export async function saveMapAttribution(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can change the map attribution.");
  const raw = fd.get("reset") === "1" ? "" : String(fd.get("mapAttribution") ?? "").trim();
  if (raw.length > ATTRIBUTION_MAX) return fail(`Keep the attribution under ${ATTRIBUTION_MAX} characters.`);
  const clean = raw ? sanitizeAttribution(raw) : "";
  if (raw && !clean.replace(/<[^>]*>/g, "").trim()) return fail("Nothing would be shown. Add some text or links, or reset to the default.");
  await saveSettings({ mapAttribution: clean || null }, v.user.id);
  await audit(v.user.id, "map_attribution_update", "platform_settings", "mapAttribution", clean ? clean.slice(0, 500) : "reset to default", await clientIp());
  revalidatePath("/admin/settings");
  return { ok: clean ? (clean === raw ? "Saved. Maps pick it up on the next page load." : "Saved. Unsafe tags or attributes were removed.") : "Reset to the default attribution." };
}

/** CisTech manifest read (always | incident_only). Its own form so the change is audited on its own with a reason. */
export async function saveCistechRead(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can change this.");
  const mode = String(fd.get("cistechManifestRead") ?? "");
  if (mode !== "always" && mode !== "incident_only") return fail("Pick a mode.");
  const reason = String(fd.get("reason") ?? "").trim().slice(0, 300);
  if (reason.length < 5) return fail("Give a short reason; it goes in the audit log.");
  const before = (await getSettings()).cistechManifestRead;
  if (before === mode) return { ok: "No change." };
  await saveSettings({ cistechManifestRead: mode }, v.user.id);
  await audit(v.user.id, "cistech_manifest_read_change", "platform_settings", "cistechManifestRead", `${before} -> ${mode}: ${reason}`, await clientIp());
  revalidatePath("/admin/settings");
  return { ok: mode === "always" ? "CisTech can now read manifests at any time. Every view is still logged." : "CisTech reads manifests only during an active incident." };
}

/** Verification steps (off | optional | required) and the platform minimum level. */
export async function saveVerification(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can change verification settings.");
  const raw: Record<string, unknown> = { minLevel: Number(fd.get("minLevel") ?? 0) };
  for (const k of VERIFICATION_STEPS) { const m = String(fd.get(k) ?? "optional") as StepMode; if (!STEP_MODES.includes(m)) return fail(`${k}: pick off, optional or required.`); raw[k] = m; }
  const next = parseVerification(raw);
  if (next.nin === "required" && !ninProviderConfigured()) return fail("No NIN provider is configured (NIN_PROVIDER=none), so requiring a NIN check would block every departure. Set NIN_PROVIDER first.");
  if (next.minLevel >= 3 && next.nin !== "required" && !ninProviderConfigured()) return fail("L3 needs a NIN provider. Set NIN_PROVIDER, or choose L0–L2.");
  if (next.minLevel >= 1 && next.nokCall === "off" && next.phoneOtp === "off" && next.nin === "off") return fail("A minimum level above L0 needs at least one of the L1–L3 steps switched on.");
  const before = await getVerificationSettings();
  await saveSettings({ verification: next }, v.user.id);
  await audit(v.user.id, "verification_settings_update", "platform_settings", "verification", `${JSON.stringify(before)} -> ${JSON.stringify(next)}`, await clientIp());
  revalidatePath("/admin/settings");
  return { ok: "Saved." };
}

/** Switch every demo account on or off in one click (Admin → Staff). */
export async function setDemoAccounts(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can do this.");
  const on = String(fd.get("state")) === "active";
  const rows = await db.update(schema.users).set({ status: on ? "active" : "suspended" }).where(and(eq(schema.users.isDemo, true), sql`${schema.users.id} <> ${v.user.id}`)).returning({ id: schema.users.id });
  if (!on) for (const r of rows) await revokeSessions(r.id);
  await audit(v.user.id, on ? "demo_accounts_enable" : "demo_accounts_disable", "user", null, `${rows.length} accounts`, await clientIp());
  revalidatePath("/admin/staff");
  return { ok: `${rows.length} sample account(s) ${on ? "enabled" : "disabled and signed out"}.` };
}

export async function saveAgencyProfile(id: string, _: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can change agency feeds.");
  const [t] = await db.select().from(schema.tenants).where(eq(schema.tenants.id, id));
  if (!t || t.type !== "agency") return fail("Not an agency.");
  const kind = String(fd.get("agencyKind") ?? "");
  if (kind && !["nscdc", "police", "frsc", "nema", "other"].includes(kind)) return fail("Pick an agency kind.");
  const rawStates = String(fd.get("coverageStates") ?? "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 40);
  const states: string[] = [];
  for (const r of rawStates) { const g = checkStateLga(r); if (!g.ok) return fail(g.error); if (g.state && !states.includes(g.state)) states.push(g.state); }
  await db.update(schema.tenants).set({ agencyKind: kind || null, coverageStates: states, updatedAt: new Date() }).where(eq(schema.tenants.id, id));
  await audit(v.user.id, "agency_feed_update", "tenant", id, `${kind || "none"} [${states.join(", ")}]`, await clientIp());
  revalidatePath(`/admin/orgs/${id}`);
  return { ok: "Saved." };
}

/* ---------------- External agency platforms ---------------- */

async function agencyTenant(id: string) {
  const [t] = await db.select().from(schema.tenants).where(eq(schema.tenants.id, id));
  return t && t.type === "agency" ? t : null;
}

/** Connect an external platform (NPF ERP or another agency platform) to an agency. The bearer token is stored encrypted and never shown again. */
export async function addAgencyIntegration(id: string, _: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can change external platforms.");
  if (!(await agencyTenant(id))) return fail("Not an agency.");
  const name = String(fd.get("name") ?? "").trim().slice(0, 80);
  if (name.length < 2) return fail("Give the platform a name (2–80 characters).");
  const provider = String(fd.get("provider") ?? "");
  if (provider !== "npf" && provider !== "webhook") return fail("Pick a platform type.");
  const url = normalizeIntegrationUrl(String(fd.get("baseUrl") ?? ""), provider);
  if (!url.ok) return fail(url.error);
  const token = String(fd.get("token") ?? "").trim();
  if (token.length < 8 || token.length > 500) return fail("Paste the bearer token issued by the agency platform.");
  const rawStates = String(fd.get("coverageStates") ?? "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 40);
  const states: string[] = [];
  for (const r of rawStates) { const g = checkStateLga(r); if (!g.ok) return fail(g.error); if (g.state && !states.includes(g.state)) states.push(g.state); }
  await db.insert(schema.agencyIntegrations).values({
    agencyTenantId: id, name, provider, baseUrl: url.value, tokenEnc: encrypt(token), coverageStates: states, createdBy: v.user.id,
  });
  await audit(v.user.id, "agency_integration_add", "tenant", id, `${name} (${provider}) ${url.value} [${states.join(", ")}]`, await clientIp());
  revalidatePath(`/admin/orgs/${id}`);
  return { ok: `${name} connected.` };
}

export async function setAgencyIntegrationActive(id: string, integrationId: string, active: boolean, _: ActionResult): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can change external platforms.");
  if (!(await agencyTenant(id))) return fail("Not an agency.");
  const rows = await db.update(schema.agencyIntegrations).set({ active, updatedAt: new Date() })
    .where(and(eq(schema.agencyIntegrations.id, integrationId), eq(schema.agencyIntegrations.agencyTenantId, id))).returning({ name: schema.agencyIntegrations.name });
  if (!rows.length) return fail("Platform not found.");
  await audit(v.user.id, active ? "agency_integration_enable" : "agency_integration_disable", "tenant", id, rows[0]!.name, await clientIp());
  revalidatePath(`/admin/orgs/${id}`);
  return { ok: active ? `${rows[0]!.name} switched on.` : `${rows[0]!.name} switched off.` };
}

export async function deleteAgencyIntegration(id: string, integrationId: string, _: ActionResult): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can change external platforms.");
  if (!(await agencyTenant(id))) return fail("Not an agency.");
  const rows = await db.delete(schema.agencyIntegrations)
    .where(and(eq(schema.agencyIntegrations.id, integrationId), eq(schema.agencyIntegrations.agencyTenantId, id))).returning({ name: schema.agencyIntegrations.name });
  if (!rows.length) return fail("Platform not found.");
  await audit(v.user.id, "agency_integration_remove", "tenant", id, rows[0]!.name, await clientIp());
  revalidatePath(`/admin/orgs/${id}`);
  return { ok: `${rows[0]!.name} removed.` };
}

/** Sends a test incident to one target now, using a town in the state it covers (Abuja for national). */
export async function testAgencyIntegration(id: string, integrationId: string, _: ActionResult): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can change external platforms.");
  if (!(await agencyTenant(id))) return fail("Not an agency.");
  const [ig] = await db.select().from(schema.agencyIntegrations)
    .where(and(eq(schema.agencyIntegrations.id, integrationId), eq(schema.agencyIntegrations.agencyTenantId, id)));
  if (!ig) return fail("Platform not found.");
  if (!ig.active) return fail("Switch the platform on first.");
  const r = await sendTestIncident(ig);
  if (!r.ok) {
    await audit(v.user.id, "agency_integration_test", "tenant", id, `${ig.name}: failed: ${r.error}`.slice(0, 300), await clientIp());
    revalidatePath(`/admin/orgs/${id}`);
    return fail(r.error);
  }
  await audit(v.user.id, "agency_integration_test", "tenant", id, `${ig.name}: test near ${r.town}${r.reference ? ` (${r.reference})` : ""}`, await clientIp());
  revalidatePath(`/admin/orgs/${id}`);
  return { ok: `Test sent near ${r.town}${r.reference ? ` (${r.reference})` : ""}.` };
}

/** Simulation On/Off (super admin only). Needs an explicit confirmation; audited; the live map and control room pick it up at once. */
export async function setSimulation(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const v = await viewer();
  if (!isSuper(v)) return fail("Only the super admin can change the simulation.");
  const state = String(fd.get("state") ?? "");
  if (state !== "on" && state !== "off") return fail("Choose On or Off.");
  if (String(fd.get("confirm") ?? "") !== "yes") return fail("Confirm the change first.");
  try {
    const r = await switchSimulation(state === "on");
    if (r.changed) await audit(v.user.id, state === "on" ? "demo_add" : "demo_remove", "demo", null, JSON.stringify(r.result), await clientIp());
    invalidateFeed();
    revalidatePath("/admin/settings");
    if (!r.changed) return { ok: `Simulation already ${state === "on" ? "On" : "Off"}.`, at: Date.now() };
    return { ok: state === "on" ? `Simulation is On: ${r.status.tripsOnRoad} simulated trips are now on the road.` : "Simulation is Off: simulated operators, vehicles and trips were removed.", at: Date.now() };
  } catch (e) {
    if (e instanceof Error && /Another simulation/.test(e.message)) return fail("Another simulation change is still running. Try again in a moment.");
    console.error("[simulation]", e);
    return fail("The simulation could not be changed. See the server logs.");
  }
}
