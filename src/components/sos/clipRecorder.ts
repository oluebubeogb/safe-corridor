/**
 * Records one mic or camera source into complete, playable WebM/MP4 clips of about `seconds` each, so each clip can be
 * uploaded as a saved file. Time-sliced MediaRecorder blobs after the first are not valid standalone files, so each
 * segment is a fresh recorder that is stopped to flush a full file, then a new recorder starts.
 * Works on cloned tracks so the live LiveKit publish keeps running while a segment closes.
 *
 * Some phones report a MIME type as supported and then throw when the recorder starts (for example vp8+opus with no
 * mic track), so each segment tries the candidate MIME types plus the browser default, and a failed segment retries
 * later instead of stopping clip saving for the rest of the SOS.
 */

const AUDIO_MIMES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/aac"];
const VIDEO_MIMES_WITH_AUDIO = [
  "video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/mp4;codecs=avc1,mp4a",
  "video/webm;codecs=vp8", "video/webm;codecs=vp9", "video/webm", "video/mp4",
];
const VIDEO_MIMES_NO_AUDIO = [
  "video/webm;codecs=vp8", "video/webm;codecs=vp9", "video/mp4;codecs=avc1", "video/webm", "video/mp4",
];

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
  let fails = 0;

  const stopClones = (stream: MediaStream | null) => {
    try { stream?.getTracks().forEach((t) => t.stop()); } catch { /* already stopped */ }
    if (live === stream) live = null;
  };

  const mimeCandidates = (hasAudio: boolean) => {
    const list = opts.kind === "audio" ? AUDIO_MIMES : hasAudio ? VIDEO_MIMES_WITH_AUDIO : VIDEO_MIMES_NO_AUDIO;
    const supported = typeof window !== "undefined" && window.MediaRecorder
      ? list.filter((m) => MediaRecorder.isTypeSupported(m))
      : [];
    // Always keep a last try with no mimeType: the browser then picks a type it can record with this stream.
    return [...supported, ""];
  };

  const makeRecorder = (stream: MediaStream): MediaRecorder | null => {
    const hasAudio = stream.getAudioTracks().length > 0;
    for (const mime of mimeCandidates(hasAudio)) {
      const options: MediaRecorderOptions = opts.kind === "audio"
        ? { audioBitsPerSecond: 64000 }
        : { videoBitsPerSecond: 250000 };
      if (opts.kind === "video" && hasAudio) options.audioBitsPerSecond = 48000;
      if (mime) options.mimeType = mime;
      try {
        const r = new MediaRecorder(stream, options);
        r.start();
        return r;
      } catch (e) {
        console.warn("[sos] recorder", opts.kind, mime || "(default)", (e as Error)?.name);
      }
    }
    return null;
  };

  const schedule = (ms: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; startOne(); }, ms);
  };

  const startOne = () => {
    if (stopped) return;
    if (typeof window === "undefined" || !window.MediaRecorder) return;
    const src = opts.tracks().filter((t): t is MediaStreamTrack => !!t && t.readyState === "live");
    if (!src.length) { schedule(2000); return; }
    let stream: MediaStream;
    try { stream = new MediaStream(src.map((t) => t.clone())); } catch { schedule(2000); return; }
    const r = makeRecorder(stream);
    if (!r) {
      stopClones(stream);
      fails++;
      // Do not give up for the rest of the SOS: the device may allow a recorder later.
      schedule(fails < 30 ? 3000 : 15_000);
      return;
    }
    fails = 0;
    rec = r; live = stream;
    const parts: Blob[] = [];
    let done = false;
    const finish = (emit: boolean) => {
      if (done) return;
      done = true;
      stopClones(stream);
      if (rec === r) rec = null;
      const blob = parts.length === 1 ? parts[0]! : parts.length ? new Blob(parts, { type: r.mimeType || parts[0]!.type }) : null;
      if (emit && blob && blob.size) { try { opts.onClip(blob); } catch { /* listener error */ } }
      if (!stopped) schedule(150);
    };
    r.ondataavailable = (e) => { if (e.data && e.data.size) parts.push(e.data); };
    r.addEventListener("stop", () => finish(true));
    r.addEventListener("error", (e) => { console.warn("[sos] recorder error", opts.kind, e); finish(true); });
    if (timer) { clearTimeout(timer); timer = null; }
    timer = setTimeout(() => {
      timer = null;
      if (rec !== r) return;
      if (r.state !== "inactive") { try { r.stop(); } catch { finish(true); } }
      else finish(true);
    }, seconds * 1000);
  };

  startOne();
  return {
    stop: () => {
      stopped = true;
      if (timer) { clearTimeout(timer); timer = null; }
      const r = rec;
      if (r && r.state !== "inactive") { try { r.stop(); } catch { /* stop listener cleans up */ } }
      else if (!rec) stopClones(live);
    },
  };
}
