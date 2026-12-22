import Link from "next/link";
import { formatCompact } from "@/lib/money";

/** Vivid chart palette. The tokens swap between the dark and light themes (see globals.css). */
export const CHART_COLORS = {
  mint: "var(--chart-green)",
  sky: "var(--chart-sky)",
  violet: "var(--chart-violet)",
  amber: "var(--chart-amber)",
  alert: "var(--chart-red)",
  cyan: "var(--chart-cyan)",
  pink: "var(--chart-pink)",
  indigo: "var(--chart-indigo)",
  orange: "var(--chart-orange)",
} as const;

export type StackSeries = { key: string; label: string; color: string };
export type StackRow = { key: string; label: string; values: Record<string, number>; href?: string; links?: Record<string, string>; tip?: string };
export type TrendPoint = { key: string; label: string; value: number; href?: string; tip?: string };
export type DonutSlice = { key: string; label: string; value: number; color: string; href?: string; tip?: string };
export type BarItem = { key: string; label: string; value: number; color: string; href?: string; tip?: string; sub?: string };

/** "2026-12-22" -> "22 Dec" for chart axes. */
export const shortDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** Round the top of the y-axis to a clean 1, 2 or 5 step. */
function niceMax(v: number) {
  if (!Number.isFinite(v) || v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

function Legend({ series }: { series: StackSeries[] }) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-snow/60">
      {series.map((s) => (
        <span key={s.key} className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full" style={{ background: s.color, boxShadow: `0 0 8px -1px ${s.color}` }} />
          {s.label}
        </span>
      ))}
    </div>
  );
}

/** Stacked bars over days. Each segment (or the whole column) opens its drill list. */
export function StackedBars({ rows, series, height = 170, format = formatCompact, ariaLabel }: {
  rows: StackRow[]; series: StackSeries[]; height?: number; format?: (n: number) => string; ariaLabel: string;
}) {
  const totals = rows.map((r) => series.reduce((s, x) => s + Math.max(0, r.values[x.key] ?? 0), 0));
  const max = niceMax(Math.max(1, ...totals));
  const step = Math.max(1, Math.ceil(rows.length / 7));
  const gap = rows.length > 20 ? 2 : rows.length > 10 ? 4 : 6;
  return (
    <div data-testid="chart-bars" role="group" aria-label={ariaLabel}>
      <Legend series={series} />
      <div className="flex gap-2">
        <div className="relative w-10 shrink-0 text-right text-[10px] text-snow/40 tabular" style={{ height }}>
          {[1, 0.5, 0].map((t) => (
            <span key={t} className="absolute right-0 -translate-y-1/2 leading-none" style={{ top: `${(1 - t) * 100}%` }}>{format(max * t)}</span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div className="relative" style={{ height }}>
            <div className="pointer-events-none absolute inset-0 flex flex-col justify-between">
              {[0, 1, 2].map((i) => <div key={i} className="h-px w-full bg-fg/[.07]" />)}
            </div>
            <div className="relative flex h-full items-end" style={{ gap }}>
              {rows.map((r, i) => {
                const total = totals[i]!;
                return (
                  <div key={r.key} className="group relative flex h-full min-w-0 flex-1 items-end">
                    {r.tip && (
                      <div className="pointer-events-none absolute bottom-full left-1/2 z-30 mb-2 hidden -translate-x-1/2 whitespace-nowrap rounded-lg bg-night px-2.5 py-1.5 text-[11px] text-snow shadow-xl ring-1 ring-line group-hover:block">
                        {r.tip}
                      </div>
                    )}
                    <div className="flex h-full w-full flex-col-reverse justify-start overflow-hidden rounded-t-[5px]">
                      {total === 0 ? (
                        <div className="h-[3px] w-full rounded-full bg-fg/[.08]" title={r.tip} />
                      ) : series.map((s, si) => {
                        const v = Math.max(0, r.values[s.key] ?? 0);
                        if (!v) return null;
                        const top = series.slice(si + 1).every((x) => !(r.values[x.key] ?? 0));
                        const href = r.links?.[s.key] ?? (r.links ? undefined : r.href);
                        const style = { height: `${(v / max) * 100}%`, background: `linear-gradient(180deg, color-mix(in oklab, ${s.color} 78%, white) 0%, ${s.color} 42%, color-mix(in oklab, ${s.color} 86%, black) 100%)` };
                        const cls = `block w-full shrink-0 transition-[filter,box-shadow] duration-200 hover:brightness-110 ${top ? "rounded-t-[5px]" : ""}`;
                        const label = `${r.label}: ${format(v)} ${s.label}`;
                        return href
                          ? <Link key={s.key} href={href} title={label} aria-label={label} className={cls} style={style} />
                          : <div key={s.key} title={label} className={cls} style={style} />;
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          <div className="mt-1.5 flex" style={{ gap }}>
            {rows.map((r, i) => (
              <div key={r.key} className="min-w-0 flex-1 text-center text-[10px] text-snow/40 tabular">
                {i % step === 0 || i === rows.length - 1 ? <span className="whitespace-nowrap">{r.label}</span> : null}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Smooth area line with a soft gradient fill. Each point opens its drill list. */
export function AreaTrend({ id, points, color = CHART_COLORS.mint, height = 180, format = formatCompact, ariaLabel }: {
  id: string; points: TrendPoint[]; color?: string; height?: number; format?: (n: number) => string; ariaLabel: string;
}) {
  const W = 640, H = 200, padL = 48, padR = 14, padT = 14, padB = 26;
  const max = niceMax(Math.max(1, ...points.map((p) => p.value)));
  const n = points.length;
  const x = (i: number) => padL + (n <= 1 ? (W - padL - padR) / 2 : (i * (W - padL - padR)) / (n - 1));
  const y = (v: number) => padT + (1 - v / max) * (H - padT - padB);
  let line = "";
  points.forEach((p, i) => {
    const px = x(i), py = y(p.value);
    if (i === 0) line = `M ${px} ${py}`;
    else {
      const prevX = x(i - 1), prevY = y(points[i - 1]!.value), cx = (prevX + px) / 2;
      line += ` C ${cx} ${prevY}, ${cx} ${py}, ${px} ${py}`;
    }
  });
  const area = n ? `${line} L ${x(n - 1)} ${y(0)} L ${x(0)} ${y(0)} Z` : "";
  const step = Math.max(1, Math.ceil(n / 6));
  return (
    <div data-testid="chart-area" role="group" aria-label={ariaLabel}>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full overflow-visible" style={{ maxHeight: height + 40 }}>
        <defs>
          <linearGradient id={`chart-grad-${id}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.55" />
            <stop offset="55%" stopColor={color} stopOpacity="0.2" />
            <stop offset="100%" stopColor={color} stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {[0, 0.5, 1].map((t) => (
          <g key={t}>
            <line x1={padL} x2={W - padR} y1={y(max * t)} y2={y(max * t)} stroke="currentColor" strokeOpacity="0.08" strokeWidth="1" />
            <text x={padL - 8} y={y(max * t) + 3} textAnchor="end" fontSize="10" fill="currentColor" fillOpacity="0.45">{format(max * t)}</text>
          </g>
        ))}
        {n > 0 && (
          <>
            <path d={area} fill={`url(#chart-grad-${id})`} />
            <path d={line} fill="none" stroke={color} strokeWidth="2.75" strokeLinecap="round" strokeLinejoin="round" style={{ filter: `drop-shadow(0 2px 7px color-mix(in oklab, ${color} 55%, transparent))` }} />
            {points.map((p, i) => (
              <g key={p.key}>
                {p.href && (
                  <a href={p.href} aria-label={p.tip ?? p.label}>
                    <title>{p.tip ?? p.label}</title>
                    <circle cx={x(i)} cy={y(p.value)} r="12" fill="transparent" />
                  </a>
                )}
                <circle cx={x(i)} cy={y(p.value)} r="3.6" fill={color} stroke="var(--color-panel)" strokeWidth="1.6" className="pointer-events-none" />
                {(i % step === 0 || i === n - 1) && (
                  <text x={x(i)} y={H - 6} textAnchor={i === 0 ? "start" : i === n - 1 ? "end" : "middle"} fontSize="10" fill="currentColor" fillOpacity="0.45">{p.label}</text>
                )}
              </g>
            ))}
          </>
        )}
      </svg>
    </div>
  );
}

/** Ring chart with a centre total and a linked legend. */
export function Donut({ slices, centerLabel, centerValue, exact, format = formatCompact, ariaLabel }: {
  slices: DonutSlice[]; centerLabel: string; centerValue: string; exact?: string; format?: (n: number) => string; ariaLabel: string;
}) {
  const total = slices.reduce((s, x) => s + Math.max(0, x.value), 0);
  const R = 44, C = 2 * Math.PI * R;
  let offset = 0;
  const live = slices.filter((s) => s.value > 0);
  return (
    <div data-testid="chart-donut" className="flex flex-col items-center gap-4 sm:flex-row">
      <div className="relative h-36 w-36 shrink-0" role="img" aria-label={ariaLabel}>
        <svg viewBox="0 0 120 120" className="h-full w-full -rotate-90">
          <circle cx="60" cy="60" r={R} fill="none" stroke="currentColor" strokeOpacity="0.08" strokeWidth="15" />
          {total > 0 && live.map((s) => {
            const frac = s.value / total;
            const len = Math.max(0, frac * C - 2.5);
            const el = (
              <circle key={s.key} cx="60" cy="60" r={R} fill="none" stroke={s.color} strokeWidth="15"
                strokeDasharray={`${len} ${C - len}`} strokeDashoffset={-offset} strokeLinecap="butt"
                style={{ filter: `drop-shadow(0 0 7px color-mix(in oklab, ${s.color} 60%, transparent))` }} />
            );
            offset += frac * C;
            return s.href
              ? <a key={s.key} href={s.href} aria-label={s.tip ?? s.label}><title>{s.tip ?? s.label}</title>{el}</a>
              : el;
          })}
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-lg font-semibold tabular leading-none" title={exact}>{centerValue}</span>
          <span className="mt-1 text-[10px] uppercase tracking-wide text-snow/45">{centerLabel}</span>
        </div>
      </div>
      <ul className="min-w-0 flex-1 space-y-1 text-sm">
        {slices.map((s) => {
          const pct = total ? Math.round((s.value / total) * 100) : 0;
          const inner = (
            <>
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: s.color, boxShadow: `0 0 8px -1px ${s.color}` }} />
              <span className="min-w-0 flex-1 truncate text-snow/75">{s.label}</span>
              <span className="shrink-0 font-semibold tabular">{format(s.value)}</span>
              <span className="w-9 shrink-0 text-right text-xs tabular text-snow/45">{pct}%</span>
            </>
          );
          return (
            <li key={s.key}>
              {s.href
                ? <Link href={s.href} title={s.tip} className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-fg/5">{inner}</Link>
                : <div className="flex items-center gap-2 px-1.5 py-1" title={s.tip}>{inner}</div>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Horizontal colour bars with a label and value. Each row opens its drill list. */
export function BarList({ items, format = formatCompact, ariaLabel }: { items: BarItem[]; format?: (n: number) => string; ariaLabel: string }) {
  const max = Math.max(1, ...items.map((i) => i.value));
  return (
    <ul data-testid="chart-barlist" aria-label={ariaLabel} className="space-y-2.5">
      {items.map((it) => {
        const pct = it.value > 0 ? Math.max(3, (it.value / max) * 100) : 0;
        const inner = (
          <>
            <div className="flex items-baseline gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate text-snow/80">{it.label}</span>
              {it.sub && <span className="shrink-0 text-[11px] text-snow/40">{it.sub}</span>}
              <span className="shrink-0 font-semibold tabular">{format(it.value)}</span>
            </div>
            <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-fg/[.06]">
              <div className="h-full rounded-full transition-[filter] duration-200 group-hover:brightness-110"
                style={{ width: `${pct}%`, background: `linear-gradient(90deg, color-mix(in oklab, ${it.color} 55%, white), ${it.color})`, boxShadow: `0 0 12px -2px color-mix(in oklab, ${it.color} 70%, transparent)` }} />
            </div>
          </>
        );
        return (
          <li key={it.key}>
            {it.href
              ? <Link href={it.href} title={it.tip} className="group block rounded-lg px-1.5 py-1 hover:bg-fg/5">{inner}</Link>
              : <div className="group block px-1.5 py-1" title={it.tip}>{inner}</div>}
          </li>
        );
      })}
    </ul>
  );
}
