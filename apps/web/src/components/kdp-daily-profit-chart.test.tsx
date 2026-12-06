import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { KdpDailyProfit } from "@amazon-king/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDailyProfitPoints,
  KdpDailyProfitChart,
} from "./kdp-daily-profit-chart";

const DATA: KdpDailyProfit = {
  start: "2026-08-01",
  end: "2026-08-03",
  currency: "USD",
  ratesAvailable: true,
  economicsMissing: false,
  kdpImported: true,
  postingRoyalty: {
    total: "20.0000",
    daily: [
      { date: "2026-08-01", royalty: "14.0000" },
      { date: "2026-08-02", royalty: null },
      { date: "2026-08-03", royalty: "6.0000" },
    ],
  },
  daily: [
    {
      date: "2026-08-01",
      adSpend: "10.0000",
      adRoyalty: "6.8000",
      organicRoyalty: "1.2000",
      totalRoyalty: "8.0000",
      profit: "-2.0000",
    },
    {
      date: "2026-08-02",
      adSpend: "4.0000",
      adRoyalty: "0.0000",
      organicRoyalty: null,
      totalRoyalty: null,
      profit: null,
    },
    {
      date: "2026-08-03",
      adSpend: "1.0000",
      adRoyalty: "3.0000",
      organicRoyalty: "7.0000",
      totalRoyalty: "99.0000",
      profit: "99.0000",
    },
  ],
};

afterEach(() => cleanup());

describe("buildDailyProfitPoints", () => {
  it("uses actual posting-date royalties and carries across uncovered days in all-KDP mode", () => {
    const points = buildDailyProfitPoints(DATA, "all");

    expect(points[0]).toMatchObject({
      royalty: 14,
      adSpend: 10,
      profit: 4,
      cumulative: 4,
    });
    expect(points[1]).toMatchObject({
      royalty: null,
      adSpend: 4,
      profit: null,
      cumulative: 4,
    });
    expect(points[2]).toMatchObject({
      royalty: 6,
      adSpend: 1,
      profit: 5,
      cumulative: 9,
    });
  });

  it("uses estimated ad-attributed royalties in ads-only mode", () => {
    const points = buildDailyProfitPoints(DATA, "ads");

    expect(points[0]?.royalty).toBe(6.8);
    expect(points[0]?.profit).toBeCloseTo(-3.2);
    expect(points[0]?.cumulative).toBeCloseTo(-3.2);
    expect(points[1]?.profit).toBe(-4);
    expect(points[1]?.cumulative).toBeCloseTo(-7.2);
    expect(points[2]?.profit).toBe(2);
    expect(points[2]?.cumulative).toBeCloseTo(-5.2);
  });
});

describe("KdpDailyProfitChart", () => {
  it("switches royalty basis, daily profit, and cumulative profit together", () => {
    render(<KdpDailyProfitChart data={DATA} />);

    const allButton = screen.getByRole("button", {
      name: "All KDP royalties",
    });
    const adsButton = screen.getByRole("button", {
      name: "Ads only (estimated)",
    });
    expect(allButton).toHaveAttribute("aria-pressed", "true");
    expect(adsButton).toHaveAttribute("aria-pressed", "false");

    const allTable = screen.getByRole("table", {
      name: "Daily profitability — all KDP royalties",
    });
    expect(within(allTable).getByText("$14.00")).toBeInTheDocument();
    expect(screen.getAllByText("$9.00").length).toBeGreaterThan(0);

    fireEvent.click(adsButton);

    expect(adsButton).toHaveAttribute("aria-pressed", "true");
    expect(allButton).toHaveAttribute("aria-pressed", "false");
    const adsTable = screen.getByRole("table", {
      name: "Daily profitability — ads only (estimated)",
    });
    expect(within(adsTable).getByText("$6.80")).toBeInTheDocument();
    expect(screen.getAllByText("-$5.20").length).toBeGreaterThan(0);
    expect(
      screen.getByText(/Organic royalties are excluded/),
    ).toBeInTheDocument();
  });
});
