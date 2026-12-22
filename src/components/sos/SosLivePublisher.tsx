"use client";
import { useEffect, useRef, useState } from "react";

type Token = { url: string; room?: string; token: string };

/**
 * Runs on the phone that raised an SOS. Connects to the Smart SOS LiveKit room, publishes microphone audio (and the
 * camera when the phone allows it), and sends the phone's GPS to the Safe Corridor endpoint passed in `location`.
 * If any permission is refused, the alert is already sent: this only adds live audio/video/location on top.
 */
export function SosLivePublisher({ token, location }: { token?: Token | null; location?: { endpoint: string; body: Record<string, unknown> } | null }) {
  const [state, setState] = useState<"off" | "connecting" | "live" | "error">("off");
  const [audio, setAudio] = useState(false);
  const [video, setVideo] = useState(false);
  const roomRef = useRef<{ disconnect: () => void } | null>(null);
  const locRef = useRef(location);
  locRef.current = location;

  useEffect(() => {
    if (!token?.url || !token?.token) return;
    let cancelled = false;
    (async () => {
      try {
        setState("connecting");
        const LK = await import("livekit-client");
        const room = new LK.Room({ adaptiveStream: true, dynacast: true });
        roomRef.current = room;
        room.on(LK.RoomEvent.Disconnected, () => { if (!cancelled) setState("off"); });
        await room.connect(token.url, token.token);
        if (cancelled) { room.disconnect(); return; }
        try {
          const mic = await LK.createLocalAudioTrack({ echoCancellation: true, noiseSuppression: true });
          await room.localParticipant.publishTrack(mic);
          setAudio(true);
        } catch { /* microphone refused */ }
        try {
          const cam = await LK.createLocalVideoTrack({ facingMode: "environment" });
          await room.localParticipant.publishTrack(cam);
          setVideo(true);
        } catch { /* camera refused or not present */ }
        if (!cancelled) setState("live");
      } catch {
        if (!cancelled) setState("error");
      }
    })();
    return () => {
      cancelled = true;
      try { roomRef.current?.disconnect(); } catch { /* already closed */ }
      roomRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token?.url, token?.token]);

  useEffect(() => {
    const endpoint = location?.endpoint;
    if (!endpoint || !navigator.geolocation) return;
    let last = 0;
    const id = navigator.geolocation.watchPosition((p) => {
      const now = Date.now();
      if (now - last < 12_000) return;
      last = now;
      const body = { ...(locRef.current?.body ?? {}), lat: p.coords.latitude, lon: p.coords.longitude };
      fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);
    }, () => undefined, { enableHighAccuracy: true, maximumAge: 10_000, timeout: 30_000 });
    return () => navigator.geolocation.clearWatch(id);
  }, [location?.endpoint]);

  if (!token?.url || !token?.token) return null;
  const text = state === "connecting" ? "Starting the live link to the control room…"
    : state === "live" ? (audio && video ? "Live audio and video are shared with the control room."
      : audio ? "Live audio is shared with the control room. Allow camera for live video."
      : "Connected. Allow microphone and camera so the control room can hear and see.")
    : state === "error" ? "Live audio/video could not start. Your alert and location are still sent."
    : "Live link closed.";
  return (
    <p data-testid="sos-live" role="status" className={`mt-3 rounded-lg px-3 py-2 text-xs ${state === "error" ? "bg-alert/10 text-alert" : state === "live" ? "bg-mint/10 text-mint" : "bg-fg/5 text-snow/70"}`}>
      {text}
    </p>
  );
}
