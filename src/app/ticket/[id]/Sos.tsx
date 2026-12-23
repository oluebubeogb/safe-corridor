"use client";
import { useRef, useState } from "react";
import { Siren } from "lucide-react";
import { SosLivePublisher } from "@/components/sos/SosLivePublisher";

export function Sos({ pid, t, live }: { pid: string; t: string; live: boolean }) {
  const [state, setState] = useState<"idle" | "holding" | "sending" | "sent" | "error">("idle");
  const [msg, setMsg] = useState("");
  const [smart, setSmart] = useState<{ url: string; room?: string; token: string; expiresAt?: number; ttlSeconds?: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const send = async () => {
    setState("sending");
    const pos = await new Promise<GeolocationPosition | null>((res) => navigator.geolocation ? navigator.geolocation.getCurrentPosition(res, () => res(null), { timeout: 5000 }) : res(null));
    const r = await fetch("/api/ticket/sos", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pid, t, lat: pos?.coords.latitude ?? null, lon: pos?.coords.longitude ?? null }) });
    const j = await r.json();
    if (r.ok) { setState("sent"); setMsg(`Silent alert sent. Reference ${j.ref}.`); if (j.smart) setSmart(j.smart); }
    else { setState("error"); setMsg(j.error ?? "Could not send. Call 112."); }
  };
  if (!live) return <p className="flex items-center justify-center gap-2 text-center text-xs text-snow/50"><Siren className="h-4 w-4" aria-hidden />SOS works once the trip departs.</p>;
  const holding = state === "holding";
  return (
    <div className="flex flex-col items-center text-center" data-testid="ticket-sos">
      <button
        onPointerDown={() => { setState("holding"); timer.current = setTimeout(send, 3000); }}
        onPointerUp={() => { clearTimeout(timer.current); setState((s) => (s === "holding" ? "idle" : s)); }}
        onPointerLeave={() => { clearTimeout(timer.current); setState((s) => (s === "holding" ? "idle" : s)); }}
        onContextMenu={(e) => e.preventDefault()}
        disabled={state === "sending" || state === "sent"}
        aria-label="SOS: hold for 3 seconds"
        className={`relative grid h-28 w-28 touch-none select-none place-items-center rounded-full text-white transition ${holding ? "scale-95 bg-alert sc-sos-ring" : state === "sent" ? "bg-mute" : "bg-alert shadow-[0_18px_40px_-16px_rgba(229,72,77,.95)]"}`}>
        <span className="pointer-events-none absolute inset-2 rounded-full ring-2 ring-white/25" aria-hidden />
        <span className="flex flex-col items-center gap-0.5"><Siren className="h-6 w-6" aria-hidden /><span className="text-lg font-bold tracking-wide">SOS</span></span>
      </button>
      <p className="mt-3 text-xs text-snow/60">{holding ? "Keep holding…" : state === "sending" ? "Sending…" : "Hold for 3 seconds to send a silent alert"}</p>
      {msg && <p className={`mt-2 text-sm font-medium ${state === "sent" ? "text-mint" : "text-alert"}`} role="status">{msg}</p>}
      {smart && <SosLivePublisher token={smart} location={{ endpoint: "/api/ticket/sos/location", body: { pid, t } }} upload={{ endpoint: "/api/ticket/sos/media", body: { pid, t } }} renew={{ endpoint: "/api/ticket/sos/token", body: { pid, t } }} />}
    </div>
  );
}
