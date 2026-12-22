/**
 * Records one mic or camera source into complete, playable WebM/MP4 clips of about `seconds` each, so each clip can be
 * uploaded as a saved file. Time-sliced MediaRecorder blobs after the first are not valid standalone files, so each
 * segment is a fresh recorder that is stopped to flush a full file, then a new recorder starts.
 * Works on cloned tracks so the live LiveKit publish keeps running while a segment closes.
 */

const AUDIO_MIMES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/aac"];
const VIDEO_MIMES = ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/mp4", "video/webm;codecs=vp8", "video/webm"];

export type ClipRecorder = { stop: () => void };

export function startClipRecorder(opts: {
  kind: "audio" | "video";
  /** Live source tracks to clone for each segment. Video clips also include the mic when one is live. */
  tracks: () => (MediaStreamTrack | null | undefined)[];
  onClip: (blob: Blob) => void;
  seconds?: number;
}): ClipRecorder {
  const seconds = opts.seconds ?? 60;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let rec: MediaRecorder | null = null;
  let live: MediaStream | null = null;

  const stopClones = (stream: MediaStream | null) => {
    try { stream?.getTracks().forEach((t) => t.stop()); } catch { /* already stopped */ }
    if (live === stream) live = null;
  };

  const pickMime = () => {
    if (typeof window === "undefined" || !window.MediaRecorder) return "";
    for (const m of opts.kind === "audio" ? AUDIO_MIMES : VIDEO_MIMES) {
      if (MediaRecorder.isTypeSupported(m)) return m;
    }
    return "";
  };

  const startOne = () => {
    if (stopped) return;
    const src = opts.tracks().filter((t): t is MediaStreamTrack => !!t && t.readyState === "live");
    if (!src.length) { timer = setTimeout(startOne, 2000); return; }
    if (typeof window === "undefined" || !window.MediaRecorder) return;
    let stream: MediaStream;
    try { stream = new MediaStream(src.map((t) => t.clone())); } catch { timer = setTimeout(startOne, 2000); return; }
    live = stream;
    const mime = pickMime();
    const options: MediaRecorderOptions = opts.kind === "audio" ? { audioBitsPerSecond: 64000 } : { videoBitsPerSecond: 250000 };
    if (opts.kind === "video" && stream.getAudioTracks().length) options.audioBitsPerSecond = 48000;
    if (mime) options.mimeType = mime;
    let r: MediaRecorder;
    try { r = new MediaRecorder(stream, options); } catch { stopClones(stream); return; }
    rec = r;
    r.ondataavailable = (e) => { if (e.data && e.data.size) opts.onClip(e.data); };
    r.addEventListener("stop", () => {
      stopClones(stream);
      if (!stopped && rec === r) setTimeout(() => { if (!stopped && rec === r) startOne(); }, 150);
    });
    try { r.start(); } catch { rec = null; stopClones(stream); return; }
    timer = setTimeout(() => { if (rec === r && r.state === "recording") { try { r.stop(); } catch { /* already stopping */ } } }, seconds * 1000);
  };

  startOne();
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      const r = rec;
      if (r && r.state !== "inactive") { try { r.stop(); } catch { /* already stopping */ } }
      else if (live) stopClones(live);
    },
  };
}
