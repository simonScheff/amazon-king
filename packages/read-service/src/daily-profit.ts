import type {
  KdpDailyProfit,
  KdpDailyProfitDay,
  KdpDailyProfitQuery,
} from "@amazon-king/contracts";
import {
  microsFromDecimalString,
  microsToDecimalString,
} from "@amazon-king/optimizer";
import {
  books,
  dashboard,
  coverage,
  fx,
  identity,
  kdpRoyaltyImports,
  kdpSales,
  profiles,
  type Db,
} from "@amazon-king/database";
import { dayList, isoDay, utcToday } from "./date-ranges.js";
import { missingOn } from "./coverage.js";
import { conflict, notFound } from "./errors.js";
import { kdpMarketplacesForCountry } from "./kdp-royalty.js";

/**
 * KDP daily-profit read (GET /api/kdp/daily-profit): per-day profitability
 * over a calendar month (the /kdp-history organic tab) or an explicit day
 * range (the overview card, fed by the page's shared timeframe window). The
 * `books` product filter scopes both the ad side and the KDP side; an
 * optional `country` scopes both to one market, answered in that market's
 * native currency with no conversion (the single-country summary's
 * posture). The all-market view converts every market
 * into the workspace display currency at each date's own
 * fixing (the country=all convention): the ad spend and estimated
 * ad-attributed royalty come from the same converting dashboard queries the
 * overview uses; the real KDP royalty (organic included) is summed from the
 * imported sale transactions by ORDER date, so a sale's royalty lands on the
 * same day as the ad spend and estimate that produced it — royalty posting
 * lags the order by 1–3 days, and posting-date bucketing booked the spend on
 * one day and the money on another (phantom losses at an import's tail,
 * phantom organic windfalls just after). The trade-off: days no longer match
 * the KDP dashboard's own posting-date view (monthly aggregates elsewhere
 * keep it), and an order whose royalty has not posted yet is absent until
 * the next import. The split avoids double counting with
 * organic = max(0, total − ad) — ad click-attribution dates and KDP order
 * dates never align perfectly, the same clamp the sales-mix chart
 * uses.
 * profit = total − spend is real money and needs no book economics; only the
 * ad/organic split does. The separate `postingRoyalty` response sums the same
 * imported transactions by royalty_date and carries their covered-day total,
 * so the UI can reconcile with KDP without mixing that basis into profit.
 * A day only gets KDP figures when an import period covers it
 * (`listKdpImportPeriods`): a report downloaded mid-month ends at its
 * generation date, so later days are unknown (null), not zero-royalty losses;
 * within a covered period, a sale-free day is a real zero.
 */

/** Last day of a first-of-month ISO date ("2026-08-01" → "2026-08-31"). */
function monthEnd(month: string): string {
  const [year, mon] = month.split("-").map(Number);
  return isoDay(new Date(Date.UTC(year!, mon!, 0)));
}

/**
 * Resolve the optional product filter to workspace-owned internal PKs, like
 * the read service's requireBookPks: undefined/empty = no filter, an unknown
 * or foreign book id is a 404.
 */
async function requireBookPks(
  db: Db,
  workspaceId: string,
  bookIds: string[] | undefined,
): Promise<bigint[] | null> {
  if (!bookIds || bookIds.length === 0) return null;
  const pks: bigint[] = [];
  for (const bookId of bookIds) {
    const book = await books.getBook(db, bookId);
    if (!book || book.workspaceId !== workspaceId) {
      throw notFound("Unknown book");
    }
    pks.push(BigInt(book.id));
  }
  return pks;
}

export async function getKdpDailyProfit(
  db: Db,
  workspaceId: string,
  query: KdpDailyProfitQuery,
  now: () => Date,
): Promise<KdpDailyProfit> {
  const today = isoDay(utcToday(now()));
  // Month mode observes the whole calendar month; range mode the explicit
  // window. Either way the end caps at today — future days have no facts.
  const start = query.month ?? query.start!;
  const rangeEnd = query.month ? monthEnd(query.month) : query.end!;
  const end = rangeEnd < today ? rangeEnd : today;
  const bookPks = await requireBookPks(db, workspaceId, query.books);
  // Absent (or "all") is the all-market converted view; a two-letter market
  // answers in that market's native currency.
  const country = query.country ?? "all";
  const all = await profiles.listProfilesByWorkspace(db, workspaceId);
  const enabled = all.filter(
    (p) => p.enabled && (country === "all" || p.countryCode === country),
  );
  const [storedDisplay, latestRateDate] = await Promise.all([
    identity.getWorkspaceDisplayCurrency(db, workspaceId),
    fx.getLatestRateDate(db),
  ]);
  const displayCurrency = storedDisplay ?? "USD";

  if (country === "all" && latestRateDate === null) {
    // Same posture as the all-market summary: never unconverted numbers.
    return {
      start,
      end,
      currency: displayCurrency,
      ratesAvailable: false,
      economicsMissing: false,
      kdpImported: false,
      postingRoyalty: { total: null, daily: [] },
      daily: [],
    };
  }

  const profilePks = enabled.map((p) => p.id);

  const reports = await coverage.load(
    db,
    workspaceId,
    profilePks,
    start,
    end,
    bookPks,
  );
  let currency = displayCurrency;
  let spendByDate: Map<string, number>;
  let adRoyaltyByDate: Map<string, number | null>;
  let kdpByDate: Map<string, number>;
  let postingKdpByDate: Map<string, number>;
  let economicsMissing: boolean;
  const importPeriodsPromise = kdpRoyaltyImports.listKdpImportPeriods(
    db,
    workspaceId,
    { start, end },
  );

  if (country === "all") {
    const [dailyRows, royaltyRows, kdpRows, postingKdpRows] = await Promise.all(
      [
        dashboard.convertedDailySeries(
          db,
          profilePks,
          start,
          end,
          displayCurrency,
          bookPks,
        ),
        dashboard.convertedRoyaltySeries(
          db,
          profilePks,
          start,
          end,
          displayCurrency,
          bookPks,
        ),
        kdpSales.listKdpDailyRoyalty(db, workspaceId, {
          start,
          end,
          bookPks,
          marketplaces: null,
          displayCurrency,
        }),
        kdpSales.listKdpDailyRoyalty(db, workspaceId, {
          start,
          end,
          bookPks,
          marketplaces: null,
          displayCurrency,
          dateBasis: "royalty",
        }),
      ],
    );
    if (
      dailyRows.some((row) => row.ratesMissing) ||
      royaltyRows.some((row) => row.ratesMissing) ||
      kdpRows.some((row) => row.ratesMissing) ||
      postingKdpRows.some((row) => row.ratesMissing)
    ) {
      throw conflict(
        "FX_RATES_INCOMPLETE",
        "Stored exchange rates do not cover every fact in this range yet; the next fx_sync run closes the gap",
      );
    }
    spendByDate = new Map(
      dailyRows.map((row) => [row.date, microsFromDecimalString(row.cost)]),
    );
    adRoyaltyByDate = new Map(
      royaltyRows.map((row) => [
        row.date,
        row.economicsMissing || row.estimatedRoyalty === null
          ? null
          : microsFromDecimalString(row.estimatedRoyalty),
      ]),
    );
    kdpByDate = new Map(
      kdpRows.map((row) => [row.date, microsFromDecimalString(row.royalty)]),
    );
    postingKdpByDate = new Map(
      postingKdpRows.map((row) => [
        row.date,
        microsFromDecimalString(row.royalty),
      ]),
    );
    economicsMissing = royaltyRows.some((row) => row.economicsMissing);
  } else {
    // Single market: native currency, no conversion — the same posture as
    // the single-country dashboard summary. Rows stay per profile × date,
    // merged here after the currency check.
    const [dailyRows, royaltyRows, kdpRows, postingKdpRows] = await Promise.all(
      [
        dashboard.dailySeries(db, profilePks, start, end, bookPks),
        dashboard.overviewRoyaltySeries(db, profilePks, start, end, bookPks),
        kdpSales.listKdpDailyRoyaltyNative(db, workspaceId, {
          start,
          end,
          bookPks,
          marketplaces: kdpMarketplacesForCountry(country),
        }),
        kdpSales.listKdpDailyRoyaltyNative(db, workspaceId, {
          start,
          end,
          bookPks,
          marketplaces: kdpMarketplacesForCountry(country),
          dateBasis: "royalty",
        }),
      ],
    );
    const currencies = new Set(
      [...dailyRows, ...royaltyRows, ...kdpRows, ...postingKdpRows].map(
        (row) => row.currency,
      ),
    );
    if (currencies.size > 1) {
      throw conflict(
        "MIXED_CURRENCY",
        "Profiles use different currencies; refusing to aggregate (plan §9)",
      );
    }
    currency = currencies.values().next().value ?? displayCurrency;
    spendByDate = new Map();
    for (const row of dailyRows) {
      spendByDate.set(
        row.date,
        (spendByDate.get(row.date) ?? 0) + microsFromDecimalString(row.cost),
      );
    }
    adRoyaltyByDate = new Map();
    for (const row of royaltyRows) {
      const existing = adRoyaltyByDate.get(row.date);
      if (row.economicsMissing || row.estimatedRoyalty === null) {
        adRoyaltyByDate.set(row.date, null);
      } else if (existing !== null) {
        adRoyaltyByDate.set(
          row.date,
          (existing ?? 0) + microsFromDecimalString(row.estimatedRoyalty),
        );
      }
    }
    kdpByDate = new Map();
    for (const row of kdpRows) {
      kdpByDate.set(
        row.date,
        (kdpByDate.get(row.date) ?? 0) + microsFromDecimalString(row.royalty),
      );
    }
    postingKdpByDate = new Map();
    for (const row of postingKdpRows) {
      postingKdpByDate.set(
        row.date,
        (postingKdpByDate.get(row.date) ?? 0) +
          microsFromDecimalString(row.royalty),
      );
    }
    economicsMissing = royaltyRows.some((row) => row.economicsMissing);
  }

  const importPeriods = await importPeriodsPromise;
  // Coverage comes from the import periods, not from transaction presence:
  // a report downloaded mid-month ends at its generation date, so days past
  // the latest covered period are unknown — null, not a real zero that would
  // report the day's ad spend as a loss. Within coverage, a day without
  // sales is a real zero.
  const covered = (date: string): boolean =>
    importPeriods.some((period) => period.start <= date && date <= period.end);
  const kdpImported = importPeriods.length > 0;
  const daily: KdpDailyProfitDay[] = dayList(start, end).map((date) => {
    const pending = date === today;
    const { missingSpendMarkets, missingRoyaltyMarkets } = missingOn(
      pending ? [] : reports,
      date,
    );
    const spendStatus = pending
      ? "pending"
      : missingSpendMarkets.length
        ? "missing"
        : "complete";
    const adSpend =
      spendStatus === "complete" ? (spendByDate.get(date) ?? 0) : null;
    const adRoyaltyValue = adRoyaltyByDate.get(date);
    const adRoyalty =
      pending || missingRoyaltyMarkets.length
        ? null
        : adRoyaltyValue === undefined
          ? 0
          : adRoyaltyValue;
    const totalRoyalty = covered(date) ? (kdpByDate.get(date) ?? 0) : null;
    const organicRoyalty =
      totalRoyalty === null || adRoyalty === null
        ? null
        : Math.max(0, totalRoyalty - adRoyalty);
    const profit =
      totalRoyalty === null || adSpend === null ? null : totalRoyalty - adSpend;
    return {
      date,
      spendStatus,
      missingSpendMarkets,
      missingRoyaltyMarkets,
      adSpend: adSpend === null ? null : microsToDecimalString(adSpend),
      adRoyalty: adRoyalty === null ? null : microsToDecimalString(adRoyalty),
      organicRoyalty:
        organicRoyalty === null ? null : microsToDecimalString(organicRoyalty),
      totalRoyalty:
        totalRoyalty === null ? null : microsToDecimalString(totalRoyalty),
      profit: profit === null ? null : microsToDecimalString(profit),
    };
  });

  const postingDaily = dayList(start, end).map((date) => ({
    date,
    royalty: covered(date)
      ? microsToDecimalString(postingKdpByDate.get(date) ?? 0)
      : null,
  }));
  const postingTotal = kdpImported
    ? microsToDecimalString(
        postingDaily.reduce(
          (total, day) => total + microsFromDecimalString(day.royalty ?? "0"),
          0,
        ),
      )
    : null;

  return {
    reportRevisions: Object.fromEntries(
      enabled.map((p) => [
        p.profileId,
        reports.find((r) => r.id === p.id)?.revision ?? "",
      ]),
    ),
    start,
    end,
    currency,
    ratesAvailable: true,
    economicsMissing,
    kdpImported,
    postingRoyalty: { total: postingTotal, daily: postingDaily },
    daily,
  };
}
