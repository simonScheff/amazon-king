import { describe, expect, it } from "vitest";
import type { ReadServiceConfig as ApiConfig } from "./types.js";
import { createReadService } from "./read.js";
import { FakeDb } from "@amazon-king/database/testing";

/**
 * KDP daily profit (GET /api/kdp/daily-profit): per-day profitability over a
 * month or an explicit day range — real KDP royalty per ORDER date (so a
 * sale's money lands next to the ad spend and estimated ad royalty that
 * produced it; posting lags 1–3 days behind the order) next to the estimated
 * ad-attributed royalty and the ad spend, all markets converted per day into
 * the display currency. Runs the real read service against the
 * SQL-matching FakeDb.
 */

const NOW = new Date("2026-08-15T12:00:00.000Z"); // Saturday

function setup(now: Date = NOW) {
  const db = new FakeDb();
  db.seedWorkspace();
  db.seedUser("owner@example.com");
  const connection = db.seedConnection();
  db.seedProfile({
    id: "profile-us",
    connection_id: connection.id,
    profile_id: "amazon-us",
    country_code: "US",
    currency_code: "USD",
  });
  db.seedProfile({
    id: "profile-de",
    connection_id: connection.id,
    profile_id: "amazon-de",
    region: "EU",
    country_code: "DE",
    currency_code: "EUR",
  });
  for (const id of ["profile-us", "profile-de"])
    db.seedCoverage(id, "2026-07-01", "2026-08-15");
  const service = createReadService({
    db: db as never,
    config: { killSwitch: false } as ApiConfig,
    logger: {} as never,
    now: () => now,
  });
  return { db, service };
}

/** One linked US book with economics and an ad, for the estimated ad royalty. */
function seedUsBook(db: FakeDb): void {
  db.seedBook({ id: "7", workspace_id: "1", title: "Tractor" });
  db.seedBookProfileLink({
    book_id: "7",
    profile_id: "profile-us",
    marketplace_asin: "B0TRCUS001",
  });
  db.seedBookEconomics({
    book_id: "7",
    profile_id: "profile-us",
    effective_from: "2026-01-01",
    currency: "USD",
    estimated_royalty_per_sale: "3.4000",
  });
  db.seedAd({
    id: "a1",
    profile_id: "profile-us",
    amazon_ad_id: "ad-1",
    asin: "B0TRCUS001",
  });
}

/** Friday EUR fixing (USD pivot); weekend dates fall back to it. */
function seedEurRate(db: FakeDb): void {
  db.seedFxRate({
    rate_date: "2026-08-14",
    quote_currency: "EUR",
    rate: "0.8000",
  });
}

function dayOf(
  result: Awaited<
    ReturnType<ReturnType<typeof setup>["service"]["kdpDailyProfit"]>
  >,
  date: string,
) {
  const day = result.daily.find((entry) => entry.date === date);
  expect(day, `day ${date}`).toBeDefined();
  return day!;
}

describe("kdp daily profit", () => {
  it("excludes whole days through staggered four-market recovery and distinguishes a real zero", async () => {
    const { db, service } = setup(new Date("2026-12-31T14:00Z"));
    db.tables.amazonProfiles[1]!.country_code = "AU";
    db.seedProfile({
      id: "profile-ca",
      profile_id: "amazon-ca",
      country_code: "CA",
      connection_id: db.tables.amazonConnections[0]!.id,
    });
    db.seedProfile({
      id: "profile-uk",
      profile_id: "amazon-uk",
      country_code: "UK",
      connection_id: db.tables.amazonConnections[0]!.id,
    });
    seedEurRate(db);
    db.seedKdpRoyaltyImport({
      period_start: "2026-12-01",
      period_end: "2026-12-30",
    });
    db.seedKdpSaleTransaction({
      order_date: "2026-12-26",
      royalty_date: "2026-12-26",
      royalty: "8.0000",
    });
    for (const p of db.tables.amazonProfiles) {
      db.seedCoverage(String(p.id), "2026-11-01", "2026-12-18");
      db.seedCoverage(String(p.id), "2026-12-30", "2026-12-30");
    }
    const read = (country = "all") =>
      service.kdpDailyProfit("1", {
        start: "2026-12-02",
        end: "2026-12-31",
        country,
        books: undefined,
      });
    const initial = await read();
    expect(initial.daily.filter((d) => d.profit !== null)).toHaveLength(18);
    expect(
      initial.daily.filter((d) => d.spendStatus === "missing"),
    ).toHaveLength(11);
    expect(initial.daily.at(-1)?.spendStatus).toBe("pending");
    expect(dayOf(initial, "2026-12-26")).toMatchObject({
      adSpend: null,
      profit: null,
      totalRoyalty: "8.0000",
      missingSpendMarkets: ["AU", "CA", "UK", "US"],
    });
    db.seedCoverage("profile-us", "2026-12-19", "2026-12-29");
    db.seedCoverage("profile-de", "2026-12-19", "2026-12-29");
    db.seedCampaignMetric({
      profile_id: "profile-us",
      metric_date: "2026-12-26",
      cost: "2.0000",
    });
    expect(dayOf(await read(), "2026-12-26").missingSpendMarkets).toEqual([
      "CA",
      "UK",
    ]);
    expect(dayOf(await read("US"), "2026-12-26").adSpend).toBe("2.0000");
    db.seedCoverage("profile-ca", "2026-12-19", "2026-12-29");
    expect(dayOf(await read(), "2026-12-26").missingSpendMarkets).toEqual([
      "UK",
    ]);
    db.seedCoverage("profile-uk", "2026-12-19", "2026-12-29", ["spCampaigns"]);
    const final = await read();
    expect(final.daily.filter((d) => d.profit !== null)).toHaveLength(29);
    expect(dayOf(final, "2026-12-26")).toMatchObject({
      profit: "6.0000",
      adSpend: "2.0000",
      adRoyalty: null,
      missingRoyaltyMarkets: ["UK"],
    });
    expect(dayOf(final, "2026-12-25").adSpend).toBe("0.0000");
  });
  it("retains older gaps in the selected window even outside automatic recovery", async () => {
    const { db, service } = setup(new Date("2026-12-31T00:00Z"));
    db.seedCoverage("profile-us", "2026-11-01", "2026-12-30");
    const result = await service.kdpDailyProfit("1", {
      country: "US",
      start: "2026-10-31",
      end: "2026-11-01",
      books: undefined,
    });
    expect(result.daily.map((d) => d.spendStatus)).toEqual([
      "missing",
      "complete",
    ]);
    expect(
      (await service.dataFreshness("1")).profiles.find(
        (p) => p.countryCode === "US" && p.dataset === "metrics",
      )?.coverage?.missing,
    ).toEqual([]);
  });
  it("merges ad spend, estimated ad royalty, and real KDP royalty per day", async () => {
    const { db, service } = setup();
    seedUsBook(db);
    seedEurRate(db);
    // 2026-08-13 (US orders, royalty posted 08-14): 5.00 + 3.00 = 8.00 real
    // royalty on the ORDER day, no ad facts → organic the full 8.00.
    db.seedKdpSaleTransaction({
      book_id: "7",
      profile_id: "profile-us",
      order_date: "2026-08-13",
      royalty_date: "2026-08-14",
      royalty: "5.00",
    });
    db.seedKdpSaleTransaction({
      book_id: "7",
      profile_id: "profile-us",
      order_date: "2026-08-13",
      royalty_date: "2026-08-14",
      royalty: "3.00",
    });
    // 2026-08-14 (US): 10 USD spend; 2 copies x 3.40 = 6.80 estimated ad
    // royalty; the DE order (8 EUR → 10.00 USD at Friday's fixing, royalty
    // posted 08-15) lands here → organic 3.20, profit 0.00.
    db.seedCampaignMetric({
      profile_id: "profile-us",
      metric_date: "2026-08-14",
      cost: "10.0000",
    });
    db.seedAdvertisedProductMetric({
      profile_id: "profile-us",
      ad_id: "ad-1",
      metric_date: "2026-08-14",
      units_sold_clicks14d: 2,
      purchases14d: 1,
    });
    db.seedKdpSaleTransaction({
      book_id: null,
      profile_id: null,
      marketplace: "Amazon.de",
      order_date: "2026-08-14",
      royalty_date: "2026-08-15",
      royalty: "8.00",
      currency: "EUR",
    });
    // Today is incomplete even if early facts exist.
    db.seedCampaignMetric({
      profile_id: "profile-de",
      metric_date: "2026-08-15",
      cost: "10.0000",
      currency: "EUR",
    });

    const result = await service.kdpDailyProfit("1", {
      books: undefined,
      month: "2026-08-01",
    });

    expect(result.start).toBe("2026-08-01");
    expect(result.end).toBe("2026-08-15");
    expect(result.currency).toBe("USD");
    expect(result.ratesAvailable).toBe(true);
    expect(result.economicsMissing).toBe(false);
    expect(result.kdpImported).toBe(true);
    // Current month is capped at today (the 15th), zero-filled from the 1st.
    expect(result.daily).toHaveLength(15);
    expect(dayOf(result, "2026-08-13")).toEqual({
      date: "2026-08-13",
      spendStatus: "complete" as const,
      missingSpendMarkets: [],
      missingRoyaltyMarkets: [],
      adSpend: "0.0000",
      adRoyalty: "0.0000",
      organicRoyalty: "8.0000",
      totalRoyalty: "8.0000",
      profit: "8.0000",
    });
    expect(dayOf(result, "2026-08-14")).toEqual({
      date: "2026-08-14",
      spendStatus: "complete" as const,
      missingSpendMarkets: [],
      missingRoyaltyMarkets: [],
      adSpend: "10.0000",
      adRoyalty: "6.8000",
      organicRoyalty: "3.2000",
      totalRoyalty: "10.0000",
      profit: "0.0000",
    });
    expect(dayOf(result, "2026-08-15")).toEqual({
      date: "2026-08-15",
      spendStatus: "pending",
      missingSpendMarkets: [],
      missingRoyaltyMarkets: [],
      adSpend: null,
      adRoyalty: null,
      organicRoyalty: null,
      totalRoyalty: "0.0000",
      profit: null,
    });
    expect(dayOf(result, "2026-08-01")).toEqual({
      date: "2026-08-01",
      spendStatus: "complete" as const,
      missingSpendMarkets: [],
      missingRoyaltyMarkets: [],
      adSpend: "0.0000",
      adRoyalty: "0.0000",
      organicRoyalty: "0.0000",
      totalRoyalty: "0.0000",
      profit: "0.0000",
    });
  });

  it("clamps organic at zero when the ad estimate exceeds the KDP total", async () => {
    const { db, service } = setup();
    seedUsBook(db);
    seedEurRate(db);
    db.seedAdvertisedProductMetric({
      profile_id: "profile-us",
      ad_id: "ad-1",
      metric_date: "2026-08-14",
      units_sold_clicks14d: 3,
      purchases14d: 2,
    });
    db.seedKdpSaleTransaction({
      book_id: "7",
      order_date: "2026-08-14",
      royalty_date: "2026-08-15",
      royalty: "8.00",
    });

    const result = await service.kdpDailyProfit("1", {
      books: undefined,
      month: "2026-08-01",
    });

    // Ad estimate 3 × 3.40 = 10.20 > 8.00 real — attribution windows never
    // align perfectly, so organic clamps to zero like the sales-mix chart.
    // The royalty counts on the order day (the 14th), not the 15th posting.
    expect(dayOf(result, "2026-08-14")).toMatchObject({
      adRoyalty: "10.2000",
      organicRoyalty: "0.0000",
      totalRoyalty: "8.0000",
      profit: "8.0000",
    });
    expect(dayOf(result, "2026-08-15").totalRoyalty).toBe("0.0000");
  });

  it("keeps order-date profit separate from posting-date royalties", async () => {
    const { db, service } = setup();
    seedUsBook(db);
    seedEurRate(db);
    // Ordered in July, royalty posted in August: the chart counts the money
    // on the ORDER day (July 31st), next to the spend that produced it —
    // unlike the KDP dashboard's own posting-date view.
    db.seedKdpRoyaltyImport({
      period_start: "2026-07-01",
      period_end: "2026-07-31",
    });
    db.seedKdpSaleTransaction({
      book_id: "7",
      profile_id: "profile-us",
      order_date: "2026-07-31",
      royalty_date: "2026-08-02",
      royalty: "3.43",
    });

    // July: covered by the July import; the order day carries the royalty.
    const july = await service.kdpDailyProfit("1", {
      books: undefined,
      month: "2026-07-01",
    });
    expect(july.kdpImported).toBe(true);
    expect(dayOf(july, "2026-07-31")).toMatchObject({
      totalRoyalty: "3.4300",
      organicRoyalty: "3.4300",
      profit: "3.4300",
    });

    // August: the posting month has no orders, so the 2nd is a real zero
    // (the FakeDb auto-seeds an August import with the transaction).
    const august = await service.kdpDailyProfit("1", {
      books: undefined,
      month: "2026-08-01",
    });
    expect(august.kdpImported).toBe(true);
    expect(dayOf(august, "2026-08-02").totalRoyalty).toBe("0.0000");
    expect(august.postingRoyalty.total).toBe("3.4300");
    expect(
      august.postingRoyalty.daily.find((day) => day.date === "2026-08-02"),
    ).toEqual({ date: "2026-08-02", royalty: "3.4300" });
    expect(july.postingRoyalty.total).toBe("0.0000");
  });

  it("reports an unimported month with null KDP figures", async () => {
    const { db, service } = setup();
    seedUsBook(db);
    seedEurRate(db);
    db.seedCampaignMetric({
      profile_id: "profile-us",
      metric_date: "2026-07-10",
      cost: "4.0000",
    });

    const result = await service.kdpDailyProfit("1", {
      books: undefined,
      month: "2026-07-01",
    });

    expect(result.kdpImported).toBe(false);
    // A past month is returned in full.
    expect(result.daily).toHaveLength(31);
    expect(dayOf(result, "2026-07-10")).toEqual({
      date: "2026-07-10",
      spendStatus: "complete" as const,
      missingSpendMarkets: [],
      missingRoyaltyMarkets: [],
      adSpend: "4.0000",
      adRoyalty: "0.0000",
      organicRoyalty: null,
      totalRoyalty: null,
      profit: null,
    });
  });

  it("hides the ad/organic split when economics are missing but keeps real profit", async () => {
    const { db, service } = setup();
    seedUsBook(db);
    seedEurRate(db);
    // A DE ad with a linked book but no economics row for the marketplace.
    db.seedBookProfileLink({
      book_id: "7",
      profile_id: "profile-de",
      marketplace_asin: "B0TRCDE001",
    });
    db.seedAd({
      id: "a2",
      profile_id: "profile-de",
      amazon_ad_id: "ad-de",
      asin: "B0TRCDE001",
    });
    db.seedAdvertisedProductMetric({
      profile_id: "profile-de",
      ad_id: "ad-de",
      metric_date: "2026-08-14",
      units_sold_clicks14d: 0,
      purchases14d: 1,
      currency: "EUR",
    });
    db.seedCampaignMetric({
      profile_id: "profile-de",
      metric_date: "2026-08-14",
      cost: "4.0000",
      currency: "EUR",
    });
    db.seedKdpSaleTransaction({
      book_id: "7",
      order_date: "2026-08-14",
      royalty_date: "2026-08-14",
      royalty: "6.00",
    });

    const result = await service.kdpDailyProfit("1", {
      books: undefined,
      month: "2026-08-01",
    });

    expect(result.economicsMissing).toBe(true);
    expect(dayOf(result, "2026-08-14")).toEqual({
      date: "2026-08-14",
      spendStatus: "complete" as const,
      missingSpendMarkets: [],
      missingRoyaltyMarkets: [],
      adSpend: "5.0000",
      adRoyalty: null,
      organicRoyalty: null,
      totalRoyalty: "6.0000",
      profit: "1.0000",
    });
  });

  it("filters the KDP side and the ad side by book", async () => {
    const { db, service } = setup();
    seedUsBook(db);
    seedEurRate(db);
    db.seedBook({ id: "8", workspace_id: "1", title: "Other" });
    db.seedKdpSaleTransaction({
      book_id: "7",
      order_date: "2026-08-14",
      royalty_date: "2026-08-15",
      royalty: "5.00",
    });
    db.seedKdpSaleTransaction({
      book_id: "8",
      order_date: "2026-08-14",
      royalty_date: "2026-08-15",
      royalty: "3.00",
    });
    db.seedKdpSaleTransaction({
      book_id: null,
      profile_id: null,
      order_date: "2026-08-14",
      royalty_date: "2026-08-15",
      royalty: "2.00",
    });

    const all = await service.kdpDailyProfit("1", {
      books: undefined,
      month: "2026-08-01",
    });
    expect(dayOf(all, "2026-08-14").totalRoyalty).toBe("10.0000");

    const filtered = await service.kdpDailyProfit("1", {
      month: "2026-08-01",
      books: ["7"],
    });
    expect(dayOf(filtered, "2026-08-14").totalRoyalty).toBe("5.0000");

    const union = await service.kdpDailyProfit("1", {
      month: "2026-08-01",
      books: ["7", "8"],
    });
    expect(dayOf(union, "2026-08-14").totalRoyalty).toBe("8.0000");

    await expect(
      service.kdpDailyProfit("1", { month: "2026-08-01", books: ["999"] }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("scopes both sides to one market in its native currency, no conversion", async () => {
    const { db, service } = setup();
    seedUsBook(db);
    // No fx rates at all: a single-market view must not need them.
    db.seedCampaignMetric({
      profile_id: "profile-us",
      metric_date: "2026-08-14",
      cost: "10.0000",
    });
    db.seedCampaignMetric({
      profile_id: "profile-de",
      metric_date: "2026-08-14",
      cost: "10.0000",
      currency: "EUR",
    });
    db.seedAdvertisedProductMetric({
      profile_id: "profile-us",
      ad_id: "ad-1",
      metric_date: "2026-08-14",
      units_sold_clicks14d: 2,
      purchases14d: 1,
    });
    db.seedKdpSaleTransaction({
      book_id: "7",
      profile_id: "profile-us",
      order_date: "2026-08-14",
      royalty_date: "2026-08-15",
      royalty: "8.00",
    });
    // Unlinked-ASIN sale in the same market still counts (no book filter).
    db.seedKdpSaleTransaction({
      book_id: null,
      profile_id: null,
      order_date: "2026-08-14",
      royalty_date: "2026-08-15",
      royalty: "2.00",
    });
    // Another market's royalty and spend stay out.
    db.seedKdpSaleTransaction({
      book_id: null,
      profile_id: null,
      marketplace: "Amazon.de",
      order_date: "2026-08-13",
      royalty_date: "2026-08-14",
      royalty: "8.00",
      currency: "EUR",
    });

    const result = await service.kdpDailyProfit("1", {
      books: undefined,
      month: "2026-08-01",
      country: "US",
    });

    expect(result.currency).toBe("USD");
    expect(result.ratesAvailable).toBe(true);
    expect(dayOf(result, "2026-08-14")).toEqual({
      date: "2026-08-14",
      spendStatus: "complete" as const,
      missingSpendMarkets: [],
      missingRoyaltyMarkets: [],
      adSpend: "10.0000",
      adRoyalty: "6.8000",
      organicRoyalty: "3.2000",
      totalRoyalty: "10.0000",
      profit: "0.0000",
    });
  });

  it("answers an explicit start/end range, including across a month boundary", async () => {
    const { db, service } = setup();
    seedUsBook(db);
    seedEurRate(db);
    db.seedCampaignMetric({
      profile_id: "profile-us",
      metric_date: "2026-07-30",
      cost: "4.0000",
    });
    db.seedKdpSaleTransaction({
      book_id: "7",
      profile_id: "profile-us",
      order_date: "2026-08-01",
      royalty_date: "2026-08-02",
      royalty: "3.43",
    });

    const result = await service.kdpDailyProfit("1", {
      books: undefined,
      start: "2026-07-28",
      end: "2026-08-10",
    });

    expect(result.start).toBe("2026-07-28");
    expect(result.end).toBe("2026-08-10");
    expect(result.daily).toHaveLength(14);
    expect(result.daily[0]!.date).toBe("2026-07-28");
    expect(result.daily[13]!.date).toBe("2026-08-10");
    expect(dayOf(result, "2026-07-30").adSpend).toBe("4.0000");
    expect(dayOf(result, "2026-08-01")).toMatchObject({
      totalRoyalty: "3.4300",
      profit: "3.4300",
    });
  });

  it("caps a range end at today — future days have no facts", async () => {
    const { db, service } = setup();
    seedUsBook(db);
    seedEurRate(db);

    const result = await service.kdpDailyProfit("1", {
      books: undefined,
      start: "2026-08-14",
      end: "2026-08-31",
    });

    expect(result.start).toBe("2026-08-14");
    expect(result.end).toBe("2026-08-15");
    expect(result.daily).toHaveLength(2);
  });

  it("returns ratesAvailable false with an empty series when fx_rates is empty", async () => {
    const { db, service } = setup();
    seedUsBook(db);
    db.seedKdpSaleTransaction({
      book_id: "7",
      order_date: "2026-08-13",
      royalty_date: "2026-08-14",
      royalty: "5.00",
    });

    const result = await service.kdpDailyProfit("1", {
      books: undefined,
      month: "2026-08-01",
    });

    expect(result.ratesAvailable).toBe(false);
    expect(result.daily).toEqual([]);
  });

  it("leaves days past the import's coverage unknown instead of reporting losses", async () => {
    const { db, service } = setup();
    seedUsBook(db);
    seedEurRate(db);
    // A report downloaded on the 10th covers the month through the 10th
    // only; seeding it before the transactions keeps the FakeDb's
    // month-wide auto-import out of the way.
    db.seedKdpRoyaltyImport({
      period_start: "2026-08-01",
      period_end: "2026-08-10",
    });
    db.seedKdpSaleTransaction({
      book_id: "7",
      profile_id: "profile-us",
      order_date: "2026-08-04",
      royalty_date: "2026-08-05",
      royalty: "20.00",
    });
    // 2026-08-12: real ad spend and an estimated ad royalty (6 × 3.40),
    // but the KDP side has not been imported yet.
    db.seedCampaignMetric({
      profile_id: "profile-us",
      metric_date: "2026-08-12",
      cost: "14.5700",
    });
    db.seedAdvertisedProductMetric({
      profile_id: "profile-us",
      ad_id: "ad-1",
      metric_date: "2026-08-12",
      units_sold_clicks14d: 6,
      purchases14d: 6,
    });

    const result = await service.kdpDailyProfit("1", {
      books: undefined,
      month: "2026-08-01",
    });

    expect(result.kdpImported).toBe(true);
    // The royalty counts on the order day (the 4th), not the 5th posting.
    expect(dayOf(result, "2026-08-04")).toMatchObject({
      totalRoyalty: "20.0000",
      profit: "20.0000",
    });
    // Within coverage a sale-free day is a real zero.
    expect(dayOf(result, "2026-08-05")).toMatchObject({
      totalRoyalty: "0.0000",
      profit: "0.0000",
    });
    // Past coverage the ad side still shows, but profit is unknown — not
    // the −14.57 loss a zero royalty would report.
    expect(dayOf(result, "2026-08-12")).toEqual({
      date: "2026-08-12",
      spendStatus: "complete" as const,
      missingSpendMarkets: [],
      missingRoyaltyMarkets: [],
      adSpend: "14.5700",
      adRoyalty: "20.4000",
      organicRoyalty: null,
      totalRoyalty: null,
      profit: null,
    });
  });

  it("throws FX_RATES_INCOMPLETE when a fact day lacks a covering fixing", async () => {
    const { db, service } = setup();
    seedUsBook(db);
    // Rates start on the 14th; an EUR fact on the 1st has no fixing.
    seedEurRate(db);
    db.seedCampaignMetric({
      profile_id: "profile-de",
      metric_date: "2026-08-01",
      cost: "10.0000",
      currency: "EUR",
    });

    await expect(
      service.kdpDailyProfit("1", { books: undefined, month: "2026-08-01" }),
    ).rejects.toMatchObject({ statusCode: 409, code: "FX_RATES_INCOMPLETE" });
  });
});
