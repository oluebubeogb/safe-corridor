import type { ReactNode } from "react";
import { NavIcon } from "@/components/nav/Icon";
import { InfoTip } from "@/components/ui/Tooltip";
import { BackButton } from "@/components/ui/BackButton";
import { NAV_META } from "@/lib/nav";

/** Icon for a card from its title (used when a Panel is not given an explicit icon). Falls back to a plain document. */
const BY_TITLE: [RegExp, string][] = [
  [/appearance/i, "Palette"], [/password|two-step|sign-in|2fa/i, "KeyRound"], [/profile|details|passenger profile/i, "UserRound"],
  [/audit|ai call/i, "ScrollText"], [/embedding/i, "Database"], [/guardrail|tuning|retention|security/i, "ShieldCheck"], [/features|provider|payment provider/i, "Settings2"],
  [/new organi|new staff|add a|new schedule|new account/i, "Plus"], [/import/i, "FileUp"], [/people|staff|sample accounts|accounts/i, "UserCog"],
  [/passenger/i, "Users"], [/driver/i, "UserRound"], [/vehicle|tracker|device/i, "Truck"], [/route|corridor/i, "Route"], [/park/i, "BusFront"],
  [/landmark/i, "Landmark"], [/schedule/i, "CalendarRange"], [/settle|statement|booking|revenue|fare|payment|payout/i, "Wallet"],
  [/unusual|flag|compliance|duplicate|decided|waiting|review/i, "Flag"], [/alarm|alert|proximity|escalation|trigger|incident|agency/i, "Siren"],
  [/hotspot/i, "Flame"], [/trip|today|last 7|per day|results|search|plain words/i, "Activity"], [/sms/i, "Smartphone"], [/public map|map/i, "Map"],
  [/manifest|cistech/i, "ClipboardList"], [/suspend|reactivate/i, "ShieldAlert"], [/report/i, "Inbox"], [/organisation|operator/i, "Building2"],
];
export function iconForTitle(title?: string): string {
  const t = title ?? "";
  return BY_TITLE.find(([re]) => re.test(t))?.[1] ?? "FileText";
}
/** The page icon comes from the nav entry for the page (so the heading and the top nav always match). */
export function iconForPage(active?: string, title?: string): string {
  if (active && NAV_META[active]) return NAV_META[active]!.icon;
  if (/account/i.test(title ?? "")) return NAV_META["/account"]!.icon;
  return iconForTitle(title);
}

export type Info = { text: string; doc?: string };

/** Consistent page heading: monochrome icon in a soft neutral tile and the title. No explanatory text under the title: explanations live in /docs and, where it matters, in an InfoTip. */
/** `aside` is a short note shown on the title's own line (e.g. "Updated 05:34"), centred with the title. */
export type BackProp = { fallback: string; label?: string };
export function PageHeading({ icon, title, actions, size = "md", aside, info, back }: { icon: string; title: string; actions?: ReactNode; size?: "md" | "xl"; aside?: ReactNode; info?: Info; back?: BackProp }) {
  return (
    <div className="flex flex-wrap items-end gap-3" data-testid="page-heading">
      <div className="mr-auto flex min-w-0 items-center gap-3">
        {back && <BackButton fallback={back.fallback} label={back.label} className="-ml-1.5" />}
        <NavIcon name={icon} size={size === "xl" ? "lg" : "lg"} className={size === "xl" ? "!h-14 !w-14 [&_svg]:!h-7 [&_svg]:!w-7" : ""} />
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className={`${size === "xl" ? "text-4xl" : "text-xl"} font-semibold leading-tight`}>{title}</h1>
          {info && <InfoTip text={info.text} doc={info.doc} />}
          {aside && <span className="leading-none" data-testid="page-heading-aside">{aside}</span>}
        </div>
      </div>
      {actions}
    </div>
  );
}

/** Consistent card header: small monochrome icon tile, title, hint and an optional right-hand slot. */
/** `hint` is for a short status or count only (a few words); anything longer belongs in /docs, with an `info` tooltip when it must not be missed. */
export function CardHeader({ icon, title, hint, right, info }: { icon?: string; title?: string; hint?: ReactNode; right?: ReactNode; info?: Info }) {
  if (!title && !right) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2" data-testid="card-header">
      {title && <NavIcon name={icon ?? iconForTitle(title)} size="sm" />}
      {title && <h2 className="font-semibold">{title}</h2>}
      {info && <InfoTip text={info.text} doc={info.doc} />}
      {hint && <span className="text-xs text-snow/45">{hint}</span>}
      {right && <div className="ml-auto">{right}</div>}
    </div>
  );
}

/** A figure card with an icon; the value is plain text colour unless a tone is passed for a state that matters. */
export function StatCard({ icon, label, value, hint, tone = "", compact = false, title }: { icon: string; label: string; value: ReactNode; hint?: ReactNode; tone?: string; compact?: boolean; /** Exact value shown on hover when the card shows a short form. */ title?: string }) {
  return (
    <div className={`sc-panel flex items-start gap-3 ${compact ? "!p-3" : "!p-4"}`} data-testid="stat-card">
      <NavIcon name={icon} size="sm" className="mt-0.5" />
      <div className="min-w-0">
        <div title={title} className={`${compact ? "text-xl" : "text-2xl"} font-semibold tabular leading-tight ${tone}`}>{value}</div>
        <div className="mt-0.5 text-sm text-snow/70">{label}</div>
        {hint && <div className="text-xs text-snow/40">{hint}</div>}
      </div>
    </div>
  );
}
