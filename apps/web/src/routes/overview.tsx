import { useState } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  useAmazonStatus,
  useCountrySpend,
  useDashboardSummary,
  useDataFreshness,
  useKdpDailyProfit,
  useProfiles,
  useRecommendations,
  useSyncRuns,
} from "../api/endpoints";
import type { SyncRunSummary } from "@amazon-king/contracts";
import { CountrySelect } from "../components/country-select";
import { DisplayCurrencySelect } from "../components/display-currency-select";
import { Flag } from "../components/flag";
import { FxRatesRow } from "../components/fx-rates-row";
import { KpiCard } from "../components/kpi-card";
import { TimeframeSelect } from "../components/timeframe-select";
import {
  PerformanceTrendChart,
  TREND_SERIES_COLORS,
  type TrendSeries,
} from "../components/performance-trend-chart";
import { KdpDailyProfitChart } from "../components/kdp-daily-profit-chart";
import { TopPerformers } from "../components/top-performers";
import { Badge } from "../components/ui/badge";
import { Card, CardBody, CardHeader } from "../components/ui/card";
import { EmptyState, ErrorState, Loading } from "../components/states";
import {
  formatAcos,
  formatCount,
  formatDate,
  formatDateTime,
  formatMoney,
  labelize,
  ORDERS_COLUMN_TITLE,
  ordersUnitsHint,
  percentChange,
} from "../lib/format";
import { countryNameForCode, resolveCountry } from "../lib/marketplaces";
import { previousDeltaLabel, resolveTimeframe } from "../lib/timeframe";
import { useSpendSortedMarketplaces } from "../lib/use-spend-sorted-marketplaces";

export function OverviewPage() {
  const search = useSearch({ strict: false }) as {
    days?: number | "mtd";
    country?: string;
    books?: string[];
  };
  // Bare `/` lands on month-to-date; an explicit ?days= always wins.
  const days = resolveTimeframe(search.days, "mtd");
  const bookIds = search.books;
  const navigate = useNavigate();

  const profiles = useProfiles();
  const marketplaces = useSpendSortedMarketplaces(days, bookIds);
  const freshness = useDataFreshness();
  // Bare `/` also lands on the all-market view whenever FX rates are synced
  // (the same latestRateDate gate the API uses for ratesAvailable); without
  // rates the all-market totals would be zeroed, so fall back to the usual
  // US-first resolution. An explicit ?country= always wins.
  const fxSynced = freshness.data?.fxRates?.latestRateDate != null;
  const country =
    search.country === undefined && fxSynced
      ? "all"
      : resolveCountry(search.country, marketplaces);
  // "all" is the FX-converted all-market view: every enabled market at once,
  // figures in the single workspace display currency.
  const isAllMarkets = country === "all";
  const selectedMarketplace = marketplaces.find(
    (marketplace) => marketplace.countryCode === country,
  );
  const selectedProfileIds = new Set(
    isAllMarkets
      ? marketplaces.flatMap((marketplace) => marketplace.profileIds)
      : (selectedMarketplace?.profileIds ?? []),
  );
  const countryLabel = isAllMarkets
    ? "All markets"
    : (selectedMarketplace?.countryName ?? country);

  const summary = useDashboardSummary(days, country, bookIds);
  const status = useAmazonStatus();
  const top = useRecommendations({ state: "pending" }, bookIds);

  const visibleRecommendations = (top.data ?? []).filter(
    (recommendation) =>
      recommendation.profileId !== null &&
      selectedProfileIds.has(recommendation.profileId),
  );
  const visibleFreshness = (freshness.data?.profiles ?? [])
    .filter((item) => selectedProfileIds.has(item.profileId))
    .sort(
      (a, b) =>
        countryNameForCode(a.countryCode).localeCompare(
          countryNameForCode(b.countryCode),
        ) || a.dataset.localeCompare(b.dataset),
    );

  // Latest sync run per profile+dataset (the API returns runs newest-first).
  const syncRuns = useSyncRuns();
  const latestRunByKey = new Map<string, SyncRunSummary>();
  for (const run of syncRuns.data ?? []) {
    if (!selectedProfileIds.has(run.profileId)) continue;
    const key = `${run.profileId}:${run.kind}`;
    if (!latestRunByKey.has(key)) latestRunByKey.set(key, run);
  }
  // Metrics syncs target yesterday — Amazon's current day is incomplete.
  const expectedThrough = new Date(Date.now() - 86_400_000)
    .toISOString()
    .slice(0, 10);

  const currency = summary.data?.currency ?? "USD";
  // Returned for every country selection, so it gates the "All markets"
  // option even before that view is ever requested.
  const ratesAvailable = summary.data?.ratesAvailable ?? false;
  // Per-market spend converted into the display currency (all-market view
  // only; without the param the API omits convertedSpend entirely).
  const countrySpend = useCountrySpend(
    days,
    bookIds,
    isAllMarkets && summary.data ? currency : undefined,
  );
  const totals = summary.data?.totals;
  const gaps = summary.data?.missingAdDays ?? [];
  const comparisonGaps = summary.data?.previous.missingAdDays ?? [];
  const partialCampaigns = gaps.some((day) => day.missingSpendMarkets.length);
  const partialRoyalties = gaps.some((day) => day.missingRoyaltyMarkets.length);
  const previousTotals = summary.data?.previous.totals;
  const previousCampaigns = comparisonGaps.some(
    (day) => day.missingSpendMarkets.length,
  )
    ? undefined
    : previousTotals;
  const deltaLabel = previousDeltaLabel(days);

  // Display-only conversion of decimal strings for the delta calculation.
  const num = (value: string | null | undefined): number | null =>
    value == null ? null : Number(value);

  // KPI cards double as toggles for the trend chart series.
  const [visibleSeries, setVisibleSeries] = useState<ReadonlySet<TrendSeries>>(
    () => new Set<TrendSeries>(["spend", "sales", "royalty"]),
  );
  const toggleSeries = (series: TrendSeries) => {
    setVisibleSeries((current) => {
      const next = new Set(current);
      if (next.has(series)) {
        // Keep at least one line on the chart.
        if (next.size === 1) return current;
        next.delete(series);
      } else {
        next.add(series);
      }
      return next;
    });
  };
  const seriesProps = (series: TrendSeries, disabled = false) => ({
    swatch: TREND_SERIES_COLORS[series],
    active: visibleSeries.has(series),
    onToggle: disabled ? undefined : () => toggleSeries(series),
  });

  return (
    <div className="flex max-w-6xl flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-bold tracking-tight text-zinc-100">
          Overview
        </h1>
        <div className="ml-auto flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm text-zinc-400">
            <span>Country</span>
            <CountrySelect
              value={country}
              options={marketplaces}
              disabled={profiles.isPending || marketplaces.length === 0}
              allMarketsLabel="All markets"
              allMarketsDisabled={!ratesAvailable}
              allMarketsDisabledReason="Exchange rates not synced yet — see Sync status below"
              onChange={(countryCode) =>
                navigate({
                  to: "/",
                  search: (prev) => ({ ...prev, days, country: countryCode }),
                  replace: true,
                })
              }
            />
          </label>
          {isAllMarkets ? (
            <label className="flex items-center gap-2 text-sm text-zinc-400">
              <span>Currency</span>
              <DisplayCurrencySelect value={currency} options={marketplaces} />
            </label>
          ) : null}
          <TimeframeSelect
            value={days}
            onChange={(window) =>
              navigate({
                to: "/",
                search: (prev) => ({ ...prev, days: window, country }),
                replace: true,
              })
            }
          />
        </div>
      </div>

      {summary.isPending ? (
        <Loading />
      ) : summary.error ? (
        <ErrorState error={summary.error} />
      ) : summary.data ? (
        <>
          <p className="text-sm text-zinc-400">
            {summary.data.daily?.length ? (
              <>
                Latest metric date{" "}
                <time
                  dateTime={summary.data.dataCurrentThrough}
                  className="font-medium text-zinc-100"
                >
                  {formatDate(summary.data.dataCurrentThrough.slice(0, 10))}
                </time>
              </>
            ) : (
              "No metric rows in this period"
            )}{" "}
            · {formatDate(summary.data.dateRange.start)} –{" "}
            {formatDate(summary.data.dateRange.end)} ·{" "}
            {isAllMarkets ? (
              <>All markets · all figures in {currency}</>
            ) : selectedMarketplace ? (
              <>
                <Flag
                  countryCode={selectedMarketplace.countryCode}
                  className="mr-1"
                />
                {selectedMarketplace.countryName}
              </>
            ) : (
              <>
                <Flag countryCode={country} className="mr-1" />
                {country}
              </>
            )}
          </p>
          {gaps.length || comparisonGaps.length ? (
            <p role="status" className="text-sm text-amber-300">
              {gaps.length > 0 && (
                <>
                  Missing ad reports for {gaps.length}{" "}
                  {gaps.length === 1 ? "day" : "days"} in this period.{" "}
                </>
              )}
              {comparisonGaps.length > 0 && (
                <>The comparison period has missing ad reports. </>
              )}
              Estimates and comparisons that need those reports are hidden.
            </p>
          ) : null}

          <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
            <KpiCard
              label="Spend"
              partial={partialCampaigns}
              value={formatMoney(totals?.cost, currency)}
              delta={percentChange(
                num(totals?.cost),
                num(previousCampaigns?.cost),
              )}
              deltaGoodWhenUp={false}
              deltaLabel={deltaLabel}
              {...seriesProps("spend")}
            />
            <KpiCard
              label="Sales"
              partial={partialCampaigns}
              value={formatMoney(totals?.sales, currency)}
              delta={percentChange(
                num(totals?.sales),
                num(previousCampaigns?.sales),
              )}
              deltaLabel={deltaLabel}
              {...seriesProps("sales")}
            />
            <KpiCard
              label="Orders"
              partial={partialCampaigns}
              value={formatCount(totals?.orders)}
              suffix={ordersUnitsHint(totals?.orders, totals?.units)}
              suffixTitle={ORDERS_COLUMN_TITLE}
              delta={percentChange(totals?.orders, previousCampaigns?.orders)}
              deltaLabel={deltaLabel}
              {...seriesProps("orders")}
            />
            <KpiCard
              label="ACoS"
              missing={partialCampaigns && "reports missing"}
              value={formatAcos(totals?.acos)}
              delta={percentChange(totals?.acos, previousCampaigns?.acos)}
              deltaGoodWhenUp={false}
              deltaLabel={deltaLabel}
              {...seriesProps("acos")}
            />
            <KpiCard
              label="Est. royalty"
              value={formatMoney(totals?.estimatedRoyalty, currency)}
              missing={
                partialRoyalties
                  ? "reports missing"
                  : summary.data.economicsMissing
              }
              delta={percentChange(
                num(totals?.estimatedRoyalty),
                num(previousTotals?.estimatedRoyalty),
              )}
              deltaLabel={deltaLabel}
              {...seriesProps("royalty", summary.data.economicsMissing)}
            />
            <KpiCard
              label="Est. ad profit"
              value={formatMoney(totals?.estimatedAdProfit, currency)}
              missing={
                partialCampaigns || partialRoyalties
                  ? "reports missing"
                  : summary.data.economicsMissing
              }
              delta={percentChange(
                num(totals?.estimatedAdProfit),
                num(previousTotals?.estimatedAdProfit),
              )}
              deltaLabel={deltaLabel}
              {...seriesProps("profit", summary.data.economicsMissing)}
            />
          </div>
          {summary.data.economicsMissing && (
            <p className="text-xs text-amber-300">
              Royalty and profit estimates are hidden because book economics are
              missing. Enter them under Settings → Book economics.
            </p>
          )}

          <div className="grid gap-6 lg:grid-cols-3">
            {/* min-w-0: grid items default to min-width auto, which lets the
                Recharts ResponsiveContainer ratchet the track wider than the
                viewport on small screens. */}
            <div className="flex min-w-0 flex-col gap-6 lg:col-span-2">
              <Card>
                <CardHeader title="Daily performance — click a metric card to toggle its line" />
                <CardBody>
                  <PerformanceTrendChart
                    daily={summary.data.daily ?? []}
                    missingAdDays={gaps}
                    currency={currency}
                    showProfit
                    visible={[...visibleSeries]}
                  />
                </CardBody>
              </Card>

              <OverviewKdpDailyProfitCard
                start={summary.data.dateRange.start}
                end={summary.data.dateRange.end}
                books={bookIds}
                country={country}
                countryLabel={countryLabel}
              />

              <TopPerformers
                days={days}
                country={country}
                bookIds={bookIds}
                profileIds={selectedProfileIds}
              />

              {isAllMarkets ? (
                <Card>
                  <CardHeader
                    title="Spend by market"
                    action={
                      <span className="text-xs text-zinc-500">
                        in {currency} · native in parentheses
                      </span>
                    }
                  />
                  {countrySpend.isPending ? (
                    <CardBody>
                      <Loading />
                    </CardBody>
                  ) : countrySpend.error ? (
                    <CardBody>
                      <ErrorState error={countrySpend.error} />
                    </CardBody>
                  ) : (countrySpend.data?.countries.length ?? 0) === 0 ? (
                    <CardBody>
                      <EmptyState>No spend in this window.</EmptyState>
                    </CardBody>
                  ) : (
                    <ul className="flex flex-col gap-1 px-5 py-3">
                      {countrySpend.data!.countries.map((entry) => (
                        <li
                          key={entry.countryCode}
                          className="flex items-baseline gap-2 py-0.5 text-sm"
                        >
                          <Flag countryCode={entry.countryCode} />
                          <span className="text-zinc-300">
                            {countryNameForCode(entry.countryCode)}
                          </span>
                          <span className="ml-auto tabular-nums text-zinc-100">
                            {entry.convertedSpend != null
                              ? formatMoney(entry.convertedSpend, currency)
                              : "—"}
                          </span>
                          <span className="text-xs tabular-nums text-zinc-500">
                            (
                            {entry.convertedSpend != null
                              ? formatMoney(entry.spend, entry.currency)
                              : "rates missing"}
                            )
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              ) : null}
            </div>

            <Card className="flex min-w-0 flex-col border-zinc-700 bg-zinc-850 shadow-[0_8px_24px_rgba(0,0,0,0.5)]">
              <CardHeader
                title="Pending recommendations"
                action={
                  visibleRecommendations.length > 0 ? (
                    <Badge tone="neutral">
                      {visibleRecommendations.length}
                    </Badge>
                  ) : undefined
                }
              />
              {top.isPending ? (
                <CardBody>
                  <Loading />
                </CardBody>
              ) : top.error ? (
                <CardBody>
                  <ErrorState error={top.error} />
                </CardBody>
              ) : visibleRecommendations.length === 0 ? (
                <CardBody>
                  <EmptyState>
                    No pending recommendations for {countryLabel}.
                  </EmptyState>
                </CardBody>
              ) : (
                <ul className="flex flex-col gap-3 px-5 py-4">
                  {[...visibleRecommendations]
                    .sort((a, b) => a.priority - b.priority)
                    .slice(0, 9)
                    .map((r) => (
                      <li
                        key={r.id}
                        className="relative overflow-hidden rounded-md border border-zinc-800 bg-zinc-900 transition-colors hover:border-zinc-600"
                      >
                        <span
                          aria-hidden="true"
                          className={`absolute inset-y-0 left-0 w-1 ${
                            r.priority <= 2 ? "bg-amber-300" : "bg-sky-400"
                          }`}
                        />
                        <Link
                          to="/recommendations/$id"
                          params={{ id: r.id }}
                          className="block p-4 pl-5"
                        >
                          <div className="flex items-center gap-2">
                            <Badge
                              tone={r.priority <= 2 ? "warning" : "neutral"}
                            >
                              P{r.priority}
                            </Badge>
                            <span className="text-xs text-zinc-500">
                              {labelize(r.type)}
                            </span>
                          </div>
                          <p className="mt-1.5 line-clamp-3 text-sm text-zinc-200">
                            {r.rationale}
                          </p>
                          <p className="mt-1.5 text-xs text-zinc-500">
                            <time dateTime={r.createdAt}>
                              Created {formatDateTime(r.createdAt)}
                            </time>
                          </p>
                        </Link>
                      </li>
                    ))}
                </ul>
              )}
              <Link
                to="/recommendations"
                className="mt-auto block border-t border-zinc-800 px-5 py-3 text-center text-sm text-zinc-400 transition-colors hover:text-sky-300"
              >
                View all recommendations →
              </Link>
            </Card>
          </div>

          <Card>
            <CardHeader title="Sync status" />
            <CardBody className="flex flex-col gap-2 text-sm">
              <div className="flex items-center gap-2">
                <span className="text-zinc-500">Amazon connection:</span>
                {status.data ? (
                  <Badge
                    tone={
                      status.data.status === "connected"
                        ? "success"
                        : status.data.status === "reconnect_required"
                          ? "warning"
                          : "danger"
                    }
                  >
                    {status.data.status.replace("_", " ")}
                  </Badge>
                ) : (
                  <span className="text-zinc-500">—</span>
                )}
              </div>
              <FxRatesRow fxRates={freshness.data?.fxRates} />
              {freshness.isPending ? (
                <Loading />
              ) : freshness.error ? (
                <ErrorState error={freshness.error} />
              ) : visibleFreshness.length === 0 ? (
                <p className="text-zinc-500">
                  No sync runs yet for {countryLabel}.
                </p>
              ) : (
                <ul className="flex flex-col gap-2.5">
                  {visibleFreshness.map((f) => {
                    const dataset =
                      f.coverage?.repair === "running" ? "backfill" : f.dataset;
                    const run = latestRunByKey.get(`${f.profileId}:${dataset}`);
                    const gaps = f.coverage?.missing ?? [];
                    const repair = f.coverage?.repair;
                    const noCampaigns =
                      f.dataset === "metrics" &&
                      !f.hasCampaigns &&
                      !gaps.length;
                    const behind =
                      f.dataset === "metrics" &&
                      !noCampaigns &&
                      (gaps.length > 0 ||
                        f.completeThrough === null ||
                        f.completeThrough < expectedThrough);
                    const upToDate =
                      f.dataset === "metrics" &&
                      f.completeThrough !== null &&
                      !behind;
                    return (
                      <li
                        key={`${f.profileId}-${f.dataset}`}
                        className="flex flex-col gap-1"
                      >
                        <div className="flex flex-wrap items-baseline gap-x-2">
                          <span
                            className="flex items-center gap-1.5 text-zinc-300"
                            title={`Amazon profile ${f.profileId}`}
                          >
                            <Flag countryCode={f.countryCode} />
                            {countryNameForCode(f.countryCode)}
                          </span>
                          <span className="text-zinc-400">{f.dataset}</span>
                          {repair === "failed" ? (
                            <Badge tone="danger">Recovery failed</Badge>
                          ) : repair ? (
                            <Badge tone="info">
                              {repair === "running"
                                ? "Recovering reports"
                                : "Recovery queued"}
                            </Badge>
                          ) : null}
                          {repair === "running" ? null : run?.status ===
                              "running" || f.coverage?.active ? (
                            <Badge tone="info">syncing…</Badge>
                          ) : run?.status === "failed" ? (
                            <Badge tone="danger" title={run.error ?? undefined}>
                              failed
                            </Badge>
                          ) : gaps.length ? (
                            <Badge tone="warning">Missing reports</Badge>
                          ) : upToDate ? (
                            <Badge tone="success">up to date</Badge>
                          ) : noCampaigns ? (
                            <Badge tone="neutral">no campaigns</Badge>
                          ) : behind ? (
                            <Badge tone="warning">
                              behind · expecting {formatDate(expectedThrough)}
                            </Badge>
                          ) : null}
                          <span className="ml-auto text-xs text-zinc-500">
                            {f.coverage?.latestMetricDate && gaps.length
                              ? "latest data " +
                                formatDate(f.coverage.latestMetricDate)
                              : f.completeThrough
                                ? `complete through ${formatDate(f.completeThrough)}`
                                : f.lastSuccessAt
                                  ? `last completed ${formatDateTime(f.lastSuccessAt)}`
                                  : "never completed"}
                          </span>
                        </div>
                        {f.coverage && gaps.length > 0 ? (
                          <details className="text-xs text-amber-300">
                            <summary className="cursor-pointer">
                              Missing {formatDate(gaps[0]!.start)}
                              {gaps[0]!.end !== gaps[0]!.start
                                ? " – " + formatDate(gaps[0]!.end)
                                : ""}{" "}
                              · {gaps.length} report{" "}
                              {gaps.length === 1 ? "gap" : "gaps"}
                            </summary>
                            <p>
                              Checked {formatDate(f.coverage.start)} –{" "}
                              {formatDate(f.coverage.end)}
                            </p>
                            {gaps.map((g) => (
                              <p key={g.family + g.start}>
                                {labelize(g.family)} · {formatDate(g.start)} –{" "}
                                {formatDate(g.end)}
                              </p>
                            ))}
                          </details>
                        ) : null}
                        {run?.status === "running" && run.reports.length > 0 ? (
                          <p className="text-xs text-zinc-500">
                            {runProgressText(run)}
                          </p>
                        ) : null}
                        {run?.status === "failed" && run.error ? (
                          <p className="text-xs text-red-400">{run.error}</p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardBody>
          </Card>
        </>
      ) : null}
    </div>
  );
}

/** Progress line for a running sync: "3 of 8 reports complete · Importing Search Terms (…)". */
function runProgressText(run: SyncRunSummary): string {
  const done = run.reports.filter((r) => r.status === "complete").length;
  const current = run.reports.find((r) => r.status !== "complete");
  const base = `${done} of ${run.reports.length} reports complete`;
  return current
    ? `${base} · ${labelize(current.status)} ${labelize(current.reportType)} (${formatDate(current.dateStart)} – ${formatDate(current.dateEnd)})`
    : base;
}

/**
 * Unified daily profitability for the summary's date range, with no selector
 * of its own. All-KDP mode uses actual posting-date royalties minus daily ad
 * spend; ads-only mode uses estimated ad-attributed royalties. The card
 * follows the page's market and product filter, with native currency for one
 * market and converted figures for all markets.
 */
function OverviewKdpDailyProfitCard({
  start,
  end,
  books,
  country,
  countryLabel,
}: {
  start: string;
  end: string;
  books?: string[];
  country: string;
  countryLabel: string;
}) {
  const dailyProfit = useKdpDailyProfit({
    start,
    end,
    books,
    country: country === "all" ? undefined : country,
  });
  return (
    <Card>
      <CardHeader
        title="Daily profitability"
        action={
          dailyProfit.data ? (
            <span className="text-xs text-zinc-500">
              {countryLabel} · in {dailyProfit.data.currency}
            </span>
          ) : undefined
        }
      />
      {dailyProfit.isPending ? (
        <CardBody>
          <Loading />
        </CardBody>
      ) : dailyProfit.error ? (
        <CardBody>
          <ErrorState error={dailyProfit.error} />
        </CardBody>
      ) : dailyProfit.data ? (
        <CardBody>
          <KdpDailyProfitChart data={dailyProfit.data} />
        </CardBody>
      ) : null}
    </Card>
  );
}
