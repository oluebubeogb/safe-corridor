import { Pagination } from "@/components/ui/Pagination";
import { pagingFor } from "@/lib/paging.server";
import { pageSlice } from "@/lib/paging";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { and, asc, eq, gte, lte } from "drizzle-orm";
import { db, schema } from "@/db";
import { requireViewer } from "@/lib/guard";
import { isCentral, tenantIdsWith, OPERATOR_ROLES, agencyIds } from "@/lib/permissions";
import { TRIGGER_LABEL, verifyChain } from "@/lib/incidents";
import type { Trigger } from "@/lib/rules";
import { mapClientConfig } from "@/lib/map/config";
import { nearestTown } from "@/lib/towns";
import { StaffHeader } from "@/components/StaffHeader";
import { BackButton } from "@/components/ui/BackButton";
import { IncidentActions } from "./IncidentActions";
import { AgencyPanel, NearbyList } from "./AgencyPanel";
import { proximityFor } from "@/lib/proximity";
import { agencyGranted, dispatchesFor, grantsFor } from "@/lib/agency";
import IncidentMap, { type ReplayData } from "./IncidentMap";
import { replayTrail } from "@/lib/trail";
import { nearestLandmarks, LANDMARK_KINDS } from "@/lib/advisories";
import { LandmarkIcon } from "@/components/LandmarkIcon";
import { AmbulancePanel } from "./AmbulancePanel";
import { incidentAmbulances, nearestAmbulances, nearestHospitals, STATUS_LABEL, OPEN_DISPATCH, type AmbulanceStatus } from "@/lib/ambulance";
import { formatDistance } from "@/lib/geo";
import type { LngLat } from "@/lib/geo";
import { aiFlags } from "@/lib/ai/config";
import { getBrief } from "@/lib/ai/brief";
import { AiIncidentPanel, PublishedBrief } from "./AiPanel";
import { SmartSosPanel } from "./SmartSosPanel";

const EVENT_LABEL: Record<string, string> = { ai_brief: "AI brief", ai_triage: "AI triage suggestion", severity_set: "Severity set", smart_sos: "Smart SOS session", smart_sos_ended: "Smart SOS ended", smart_sos_watch: "Smart SOS watched" };

export const dynamic = "force-dynamic";
const t = (d: Date) => new Intl.DateTimeFormat("en-NG", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Africa/Lagos" }).format(d);

export default async function IncidentPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const v = await requireViewer(undefined, `/incidents/${id}`);
  const sp = await searchParams;
  const helpPaging = await pagingFor(v, sp, "help"), eventPaging = await pagingFor(v, sp, "events");
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const [row] = await db.select({ i: schema.incidents, plate: schema.vehicles.plate, model: schema.vehicles.model, tenant: schema.tenants }).from(schema.incidents)
    .innerJoin(schema.vehicles, eq(schema.vehicles.id, schema.incidents.vehicleId)).innerJoin(schema.tenants, eq(schema.tenants.id, schema.incidents.tenantId)).where(eq(schema.incidents.id, id));
  if (!row) notFound();
  const { i } = row;
  const operatorOk = v.isSuperAdmin || isCentral(v) || tenantIdsWith(v, OPERATOR_ROLES).includes(i.tenantId);
  const agencyOk = await agencyGranted(v, i.id);
  if (!operatorOk && !agencyOk) redirect("/forbidden");
  const [events, chainOk, trip, agencies, users] = await Promise.all([
    db.select().from(schema.incidentEvents).where(eq(schema.incidentEvents.incidentId, id)).orderBy(asc(schema.incidentEvents.id)),
    verifyChain(id),
    i.tripId ? db.select({ t: schema.trips, r: schema.routes }).from(schema.trips).innerJoin(schema.routes, eq(schema.routes.id, schema.trips.routeId)).where(eq(schema.trips.id, i.tripId)).then((x) => x[0]) : null,
    db.select({ id: schema.tenants.id, name: schema.tenants.name }).from(schema.tenants).where(eq(schema.tenants.type, "agency")),
    db.select({ id: schema.users.id, name: schema.users.displayName }).from(schema.users),
  ]);
  // Replay window: two hours before the alert until 30 minutes after it closed (or now).
  const fromAt = new Date(i.createdAt.getTime() - 2 * 3_600_000), toAt = new Date((i.closedAt ?? new Date()).getTime() + 30 * 60_000);
  const fixes = i.tripId ? await db.select({ at: schema.positions.at, lat: schema.positions.lat, lon: schema.positions.lon, speedKph: schema.positions.speedKph }).from(schema.positions)
    .where(and(eq(schema.positions.tripId, i.tripId), gte(schema.positions.at, fromAt), lte(schema.positions.at, toAt))).orderBy(asc(schema.positions.at)).limit(3000) : [];
  const routePath = (trip?.r.path as LngLat[]) ?? [];
  let replay: ReplayData | null = null;
  if (fixes.length && routePath.length > 1) {
    const r = replayTrail(fixes, routePath, trip!.r.bufferM);
    const step = Math.max(1, Math.ceil(r.points.length / 600));
    replay = {
      raw: fixes.map((p) => [p.lon, p.lat] as LngLat), clean: r.line, removed: r.removed, bufferM: trip!.r.bufferM,
      segments: r.segments.map((g) => ({ from: g.from.getTime(), to: g.to.getTime(), maxOffM: Math.round(g.maxOffM), points: g.points })),
      frames: r.points.filter((_, k) => k % step === 0 || k === r.points.length - 1).map((p) => ({ t: p.at.getTime(), lon: p.lon, lat: p.lat, offM: Math.round(p.offM), snapped: p.snapped })),
    };
  }
  const who = new Map(users.map((u) => [u.id, u.name]));
  const [nearby, grants, disp] = await Promise.all([operatorOk ? proximityFor([i.id]) : Promise.resolve([]), grantsFor(i.id), dispatchesFor(i.id)]);
  const myAgencies = agencyIds(v);
  const myAck = grants.some((g) => myAgencies.includes(g.g.agencyTenantId) && !!g.g.ackAt);
  const comms = events.filter((e) => e.type === "comms").map((e) => ({ id: e.id, from: String((e.data as { from?: string } | null)?.from ?? ""), who: e.actorUserId ? who.get(e.actorUserId) ?? "" : "System", note: e.note ?? "", at: e.at.toISOString() }));
  const point: LngLat | null = i.lon != null && i.lat != null ? [i.lon, i.lat] : null;
  const near = point ? nearestTown(point) : null;
  const help = point ? await nearestLandmarks(point, { perKind: 2, maxKm: 120, refKm: 20 }) : null;
  const [ambs, hosps, ambJobs] = operatorOk ? await Promise.all([point ? nearestAmbulances(point, 5) : [], point ? nearestHospitals(point, 6) : [], incidentAmbulances(i.id)]) : [[], [], []];
  const helpList = help ? Object.entries(help).flatMap(([, ls]) => ls) : [];
  const handedTo = agencies.find((a) => a.id === i.agencyTenantId)?.name ?? null;
  let driverInfo: { name: string; phone: string | null; bloodGroup: string | null; nokName: string; nokPhone: string } | null = null;
  if (trip?.t.driverUserId) {
    const [d] = await db.select({ u: schema.users, d: schema.drivers }).from(schema.drivers).innerJoin(schema.users, eq(schema.users.id, schema.drivers.userId)).where(eq(schema.drivers.userId, trip.t.driverUserId));
    if (d) {
      const { decrypt } = await import("@/lib/crypto");
      driverInfo = { name: d.u.displayName, phone: d.u.phone, bloodGroup: d.d.bloodGroup, nokName: decrypt(d.d.nokNameEnc), nokPhone: decrypt(d.d.nokPhoneEnc) };
    }
  }
  const ai = await aiFlags("agencyBrief", "triage");
  const brief = await getBrief(i.id);
  const statusColor = i.status === "open" ? "bg-alert text-white" : i.status === "confirmed" ? "bg-amber text-abyss" : i.status === "acknowledged" ? "bg-slate2 text-snow" : "bg-safe/20 text-safe";
  return (
    <div className="flex min-h-screen flex-col bg-night text-snow">
      <StaffHeader v={v} active="/control" />
      <div className="grid flex-1 lg:grid-cols-[1fr_440px]">
        <section className="relative min-h-[320px]"><IncidentMap config={mapClientConfig({ staff: true })} route={routePath} point={point} replay={replay} raisedAt={i.createdAt.getTime()} landmarks={helpList.map((l) => ({ id: l.id, name: l.name, lon: l.lon, lat: l.lat, kind: l.kind }))} nearby={nearby.filter((n) => n.lat != null && n.lon != null).map((n) => ({ id: n.id, name: `${n.plate} (${(n.distanceM / 1000).toFixed(1)} km)`, lon: n.lon!, lat: n.lat! }))} /></section>
        <aside data-sc-scroll="incident" className="space-y-5 overflow-y-auto border-l border-line bg-panel p-5">
          <div>
            <BackButton fallback="/control" label="Control room" className="-ml-1.5" />
            <div className="mt-2 flex items-center gap-2"><span className={`pill capitalize ${statusColor}`}>{i.status.replace("_", " ")}</span><span className="pill bg-slate2 capitalize">{i.severity}</span>{i.silent && <span className="pill bg-slate2">silent alarm</span>}{i.legalHold && <span className="pill bg-amber/20 text-amber">legal hold</span>}</div>
            <h1 className="mt-2 text-2xl font-semibold">{TRIGGER_LABEL[i.trigger as Trigger]}</h1>
            <p className="text-sm text-snow/70">{row.tenant.name} · {row.plate}{row.model ? ` (${row.model})` : ""}{trip ? ` · ${trip.t.code} ${trip.r.origin} → ${trip.r.destination}` : ""}</p>
            {driverInfo && <p className="mt-1 text-sm text-snow/70">Driver {driverInfo.name}{driverInfo.phone ? ` · ${driverInfo.phone}` : ""}{driverInfo.bloodGroup ? ` · blood group ${driverInfo.bloodGroup}` : ""}{driverInfo.nokName ? ` · NOK ${driverInfo.nokName} ${driverInfo.nokPhone}` : ""}</p>}
            <p className="mt-1 text-sm text-snow/50">{near ? `Near ${near.name}, ${near.state} · ` : ""}{point ? `${point[1].toFixed(5)}, ${point[0].toFixed(5)}` : "No position"}</p>
          </div>
          <div className="grid grid-cols-3 gap-2 text-center text-xs">
            <div className="rounded-lg bg-night p-2"><div className="text-snow/50">Raised</div><div className="font-semibold">{t(i.createdAt)}</div></div>
            <div className="rounded-lg bg-night p-2"><div className="text-snow/50">Room</div><div className="font-semibold capitalize">{i.owningRoom}{i.escalationLevel ? ` ↑${i.escalationLevel}` : ""}</div></div>
            <div className="rounded-lg bg-night p-2"><div className="text-snow/50">Agency</div><div className="font-semibold">{handedTo ?? "—"}</div></div>
          </div>
          {row.tenant.phone && <a href={`tel:${row.tenant.phone}`} className="btn btn-ghost w-full">Call operator duty line {row.tenant.phone}</a>}
          {operatorOk && <AiIncidentPanel id={i.id} brief={brief} briefOn={ai.agencyBrief} triageOn={ai.triage} severity={i.severity} hasDescription={!!i.description} />}
          {!operatorOk && brief?.status === "published" && <PublishedBrief body={brief.body} at={brief.publishedAt} />}
          <IncidentActions id={i.id} status={i.status} canOperate={operatorOk} agencies={agencies} handedTo={handedTo} />
          {operatorOk && <SmartSosPanel id={i.id} canOperate={operatorOk} />}
          <AgencyPanel id={i.id} active={["open", "acknowledged", "confirmed"].includes(i.status)} isAgency={agencyOk && !operatorOk} myAck={myAck}
            grants={grants.map((g) => ({ agency: g.agency, kind: g.kind, source: g.g.source, ackAt: g.g.ackAt?.toISOString() ?? null }))}
            dispatches={disp.map((d) => ({ id: d.d.id, agency: d.agency, unit: d.d.unit, status: d.d.status, etaMin: d.d.etaMin, at: d.d.createdAt.toISOString() }))} comms={comms} />
          {operatorOk && <NearbyList rows={nearby} />}
          {operatorOk && (point || ambJobs.length > 0) && (
            <AmbulancePanel id={i.id} active={["open", "acknowledged", "confirmed"].includes(i.status)}
              providers={ambs.map((p) => ({ id: p.id, name: p.orgName, type: p.providerType, distanceKm: p.distanceM / 1000, available: p.available, busy: p.activeJobs >= p.units, phone: p.phones[0] ?? null, is24h: p.is24h }))}
              hospitals={hosps.map((h) => ({ id: h.id, name: h.name, distanceKm: h.distanceM / 1000, phone: h.phone, verified: h.verified, kind: h.kind }))}
              jobs={ambJobs.map((d) => ({ id: d.id, unit: d.unit, status: d.status, label: STATUS_LABEL[d.status as AmbulanceStatus] ?? d.status, at: `${t(d.createdAt)} WAT`, hospital: d.hospitalName, lastFix: d.lastFixAt ? `${t(d.lastFixAt)} WAT` : null, open: OPEN_DISPATCH.includes(d.status as AmbulanceStatus) }))} />
          )}
          {point && (
            <div>
              <h2 className="mb-2 text-sm font-semibold uppercase tracking-wider text-snow/60">Nearest help</h2>
              {helpList.length === 0 ? <p className="text-sm text-snow/50">No landmarks within 120 km.</p> : (
                <>
                <ul className="space-y-1.5">
                  {pageSlice(Object.entries(help!).filter(([, ls]) => ls.length).flatMap(([k, ls]) => ls.map((l, n) => ({ k, l, n }))), helpPaging).map(({ k, l, n }, pi) => (
                    <li key={l.id} className="flex items-center gap-3 rounded-lg bg-night px-3 py-2 text-sm" data-kind={k}>
                      <span className="flex w-24 shrink-0 items-center gap-1.5 text-[11px] uppercase tracking-wide text-snow/45">{n === 0 || pi === 0 ? <><LandmarkIcon kind={k} />{LANDMARK_KINDS[k as keyof typeof LANDMARK_KINDS]}</> : ""}</span>
                      <span className="min-w-0 flex-1"><span className="block truncate">{l.name}{l.isDemo && <span className="ml-1.5 rounded bg-amber/15 px-1 text-[10px] text-amber">Simulated</span>}</span><span className="text-xs text-snow/45 tabular">{formatDistance(l.distanceM)} straight line{l.verified ? " · verified" : l.osmId ? " · OpenStreetMap, not yet verified" : ""}</span></span>
                      <a href={`https://www.google.com/maps/dir/?api=1&destination=${l.lat},${l.lon}`} target="_blank" rel="noreferrer" className="btn btn-ghost btn-sm shrink-0">Route</a>
                      {l.phone && <a href={`tel:${l.phone}`} className="btn btn-ghost btn-sm shrink-0">Call</a>}
                    </li>
                  ))}
                </ul>
                <Pagination name="help" total={helpList.length} page={helpPaging.page} size={helpPaging.size} className="mt-3" />
                </>
              )}
            </div>
          )}
          {trip && <Link href={`/trips/${trip.t.id}/manifest?incident=${i.id}`} className="btn btn-ghost w-full">Open passenger manifest</Link>}
          <div>
            <div className="mb-2 flex items-center justify-between"><h2 className="text-sm font-semibold uppercase tracking-wider text-snow/60">Timeline</h2><span className={`pill ${chainOk ? "bg-safe/20 text-safe" : "bg-alert text-white"}`}>{chainOk ? "Hash chain verified" : "Chain broken"}</span></div>
            <ol className="relative space-y-3 border-l border-line pl-4">
              {pageSlice(events, eventPaging).map((e) => (
                <li key={e.id} className="text-sm">
                  <span className="absolute -left-[5px] mt-1.5 h-2.5 w-2.5 rounded-full bg-slate2 ring-2 ring-panel" />
                  <div className="flex justify-between gap-2"><b className={EVENT_LABEL[e.type] ? "" : "capitalize"}>{EVENT_LABEL[e.type] ?? e.type.replace(/_/g, " ")}</b><span className="text-xs text-snow/40 tabular">{t(e.at)}</span></div>
                  {e.note && <p className="text-snow/70">{e.note}</p>}
                  <p className="text-xs text-snow/40">{e.actorUserId ? who.get(e.actorUserId) : "System"} · {e.hash.slice(0, 10)}</p>
                </li>
              ))}
            </ol>
            <Pagination name="events" total={events.length} page={eventPaging.page} size={eventPaging.size} className="mt-3" />
          </div>
        </aside>
      </div>
    </div>
  );
}
