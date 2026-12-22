"use client";
import { useCallback, useEffect, useRef, useState } from "react";

type Session = {
  sessionId: string | null; status: string; active: boolean; livekitRoom: string | null;
  lat: number | null; lon: number | null; lastLocation: { lat: number; lng: number; ts?: number } | null;
  locationCount: number | null; lastLocationAt: string | null; endedAt: string | null; endedBy: string | null;
  lastError: string | null; mediaUploadOpen: boolean; mediaUploadUntil: number | null;
  audio: string[]; video: string[];
};
type State = { configured: boolean; session: Session | null };

/** Smart SOS live view for an incident: watch the phone's live audio/video (LiveKit), see the trail, play saved clips, end the session. */
export function SmartSosPanel({ id, canOperate }: { id: string; canOperate: boolean }) {
  const [st, setSt] = useState<State | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState<"off" | "connecting" | "on" | "error">("off");
  const [liveMsg, setLiveMsg] = useState("");
  const mediaRef = useRef<HTMLDivElement | null>(null);
  const roomRef = useRef<{ disconnect: () => void } | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/incidents/${id}/smartsos`, { cache: "no-store" });
      if (r.ok) setSt(await r.json() as State);
    } catch { /* retry on the next poll */ }
  }, [id]);

  useEffect(() => {
    void load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => () => { try { roomRef.current?.disconnect(); } catch { /* closed */ } }, []);

  const stopWatch = useCallback(() => {
    try { roomRef.current?.disconnect(); } catch { /* closed */ }
    roomRef.current = null;
    mediaRef.current?.replaceChildren();
    setLive("off");
    setLiveMsg("");
  }, []);

  const watch = async () => {
    if (live === "on" || live === "connecting") { stopWatch(); return; }
    setErr(null); setLive("connecting"); setLiveMsg("Opening the live stream…");
    try {
      const r = await fetch(`/api/incidents/${id}/smartsos/viewer`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "Could not open the live stream.");
      const LK = await import("livekit-client");
      const room = new LK.Room({ adaptiveStream: true, dynacast: true });
      roomRef.current = room;
      room.on(LK.RoomEvent.TrackSubscribed, (track) => {
        const el = track.attach();
        el.style.width = "100%";
        el.style.borderRadius = "0.75rem";
        el.setAttribute("data-live-track", track.kind);
        mediaRef.current?.appendChild(el);
        setLive("on");
        setLiveMsg("");
      });
      room.on(LK.RoomEvent.TrackUnsubscribed, (track) => { track.detach().forEach((el) => el.remove()); });
      room.on(LK.RoomEvent.Disconnected, () => { mediaRef.current?.replaceChildren(); setLive((s) => (s === "error" ? s : "off")); });
      await room.connect(j.livekit.url, j.livekit.token);
      if (!room.remoteParticipants.size) { setLive("on"); setLiveMsg("Connected. Waiting for the phone to send audio or video…"); }
    } catch (e) {
      try { roomRef.current?.disconnect(); } catch { /* closed */ }
      roomRef.current = null;
      setLive("error");
      setLiveMsg((e as Error).message || "Could not open the live stream.");
    }
  };

  const end = async () => {
    if (!window.confirm("End the live Smart SOS session for this incident?")) return;
    setBusy(true); setErr(null);
    try {
      const r = await fetch(`/api/incidents/${id}/smartsos/end`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? "Could not end the session.");
      stopWatch();
      await load();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  if (!st) return null;
  if (!st.configured && !st.session) return null;
  const s = st.session;
  const when = (iso: string | null) => iso ? new Intl.DateTimeFormat("en-NG", { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Africa/Lagos" }).format(new Date(iso)) + " WAT" : "—";
  const pill = !s ? "bg-slate2 text-snow/70" : s.active ? "bg-alert text-white" : s.status === "error" ? "bg-amber/20 text-amber" : "bg-safe/20 text-safe";
  const label = !s ? "ready" : s.active ? "live" : s.status === "error" ? "not started" : "ended";

  return (
    <section className="rounded-xl bg-night p-3 ring-1 ring-line" data-testid="smart-sos-panel">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-snow/60">Smart SOS live</h2>
        <span className={`pill ${pill}`}>{label}</span>
      </div>
      {!s && <p className="text-sm text-snow/55">A live location, audio and video session opens when an SOS alarm fires.</p>}
      {s && !s.active && s.status === "error" && <p className="text-sm text-amber">The live session could not start{s.lastError ? `: ${s.lastError}` : "."} The alarm itself is active.</p>}
      {s && s.active && (
        <div className="space-y-2.5">
          <p className="text-sm text-snow/70">Session <span className="font-mono">{s.sessionId}</span> · last fix {when(s.lastLocationAt)}{s.lat != null && s.lon != null ? ` · ${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}` : ""}{s.locationCount != null ? ` · ${s.locationCount} points` : ""}</p>
          <div className="flex flex-wrap gap-2">
            <button className={`btn btn-sm ${live === "on" || live === "connecting" ? "btn-ghost" : "btn-alert"}`} onClick={watch} data-testid="smart-sos-watch">
              {live === "on" || live === "connecting" ? "Stop watching" : "Watch live"}
            </button>
            {canOperate && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={end} data-testid="smart-sos-end">End live SOS</button>}
          </div>
          {liveMsg && <p className={`text-xs ${live === "error" ? "text-alert" : "text-snow/60"}`} role="status">{liveMsg}</p>}
          <div ref={mediaRef} className="space-y-2 overflow-hidden rounded-xl empty:hidden" />
        </div>
      )}
      {s && !s.active && s.status !== "error" && (
        <p className="text-sm text-snow/70">Session <span className="font-mono">{s.sessionId}</span> ended{s.endedAt ? ` ${when(s.endedAt)}` : ""}{s.endedBy ? ` · ${s.endedBy}` : ""}.</p>
      )}
      {s && (s.audio.length > 0 || s.video.length > 0) && (
        <div className="mt-3 space-y-2" data-testid="smart-sos-clips">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-snow/50">Saved clips</h3>
          {s.video.map((f) => (
            <div key={f}>
              {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
              <video controls preload="metadata" className="w-full rounded-lg" src={`/api/incidents/${id}/smartsos/media/video/${encodeURIComponent(f)}`} />
            </div>
          ))}
          {s.audio.map((f) => (
            <audio key={f} controls preload="none" className="w-full" src={`/api/incidents/${id}/smartsos/media/audio/${encodeURIComponent(f)}`} />
          ))}
        </div>
      )}
      {err && <p className="mt-2 text-xs text-alert">{err}</p>}
    </section>
  );
}
