import type {
  CountrySpend,
  DashboardSummary,
  DataFreshness,
  FxRatesStatus,
  Recommendation,
} from "@amazon-king/contracts";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatDateTime } from "../lib/format";
import { OverviewPage } from "./overview";

const createdAt = "2026-08-13T02:01:00.000Z";

const recommendation: Recommendation = {
  id: "rec-1",
  type: "cannibalization_conflict",
  state: "pending",
  priority: 2,
  profileId: "profile-us",
  campaignId: null,
  campaign: null,
  adGroupId: null,
  targetId: null,
  searchTerm: "tractor colouring book",
  currentValue: null,
  proposedValue: null,
  rationale: "The same term is spending in two campaigns.",
  confidence: 0.5,
  evidenceWindow: { start: "2026-06-14", end: "2026-08-12" },
  dataFreshness: "2026-08-13T02:01:00.000Z",
  ruleVersion: "cannibalization_conflict@2",
  expiresAt: "2026-08-16T02:01:00.000Z",
  createdAt,
};

const emptyTotals = {
  impressions: 0,
  clicks: 0,
  cost: "0.0000",
  sales: "0.0000",
  orders: 0,
  units: 0,
  acos: null,
  estimatedRoyalty: null,
  estimatedAdProfit: null,
};

const fxUpToDate: FxRatesStatus = {
  latestRateDate: "2026-08-20",
  lastRunState: "succeeded",
  lastRunAt: "2026-08-20T17:01:00.000Z",
  lastError: null,
  stale: false,
};

const dailyProfit = {
  start: "2026-07-22",
  end: "2026-08-20",
  currency: "USD",
  ratesAvailable: true,
  economicsMissing: false,
  kdpImported: true,
  postingRoyalty: {
    total: "8.0000",
    daily: [{ date: "2026-08-25", royalty: "8.0000" }],
  },
  daily: [
    {
      date: "2026-08-20",
      spendStatus: "complete" as const,
      missingSpendMarkets: [],
      missingRoyaltyMarkets: [],
      adSpend: "10.0000",
      adRoyalty: "6.8000",
      organicRoyalty: "1.2000",
      totalRoyalty: "8.0000",
      profit: "-2.0000",
    },
  ],
};

const mocks = vi.hoisted(() => ({
  search: {} as Record<string, unknown>,
  currency: "USD",
  ratesAvailable: true,
  dailyProfitParams: undefined as unknown,
  fxRates: undefined as FxRatesStatus | undefined,
  freshnessProfiles: [] as DataFreshness[],
  countrySpend: undefined as CountrySpend | undefined,
  summaryRequest: undefined as { days: unknown; country: unknown } | undefined,
  summary: {} as Partial<DashboardSummary>,
  saveSettings: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
  useNavigate: () => vi.fn(),
  useSearch: () => mocks.search,
}));

vi.mock("../api/endpoints", () => ({
  useAmazonStatus: () => ({ data: { status: "connected" } }),
  useDashboardSummary: (days: unknown, country: unknown) => {
    mocks.summaryRequest = { days, country };
    return {
      isPending: false,
      error: null,
      data: {
        dateRange: { start: "2026-07-22", end: "2026-08-20" },
        currency: mocks.currency,
        ratesAvailable: mocks.ratesAvailable,
        totals: emptyTotals,
        previous: {
          dateRange: { start: "2026-06-22", end: "2026-07-21" },
          totals: emptyTotals,
        },
        economicsMissing: true,
        dataCurrentThrough: "2026-08-20T12:00:00.000Z",
        daily: [],
        ...mocks.summary,
      },
    };
  },
  useDataFreshness: () => ({
    isPending: false,
    error: null,
    data: { profiles: mocks.freshnessProfiles, fxRates: mocks.fxRates },
  }),
  useSyncRuns: () => ({ data: [] }),
  useProfiles: () => ({
    isPending: false,
    error: null,
    data: [
      {
        profileId: "profile-us",
        accountId: "account-1",
        region: "NA",
        countryCode: "US",
        currencyCode: "USD",
        timezone: null,
        accountType: null,
        enabled: true,
        writeEnabled: false,
      },
    ],
  }),
  useRecommendations: () => ({
    isPending: false,
    error: null,
    data: [recommendation],
  }),
  useSearchTerms: () => ({ isPending: false, error: null, data: [] }),
  useCampaigns: () => ({ isPending: false, error: null, data: [] }),
  useBooks: () => ({ data: [] }),
  useCountrySpend: () => ({
    isPending: false,
    error: null,
    data: mocks.countrySpend,
  }),
  useKdpDailyProfit: (params: unknown) => {
    mocks.dailyProfitParams = params;
    return { isPending: false, error: null, data: dailyProfit };
  },
  useUpdateWorkspaceSettings: () => ({
    isPending: false,
    mutate: mocks.saveSettings,
  }),
}));

vi.mock("../components/performance-trend-chart", () => ({
  PerformanceTrendChart: () => <div data-testid="trend-chart" />,
  TREND_SERIES_COLORS: {
    spend: "#fff",
    sales: "#fff",
    royalty: "#fff",
    orders: "#fff",
    acos: "#fff",
    profit: "#fff",
  },
}));

beforeEach(() => {
  mocks.search = {};
  mocks.currency = "USD";
  mocks.ratesAvailable = true;
  mocks.fxRates = fxUpToDate;
  mocks.freshnessProfiles = [];
  mocks.countrySpend = undefined;
  mocks.summaryRequest = undefined;
  mocks.summary = {};
  mocks.saveSettings.mockReset();
});

afterEach(() => cleanup());

describe("OverviewPage report coverage", () => {
  const totals = {
    ...emptyTotals,
    cost: "12.0000",
    sales: "40.0000",
    orders: 2,
    units: 2,
    acos: 0.3,
    estimatedRoyalty: "18.0000",
    estimatedAdProfit: "6.0000",
  };
  const previous = {
    dateRange: { start: "2026-06-22", end: "2026-07-21" },
    totals,
  };
  const gap = {
    date: "2026-08-12",
    missingSpendMarkets: ["US"],
    missingRoyaltyMarkets: [],
  };
  const card = (name: RegExp) => screen.getByRole("button", { name });

  it("marks partial campaign totals and hides unreliable KPIs and changes", () => {
    mocks.summary = {
      totals: { ...totals, acos: null, estimatedAdProfit: null },
      previous,
      economicsMissing: false,
      missingAdDays: [gap],
    };
    render(<OverviewPage />);
    expect(card(/^Spend Partial/)).toHaveTextContent("$12.00");
    expect(card(/^Sales Partial/)).toHaveTextContent("$40.00");
    expect(card(/^Orders Partial/)).toHaveTextContent("2");
    expect(card(/^ACoS/)).toHaveTextContent("reports missing");
    expect(card(/^Est. ad profit/)).toHaveTextContent("reports missing");
    expect(card(/^Est. royalty/)).toHaveTextContent("$18.00");
    expect(screen.getAllByText(/vs previous MTD/)).toHaveLength(1);
    expect(screen.queryByText(/economics missing/)).not.toBeInTheDocument();
  });

  it("retains campaign comparisons for a missing advertised-product report", () => {
    mocks.summary = {
      totals: { ...totals, estimatedRoyalty: null, estimatedAdProfit: null },
      previous,
      economicsMissing: false,
      missingAdDays: [
        { ...gap, missingSpendMarkets: [], missingRoyaltyMarkets: ["US"] },
      ],
    };
    render(<OverviewPage />);
    expect(card(/^ACoS/)).toHaveTextContent("30.0%");
    expect(screen.getAllByText(/vs previous MTD/)).toHaveLength(4);
    expect(screen.getAllByText("reports missing")).toHaveLength(2);
    expect(screen.queryByText("Partial")).not.toBeInTheDocument();
  });

  it("hides changes against a partial baseline without hiding current totals", () => {
    mocks.summary = {
      totals,
      economicsMissing: false,
      missingAdDays: [],
      previous: {
        ...previous,
        totals: {
          ...totals,
          acos: null,
          estimatedAdProfit: null,
          estimatedRoyalty: null,
        },
        missingAdDays: [
          { ...gap, date: "2026-07-12", missingRoyaltyMarkets: ["US"] },
        ],
      },
    };
    render(<OverviewPage />);
    expect(
      screen.getByText(/comparison period has missing ad reports/),
    ).toBeInTheDocument();
    expect(card(/^Est. ad profit/)).toHaveTextContent("$6.00");
    expect(card(/^ACoS/)).toHaveTextContent("30.0%");
    expect(screen.queryByText(/vs previous MTD/)).not.toBeInTheDocument();
    expect(screen.queryByText("Partial")).not.toBeInTheDocument();
  });
});

describe("OverviewPage pending recommendations", () => {
  it("shows when each pending finding was created", () => {
    render(<OverviewPage />);

    expect(
      screen.getByText(`Created ${formatDateTime(createdAt)}`),
    ).toBeInTheDocument();
  });
});

describe("OverviewPage default view", () => {
  it("lands on MTD across all markets when rates are synced and no params are given", () => {
    render(<OverviewPage />);

    expect(mocks.summaryRequest).toEqual({ days: "mtd", country: "all" });
    expect(screen.getByRole("button", { name: "Country" })).toHaveTextContent(
      "All markets",
    );
  });

  it("falls back to the US market when rates have never been synced", () => {
    mocks.fxRates = {
      latestRateDate: null,
      lastRunState: "never_run",
      lastRunAt: null,
      lastError: null,
      stale: true,
    };
    render(<OverviewPage />);

    expect(mocks.summaryRequest).toEqual({ days: "mtd", country: "US" });
  });

  it("honors explicit search params over the defaults", () => {
    mocks.search = { country: "US", days: 7 };
    render(<OverviewPage />);

    expect(mocks.summaryRequest).toEqual({ days: 7, country: "US" });
  });

  it("renders the unified profitability card for the summary's date range", () => {
    render(<OverviewPage />);

    // No own selector: the card follows the page window (the summary's
    // resolved dateRange), the market selector, and the product filter.
    expect(screen.getByText("Daily profitability")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "All KDP royalties" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Ads only (estimated)" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Daily profit — ads + organic"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("KDP royalties — posting date"),
    ).not.toBeInTheDocument();
    expect(mocks.dailyProfitParams).toEqual({
      start: "2026-07-22",
      end: "2026-08-20",
    });
    expect(screen.getAllByText(/All markets · in USD/).length).toBeGreaterThan(
      0,
    );
  });

  it("scopes the KDP daily-profit card to the selected market and books", () => {
    mocks.search = { country: "US", books: ["7"] };
    render(<OverviewPage />);

    expect(mocks.dailyProfitParams).toEqual({
      start: "2026-07-22",
      end: "2026-08-20",
      books: ["7"],
      country: "US",
    });
    expect(
      screen.getAllByText(/United States · in USD/).length,
    ).toBeGreaterThan(0);
  });
});

describe("OverviewPage FX rates row", () => {
  it("shows up-to-date rates with their coverage date", () => {
    render(<OverviewPage />);

    expect(screen.getByText("FX rates:")).toBeInTheDocument();
    expect(
      screen.getByText("up to date through Aug 20, 2026"),
    ).toBeInTheDocument();
  });

  it("warns when the stored rates are stale", () => {
    mocks.fxRates = {
      ...fxUpToDate,
      latestRateDate: "2026-08-14",
      stale: true,
    };
    render(<OverviewPage />);

    expect(
      screen.getByText("stale · rates through Aug 14, 2026"),
    ).toBeInTheDocument();
  });

  it("shows a truncated error when the last sync failed", () => {
    mocks.fxRates = {
      latestRateDate: "2026-08-19",
      lastRunState: "failed",
      lastRunAt: "2026-08-20T17:01:00.000Z",
      lastError: `Frankfurter rates request failed: ${"x".repeat(200)}`,
      stale: true,
    };
    render(<OverviewPage />);

    expect(screen.getByText("sync failed")).toBeInTheDocument();
    const error = screen.getByText(/Frankfurter rates request failed/);
    expect(error.textContent!.length).toBeLessThanOrEqual(141);
    expect(error.textContent).toMatch(/…$/);
  });

  it("shows syncing while a run is active", () => {
    mocks.fxRates = { ...fxUpToDate, lastRunState: "running" };
    render(<OverviewPage />);

    expect(screen.getByText("syncing…")).toBeInTheDocument();
  });

  it("shows not synced yet before the first run", () => {
    mocks.fxRates = {
      latestRateDate: null,
      lastRunState: "never_run",
      lastRunAt: null,
      lastError: null,
      stale: true,
    };
    render(<OverviewPage />);

    expect(screen.getByText("not synced yet")).toBeInTheDocument();
  });
});

describe("OverviewPage sync status", () => {
  const structureRow: DataFreshness = {
    profileId: "profile-us",
    countryCode: "US",
    dataset: "structure",
    lastSuccessAt: "2026-08-21T06:54:00.000Z",
    completeThrough: null,
    hasCampaigns: true,
  };
  const metricsRow: DataFreshness = { ...structureRow, dataset: "metrics" };
  // Mirrors the overview's expectation: metrics syncs target yesterday.
  const yesterday = new Date(Date.now() - 86_400_000)
    .toISOString()
    .slice(0, 10);

  it("labels rows with the market name, keeping the profile id in a tooltip", () => {
    mocks.freshnessProfiles = [
      structureRow,
      { ...metricsRow, completeThrough: yesterday },
    ];
    render(<OverviewPage />);

    const labels = screen.getAllByTitle("Amazon profile profile-us");
    expect(labels).toHaveLength(2);
    for (const label of labels) {
      expect(label).toHaveTextContent("United States");
    }
    // The bare Amazon profile id is no longer rendered as row text.
    expect(screen.queryByText("profile-us")).toBeNull();
  });

  it("does not show a newer metric as proof of complete historical coverage", () => {
    mocks.freshnessProfiles = [
      {
        ...metricsRow,
        completeThrough: "2026-12-18",
        coverage: {
          start: "2026-11-01",
          end: "2026-12-30",
          latestMetricDate: "2026-12-30",
          revision: "42",
          active: true,
          repair: "running",
          missing: [
            { start: "2026-12-19", end: "2026-12-29", family: "spCampaigns" },
          ],
        },
      },
    ];
    render(<OverviewPage />);
    expect(screen.getByText("Recovering reports")).toBeInTheDocument();
    expect(
      screen.getByText(/Missing Dec 19, 2026 – Dec 29, 2026/),
    ).toBeInTheDocument();
    expect(screen.queryByText("up to date")).toBeNull();
  });
  it("shows up to date when metrics are complete through yesterday", () => {
    mocks.freshnessProfiles = [{ ...metricsRow, completeThrough: yesterday }];
    render(<OverviewPage />);

    expect(screen.getByText("up to date")).toBeInTheDocument();
    expect(screen.getByText(/complete through/)).toBeInTheDocument();
  });

  it("warns when a profile with campaigns lags behind", () => {
    mocks.freshnessProfiles = [
      { ...metricsRow, completeThrough: "2026-08-01" },
    ];
    render(<OverviewPage />);

    expect(screen.getByText(/behind · expecting/)).toBeInTheDocument();
    expect(screen.queryByText("no campaigns")).toBeNull();
  });

  it("shows no campaigns instead of behind for profiles that never advertised", () => {
    mocks.freshnessProfiles = [{ ...metricsRow, hasCampaigns: false }];
    render(<OverviewPage />);

    expect(screen.getByText("no campaigns")).toBeInTheDocument();
    expect(screen.queryByText(/behind/)).toBeNull();
  });
});

describe("OverviewPage all-market view", () => {
  beforeEach(() => {
    mocks.search = { country: "all" };
    mocks.currency = "EUR";
  });

  it("renders All markets with figures in the display currency", () => {
    render(<OverviewPage />);

    const trigger = screen.getByRole("button", { name: "Country" });
    expect(trigger).toHaveTextContent("All markets");
    expect(trigger.querySelector(".fi")).toBeNull();
    expect(screen.getByText(/all figures in EUR/)).toBeInTheDocument();
    // KPI money is formatted in the display currency, not a market's.
    expect(screen.getAllByText("€0.00").length).toBeGreaterThan(0);
    expect(screen.getByLabelText("Display currency")).toBeInTheDocument();
  });

  it("lists per-market spend converted with the native amount secondary", () => {
    mocks.countrySpend = {
      dateRange: { start: "2026-07-22", end: "2026-08-20" },
      currency: "EUR",
      countries: [
        {
          countryCode: "US",
          currency: "USD",
          spend: "11.0000",
          convertedSpend: "10.0000",
        },
        {
          countryCode: "JP",
          currency: "JPY",
          spend: "1500.0000",
          convertedSpend: null,
        },
      ],
    };
    render(<OverviewPage />);

    expect(screen.getByText("Spend by market")).toBeInTheDocument();
    expect(screen.getByText("€10.00")).toBeInTheDocument();
    expect(screen.getByText("($11.00)")).toBeInTheDocument();
    // Rates do not cover this market: never a silently unconverted number.
    expect(screen.getByText("(rates missing)")).toBeInTheDocument();
  });

  it("saves a new display currency through the workspace settings mutation", () => {
    render(<OverviewPage />);

    fireEvent.change(screen.getByLabelText("Display currency"), {
      target: { value: "GBP" },
    });

    expect(mocks.saveSettings).toHaveBeenCalledWith(
      { displayCurrency: "GBP" },
      expect.objectContaining({ onError: expect.any(Function) }),
    );
  });
});

describe("OverviewPage all-markets gating", () => {
  it("disables the All markets option with an explanation when rates are unavailable", () => {
    mocks.ratesAvailable = false;
    render(<OverviewPage />);

    fireEvent.click(screen.getByRole("button", { name: "Country" }));
    const option = screen
      .getByRole("option", { name: /All markets/ })
      .querySelector("button")!;
    expect(option).toBeDisabled();
    expect(option).toHaveAttribute(
      "title",
      "Exchange rates not synced yet — see Sync status below",
    );
  });

  it("enables the All markets option when rates are available", () => {
    render(<OverviewPage />);

    fireEvent.click(screen.getByRole("button", { name: "Country" }));
    expect(
      screen
        .getByRole("option", { name: /All markets/ })
        .querySelector("button")!,
    ).toBeEnabled();
  });
});
