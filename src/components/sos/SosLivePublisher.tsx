"use client";
import { useEffect, useRef, useState } from "react";
import { startClipRecorder, type ClipRecorder } from "./clipRecorder";

type Token = { url: string; room?: string; token: string };

/**
 * Runs on the phone that raised an SOS. Connects to the Smart SOS LiveKit room, publishes microphone audio (and the
 * camera when the phone allows it), sends the phone's GPS to the Safe Corridor endpoint passed in `location`, and
 * records ~60 s clips that are uploaded to the Safe Corridor endpoint passed in `upload` (which forwards them to Smart
 * SOS; LiveKit alone does not save clips). If any permission is refused, the alert is already sent: this only adds
 * live audio/video/location and saved clips on top.
 */
export function SosLivePublisher({ token, location, upload }: {
  token?: Token | null;
  location?: { endpoint: string; body: Record<string, unknown> } | null;
  upload?: { endpoint: string; body: Record<string, unknown> } | null;
}) {
  const [state, setState] = useState<"off" | "connecting" | "live" | "error">("off");
  const [audio, setAudio] = useState(false);
  const [video, setVideo] = useState(false);
  const roomRef = useRef<{ disconnect: () => void } | null>(null);
  const recordersRef = useRef<ClipRecorder[]>([]);
  const locRef = useRef(location);
  locRef.current = location;
  const uploadRef = useRef(upload);
  uploadRef.current = upload;

  useEffect(() => {
    if (!token?.url || !token?.token) return;
    let cancelled = false;
    const stopRecorders = () => {
      for (const r of recordersRef.current) { try { r.stop(); } catch { /* already stopped */ } }
      recordersRef.current = [];
    };
    const postClip = async (kind: "audio" | "video", blob: Blob) => {
      const up = uploadRef.current;
      if (!up || !blob.size) return;
      const fallback = kind === "video" ? "video/webm" : "audio/webm";
      const type = (blob.type || fallback).split(";")[0]!.trim().toLowerCase() || fallback;
      const fd = new FormData();
      for (const [k, v] of Object.entries(up.body)) fd.append(k, String(v));
      fd.append("kind", kind);
      fd.append("clip", blob, `${kind}-${Date.now()}.${type.includes("mp4") ? "mp4" : "webm"}`);
      const url = kind === "video" ? `${up.endpoint}${up.endpoint.includes("?") ? "&" : "?"}cam=rear` : up.endpoint;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await fetch(url, { method: "POST", body: fd });
          if (r.ok) return;
          console.warn("[sos] clip upload failed", kind, r.status);
          if (r.status < 500 && r.status !== 408 && r.status !== 429) return;
        } catch (e) { console.warn("[sos] clip upload error", kind, e); }
        await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
      }
    };
    (async () => {
      try {
        setState("connecting");
        const LK = await import("livekit-client");
        const room = new LK.Room({ adaptiveStream: true, dynacast: true });
        roomRef.current = room;
        room.on(LK.RoomEvent.Disconnected, () => { stopRecorders(); if (!cancelled) setState("off"); });
        await room.connect(token.url, token.token);
        if (cancelled) { room.disconnect(); return; }
        let micTrack: MediaStreamTrack | null = null;
        let camTrack: MediaStreamTrack | null = null;
        try {
          const mic = await LK.createLocalAudioTrack({ echoCancellation: true, noiseSuppression: true });
          await room.localParticipant.publishTrack(mic);
          micTrack = mic.mediaStreamTrack;
          setAudio(true);
        } catch { /* microphone refused */ }
        try {
          const cam = await LK.createLocalVideoTrack({ facingMode: "environment" });
          await room.localParticipant.publishTrack(cam);
          camTrack = cam.mediaStreamTrack;
          setVideo(true);
        } catch { /* camera refused or not present */ }
        if (!cancelled && uploadRef.current) {
          if (micTrack) recordersRef.current.push(startClipRecorder({ kind: "audio", tracks: () => [micTrack], onClip: (b) => void postClip("audio", b) }));
          if (camTrack) recordersRef.current.push(startClipRecorder({ kind: "video", tracks: () => [camTrack, micTrack], onClip: (b) => void postClip("video", b) }));
        }
        if (!cancelled) setState("live");
      } catch {
        if (!cancelled) setState("error");
      }
    })();
    return () => {
      cancelled = true;
      stopRecorders();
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
