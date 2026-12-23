"use client";
import { useEffect, useRef, useState } from "react";
import { startClipRecorder, type ClipRecorder } from "./clipRecorder";

type Token = { url: string; room?: string; token: string; expiresAt?: number; ttlSeconds?: number };

/**
 * Runs on the phone that raised an SOS. Connects to the Smart SOS LiveKit room, publishes microphone audio (and the
 * camera when the phone allows it), sends the phone's GPS to the Safe Corridor endpoint passed in `location`, and
 * records ~60 s clips that are uploaded to the Safe Corridor endpoint passed in `upload` (which forwards them to Smart
 * SOS; LiveKit alone does not save clips). Each clip carries `seq` and an `Idempotency-Key`, so a retried upload never
 * makes a duplicate and clips stay in order. LiveKit tokens are short-lived (15 min by default): when the token is near
 * expiry or the room drops, the component asks `renew` for a fresh publisher token and reconnects, keeping the clip
 * numbering going. If any permission is refused, the alert is already sent: this only adds live audio/video/location
 * and saved clips on top.
 */
export function SosLivePublisher({ token, location, upload, renew }: {
  token?: Token | null;
  location?: { endpoint: string; body: Record<string, unknown> } | null;
  upload?: { endpoint: string; body: Record<string, unknown> } | null;
  renew?: { endpoint: string; body?: Record<string, unknown> } | null;
}) {
  const [state, setState] = useState<"off" | "connecting" | "live" | "error">("off");
  const [audio, setAudio] = useState(false);
  const [video, setVideo] = useState(false);
  const [current, setCurrent] = useState<Token | null>(token ?? null);
  const roomRef = useRef<{ disconnect: () => void } | null>(null);
  // Clip numbers per kind. They live on the component so they keep counting across a reconnect.
  const seqRef = useRef<{ audio: number; video: number }>({ audio: 0, video: 0 });
  const locRef = useRef(location);
  locRef.current = location;
  const uploadRef = useRef(upload);
  uploadRef.current = upload;
  const renewRef = useRef(renew);
  renewRef.current = renew;

  // A new token from the parent (the first SOS response) replaces the current one.
  useEffect(() => { if (token?.url && token?.token) setCurrent(token); }, [token?.url, token?.token]);

  /** Asks the Safe Corridor server for a fresh publisher token. "ended" means the SOS session is over. */
  const fetchNewToken = async (): Promise<Token | "ended" | null> => {
    const rn = renewRef.current;
    if (!rn?.endpoint) return null;
    try {
      const r = await fetch(rn.endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rn.body ?? {}) });
      const j = await r.json().catch(() => ({}));
      if (r.status === 404 || r.status === 409 || j?.ended) return "ended";
      const lk = j?.livekit ?? j?.smart;
      if (r.ok && lk?.url && lk?.token) return lk as Token;
    } catch { /* offline: retry later */ }
    return null;
  };

  useEffect(() => {
    if (!current?.url || !current?.token) return;
    const tok = current;
    let cancelled = false;
    let renewTimer: ReturnType<typeof setTimeout> | null = null;
    // Recorders and media tracks belong to this effect only, so a late disconnect event from an old room can never
    // stop the recorders of the new room, and the microphone and camera are released on every reconnect.
    const recorders: ClipRecorder[] = [];
    const myTracks: MediaStreamTrack[] = [];
    const stopRecorders = () => {
      for (const r of recorders) { try { r.stop(); } catch { /* already stopped */ } }
      recorders.length = 0;
    };
    const stopTracks = () => {
      for (const t of myTracks) { try { t.stop(); } catch { /* already ended */ } }
      myTracks.length = 0;
    };
    const postClip = async (kind: "audio" | "video", blob: Blob, seq: number) => {
      const up = uploadRef.current;
      if (!up || !blob.size) return;
      const fallback = kind === "video" ? "video/webm" : "audio/webm";
      const type = (blob.type || fallback).split(";")[0]!.trim().toLowerCase() || fallback;
      // One key per clip: every retry of this clip sends the same seq and key, so Smart SOS saves it once.
      const idem = `${kind}-${seq}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const fd = new FormData();
      for (const [k, v] of Object.entries(up.body)) fd.append(k, String(v));
      fd.append("kind", kind);
      fd.append("seq", String(seq));
      fd.append("idempotency_key", idem);
      fd.append("clip", blob, `${kind}-${Date.now()}.${type.includes("mp4") ? "mp4" : "webm"}`);
      const url = kind === "video" ? `${up.endpoint}${up.endpoint.includes("?") ? "&" : "?"}cam=rear` : up.endpoint;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await fetch(url, { method: "POST", body: fd });
          if (r.ok) return;
          const detail = await r.text().catch(() => "");
          console.warn("[sos] clip upload failed", kind, r.status, detail.slice(0, 200));
          if (r.status < 500 && r.status !== 408 && r.status !== 429) return;
        } catch (e) { console.warn("[sos] clip upload error", kind, e); }
        await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
      }
    };
    const renewRoom = async () => {
      if (cancelled) return;
      const fresh = await fetchNewToken();
      if (cancelled) return;
      // The renew endpoint never starts a new SOS session: when Smart SOS ended the session, stop here.
      if (fresh === "ended") { setCurrent(null); return; }
      if (fresh) { setCurrent(fresh); return; }
      // No answer or a server error: try again shortly while the page is still on.
      renewTimer = setTimeout(() => { void renewRoom(); }, 15_000);
    };
    (async () => {
      try {
        setState("connecting");
        setAudio(false);
        setVideo(false);
        const LK = await import("livekit-client");
        if (cancelled) return;
        const room = new LK.Room({ adaptiveStream: true, dynacast: true });
        roomRef.current = room;
        room.on(LK.RoomEvent.Disconnected, () => {
          stopRecorders();
          if (cancelled) return;
          setState("off");
          // Unexpected drop (network or expired token): ask for a fresh publisher token and reconnect.
          void (async () => {
            const fresh = await fetchNewToken();
            if (cancelled || !fresh) return;
            if (fresh === "ended") { setCurrent(null); return; }
            setCurrent(fresh);
          })();
        });
        let connected = false;
        for (let attempt = 0; attempt < 3 && !cancelled && !connected; attempt++) {
          try { await room.connect(tok.url, tok.token); connected = true; }
          catch { if (attempt < 2) await new Promise((res) => setTimeout(res, 4000)); }
        }
        if (cancelled) { room.disconnect(); stopTracks(); return; }
        if (!connected) { setState("error"); return; }
        let micTrack: MediaStreamTrack | null = null;
        let camTrack: MediaStreamTrack | null = null;
        try {
          const mic = await LK.createLocalAudioTrack({ echoCancellation: true, noiseSuppression: true });
          myTracks.push(mic.mediaStreamTrack);
          await room.localParticipant.publishTrack(mic);
          micTrack = mic.mediaStreamTrack;
          setAudio(true);
        } catch (e) { console.warn("[sos] microphone start failed", (e as Error)?.name ?? "error"); }
        if (cancelled) { stopTracks(); return; }
        try {
          const cam = await LK.createLocalVideoTrack({ facingMode: "environment" });
          myTracks.push(cam.mediaStreamTrack);
          await room.localParticipant.publishTrack(cam);
          camTrack = cam.mediaStreamTrack;
          setVideo(true);
        } catch (e) { console.warn("[sos] camera start failed", (e as Error)?.name ?? "error"); }
        if (cancelled) { stopTracks(); return; }
        if (uploadRef.current) {
          if (micTrack) recorders.push(startClipRecorder({ kind: "audio", tracks: () => [micTrack], onClip: (b) => void postClip("audio", b, seqRef.current.audio++) }));
          if (camTrack) recorders.push(startClipRecorder({ kind: "video", tracks: () => [camTrack, micTrack], onClip: (b) => void postClip("video", b, seqRef.current.video++) }));
        }
        // Renew before the token expires. Smart SOS tokens last 15 min by default.
        if (renewRef.current?.endpoint) {
          const ttlMs = typeof tok.expiresAt === "number" && tok.expiresAt > Date.now()
            ? tok.expiresAt - Date.now()
            : typeof tok.ttlSeconds === "number" ? tok.ttlSeconds * 1000 : 15 * 60_000;
          renewTimer = setTimeout(() => { void renewRoom(); }, Math.max(5_000, ttlMs - 90_000));
        }
        if (!cancelled) setState("live");
      } catch (e) {
        console.warn("[sos] live link start failed", (e as Error)?.name ?? "error");
        if (!cancelled) setState("error");
      }
    })();
    return () => {
      cancelled = true;
      if (renewTimer) clearTimeout(renewTimer);
      stopRecorders();
      stopTracks();
      try { roomRef.current?.disconnect(); } catch { /* already closed */ }
      roomRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.url, current?.token]);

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

  if (!current?.url || !current?.token) return null;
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
