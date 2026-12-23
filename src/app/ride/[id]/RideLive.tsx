"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { BadgeCheck, ExternalLink, Phone, Share2, Siren, Star } from "lucide-react";
import MapView, { type MapData } from "@/components/MapView";
import type { MapClientConfig } from "@/lib/map/config";
import type { RiderView } from "@/lib/rides";
import { RIDE_STATUS, dist, naira } from "@/lib/rides.labels";
import { SosLivePublisher } from "@/components/sos/SosLivePublisher";

/** The rider's live ride: searching (with the 30 s cascade), driver on the way, on the ride, arrived. Polls every 3 s. */
export function RideLive({ initial, config }: { initial: RiderView; config: MapClientConfig }) {
  const [r, setR] = useState(initial);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState<string | null>(null);
  const [stars, setStars] = useState(0); const [sos, setSos] = useState(false);
  const [smart, setSmart] = useState<{ url: string; room?: string; token: string; expiresAt?: number; ttlSeconds?: number } | null>(null);
  const live = ["searching", "offered", "accepted", "arrived", "in_progress"].includes(r.status);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    if (!live) return () => clearInterval(t);
    const i = setInterval(async () => { const x = await fetch(`/api/rides/${r.id}`, { cache: "no-store" }).then((y) => (y.ok ? y.json() : null)).catch(() => null); if (x) setR(x); }, 3000);
    return () => { clearInterval(t); clearInterval(i); };
  }, [r.id, live]);
  const post = async (path: string, body: object = {}) => {
    setBusy(true); setMsg(null);
    const res = await fetch(`/api/rides/${r.id}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) setMsg(j.error ?? "Try again.");
    const x = await fetch(`/api/rides/${r.id}`, { cache: "no-store" }).then((y) => y.json()).catch(() => null); if (x) setR(x);
    return res.ok;
  };
  const share = async () => {
    if (!r.share || !r.driver) return;
    const text = `I'm in ${r.driver.first}'s car${r.driver.plate ? ` (${r.driver.plate})` : ""}. Follow my ride:`;
    try { if (navigator.share) { await navigator.share({ title: "My ride", text, url: r.share }); return; } } catch { return; }
    await navigator.clipboard?.writeText(`${text} ${r.share}`).catch(() => {}); setMsg("Link copied. Send it to your family.");
  };
  const raiseSos = async () => {
    setSos(false);
    const p = await new Promise<GeolocationPosition | null>((res) => navigator.geolocation ? navigator.geolocation.getCurrentPosition(res, () => res(null), { timeout: 5000 }) : res(null));
    setBusy(true); setMsg(null);
    const res = await fetch(`/api/rides/${r.id}/sos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(p ? { lat: p.coords.latitude, lon: p.coords.longitude } : {}) });
    const j = await res.json().catch(() => ({}));
    setBusy(false);
    if (res.ok) { setMsg("SOS sent. The control room has been alerted."); if (j.smart) setSmart(j.smart); }
    else setMsg(j.error ?? "Try again.");
  };
  const d = r.driver;
  const data: MapData = {
    vehicles: d?.at ? [{ id: "driver", label: d.plate ?? d.first, lon: d.at[0], lat: d.at[1], heading: null, state: "ok", kind: "car", hover: { plate: d.plate ?? undefined, private: true } }] : [],
    points: [{ id: "pickup", lon: r.pickup.at[0], lat: r.pickup.at[1], label: r.pickup.label, kind: "me" }, { id: "drop", lon: r.drop.at[0], lat: r.drop.at[1], label: r.drop.label, kind: "park" }],
    lines: [{ id: "trip", path: [r.pickup.at, r.drop.at], color: "#3DDC97", width: 3, dashed: true, opacity: 0.7 }],
  };
  const fit = [r.pickup.at, ...(r.status === "in_progress" ? [r.drop.at] : []), ...(d?.at ? [d.at] : [])] as [number, number][];
  const left = r.offerExpiresAt ? Math.max(0, Math.ceil((new Date(r.offerExpiresAt).getTime() - now) / 1000)) : null;
  const headline = r.status === "searching" || r.status === "offered" ? "Finding your driver"
    : r.status === "accepted" ? `${d?.first ?? "Your driver"} is ${d?.etaMin ?? "a few"} min away`
    : r.status === "arrived" ? `${d?.first ?? "Your driver"} is at the pickup`
    : r.status === "in_progress" ? `On the way to ${r.drop.label}`
    : r.status === "completed" ? "You've arrived" : RIDE_STATUS[r.status] ?? r.status;

  return (
    <div className="grid gap-4" data-testid="ride-live" data-status={r.status}>
      <section className="card overflow-hidden">
        <div className="relative h-56">
          <MapView config={config} data={data} center={r.pickup.at} zoom={14} fitTo={fit} persistView={false} showToggle={false} className="h-full w-full" />
          {(r.status === "searching" || r.status === "offered") && <div className="pointer-events-none absolute inset-0 grid place-items-center" aria-hidden><span className="h-24 w-24 animate-ping rounded-full bg-mint/25 motion-reduce:animate-none" /></div>}
        </div>
        <div className="relative overflow-hidden bg-gradient-to-br from-[#0F1E35] to-[#0B1426] p-5 text-[#F4F6F8]">
          <div className="pointer-events-none absolute -right-14 -top-14 h-40 w-40 rounded-full bg-mint/15 blur-3xl" aria-hidden />
          <p className="text-[11px] font-semibold uppercase tracking-[.1em] text-white/50">{RIDE_STATUS[r.status] ?? r.status}</p>
          <h2 className="mt-1 text-2xl font-semibold leading-tight" aria-live="polite">{headline}</h2>
          <p className="mt-1 truncate text-sm text-white/60">{r.pickup.label} → {r.drop.label} · {dist(r.distanceM)} · {naira(r.fareKobo)} {r.payment === "transfer" ? "transfer" : "cash"}</p>
          {(r.status === "searching" || r.status === "offered") && <p className="mt-2 text-xs text-white/55 tabular">{r.status === "offered" && left != null ? `Asking driver ${r.tried + 1} · ${left}s` : "Looking nearby…"}</p>}
        </div>
        {d && (
          <div className="flex items-center gap-3 p-4" data-testid="ride-driver-card">
            <span className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-gradient-to-br from-mint/35 to-mint/10 text-lg font-semibold text-mint ring-1 ring-mint/25">{d.initials}</span>
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2"><b>{d.first}</b>{d.plate && <span className="rounded-md bg-fg/8 px-1.5 py-0.5 font-mono text-xs font-semibold tracking-wide">{d.plate}</span>}{d.rating != null && <span className="inline-flex items-center gap-0.5 text-xs text-snow/60"><Star className="h-3 w-3 fill-amber text-amber" aria-hidden />{d.rating}</span>}</p>
              <p className="flex items-center gap-1 truncate text-xs text-snow/55"><BadgeCheck className="h-3.5 w-3.5 text-mint" aria-hidden />{[d.level, d.vehicle, d.operator].filter(Boolean).join(" · ")}</p>
            </div>
            {d.phone && <span className="inline-flex items-center gap-1 text-xs text-snow/50 tabular"><Phone className="h-3 w-3" aria-hidden />{d.phone}</span>}
          </div>
        )}
      </section>

      {msg && <p role="status" className="rounded-xl bg-mint/10 px-3 py-2 text-sm text-mint ring-1 ring-mint/25">{msg}</p>}
      {smart && <SosLivePublisher token={smart} upload={{ endpoint: `/api/rides/${r.id}/sos/media`, body: {} }} renew={{ endpoint: `/api/rides/${r.id}/sos/token`, body: {} }} />}

      {["accepted", "arrived", "in_progress"].includes(r.status) && (
        <div className="grid grid-cols-2 gap-2">
          <button className="btn btn-soft py-3" onClick={share} disabled={!r.share}><Share2 className="h-4 w-4" aria-hidden />Share with family</button>
          {sos ? <button className="btn bg-alert py-3 text-white" onClick={raiseSos} disabled={busy}><Siren className="h-4 w-4" aria-hidden />Tap again to send</button>
            : <button className="btn py-3 text-alert ring-1 ring-alert/40 hover:bg-alert/10" onClick={() => { setSos(true); setTimeout(() => setSos(false), 4000); }}><Siren className="h-4 w-4" aria-hidden />SOS</button>}
        </div>
      )}

      {(r.status === "in_progress" || (r.status === "completed" && r.rating == null)) && (
        <section className="card grid gap-3 p-4 text-center">
          <p className="font-semibold">{r.status === "completed" ? `Rate ${d?.first ?? "your driver"}` : "Arrived?"}</p>
          <div className="flex justify-center gap-1" role="radiogroup" aria-label="Rating">
            {[1, 2, 3, 4, 5].map((n) => <button key={n} type="button" role="radio" aria-checked={stars === n} aria-label={`${n} stars`} onClick={() => setStars(n)} className="p-1"><Star className={`h-7 w-7 transition ${n <= stars ? "fill-amber text-amber" : "text-snow/25"}`} /></button>)}
          </div>
          <button className="btn btn-mint" disabled={busy} onClick={() => post("confirm", { rating: stars || null })}>{r.status === "completed" ? "Done" : "I've arrived safely"}</button>
        </section>
      )}

      {["searching", "offered", "accepted", "arrived"].includes(r.status) && <button className="justify-self-center text-xs text-snow/50 hover:text-alert" disabled={busy} onClick={() => post("cancel")}>Cancel ride</button>}

      {(r.status === "expired" || r.status === "cancelled") && (
        <section className="card grid gap-3 p-4">
          <p className="text-sm text-snow/65">{r.status === "expired" ? "No driver accepted. Try again, or use another app." : "This ride was cancelled."}</p>
          <Link href="/ride" className="btn btn-mint">Try again</Link>
          <div className="grid grid-cols-3 gap-2">{r.links.map((l) => <a key={l.id} href={l.url} target="_blank" rel="noreferrer" className="btn btn-soft text-xs">{l.name}<ExternalLink className="h-3 w-3" aria-hidden /></a>)}</div>
        </section>
      )}
      {r.status === "completed" && r.rating != null && <Link href="/rides" className="btn btn-soft justify-self-center">See my rides</Link>}
    </div>
  );
}
