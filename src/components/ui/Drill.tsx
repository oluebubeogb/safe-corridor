import Link from "next/link";
import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { NavIcon } from "@/components/nav/Icon";
import { drillHref, type DrillKind } from "@/lib/drill";

type Target = { href: string } | { kind: DrillKind; filters?: Record<string, string | number | boolean | null | undefined> };
const hrefOf = (t: Target) => ("href" in t ? t.href : drillHref(t.kind, t.filters));

/**
 * A number that stands for items: it links to the list of those items (a drill-down page or an existing list with URL filters).
 * A zero is shown plain, because there is nothing behind it. Works in server and client components.
 */
export function DrillNumber({ children, value, className = "", title, ...target }: Target & { children?: ReactNode; value?: number | string; className?: string; title?: string }) {
  const shown = children ?? value;
  if (value === 0 || value === "0") return <span className={`tabular ${className}`}>{shown}</span>;
  return (
    <Link href={hrefOf(target as Target)} title={title} data-drill="" className={`relative z-10 tabular rounded underline decoration-fg/20 decoration-1 underline-offset-[3px] transition-colors hover:text-mint hover:decoration-mint focus-visible:outline focus-visible:outline-2 focus-visible:outline-mint/60 ${className}`}>{shown}</Link>
  );
}

/**
 * A figure card (StatCard look) that opens the list behind it. The whole card is the click target (a stretched link), so a hint inside it
 * can hold its own DrillNumber without nesting links. The icon turns green on hover and focus.
 */
export function DrillCard({ icon, label, value, hint, tone = "", compact = false, active = false, title, ...target }: Target & { icon: string; label: string; value: ReactNode; hint?: ReactNode; tone?: string; compact?: boolean; /** The list this card opens is the one on screen. */ active?: boolean; /** Exact value shown on hover when the card shows a short form. */ title?: string }) {
  return (
    <div data-drill="" data-testid="drill-card" className={`group relative sc-panel flex items-start gap-3 transition-colors hover:border-mint/40 focus-within:border-mint/40 ${active ? "!border-mint/50" : ""} ${compact ? "!p-3" : "!p-4"}`}>
      <NavIcon name={icon} size="sm" active={active} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div title={title} className={`${compact ? "text-xl" : "text-2xl"} font-semibold tabular leading-tight ${tone}`}>{value}</div>
        <Link href={hrefOf(target as Target)} className="mt-0.5 block text-sm text-snow/70 outline-none after:absolute after:inset-0 after:rounded-[14px] focus-visible:after:ring-2 focus-visible:after:ring-mint/60">
          {label}<span className="sr-only">: {typeof value === "object" ? "" : value}. Open the list</span>
        </Link>
        {hint && <div className="text-xs text-snow/40">{hint}</div>}
      </div>
      <ChevronRight aria-hidden className="mt-1 h-4 w-4 shrink-0 text-snow/25 transition-colors group-hover:text-mint" />
    </div>
  );
}
