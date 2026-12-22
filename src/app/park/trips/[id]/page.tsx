import { Pagination } from "@/components/ui/Pagination";
import { pagingFor } from "@/lib/paging.server";
import { pageSlice } from "@/lib/paging";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { asc, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { requireViewer } from "@/lib/guard";
import { isClerkFor } from "@/lib/permissions";
import { decrypt, ticketToken } from "@/lib/crypto";
import { starName, starPhone, starNin } from "@/lib/manifestPii";
import { SealedPdfLink } from "@/components/manifest/SealedPdfLink";
import { manifestRowView } from "@/lib/manifestRows";
import { levelInfo, checksDone } from "@/lib/verification";
import { getVerificationSettings, effectiveMinLevel } from "@/lib/settings";
import { StaffHeader } from "@/components/StaffHeader";
import { BackButton } from "@/components/ui/BackButton";
import { AddPassenger, PaxList, TripControls, type PaxRow } from "./Boarding";
import { LogIncidentForm } from "@/components/ops/LogIncidentForm";
import { formatNaira, formatNairaCompact } from "@/lib/money";
import { aiFlags } from "@/lib/ai/config";
import { ZoneHistory } from "@/components/geofence/ZoneHistory";
import { CashDeskForm, JoinCodes, TripNoteForm } from "./DeskTools";
import { ManifestSnap } from "./ManifestSnap";
import { expectedCashKobo } from "@/lib/cashDesk";

export const dynamic = "force-dynamic";
const fmt = (d: Date) => new Intl.DateTimeFormat("en-NG", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Lagos" }).format(d);

export default async function BoardingPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const v = await requireViewer(undefined, `/park/trips/${id}`);
  const sp = await searchParams;
  const paging = await pagingFor(v, sp);
  const zonePaging = await pagingFor(v, sp, "zones");
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const [row] = await db.select({ t: schema.trips, r: schema.routes, veh: schema.vehicles, tenant: schema.tenants, driver: schema.users.displayName }).from(schema.trips)
    .innerJoin(schema.routes, eq(schema.routes.id, schema.trips.routeId)).innerJoin(schema.vehicles, eq(schema.vehicles.id, schema.trips.vehicleId))
    .innerJoin(schema.tenants, eq(schema.tenants.id, schema.trips.tenantId)).leftJoin(schema.users, eq(schema.users.id, schema.trips.driverUserId)).where(eq(schema.trips.id, id));
  if (!row) notFound();
  if (!isClerkFor(v, row.t.tenantId)) redirect("/forbidden");
  const pax = await db.select().from(schema.passengers).where(eq(schema.passengers.tripId, id)).orderBy(asc(schema.passengers.seatNo));
  const rows: PaxRow[] = pax.map((p) => {
    const lv = levelInfo(p.verificationLevel); const ph = decrypt(p.phoneEnc);
    return { id: p.id, seatNo: p.seatNo, name: starName(decrypt(p.nameEnc)), phone: ph ? starPhone(ph) : null, nokName: starName(decrypt(p.nokNameEnc)), nokPhone: starPhone(decrypt(p.nokPhoneEnc)), level: p.verificationLevel, levelCode: lv.code, levelLabel: lv.label, boarding: p.boardingStatus, ageBand: p.ageBand, ticketUrl: `/ticket/${p.id}?t=${ticketToken(p.id)}`, ninMasked: p.ninEnc ? starNin(decrypt(p.ninEnc)) : null, checks: checksDone(p.checks ?? {}, !!p.ninEnc), hasPhotoId: !!p.checks?.photoId, ninStatus: p.checks?.nin?.status ?? null };
  });
  const open = ["scheduled", "boarding"].includes(row.t.status) && !row.t.manifestClosedAt;
  const vs = await getVerificationSettings();
  const minL = effectiveMinLevel(vs.minLevel, row.tenant.settings?.minVerification);
  const ai = await aiFlags("ticketSnap", "idSnap", "triage", "manifestSnap");
  const cash = await expectedCashKobo(id);
  const modes = { nokCall: vs.nokCall, phoneOtp: vs.phoneOtp, nin: vs.nin, ninCapture: vs.ninCapture, photoId: vs.photoId, phonePresent: vs.phonePresent, minLevel: vs.minLevel };
  const required = (Object.entries(modes) as [string, string | number][]).filter(([k, m]) => k !== "minLevel" && m === "required").map(([k]) => k);
  return (
    <div className="min-h-screen">
      <StaffHeader v={v} active="/park" dark={false} />
      <main data-sc-scroll="page" className="mx-auto max-w-5xl space-y-5 p-5">
        <BackButton fallback="/park" label="Departures" className="-ml-1.5" />
        <section className="card flex flex-wrap items-center justify-between gap-4 p-5">
          <div>
            <p className="text-sm text-snow/60">{row.tenant.name} · {row.veh.plate} ({row.veh.seats} seats) · Driver {row.driver ?? "not assigned"}</p>
            <h1 className="text-2xl font-semibold">{row.t.code} <span className="text-base font-medium text-snow/60">{row.r.origin} → {row.r.destination}</span></h1>
            <p className="text-sm text-snow/60">Departs {fmt(row.t.scheduledAt)} WAT · <span className="capitalize">{row.t.status}</span>{row.t.departedBy === "geofence" ? <span className="text-snow/50" data-testid="departed-by-geofence"> (auto: left the park)</span> : null} · {pax.length}/{row.veh.seats} seats · minimum verification L{minL}{required.length ? ` · required checks: ${required.join(", ")}` : " · no checks required"}</p>
            {(row.t.manifestClosedAt || row.t.manifestSha256) && (
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <SealedPdfLink tripId={id} closed />
                <p className="text-xs text-snow/60">{row.t.manifestClosedAt ? `Closed ${fmt(row.t.manifestClosedAt)} WAT` : "Sealed"}{row.t.manifestSha256 ? ` · SHA-256 ${row.t.manifestSha256.slice(0, 16)}…` : ""}</p>
              </div>
            )}
          </div>
          <TripControls tripId={id} status={row.t.status} />
        </section>
        {(() => {
          const boarded = pax.filter((x) => x.boardingStatus !== "no_show");
          const revenue = boarded.reduce((s, x) => s + (x.farePaidKobo ?? row.t.fareKobo ?? row.r.fareKobo ?? 0), 0);
          const fare = row.t.fareKobo ?? row.r.fareKobo;
          return (
            <section className="grid gap-3 sm:grid-cols-4">
              <div className="card p-4 text-center"><div className="text-2xl font-semibold tabular"><a href="#manifest" data-drill="" className="hover:text-mint hover:underline">{boarded.length}</a></div><div className="text-xs text-snow/50">Passengers</div></div>
              <div className="card p-4 text-center"><div className="text-2xl font-semibold tabular">{Math.max(0, row.veh.seats - boarded.length)}</div><div className="text-xs text-snow/50">Seats left</div></div>
              <div className="card p-4 text-center"><div className="text-2xl font-semibold tabular" title={formatNaira(revenue)}><a href="#manifest" data-drill="" className="hover:text-mint hover:underline">{formatNairaCompact(revenue)}</a></div><div className="text-xs text-snow/50">Revenue</div></div>
              <div className="card p-4 text-center"><div className="text-2xl font-semibold tabular">{formatNaira(fare)}</div><div className="text-xs text-snow/50">Trip fare</div></div>
            </section>
          );
        })()}
        {open && <section className="card p-5"><h2 className="mb-4 font-semibold">Add passenger</h2><AddPassenger tripId={id} seats={row.veh.seats} taken={pax.map((p) => p.seatNo)} modes={modes} ai={{ ticket: ai.ticketSnap, id: ai.idSnap }} /></section>}
        {open && ai.manifestSnap && <section className="card p-5"><h2 className="mb-3 font-semibold">Photograph the paper manifest</h2><p className="mb-3 text-sm text-snow/60">The model only suggests seats. You confirm each row before it is added.</p><ManifestSnap tripId={id} seats={row.veh.seats} taken={pax.map((p) => p.seatNo)} /></section>}
        <section className="card p-5"><h2 className="mb-3 font-semibold">Trip update for family</h2><TripNoteForm tripId={id} /></section>
        {["boarding", "departed"].includes(row.t.status) && <section className="card p-5"><h2 className="mb-3 font-semibold">Walk-on join codes</h2><JoinCodes tripId={id} /></section>}
        {row.t.manifestClosedAt && <section className="card p-5"><h2 className="mb-3 font-semibold">Cash desk</h2><CashDeskForm tripId={id} expectedNaira={Math.round(cash.expected / 100)} /></section>}
        <section className="card p-5"><h2 className="mb-3 font-semibold">Log an incident for this trip</h2><LogIncidentForm tripId={id} ai={ai.triage} /></section>
        {row.t.status !== "scheduled" && <section id="zones" className="card p-5"><h2 className="mb-3 font-semibold">Zone history</h2><ZoneHistory v={v} filter={{ trip: id }} paging={zonePaging} name="zones" hide={["trip", "vehicle"]} empty="No geofence, advisory or park events on this trip yet." /></section>}
        <section id="manifest" className="card overflow-hidden"><h2 className="border-b border-fg/5 p-4 font-semibold">Manifest</h2><PaxList tripId={id} views={pageSlice(pax, paging).map(manifestRowView)} rows={pageSlice(rows, paging)} open={open} modes={modes} /><div className="p-3"><Pagination total={rows.length} page={paging.page} size={paging.size} /></div></section>
      </main>
    </div>
  );
}
