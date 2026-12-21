import { Pagination } from "@/components/ui/Pagination";
import { pagingFor } from "@/lib/paging.server";
import { pageSlice } from "@/lib/paging";
import { DrillNumber } from "@/components/ui/Drill";
import Link from "next/link";
import { notFound } from "next/navigation";
import { asc, desc, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { requireViewer } from "@/lib/guard";
import { canAdminTenant, canAdminister } from "@/lib/permissions";
import { settingsOf } from "@/lib/rules";
import { getSettings, getVerificationSettings } from "@/lib/settings";
import { AGENCY_KINDS } from "@/lib/agency";
import { INTEGRATION_PROVIDERS, integrationEndpoint, type IntegrationProvider } from "@/lib/integrations";
import { AdminPage, Panel, Badge, Field, ROLE_LABEL, TYPE_LABEL, InfoTip } from "@/components/admin/ui";
import { ActionForm } from "@/components/admin/ActionForm";
import { saveTenantRules, setOrgStatus, updateOrg, saveAgencyProfile, savePilot, addAgencyIntegration, setAgencyIntegrationActive, deleteAgencyIntegration } from "../../actions";
import { StatePicker, StateMultiPicker } from "@/components/geo/StatePicker";

export const dynamic = "force-dynamic";
export const metadata = { title: "Organisation" };

export default async function OrgPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const v = await requireViewer(canAdminister, `/admin/orgs/${id}`);
  if (!canAdminTenant(v, id)) notFound();
  const paging = await pagingFor(v, await searchParams, "people");
  const pmin = (await getVerificationSettings()).minLevel;
  const [t] = await db.select().from(schema.tenants).where(eq(schema.tenants.id, id));
  if (!t) notFound();
  const [staff, ps] = await Promise.all([
    db.select({ u: schema.users, role: schema.memberships.role }).from(schema.memberships).innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId)).where(eq(schema.memberships.tenantId, id)).orderBy(asc(schema.users.displayName)),
    getSettings(),
  ]);
  const s = settingsOf(t.settings, ps.defaultAckSeconds);
  const integrations = t.type === "agency" && v.isSuperAdmin
    ? await db.select().from(schema.agencyIntegrations).where(eq(schema.agencyIntegrations.agencyTenantId, id)).orderBy(desc(schema.agencyIntegrations.createdAt))
    : [];
  const operator = t.type !== "agency" && t.type !== "platform";
  return (
    <AdminPage v={v} active="/admin/orgs" title={t.name} back={{ fallback: "/admin/orgs", label: "Organisations" }}
      actions={<div className="flex flex-wrap items-center gap-2">
        <Badge tone="mute">{TYPE_LABEL[t.type]}</Badge>
        <Badge tone={t.status === "active" ? "ok" : "bad"}>{t.status === "active" ? "Active" : "Suspended"}</Badge>
        <Link href="/admin/orgs" className="btn btn-ghost btn-sm">All organisations</Link>
        {operator && <Link href={`/console?t=${t.id}`} className="btn btn-ghost btn-sm">Fleet, routes and parks →</Link>}
      </div>}>
      <div className="grid gap-5 lg:grid-cols-2">
        <Panel title="Details">
          <ActionForm action={updateOrg.bind(null, t.id)} className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" className="sm:col-span-2"><input name="name" defaultValue={t.name} required className="dark-field" /></Field>
            <Field label="State"><StatePicker defaultValue={t.state} /></Field>
            <Field label="Duty phone (gets escalation SMS)"><input name="phone" defaultValue={t.phone ?? ""} className="dark-field" /></Field>
            {operator && (
              <Field label="Who answers this operator's alarms" className="sm:col-span-2">
                <select name="controlRoom" defaultValue={t.controlRoom} className="dark-field">
                  <option value="auto">Auto: own room if it has control operators, else central</option>
                  <option value="own">Its own control room</option>
                  <option value="central">The central 24/7 room</option>
                </select>
              </Field>
            )}
            <div className="sm:col-span-2"><button className="btn btn-mint btn-sm">Save details</button></div>
          </ActionForm>
        </Panel>
        {operator && (
          <Panel title="Free pilot" hint="A few vehicles, a clear end date">
            <ActionForm action={savePilot.bind(null, t.id)} className="grid gap-3 sm:grid-cols-2">
              <Field label="Vehicle cap (blank = not a pilot)"><input name="pilotMaxVehicles" type="number" min={1} max={500} defaultValue={t.pilotMaxVehicles ?? ""} className="dark-field" placeholder="e.g. 8" /></Field>
              <Field label="Ends on"><input name="pilotEndsAt" type="date" defaultValue={t.pilotEndsAt ? t.pilotEndsAt.toISOString().slice(0, 10) : ""} className="dark-field" /></Field>
              <div className="sm:col-span-2"><button className="btn btn-mint btn-sm">Save pilot</button></div>
            </ActionForm>
          </Panel>
        )}
        {operator && (
          <Panel title="Alarm rules" hint={`Default ${ps.defaultAckSeconds} s`}>
            <ActionForm action={saveTenantRules.bind(null, t.id)} className="grid gap-3 sm:grid-cols-3">
              <Field label="Acknowledge within (s)"><input name="ackSeconds" type="number" defaultValue={s.ackSeconds} className="dark-field" /></Field>
              <Field label="Long stop alarm (min)"><input name="longStopMin" type="number" defaultValue={s.longStopMin} className="dark-field" /></Field>
              <Field label="Silence alarm (min)"><input name="signalLossMin" type="number" defaultValue={s.signalLossMin} className="dark-field" /></Field>
              <Field label="Off-route buffer (m)"><input name="deviationM" type="number" defaultValue={s.deviationM} className="dark-field" /></Field>
              <Field label="Min. passenger verification"><select name="minVerification" defaultValue={s.minVerification} className="dark-field">{[0, 1, 2, 3].filter((n) => n >= pmin).map((n) => <option key={n} value={n}>L{n}</option>)}</select><span className="mt-1 block text-[11px] text-snow/40">Platform minimum L{pmin}</span></Field>
              <label className="flex items-start gap-2 text-sm sm:col-span-2"><input type="checkbox" name="blockExpiredDocs" defaultChecked={s.blockExpiredDocs} className="mt-1 accent-[#3DDC97]" /> Block departure when documents have expired<InfoTip text="Blocks departure and new scheduled trips when insurance, roadworthiness or the driver's licence has expired." doc="fleet-drivers#compliance" /></label>
              <div className="flex items-end"><button className="btn btn-mint btn-sm">Save rules</button></div>
            </ActionForm>
          </Panel>
        )}
        {t.type === "agency" && v.isSuperAdmin && (
          <Panel title="Agency alert feed" info={{ text: "High-severity incidents of the matching kind in the covered states are shared with this agency automatically, for that incident only.", doc: "incidents#agency-sharing" }}>
            <ActionForm action={saveAgencyProfile.bind(null, t.id)} className="grid gap-3 sm:grid-cols-3">
              <Field label="Agency kind"><select name="agencyKind" defaultValue={t.agencyKind ?? ""} className="dark-field"><option value="">Not set (no automatic feed)</option>{Object.entries(AGENCY_KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
              <Field label="States covered (blank = national)"><StateMultiPicker name="coverageStates" defaultValue={t.coverageStates ?? []} /></Field>
              <div className="flex items-end"><button className="btn btn-mint btn-sm">Save</button></div>
            </ActionForm>
          </Panel>
        )}
        {t.type === "agency" && v.isSuperAdmin && (
          <Panel title="External agency platforms" info={{ text: "When an incident is shared with this agency (automatic feed or manual handoff), the same incident is posted to its external platform. NPF uses POST /integrations/v1/incidents with a bearer token. Other platforms get the same JSON at the URL you set. Retries reuse the same external ID. No passenger names, phones or NIN are sent.", doc: "incidents#agency-sharing" }}>
            {integrations.length > 0 && (
              <div className="mb-4 grid gap-2">
                {integrations.map((ig) => (
                  <div key={ig.id} className="rounded-xl border border-line p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{ig.name}</span>
                      <Badge tone={ig.active ? "ok" : "mute"}>{ig.active ? "On" : "Off"}</Badge>
                      <Badge tone="mute">{INTEGRATION_PROVIDERS[ig.provider as IntegrationProvider] ?? ig.provider}</Badge>
                      <div className="ml-auto flex gap-2">
                        <ActionForm action={setAgencyIntegrationActive.bind(null, t.id, ig.id, !ig.active)} compact><button className="btn btn-ghost btn-sm">{ig.active ? "Switch off" : "Switch on"}</button></ActionForm>
                        <ActionForm action={deleteAgencyIntegration.bind(null, t.id, ig.id)} confirm={`Remove ${ig.name}? Incidents already posted stay there.`} compact><button className="btn btn-ghost btn-sm">Remove</button></ActionForm>
                      </div>
                    </div>
                    <p className="mt-1 break-all text-xs text-snow/50">{integrationEndpoint(ig)}</p>
                    <p className="mt-1 text-xs text-snow/50">{ig.coverageStates.length ? `States: ${ig.coverageStates.join(", ")}` : "National (all states)"}{ig.provider === "npf" && ig.coverageStates.some((x) => x.toLowerCase() === "fct") ? " · FCT = national for NPF" : ""}</p>
                  </div>
                ))}
              </div>
            )}
            <ActionForm action={addAgencyIntegration.bind(null, t.id)} className="grid gap-3 sm:grid-cols-2">
              <Field label="Platform name"><input name="name" required maxLength={80} placeholder="e.g. NPF ERP — national command" className="dark-field" /></Field>
              <Field label="Platform type"><select name="provider" defaultValue="npf" className="dark-field">{Object.entries(INTEGRATION_PROVIDERS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
              <Field label="API address" className="sm:col-span-2"><input name="baseUrl" required placeholder="https://api.npf.beuden.com.ng" className="dark-field" /><span className="mt-1 block text-[11px] text-snow/40">NPF: API origin (path is added). Other platform: full HTTPS URL.</span></Field>
              <Field label="Bearer token"><input name="token" type="password" required autoComplete="off" placeholder="Token issued by the agency platform" className="dark-field" /><span className="mt-1 block text-[11px] text-snow/40">Stored encrypted. It is never shown again.</span></Field>
              <Field label="States covered (blank = national)"><StateMultiPicker name="coverageStates" /><span className="mt-1 block text-[11px] text-snow/40">State target wins for its state; else national. For NPF, FCT means national.</span></Field>
              <div className="sm:col-span-2"><button className="btn btn-mint btn-sm">Add external platform</button></div>
            </ActionForm>
          </Panel>
        )}
        <Panel title="People" hint={<DrillNumber href={`/admin/staff?org=${t.id}`}>{staff.length}</DrillNumber>} right={<Link href={`/admin/staff?org=${t.id}`} className="text-xs underline">Manage on Staff accounts</Link>}>
          <ul className="divide-y divide-fg/5 text-sm">
            {pageSlice(staff, paging).map(({ u, role }) => (
              <li key={u.id + role} className="flex items-center gap-2 py-2"><span className="font-medium">{u.displayName}</span><span className="text-snow/45">@{u.username}</span><span className="ml-auto"><Badge tone={u.status === "active" ? "mute" : "bad"}>{ROLE_LABEL[role]}{u.status !== "active" ? ` · ${u.status}` : ""}</Badge></span></li>
            ))}
            {staff.length === 0 && <li className="py-3 text-snow/45">Nobody yet.</li>}
          </ul>
          <Pagination name="people" total={staff.length} page={paging.page} size={paging.size} className="mt-3" />
        </Panel>
        {v.isSuperAdmin && t.type !== "platform" && (
          <Panel title={t.status === "active" ? "Suspend organisation" : "Reactivate organisation"}>
            {t.status === "active" ? (
              <ActionForm action={setOrgStatus.bind(null, t.id, "suspended")} confirm={`Suspend ${t.name}? Its staff lose access.`} className="flex flex-wrap gap-2">
                <input name="reason" placeholder="Reason (kept in the audit log)" className="dark-field !w-auto flex-1" /><button className="btn btn-alert btn-sm">Suspend</button>
              </ActionForm>
            ) : (
              <ActionForm action={setOrgStatus.bind(null, t.id, "active")} className="flex gap-2"><input name="reason" placeholder="Reason" className="dark-field !w-auto flex-1" /><button className="btn btn-mint btn-sm">Reactivate</button></ActionForm>
            )}
          </Panel>
        )}
      </div>
    </AdminPage>
  );
}
