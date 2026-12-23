"use client";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CircleCheck, Flag, MessageSquare, Share2, Siren } from "lucide-react";
import { Banner } from "@/components/app/AppShell";
import { Result, shareLink, type ActionResult, type SmartSosToken } from "@/components/admin/ActionForm";
import { SosLivePublisher } from "@/components/sos/SosLivePublisher";
import { checkInMyTrip, endMyTrip, shareMyTrip, sosMyTrip, textMyNok, unshareMyTrip } from "./privateActions";

type Fix = { lat: number; lon: number; speed: number | null; heading: number | null; at: string };
type ZoneAlert = { id: string; body: string; zoneName: string; zoneType: string; zoneKind: string | null; severity: string; createdAt: string; escalated: boolean };
const KEY = (id: string) => `sc-pfix-${id}`;

/**
 * The trip under way: follows the phone's location (fixes are buffered on the phone and sent every 20 s, or when the signal
 * comes back), with Check in, SOS, Share with family and End trip. Nothing here is shown to anyone but the traveller.
 */
export function PrivateLive({ tripId, code, dueCheckin, shared, hasNok }: { tripId: string; code: string; dueCheckin: boolean; shared: boolean; hasNok: boolean }) {
  const router = useRouter();
  const [gps, setGps] = useState<"waiting" | "on" | "denied" | "none">("waiting");
  const [last, setLast] = useState<{ lat: number; lon: number; at: number } | null>(null);
  const [queued, setQueued] = useState(0);
  const [res, setRes] = useState<ActionResult>({});
  const [pending, start] = useTransition();
  const [sosArm, setSosArm] = useState(false);
  const [smart, setSmart] = useState<SmartSosToken | null>(null);
  const buf = useRef<Fix[]>([]);
  const [alerts, setAlerts] = useState<ZoneAlert[]>([]);
  const loadAlerts = useCallback(async () => {
    try { const r = await fetch(`/api/private/alerts?tripId=${tripId}`, { cache: "no-store" }); if (r.ok) { const j = await r.json(); if (Array.isArray(j.alerts)) setAlerts(j.alerts); } } catch { /* offline */ }
  }, [tripId]);
  const ackAlert = async (id: string) => {
    setAlerts((a) => a.filter((x) => x.id !== id));
    try { await fetch("/api/private/alerts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tripId, id }) }); } catch { /* retried on the next poll */ }
    void loadAlerts();
  };

  const save = () => { try { localStorage.setItem(KEY(tripId), JSON.stringify(buf.current.slice(-500))); } catch { /* storage full */ } setQueued(buf.current.length); };
  const flush = useCallback(async () => {
    if (!buf.current.length || !navigator.onLine) return;
    const batch = buf.current.slice(0, 200);
    try {
      const r = await fetch("/api/private/fix", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tripId, fixes: batch }) });
      if (r.ok) {
        buf.current = buf.current.slice(batch.length); save();
        const j = await r.json().catch(() => ({}));
        if (j.arrived || j.ended) { localStorage.removeItem(KEY(tripId)); router.refresh(); }
        else void loadAlerts();
      }
    } catch { /* offline: keep the buffer */ }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tripId, router]);

  useEffect(() => {
    try { buf.current = JSON.parse(localStorage.getItem(KEY(tripId)) ?? "[]"); } catch { buf.current = []; }
    setQueued(buf.current.length);
    if (!("geolocation" in navigator)) { setGps("none"); return; }
    let lastAt = 0;
    const id = navigator.geolocation.watchPosition((p) => {
      setGps("on");
      const now = Date.now();
      setLast({ lat: p.coords.latitude, lon: p.coords.longitude, at: now });
      if (now - lastAt < 15_000) return; // one fix every 15 s is plenty on a highway
      lastAt = now;
      buf.current.push({ lat: p.coords.latitude, lon: p.coords.longitude, speed: p.coords.speed != null ? Math.round(p.coords.speed * 3.6) : null, heading: p.coords.heading ?? null, at: new Date(now).toISOString() });
      save();
    }, (e) => setGps(e.code === e.PERMISSION_DENIED ? "denied" : "waiting"), { enableHighAccuracy: true, maximumAge: 10_000, timeout: 30_000 });
    void loadAlerts();
    const t = setInterval(() => { void flush(); void loadAlerts(); }, 20_000);
    const on = () => flush();
    window.addEventListener("online", on);
    return () => { navigator.geolocation.clearWatch(id); clearInterval(t); window.removeEventListener("online", on); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tripId]);

  const at = () => (last ? { lat: last.lat, lon: last.lon } : null);
  const run = (f: () => Promise<ActionResult>, refresh = true) => start(async () => { const r = await f(); setRes(r); if (refresh && !r.error) router.refresh(); });
  const shareFamily = () => start(async () => { const r = await shareMyTrip(tripId); setRes(r); if (r.secret) void shareLink(r.secret); });

  const hm = (t: number | string) => new Date(t).toLocaleTimeString("en-NG", { hour: "2-digit", minute: "2-digit", timeZone: "Africa/Lagos" });
  return (
    <div className="space-y-3" data-testid="private-live">
      {alerts.map((a) => {
        const high = a.zoneKind === "no_go" || a.severity === "high";
        return (
          <Banner key={a.id} role="alert" testId="zone-warning" tone={high ? "alert" : "warn"} icon={high ? "OctagonAlert" : "TriangleAlert"} title={<>Zone warning · {a.zoneName}</>}
            action={<><button className="btn btn-primary" onClick={() => ackAlert(a.id)} data-testid="zone-warning-ack">Acknowledge</button><span className="text-xs text-snow/55">{hm(a.createdAt)} WAT{a.escalated ? " · the control room has been told" : ""}</span></>}>
            {a.body}
          </Banner>
        );
      })}
      <div className="flex items-center gap-2.5 rounded-xl bg-fg/[0.04] px-3 py-2.5 text-xs" data-testid="private-gps">
        <span className={`relative h-2.5 w-2.5 shrink-0 rounded-full ${gps === "on" ? "bg-mint pulse" : gps === "denied" ? "bg-alert" : "bg-amber"}`} />
        <span className="min-w-0 text-snow/75">{gps === "on" ? `Location on${last ? ` · ${hm(last.at)} WAT` : ""}` : gps === "denied" ? "Location is blocked. Allow it in your browser so we can follow your trip." : gps === "none" ? "This phone cannot share location." : "Finding your location…"}</span>
        {queued > 0 && <span className="ml-auto shrink-0 text-snow/45">{queued} waiting for signal</span>}
      </div>
      {dueCheckin && <Banner tone="warn" icon="Clock" title="Time to check in">Tap “I’m OK” so we know you are safe.</Banner>}
      <div className="grid grid-cols-2 gap-2">
        <button className="btn btn-primary btn-lg col-span-2" disabled={pending} onClick={() => run(() => checkInMyTrip(tripId, at()))} data-testid="private-checkin"><CircleCheck className="h-[18px] w-[18px]" aria-hidden />I’m OK</button>
        <button className="btn btn-soft" disabled={pending} onClick={shareFamily}><Share2 className="h-4 w-4" aria-hidden />Share with family</button>
        {hasNok && <button className="btn btn-soft" disabled={pending} onClick={() => run(() => textMyNok(tripId))}><MessageSquare className="h-4 w-4" aria-hidden />Text my next of kin</button>}
        {shared && <button className="btn btn-soft" disabled={pending} onClick={() => run(() => unshareMyTrip(tripId))}>Stop sharing</button>}
      </div>
      {!sosArm ? (
        <button className="btn btn-alert btn-lg w-full !rounded-2xl py-4 text-lg font-bold tracking-wide" onClick={() => setSosArm(true)} data-testid="private-sos"><Siren className="h-5 w-5" aria-hidden />SOS</button>
      ) : (
        <Banner tone="alert" icon="Siren" title="Send an SOS?" action={<div className="grid w-full grid-cols-2 gap-2">
          <button className="btn btn-alert font-bold" disabled={pending} onClick={() => { setSosArm(false); start(async () => { await flush(); const r = await sosMyTrip(tripId, at()); setRes(r); if (r.smart) setSmart(r.smart); }); }} data-testid="private-sos-confirm">Send SOS</button>
          <button className="btn btn-soft" onClick={() => setSosArm(false)}>Cancel</button>
        </div>}>The 24/7 control room gets your location.</Banner>
      )}
      {smart && <SosLivePublisher token={smart} upload={{ endpoint: "/api/private/sos/media", body: { tripId } }} renew={{ endpoint: "/api/private/sos/token", body: { tripId } }} />}
      <button className="btn btn-ghost w-full" disabled={pending} onClick={() => { if (window.confirm(`End trip ${code}? Tracking stops.`)) run(async () => { await flush(); localStorage.removeItem(KEY(tripId)); return endMyTrip(tripId); }); }}><Flag className="h-4 w-4" aria-hidden />I have arrived · end trip</button>
      <Result s={res} />
    </div>
  );
}
