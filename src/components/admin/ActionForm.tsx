"use client";
import { useActionState, useEffect, useRef, type ReactNode } from "react";

export type SmartSosToken = { url: string; room: string; token: string; expiresAt?: number; ttlSeconds?: number };
export type ActionResult = { error?: string; ok?: string; secret?: string; secretLabel?: string; at?: number; smart?: SmartSosToken | null };
type Action = (prev: ActionResult, fd: FormData) => Promise<ActionResult>;

/** A server-action form with an inline result. A one-time secret (temporary password, recovery codes) is shown once, with a copy button. */
export function ActionForm({ action, children, className = "", confirm, resetOnOk = false, compact = false }: {
  action: Action; children: ReactNode; className?: string; confirm?: string; resetOnOk?: boolean; compact?: boolean;
}) {
  const [s, run, pending] = useActionState<ActionResult, FormData>(action, {});
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => { if (s.ok && resetOnOk) ref.current?.reset(); }, [s, resetOnOk]);
  return (
    <form ref={ref} action={run} className={className} onSubmit={confirm ? (e) => { if (!window.confirm(confirm)) e.preventDefault(); } : undefined}>
      <fieldset disabled={pending} className="contents">{children}</fieldset>
      {!compact || s.error || s.secret ? <Result s={s} /> : null}
      {compact && s.ok && !s.secret ? <span className="ml-2 self-center text-xs text-mint">{s.ok}</span> : null}
    </form>
  );
}

/** Open the phone's share sheet for a link. Falls back to copying the link. */
export async function shareLink(url: string, title = "My Safe Corridor trip", text = "Follow my live position on Safe Corridor:"): Promise<void> {
  try { if (navigator.share) { await navigator.share({ title, text, url }); return; } } catch (e) { if (e instanceof DOMException && e.name === "AbortError") return; }
  await navigator.clipboard?.writeText(`${text} ${url}`).catch(() => {});
}

export function Result({ s }: { s: ActionResult }) {
  if (s.error) return <p role="alert" className="col-span-full mt-1 text-sm text-[#FF8A8E]">{s.error}</p>;
  if (s.secret) {
    const link = /^https?:\/\//.test(s.secret) ? s.secret : null;
    return (
      <div className="col-span-full mt-2 min-w-0 rounded-lg bg-mint/10 p-3 ring-1 ring-mint/30">
        {s.ok && <p className="text-sm text-mint">{s.ok}</p>}
        <p className="mt-1 text-xs text-snow/60">{s.secretLabel ?? "Shown once. Share in person, not by SMS or chat."}</p>
        <div className="mt-2 flex flex-wrap items-start gap-2">
          <code className="min-w-0 flex-1 basis-48 select-all break-all rounded bg-fg/5 px-2 py-1 font-mono text-sm text-snow">{s.secret}</code>
          <div className="flex shrink-0 gap-1.5">
            <button type="button" className="btn btn-ghost !px-2 !py-1 text-xs" onClick={() => navigator.clipboard?.writeText(s.secret!)}>Copy</button>
            {link && <button type="button" className="btn btn-soft !px-2 !py-1 text-xs" onClick={() => { void shareLink(link); }}>Share</button>}
          </div>
        </div>
      </div>
    );
  }
  if (s.ok) return <p role="status" className="col-span-full mt-1 text-sm text-mint">{s.ok}</p>;
  return null;
}
