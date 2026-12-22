import { redirect } from "next/navigation";
import { requireViewer } from "@/lib/guard";
import { financeScope } from "@/lib/financeScope";
import { ledgerTotals, ledgerSeries, statementsPage } from "@/lib/settlement";
import { formatNaira, formatNairaCompact, formatCompact } from "@/lib/money";
import { getSettings } from "@/lib/settings";
import { providerName, providerProblems } from "@/lib/payments";
import { AdminPage, Panel, Badge, Empty } from "@/components/admin/ui";
import { StackedBars, Donut, CHART_COLORS, shortDay } from "@/components/charts/Charts";
import { DrillCard, DrillNumber } from "@/components/ui/Drill";
import { drillHref } from "@/lib/drill";
import { Pagination } from "@/components/ui/Pagination";
import { pagingFor } from "@/lib/paging.server";
import { pageSlice } from "@/lib/paging";
import { addDays, lagosDate } from "@/lib/schedules";
import { RunForm } from "./RunForm";
import { isFinance, tenantIdsWith } from "@/lib/permissions";
import { unrecordedCashSummarySafe } from "@/lib/cashDesk";
import { aiFlags } from "@/lib/ai/config";
import { settlementFlags } from "@/lib/ai/settlement";
import { ActionForm } from "@/components/admin/ActionForm";
import { explainFlagAction } from "@/app/admin/ai/actions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Finance" };

export default async function FinancePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const v = await requireViewer(undefined, "/finance");
  const sp = await searchParams;
  const paging = await pagingFor(v, sp), flagPaging = await pagingFor(v, sp, "flags");
  const scope = financeScope(v);
  if (scope === undefined) redirect("/forbidden");
  const today = lagosDate(new Date());
  const from30 = addDays(today, -29);
  const [tot, stmts, s, series] = await Promise.all([ledgerTotals(scope), statementsPage(scope, paging), getSettings(), ledgerSeries(scope, from30, today)]);
  const channelTotal = series.channels.reduce((a, c) => a + c.gross, 0);
  const channelList = [...series.channels].sort((a, b) => (a.channel === "online" ? -1 : b.channel === "online" ? 1 : 0));
  const rows = stmts.rows;
  const problems = providerProblems();
  const canRun = v.isSuperAdmin || isFinance(v);
  const ai = await aiFlags("settlementFlags", "assistant");
  const flags = ai.settlementFlags ? await settlementFlags(scope ?? null).catch(() => []) : null;
  const opIds = tenantIdsWith(v, ["owner_admin"]);
  const cash = opIds.length ? await Promise.all(opIds.map(async (id) => ({ id, ...(await unrecordedCashSummarySafe(id, 30)) }))) : [];
  return (
    <AdminPage v={v} active="/finance" title="Finance"
      actions={<a href="/api/finance/statements.csv" className="btn btn-ghost btn-sm">Export CSV</a>}>
      <div className="grid gap-3 sm:grid-cols-4">
        {([["Fares recorded", formatCompact(tot.fares), "Receipt", {}, formatCompact(tot.fares)], ["Gross fares", formatNairaCompact(tot.gross), "Banknote", {}, formatNaira(tot.gross)], ["Platform fees", formatNairaCompact(tot.fee), "Scale", {}, formatNaira(tot.fee)], ["Fees not yet settled", formatNairaCompact(tot.pending), "Hourglass", { status: "pending" }, formatNaira(tot.pending)]] as const).map(([l, n, ic, f, t]) => (
          <DrillCard key={l} icon={ic} label={l} value={n} title={t} href={drillHref("fares", f)} />
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Panel title="Daily fares, last 30 days" className="lg:col-span-2" info={{ text: "Revenue shares recorded per day, split into the operator's part and the platform fee. Click a part to open the fares behind it.", doc: "finance" }}>
          {series.days.some((d) => d.gross > 0) ? (
            <StackedBars ariaLabel="Daily fares, last 30 days"
              series={[{ key: "operator", label: "Operator net", color: CHART_COLORS.mint }, { key: "fee", label: "Platform fee", color: CHART_COLORS.orange }]}
              rows={series.days.map((d) => ({
                key: d.day, label: shortDay(d.day), values: { operator: d.operator, fee: d.fee },
                links: { operator: drillHref("fares", { from: d.day, to: d.day }), fee: drillHref("fares", { from: d.day, to: d.day }) },
                tip: `${d.day}: ${d.fares} fare${d.fares === 1 ? "" : "s"} · gross ${formatNaira(d.gross)}`,
              }))} />
          ) : <Empty>No fares recorded in the last 30 days.</Empty>}
        </Panel>
        <Panel title="Payment channel, 30 days">
          {channelTotal > 0 ? (
            <Donut ariaLabel="Fares by payment channel, last 30 days" centerLabel="30-day gross" centerValue={formatNairaCompact(channelTotal)} exact={formatNaira(channelTotal)} format={formatNairaCompact}
              slices={channelList.map((c) => ({
                key: c.channel, label: c.channel === "online" ? "Online" : c.channel === "cash" ? "Cash" : c.channel,
                value: c.gross, color: c.channel === "online" ? CHART_COLORS.sky : c.channel === "cash" ? CHART_COLORS.amber : CHART_COLORS.cyan,
                href: drillHref("fares", { from: from30, to: today, channel: c.channel }),
                tip: `${c.fares} fare${c.fares === 1 ? "" : "s"} · ${formatNaira(c.gross)} · fee ${formatNaira(c.fee)}`,
              }))} />
          ) : <Empty>No fares recorded in the last 30 days.</Empty>}
        </Panel>
      </div>
      {problems.length > 0 && <Panel title="Payment provider"><ul className="list-disc pl-5 text-sm text-amber">{problems.map((p) => <li key={p}>{p}</li>)}</ul></Panel>}
      {cash.length > 0 && (
        <Panel title="What unrecorded cash may be costing you" hint="Last 30 days vs the sealed manifest">
          <ul className="space-y-2 text-sm" data-testid="unrecorded-cash">
            {cash.map((c) => (
              <li key={c.id} className="rounded-lg bg-fg/5 p-3">
                {c.error ? <p className="text-sm text-amber">{c.error}</p> : (
                  <>
                    <p><b>{formatNaira(c.unrecorded)}</b> not closed at the cash desk · {c.missingCloses} trip{c.missingCloses === 1 ? "" : "s"} with no desk close</p>
                    <p className="text-xs text-snow/55">Expected cash {formatNaira(c.expected)} · counted {formatNaira(c.closed)} · variance {formatNaira(c.variance)} · {c.trips} departed trips</p>
                  </>
                )}
              </li>
            ))}
          </ul>
        </Panel>
      )}
      {canRun && <Panel title="Settlement" info={{ text: "Runs automatically after 02:00 WAT for the previous day: online fares minus fees are paid out.", doc: "finance#settlement" }}><RunForm day={addDays(lagosDate(new Date()), -1)} /></Panel>}
      {flags && (
        <Panel title="Unusual days" right={<span className="ai-pill">AI</span>}>
          {flags.length === 0 ? <p className="text-sm text-snow/50">Nothing unusual.</p> : (
            <ul className="space-y-2 text-sm" data-ai="settlement-flags">
              {pageSlice(flags, flagPaging).map((f) => (
                <li key={`${f.park}-${f.day}-${f.metric}`} className="rounded-lg bg-fg/5 p-2.5">
                  <div className="flex flex-wrap items-center gap-2"><Badge tone="warn">{f.metric}</Badge><b>{f.park}</b><span className="tabular text-snow/60">{f.day}</span><span className="tabular">{f.value}</span><span className="text-xs text-snow/45">usual {f.usual} · z {f.z}</span></div>
                  <ActionForm action={explainFlagAction.bind(null, JSON.stringify(f))} className="mt-1"><button className="text-xs text-sky underline">Explain (AI)</button></ActionForm>
                </li>
              ))}
            </ul>
          )}
          <Pagination name="flags" total={flags.length} page={flagPaging.page} size={flagPaging.size} className="mt-3" />
        </Panel>
      )}
      <Panel title="Daily statements">
        <div className="overflow-x-auto">
          <table className="w-full text-sm" data-testid="statements">
            <thead className="text-left text-xs text-snow/50"><tr><th className="py-2">Day</th><th>Operator</th><th className="text-right">Fares</th><th className="text-right">Online</th><th className="text-right">Cash</th><th className="text-right">Fee</th><th className="text-right">Net payout</th><th className="pl-4">Status</th><th className="pl-3">Payout ref</th></tr></thead>
            <tbody className="divide-y divide-fg/5">
              {rows.map(({ s: r, operator }) => (
                <tr key={r.id}><td className="py-2 tabular">{r.serviceDate}</td><td>{operator}</td><td className="text-right"><DrillNumber value={r.fares} href={drillHref("fares", { settlement: r.id })}>{r.fares}</DrillNumber></td><td className="text-right"><DrillNumber value={r.onlineGrossKobo} href={drillHref("fares", { settlement: r.id, channel: "online" })}>{formatNaira(r.onlineGrossKobo)}</DrillNumber></td><td className="text-right"><DrillNumber value={r.cashGrossKobo} href={drillHref("fares", { settlement: r.id, channel: "cash" })}>{formatNaira(r.cashGrossKobo)}</DrillNumber></td><td className="text-right tabular">{formatNaira(r.feeKobo)}</td><td className={`text-right tabular ${r.netPayoutKobo < 0 ? "text-amber" : ""}`}>{formatNaira(r.netPayoutKobo)}</td><td className="pl-4"><Badge tone={r.status === "paid" ? "ok" : r.status === "failed" ? "bad" : "mute"}>{r.status}</Badge></td><td className="pl-3 text-xs text-snow/50">{r.payoutRef ?? "—"}</td></tr>
              ))}
              {rows.length === 0 && <tr><td colSpan={9} className="py-6 text-center text-snow/45">No statements yet.</td></tr>}
            </tbody>
          </table>
        </div>
        <Pagination total={stmts.total} page={stmts.page} size={paging.size} className="mt-3" />
      </Panel>
    </AdminPage>
  );
}
