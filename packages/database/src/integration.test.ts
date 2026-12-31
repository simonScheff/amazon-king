import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "./db.js";
import * as coverage from "./repositories/coverage.js";
import { createPool } from "./pool.js";
import { migrate } from "./migrate.js";
import {
  upsertCampaignMetrics,
  upsertAdvertisedProductMetrics,
  upsertSearchTermMetrics,
  dashboardTotals,
  MixedCurrencyError,
} from "./repositories/metrics.js";
import {
  campaignDailySeries,
  convertedCountrySpend,
  convertedDailySeries,
  convertedDailyTotals,
  convertedRoyaltySeries,
  listCampaignRows,
  listNegativeKeywordRows,
  listNegativeTargetRows,
  listNegativeRollupRows,
  listNegativeSpecRows,
  listNegativeServingRows,
  listNegativeTermCampaignRows,
  listSearchTermCampaignRows,
  listSearchTermPresence,
  listSearchTermRollupRows,
  listTargetRows,
  overviewRoyaltySeries,
  searchTermDailySeries,
} from "./repositories/dashboard.js";
import { enqueue, claim, reapExpiredLeases, complete, fail } from "./queue.js";
import {
  getKdpRoyaltyImport,
  insertKdpRoyaltyImport,
  listKdpImportPeriods,
  listKdpRoyaltyImportPayloads,
  listKdpRoyaltyImports,
  markKdpRoyaltyImportApplied,
  withKdpHistoryTransaction,
} from "./repositories/kdp-royalty-imports.js";
import { insertAuditEvent } from "./repositories/audit.js";
import {
  listKdpAdUnitsByBookMonth,
  listKdpDailyRoyalty,
  listKdpDailyRoyaltyNative,
  listKdpFulfillmentStats,
  listKdpMonthlyBookSales,
  listKdpSaleTransactions,
  mergeKdpSaleTransactions,
} from "./repositories/kdp-sales.js";
import {
  upsertAd,
  upsertAdGroup,
  upsertCampaign,
  deleteMissingNegativeKeywords,
  deleteMissingNegativeTargets,
  upsertNegativeKeyword,
  upsertNegativeTarget,
  upsertTarget,
  listEntityChanges,
} from "./repositories/structure.js";
import {
  listBookEconomicsHistoryByWorkspace,
  listLatestBookEconomicsByWorkspace,
  listUnmappedAdvertisedProducts,
  mapAdvertisedProductToBook,
  autoLinkMatchingBooks,
  createBook,
  getBook,
  linkBookToProfiles,
  upsertBookEconomics,
} from "./repositories/books.js";
import {
  activeDismissalExists,
  insertRecommendation,
  listRecommendationsByWorkspace,
  transitionRecommendationState,
  expireStaleRecommendations,
  upsertRecommendationDismissal,
} from "./repositories/recommendations.js";
import {
  createChangeSet,
  findChangeActionByFingerprint,
  listRecentAppliedActions,
} from "./repositories/changes.js";
import {
  upsertFxRates,
  getLatestRateDate,
  getEarliestFactDate,
  getFxSyncStatus,
} from "./repositories/fx.js";
import {
  addExclusion,
  listExclusions,
  removeExclusion,
} from "./repositories/exclusions.js";
import {
  getWorkspaceDisplayCurrency,
  setWorkspaceDisplayCurrency,
} from "./repositories/identity.js";
import {
  buildChangeSetFingerprint,
  buildChangeActionFingerprint,
} from "./fingerprint.js";
import {
  createApiToken,
  findActiveApiTokenByHash,
  listApiTokens,
  revokeApiToken,
  touchApiToken,
} from "./repositories/api-tokens.js";
import {
  createSyncRun,
  failOrphanedSyncRuns,
  finishSyncRun,
} from "./repositories/reports.js";

/**
 * Integration tests against a real PostgreSQL database.
 * Skipped unless TEST_DATABASE_URL is set so `pnpm -r test` passes on
 * machines without Postgres.
 */
const databaseUrl = process.env.TEST_DATABASE_URL;
// Hard safety rail: beforeAll drops the public schema. Refuse to run against
// anything but an obvious scratch database, so a misconfigured
// TEST_DATABASE_URL can never wipe a development database. (2026-08-28: it
// happened once via TEST_DATABASE_URL=$DATABASE_URL; do not remove this.)
if (databaseUrl && !/\/[\w-]*test[\w-]*(\?|$)/i.test(databaseUrl)) {
  throw new Error(
    'TEST_DATABASE_URL must point at a scratch database with "test" in ' +
      `its name — the suite drops the public schema. Got: ${databaseUrl.replace(/\/\/[^@]*@/, "//***@")}`,
  );
}
const describeIf = databaseUrl ? describe : describe.skip;

async function seedProfile(pool: Pool): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `with w as (insert into workspaces (name) values ('test workspace') returning id),
     c as (
       insert into amazon_connections
         (workspace_id, encrypted_refresh_token, encryption_key_version, status)
       select id, '\\xdeadbeef'::bytea, 1, 'connected' from w
       returning id
     )
     insert into amazon_profiles
       (connection_id, profile_id, region, country_code, currency_code)
     select c.id, 'amzn-profile-' || gen_random_uuid(), 'NA', 'US', 'USD' from c
     returning id`,
  );
  return result.rows[0]!.id;
}

describeIf("integration (TEST_DATABASE_URL)", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool(databaseUrl!);
    // Drop any leftovers from a previous run for a clean slate.
    await pool.query("drop schema public cascade; create schema public;");
  });

  afterAll(async () => {
    await pool.end();
  });

  it("applies migrations cleanly and is re-runnable", async () => {
    const applied = await migrate(pool);
    expect(applied).toEqual([
      "0001",
      "0002",
      "0003",
      "0004",
      "0005",
      "0006",
      "0007",
      "0008",
      "0009",
      "0010",
      "0011",
      "0012",
      "0013",
      "0014",
      "0015",
      "0016",
      "0017",
      "0018",
      "0019",
      "0020",
      "0021",
      "0022",
      "0023",
    ]);
    const again = await migrate(pool);
    expect(again).toEqual([]);
    const tables = await pool.query<{ count: string }>(
      `select count(*)::text as count from information_schema.tables
       where table_schema = 'public' and table_name = 'job_queue'`,
    );
    expect(tables.rows[0]!.count).toBe("1");
  });

  it("returns profiles without reports and only skips verified campaign-free dates", async () => {
    const id = await seedProfile(pool);
    const workspace = (
      await pool.query(
        "select workspace_id::text w from amazon_connections c join amazon_profiles p on c.id=p.connection_id where p.id=$1",
        [id],
      )
    ).rows[0].w;
    const start = "2026-12-01",
      end = "2026-12-30";
    const get = async () => {
      const rows = await coverage.load(pool, workspace, [id], start, end);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id, reports: [] });
      return rows[0]!;
    };
    const allMissing = (from: string) =>
      coverage.families.map((family) => ({ family, start: from, end }));
    expect(coverage.gaps(await get(), start, end)).toEqual(allMissing(start));
    await pool.query(
      "insert into sync_runs(profile_id,kind,status) values ($1,'structure','complete')",
      [id],
    );
    expect((await get()).from).toBeNull();
    expect(coverage.gaps(await get(), start, end)).toEqual([]);
    await pool.query(
      "insert into campaigns(profile_id,amazon_campaign_id,name,state,start_date) values ($1,'fresh','fresh','ENABLED','2026-12-10')",
      [id],
    );
    expect(coverage.gaps(await get(), start, end)).toEqual(
      allMissing("2026-12-10"),
    );
    await pool.query(
      "insert into campaign_metrics_daily(profile_id,campaign_id,metric_date,cost,currency) values ($1,'fresh','2026-12-05',8,'USD')",
      [id],
    );
    expect(coverage.gaps(await get(), start, end)).toEqual(allMissing(start));
  });

  it("measures report coverage across empty, overlapping and partial imports in one workspace", async () => {
    const pk = await seedProfile(pool);
    const workspace = (
      await pool.query(
        "select workspace_id::text w from amazon_connections c join amazon_profiles p on c.id=p.connection_id where p.id=$1",
        [pk],
      )
    ).rows[0].w;
    const get = async (ws = workspace) =>
      coverage.load(pool, ws, [pk], "2026-12-01", "2026-12-30");
    expect(await get("0")).toEqual([]);
    const run = (
      await pool.query(
        "insert into sync_runs(profile_id,kind,status) values($1,'metrics','failed') returning id",
        [pk],
      )
    ).rows[0].id;
    await pool.query(
      `insert into report_jobs (profile_id,sync_run_id,report_type,spec_fingerprint,status,date_start,date_end) values
    ($1,$2,'spCampaigns','early','complete','2026-12-01','2026-12-15'),
    ($1,$2,'spCampaigns','overlap','complete','2026-12-10','2026-12-18'),
    ($1,$2,'spCampaigns','late','complete','2026-12-30','2026-12-30'),
    ($1,$2,'spCampaigns','pending','polling','2026-12-19','2026-12-29')`,
      [pk, run],
    );
    const [profile] = await get();
    expect(
      coverage
        .gaps(profile!, "2026-12-01", "2026-12-30")
        .filter((g) => g.family === "spCampaigns"),
    ).toEqual([
      { family: "spCampaigns", start: "2026-12-19", end: "2026-12-29" },
    ]);
    await pool.query(
      "update report_jobs set status='complete' where spec_fingerprint='pending'",
    );
    expect(
      coverage.covered((await get())[0]!, "spCampaigns", "2026-12-26"),
    ).toBe(true);
    await pool.query(
      "insert into campaigns(profile_id,amazon_campaign_id,name,state,start_date) values ($1,'new','new','PAUSED','2026-12-10')",
      [pk],
    );
    expect((await get())[0]!.from).toBe("2026-12-10");
    await pool.query(
      "insert into campaign_metrics_daily(profile_id,campaign_id,metric_date,cost,currency) values ($1,'new','2026-12-05',8,'USD')",
      [pk],
    );
    expect((await get())[0]!.from).toBe("2026-12-01");
    expect(
      (await get())[0]!.reports.filter((r) => r.family === "spCampaigns"),
    ).toEqual([
      { family: "spCampaigns", start: "2026-12-01", end: "2026-12-30" },
    ]);
    await pool.query(
      "insert into sync_runs(profile_id,kind,status) values ($1,'structure','complete')",
      [pk],
    );
    expect(
      (
        await coverage.load(pool, workspace, [pk], "2026-12-01", "2026-12-30", [
          999n,
        ])
      )[0]?.from,
    ).toBeNull();
    const repair = await enqueue(pool, "metrics_backfill", {
      profileId: pk,
      startDate: "2026-12-01",
      endDate: "2026-12-18",
      families: ["spSearchTerm"],
    });
    const regular = await enqueue(pool, "metrics_sync", {
      profileId: pk,
      startDate: "2026-12-17",
      endDate: "2026-12-30",
    });
    expect(await coverage.reservations(pool, [pk], "2026-12-01")).toHaveLength(
      2,
    );
    expect(
      (
        await claim(
          pool,
          "coverage-test",
          ["metrics_backfill", "metrics_sync"],
          60,
        )
      )?.id,
    ).toBe(regular);
    await complete(pool, regular, "coverage-test");
    await claim(pool, "coverage-test", ["metrics_backfill"], 60);
    await fail(pool, repair, "coverage-test", "terminal", { terminal: true });
    expect(await coverage.reservations(pool, [pk], "2026-12-01")).toMatchObject(
      [{ status: "dead", families: ["spSearchTerm"] }],
    );
  });

  it("metric upserts converge on duplicate import", async () => {
    const profileId = await seedProfile(pool);
    const row = {
      profileId,
      campaignId: "amzn-campaign-1",
      metricDate: "2026-07-01",
      impressions: 100,
      clicks: 10,
      cost: "5.00",
      sales: "20.00",
      orders: 2,
      units: 2,
      purchases7d: 2,
      sales7d: "20.00",
      purchases14d: 2,
      sales14d: "20.00",
      unitsSoldClicks7d: 2,
      unitsSoldClicks14d: 2,
      currency: "USD",
    };
    await upsertCampaignMetrics(pool, [row]);
    // Re-import the same grain with late-arriving attribution corrections.
    await upsertCampaignMetrics(pool, [
      { ...row, impressions: 100, purchases14d: 3, sales14d: "30.00" },
      { ...row, purchases14d: 3, sales14d: "30.00" },
    ]);

    const result = await pool.query<{
      count: string;
      impressions: number;
      purchases14d: number;
      sales14d: string;
    }>(
      `select count(*)::text as count,
              max(impressions) as impressions,
              max(purchases14d) as purchases14d,
              max(sales14d)::text as sales14d
       from campaign_metrics_daily where profile_id = $1`,
      [profileId],
    );
    expect(result.rows[0]).toEqual({
      count: "1",
      impressions: 100,
      purchases14d: 3,
      sales14d: "30.0000",
    });

    const totals = await dashboardTotals(
      pool,
      profileId,
      "2026-07-01",
      "2026-07-31",
    );
    expect(totals).toMatchObject({
      currency: "USD",
      impressions: 100,
      clicks: 10,
      // Browser-facing conversion metrics read the 14-day columns: the
      // re-import above left purchases14d = 3 while orders (7d) stayed 2.
      orders: 3,
      units: 2,
    });
  });

  it("refuses to aggregate across currencies", async () => {
    const profileId = await seedProfile(pool);
    const base = {
      profileId,
      campaignId: "amzn-campaign-mixed",
      impressions: 1,
      clicks: 1,
      cost: "1.00",
      sales: "1.00",
      orders: 0,
      units: 0,
      purchases7d: 0,
      sales7d: "0",
      purchases14d: 0,
      sales14d: "0",
      unitsSoldClicks7d: 0,
      unitsSoldClicks14d: 0,
    };
    await upsertCampaignMetrics(pool, [
      { ...base, metricDate: "2026-07-01", currency: "USD" },
      { ...base, metricDate: "2026-07-02", currency: "EUR" },
    ]);
    await expect(
      dashboardTotals(pool, profileId, "2026-07-01", "2026-07-31"),
    ).rejects.toThrow(MixedCurrencyError);
  });

  it("fx rate upserts are immutable and converge on duplicate sync", async () => {
    // No rates synced yet: coverage and lookups are null.
    expect(await getLatestRateDate(pool)).toBeNull();

    const fetchedAt = "2026-08-20T17:05:00.000Z";
    const rows = [
      {
        rateDate: "2026-08-19",
        baseCurrency: "USD",
        quoteCurrency: "EUR",
        rate: "0.9214",
        source: "frankfurter:ecb",
        fetchedAt,
      },
      {
        rateDate: "2026-08-20",
        baseCurrency: "USD",
        quoteCurrency: "EUR",
        rate: "0.9231",
        source: "frankfurter:ecb",
        fetchedAt,
      },
      {
        rateDate: "2026-08-20",
        baseCurrency: "USD",
        quoteCurrency: "GBP",
        rate: "0.7852",
        source: "frankfurter:ecb",
        fetchedAt,
      },
    ];
    expect(await upsertFxRates(pool, rows)).toBe(3);

    // A re-sync of the same window inserts nothing and never rewrites a
    // stored rate, even if the upstream payload disagrees.
    expect(
      await upsertFxRates(pool, [
        { ...rows[1]!, rate: "9.9999" },
        { ...rows[0]! },
      ]),
    ).toBe(0);
    const stored = await pool.query<{ rate: string }>(
      `select rate::text as rate from fx_rates
       where rate_date = '2026-08-20' and base_currency = 'USD'
         and quote_currency = 'EUR'`,
    );
    expect(stored.rows[0]!.rate).toBe("0.9231");

    expect(await getLatestRateDate(pool)).toBe("2026-08-20");
  });

  it("rejects non-positive fx rates", async () => {
    await expect(
      upsertFxRates(pool, [
        {
          rateDate: "2026-08-21",
          baseCurrency: "USD",
          quoteCurrency: "JPY",
          rate: "0",
          source: "frankfurter:ecb",
          fetchedAt: "2026-08-21T17:05:00.000Z",
        },
      ]),
    ).rejects.toThrow();
  });

  it("finds the earliest fact date across the workspace fact tables", async () => {
    const ws = await pool.query<{ id: string }>(
      `insert into workspaces (name) values ('fx workspace') returning id`,
    );
    const workspaceId = ws.rows[0]!.id;
    const conn = await pool.query<{ id: string }>(
      `insert into amazon_connections
         (workspace_id, encrypted_refresh_token, encryption_key_version, status)
       values ($1, '\\xdeadbeef'::bytea, 1, 'connected') returning id`,
      [workspaceId],
    );
    const prof = await pool.query<{ id: string }>(
      `insert into amazon_profiles
         (connection_id, profile_id, region, country_code, currency_code)
       values ($1, 'amzn-profile-' || gen_random_uuid(), 'EU', 'DE', 'EUR')
       returning id`,
      [conn.rows[0]!.id],
    );
    const profileId = prof.rows[0]!.id;

    // No facts yet: nothing to backfill.
    expect(await getEarliestFactDate(pool, workspaceId)).toBeNull();

    const metricBase = {
      impressions: 1,
      clicks: 1,
      cost: "1.00",
      sales: "1.00",
      orders: 0,
      units: 0,
      purchases7d: 0,
      sales7d: "0",
      purchases14d: 0,
      sales14d: "0",
      unitsSoldClicks7d: 0,
      unitsSoldClicks14d: 0,
      currency: "EUR",
    };
    await upsertCampaignMetrics(pool, [
      {
        ...metricBase,
        profileId,
        campaignId: "amzn-campaign-fx",
        metricDate: "2026-05-10",
      },
    ]);
    await upsertSearchTermMetrics(pool, [
      {
        ...metricBase,
        profileId,
        campaignId: "amzn-campaign-fx",
        adGroupId: "amzn-adgroup-fx",
        targetId: "amzn-target-fx",
        searchTerm: "dragon fantasy",
        metricDate: "2026-03-02",
      },
    ]);

    // The oldest date wins regardless of which fact table holds it.
    expect(await getEarliestFactDate(pool, workspaceId)).toBe("2026-03-02");

    // KDP sale transactions count as conversion-relevant facts too (the
    // /kdp-history daily profit chart converts royalty per ORDER date, so
    // the backfill reaches back to the oldest order_date — here 2026-02-20,
    // not the later 2026-02-24 royalty posting date).
    const kdpBatch = await insertKdpRoyaltyImport(pool, {
      workspaceId,
      fileName: "kdp-fx.xlsx",
      payloadSha256: "e".repeat(64),
      periodStart: "2026-02-01",
      periodEnd: "2026-02-28",
      rowCount: 1,
      suggestions: [],
      skipped: [],
      rows: [],
    });
    await mergeKdpSaleTransactions(pool, [
      {
        workspaceId,
        importId: kdpBatch.import.id,
        bookId: null,
        profileId: null,
        asin: "B0FX000001",
        marketplace: "Amazon.com",
        format: "paperback",
        royaltyType: "60%",
        transactionType: "Standard - Paperback",
        orderDate: "2026-02-20",
        royaltyDate: "2026-02-24",
        netUnits: 1,
        royalty: "3.50",
        currency: "USD",
      },
    ]);
    expect(await getEarliestFactDate(pool, workspaceId)).toBe("2026-02-20");
  });

  /** Seed one workspace with a US (USD) and a DE (EUR) profile. */
  async function seedTwoCurrencyWorkspace() {
    const ws = await pool.query<{ id: string }>(
      `insert into workspaces (name) values ('fx convert workspace') returning id::text as id`,
    );
    const workspaceId = ws.rows[0]!.id;
    const conn = await pool.query<{ id: string }>(
      `insert into amazon_connections
         (workspace_id, encrypted_refresh_token, encryption_key_version, status)
       values ($1, '\\xdeadbeef'::bytea, 1, 'connected') returning id::text as id`,
      [workspaceId],
    );
    const connectionId = conn.rows[0]!.id;
    const us = await pool.query<{ id: string }>(
      `insert into amazon_profiles
         (connection_id, profile_id, region, country_code, currency_code)
       values ($1, 'amzn-profile-' || gen_random_uuid(), 'NA', 'US', 'USD')
       returning id::text as id`,
      [connectionId],
    );
    const de = await pool.query<{ id: string }>(
      `insert into amazon_profiles
         (connection_id, profile_id, region, country_code, currency_code)
       values ($1, 'amzn-profile-' || gen_random_uuid(), 'EU', 'DE', 'EUR')
       returning id::text as id`,
      [connectionId],
    );
    return {
      workspaceId,
      usProfileId: us.rows[0]!.id,
      deProfileId: de.rows[0]!.id,
    };
  }

  const fxMetricValues = {
    impressions: 10,
    clicks: 1,
    cost: "0.00",
    sales: "0.00",
    orders: 0,
    units: 0,
    purchases7d: 0,
    sales7d: "0",
    purchases14d: 0,
    sales14d: "0",
    unitsSoldClicks7d: 0,
    unitsSoldClicks14d: 0,
  };

  it("converts facts into one display currency at each fact date's fixing", async () => {
    const { usProfileId, deProfileId } = await seedTwoCurrencyWorkspace();
    const fetchedAt = "2026-08-15T09:00:00.000Z";
    await upsertFxRates(pool, [
      // Older fixing: a buggy lookup picking the wrong date shows up here.
      {
        rateDate: "2026-08-13",
        baseCurrency: "USD",
        quoteCurrency: "EUR",
        rate: "1.0000",
        source: "frankfurter",
        fetchedAt,
      },
      {
        rateDate: "2026-08-13",
        baseCurrency: "USD",
        quoteCurrency: "GBP",
        rate: "1.0000",
        source: "frankfurter",
        fetchedAt,
      },
      // Friday fixings; the weekend has no rows by design.
      {
        rateDate: "2026-08-14",
        baseCurrency: "USD",
        quoteCurrency: "EUR",
        rate: "0.8000",
        source: "frankfurter",
        fetchedAt,
      },
      {
        rateDate: "2026-08-14",
        baseCurrency: "USD",
        quoteCurrency: "GBP",
        rate: "0.5000",
        source: "frankfurter",
        fetchedAt,
      },
    ]);
    for (const metricDate of ["2026-08-14", "2026-08-15"]) {
      await upsertCampaignMetrics(pool, [
        {
          ...fxMetricValues,
          profileId: usProfileId,
          campaignId: "amzn-campaign-fxc-us",
          metricDate,
          cost: "10.00",
          currency: "USD",
        },
        {
          ...fxMetricValues,
          profileId: deProfileId,
          campaignId: "amzn-campaign-fxc-de",
          metricDate,
          cost: "10.00",
          currency: "EUR",
        },
      ]);
    }
    const profiles = [usProfileId, deProfileId];
    // USD→GBP 0.5, so 10 USD → 5 GBP; EUR→GBP = 0.5 / 0.8 = 0.625, so
    // 10 EUR → 6.25 GBP. The Saturday fact uses Friday's fixing.
    const totals = await convertedDailyTotals(
      pool,
      profiles,
      "2026-08-14",
      "2026-08-15",
      "GBP",
    );
    expect(totals).toEqual({
      impressions: 40,
      clicks: 4,
      cost: "22.5000",
      sales: "0.0000",
      orders: 0,
      units: 0,
      ratesMissing: false,
    });

    const daily = await convertedDailySeries(
      pool,
      profiles,
      "2026-08-14",
      "2026-08-15",
      "GBP",
    );
    expect(daily).toEqual([
      {
        date: "2026-08-14",
        cost: "11.2500",
        sales: "0.0000",
        orders: 0,
        ratesMissing: false,
      },
      {
        date: "2026-08-15",
        cost: "11.2500",
        sales: "0.0000",
        orders: 0,
        ratesMissing: false,
      },
    ]);

    const countrySpend = await convertedCountrySpend(
      pool,
      profiles,
      "2026-08-14",
      "2026-08-15",
      "GBP",
    );
    expect(countrySpend).toEqual(
      expect.arrayContaining([
        { countryCode: "US", convertedSpend: "10.0000", ratesMissing: false },
        { countryCode: "DE", convertedSpend: "12.5000", ratesMissing: false },
      ]),
    );
  });

  it("flags facts whose currency has no covering fixing instead of converting them", async () => {
    const { usProfileId, deProfileId } = await seedTwoCurrencyWorkspace();
    // JPY has no fixings at all in this database; a JPY fact can never
    // convert, no matter which other rates earlier tests stored.
    await upsertCampaignMetrics(pool, [
      {
        ...fxMetricValues,
        profileId: deProfileId,
        campaignId: "amzn-campaign-fxm-de",
        metricDate: "2026-08-13",
        cost: "10.00",
        currency: "JPY",
      },
      {
        ...fxMetricValues,
        profileId: usProfileId,
        campaignId: "amzn-campaign-fxm-us",
        metricDate: "2026-08-13",
        cost: "4.00",
        currency: "USD",
      },
    ]);
    // Display USD: the USD fact converts 1:1; the JPY fact has no fixing ≤
    // the 13th, contributes nothing, and raises rates_missing.
    const totals = await convertedDailyTotals(
      pool,
      [usProfileId, deProfileId],
      "2026-08-13",
      "2026-08-13",
      "USD",
    );
    expect(totals.ratesMissing).toBe(true);
    expect(totals.cost).toBe("4.0000");
  });

  it("converts per-copy royalty with each book's own marketplace economics", async () => {
    const { workspaceId, usProfileId, deProfileId } =
      await seedTwoCurrencyWorkspace();
    await upsertFxRates(pool, [
      {
        rateDate: "2026-08-14",
        baseCurrency: "USD",
        quoteCurrency: "EUR",
        rate: "0.8000",
        source: "frankfurter",
        fetchedAt: "2026-08-15T09:00:00.000Z",
      },
      {
        rateDate: "2026-08-14",
        baseCurrency: "USD",
        quoteCurrency: "GBP",
        rate: "0.5000",
        source: "frankfurter",
        fetchedAt: "2026-08-15T09:00:00.000Z",
      },
    ]);
    for (const [profileId, key] of [
      [usProfileId, "us"],
      [deProfileId, "de"],
    ] as const) {
      const campaign = await upsertCampaign(pool, {
        profileId,
        amazonCampaignId: `amzn-campaign-fxr-${key}`,
        name: "FX royalty campaign",
        state: "enabled",
      });
      const adGroup = await upsertAdGroup(pool, {
        profileId,
        campaignId: campaign.id,
        amazonAdGroupId: `amzn-ad-group-fxr-${key}`,
        name: "FX royalty ad group",
        state: "enabled",
      });
      await upsertAd(pool, {
        profileId,
        adGroupId: adGroup.id,
        amazonAdId: `amzn-ad-fxr-${key}`,
        asin: "B0FXROYAL1",
        state: "enabled",
      });
    }
    const book = await mapAdvertisedProductToBook(pool, {
      workspaceId,
      profileIds: [usProfileId, deProfileId],
      asin: "B0FXROYAL1",
      title: "FX Royalty Book",
      format: "paperback",
    });
    await upsertBookEconomics(pool, {
      bookId: book!.id,
      profileId: usProfileId,
      effectiveFrom: "2026-08-01",
      currency: "USD",
      listPrice: "12.00",
      estimatedRoyaltyPerSale: "7.00",
      goalMode: "balanced",
    });
    await upsertBookEconomics(pool, {
      bookId: book!.id,
      profileId: deProfileId,
      effectiveFrom: "2026-08-01",
      currency: "EUR",
      listPrice: "10.00",
      estimatedRoyaltyPerSale: "6.00",
      goalMode: "balanced",
    });
    await upsertAdvertisedProductMetrics(pool, [
      // One order shipping two copies: two royalties.
      {
        ...fxMetricValues,
        profileId: usProfileId,
        campaignId: "amzn-campaign-fxr-us",
        adGroupId: "amzn-ad-group-fxr-us",
        adId: "amzn-ad-fxr-us",
        metricDate: "2026-08-14",
        orders: 1,
        units: 2,
        purchases14d: 1,
        unitsSoldClicks14d: 2,
        currency: "USD",
      },
      // Three orders, units never imported: degrades to orders.
      {
        ...fxMetricValues,
        profileId: deProfileId,
        campaignId: "amzn-campaign-fxr-de",
        adGroupId: "amzn-ad-group-fxr-de",
        adId: "amzn-ad-fxr-de",
        metricDate: "2026-08-14",
        orders: 3,
        units: 0,
        purchases14d: 3,
        unitsSoldClicks14d: 0,
        currency: "EUR",
      },
    ]);
    // US: 2 copies × 7 USD = 14 USD → ×0.5 = 7 GBP.
    // DE: 3 copies × 6 EUR = 18 EUR → ×(0.5/0.8) = 11.25 GBP.
    const royalty = await convertedRoyaltySeries(
      pool,
      [usProfileId, deProfileId],
      "2026-08-14",
      "2026-08-14",
      "GBP",
    );
    expect(royalty).toEqual([
      {
        date: "2026-08-14",
        estimatedRoyalty: "18.2500",
        economicsMissing: false,
        ratesMissing: false,
      },
    ]);
  });

  it("reports fx_sync health from fx_rates and the job queue", async () => {
    // This test file runs sequentially and no other test enqueues fx_sync.
    const before = await getFxSyncStatus(pool);
    expect(before.lastStatus).toBeNull();
    expect(before.lastRunAt).toBeNull();
    expect(before.lastError).toBeNull();

    await upsertFxRates(pool, [
      {
        rateDate: "2026-08-14",
        baseCurrency: "USD",
        quoteCurrency: "EUR",
        rate: "0.8000",
        source: "frankfurter",
        fetchedAt: "2026-08-15T09:00:00.000Z",
      },
    ]);
    const jobId = await enqueue(pool, "fx_sync", {});
    const claimed = await claim(pool, "worker-fx", ["fx_sync"], 60);
    expect(claimed?.id).toBe(jobId);
    // A claimed but unfinished run reports as running.
    expect((await getFxSyncStatus(pool)).lastStatus).toBe("running");
    await complete(pool, jobId, "worker-fx");

    const succeeded = await getFxSyncStatus(pool);
    expect(succeeded.latestRateDate).not.toBeNull();
    expect(succeeded.lastStatus).toBe("done");
    expect(succeeded.lastRunAt).not.toBeNull();
    expect(succeeded.lastError).toBeNull();

    const failedId = await enqueue(pool, "fx_sync", {});
    const failedClaim = await claim(pool, "worker-fx", ["fx_sync"], 60);
    expect(failedClaim?.id).toBe(failedId);
    await fail(
      pool,
      failedId,
      "worker-fx",
      "Frankfurter rates request failed: HTTP 502",
      { terminal: true },
    );

    const failed = await getFxSyncStatus(pool);
    expect(failed.lastStatus).toBe("dead");
    expect(failed.lastRunAt).not.toBeNull();
    expect(failed.lastError).toBe("Frankfurter rates request failed: HTTP 502");
  });

  it("reads and updates the workspace display currency", async () => {
    const ws = await pool.query<{ id: string }>(
      `insert into workspaces (name) values ('display currency workspace') returning id::text as id`,
    );
    const workspaceId = ws.rows[0]!.id;
    expect(await getWorkspaceDisplayCurrency(pool, workspaceId)).toBe("USD");
    expect(await setWorkspaceDisplayCurrency(pool, workspaceId, "EUR")).toBe(
      true,
    );
    expect(await getWorkspaceDisplayCurrency(pool, workspaceId)).toBe("EUR");
    expect(await setWorkspaceDisplayCurrency(pool, "999999999", "GBP")).toBe(
      false,
    );
  });

  it("two concurrent claimers never get the same job", async () => {
    await enqueue(pool, "test.claim", { n: 1 });
    const [first, second] = await Promise.all([
      claim(pool, "worker-1", ["test.claim"], 60),
      claim(pool, "worker-2", ["test.claim"], 60),
    ]);
    const claimed = [first, second].filter((job) => job !== null);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.status).toBe("running");
    expect(claimed[0]!.attempts).toBe(1);
    await complete(pool, claimed[0]!.id, claimed[0]!.lockedBy!);
  });

  it("expired leases are reaped back to pending", async () => {
    const jobId = await enqueue(pool, "test.reap", {});
    const job = await claim(pool, "dead-worker", ["test.reap"], 60);
    expect(job?.id).toBe(jobId);

    // Simulate the worker dying: force its lease into the past.
    await pool.query(
      `update job_queue set lease_expires_at = now() - interval '1 second' where id = $1`,
      [jobId],
    );
    const reaped = await reapExpiredLeases(pool);
    expect(reaped).toContain(jobId);

    const state = await pool.query<{
      status: string;
      locked_by: string | null;
    }>(`select status, locked_by from job_queue where id = $1`, [jobId]);
    expect(state.rows[0]).toEqual({ status: "pending", locked_by: null });

    // Another worker can now claim it.
    const reclaimed = await claim(pool, "live-worker", ["test.reap"], 60);
    expect(reclaimed?.id).toBe(jobId);
    await complete(pool, jobId, "live-worker");
  });

  it("failOrphanedSyncRuns closes running rows and leaves finished ones alone", async () => {
    const profileId = await seedProfile(pool);
    const running = await createSyncRun(pool, profileId, "structure");
    const completed = await createSyncRun(pool, profileId, "metrics");
    await finishSyncRun(pool, completed, "complete");

    const closed = await failOrphanedSyncRuns(pool, "worker restarted");
    expect(closed).toBeGreaterThanOrEqual(1);

    const rows = await pool.query<{
      id: string;
      status: string;
      error: string | null;
      finished_at: string | null;
    }>(
      `select id::text, status, error, finished_at::text from sync_runs
       where id = any($1::bigint[])`,
      [[running, completed]],
    );
    const byId = new Map(rows.rows.map((row) => [row.id, row]));
    expect(byId.get(running)).toMatchObject({
      status: "failed",
      error: "worker restarted",
    });
    expect(byId.get(running)?.finished_at).not.toBeNull();
    expect(byId.get(completed)).toMatchObject({ status: "complete" });

    // A second sweep has nothing left to close.
    expect(await failOrphanedSyncRuns(pool, "worker restarted")).toBe(0);
  });

  it("structure upserts are idempotent and record change history", async () => {
    const profileId = await seedProfile(pool);
    const input = {
      profileId,
      amazonCampaignId: "amzn-campaign-hist",
      name: "Launch campaign",
      state: "enabled",
      targetingType: "auto",
      dailyBudget: "10.00",
    };
    const first = await upsertCampaign(pool, input);
    expect(first.created).toBe(true);
    expect(first.changedFields).toEqual([]);

    // Identical re-import: same row, no changes recorded.
    const same = await upsertCampaign(pool, input);
    expect(same.created).toBe(false);
    expect(same.id).toBe(first.id);
    expect(same.changedFields).toEqual([]);

    // Changed budget/state: recorded into entity_change_history.
    const changed = await upsertCampaign(pool, {
      ...input,
      dailyBudget: "12.50",
      state: "paused",
    });
    expect(changed.changedFields.sort()).toEqual(["daily_budget", "state"]);

    const history = await listEntityChanges(pool, "campaign", first.id);
    expect(history).toHaveLength(2);
    const budget = history.find((h) => h.field === "daily_budget")!;
    expect(budget.oldValue).toBe("10.0000");
    expect(budget.newValue).toBe("12.5000");
  });

  it("persists campaign- and ad-group-level negative keywords idempotently", async () => {
    const profileId = await seedProfile(pool);
    const campaign = await upsertCampaign(pool, {
      profileId,
      amazonCampaignId: "amzn-campaign-negatives",
      name: "Negative keyword campaign",
      state: "enabled",
    });
    const adGroup = await upsertAdGroup(pool, {
      profileId,
      campaignId: campaign.id,
      amazonAdGroupId: "amzn-ad-group-negatives",
      name: "Exact ad group",
      state: "enabled",
    });

    const first = await upsertNegativeKeyword(pool, {
      profileId,
      campaignId: campaign.id,
      amazonNegativeKeywordId: "amzn-negative-campaign",
      keywordText: "free books",
      matchType: "NEGATIVE_EXACT",
      state: "ENABLED",
    });
    const repeated = await upsertNegativeKeyword(pool, {
      profileId,
      campaignId: campaign.id,
      amazonNegativeKeywordId: "amzn-negative-campaign",
      keywordText: "free kindle books",
      matchType: "NEGATIVE_PHRASE",
      state: "PAUSED",
    });
    await upsertNegativeKeyword(pool, {
      profileId,
      campaignId: campaign.id,
      adGroupId: adGroup.id,
      amazonNegativeKeywordId: "amzn-negative-ad-group",
      keywordText: "used books",
      matchType: "NEGATIVE_EXACT",
      state: "ENABLED",
    });
    // Amazon keeps deleted negatives queryable; the dashboard hides them.
    await upsertNegativeKeyword(pool, {
      profileId,
      campaignId: campaign.id,
      amazonNegativeKeywordId: "amzn-negative-deleted",
      keywordText: "gone books",
      matchType: "NEGATIVE_EXACT",
      state: "DELETED",
    });

    expect(repeated.id).toBe(first.id);
    await expect(listNegativeKeywordRows(pool, campaign.id)).resolves.toEqual([
      {
        id: "amzn-negative-campaign",
        keywordText: "free kindle books",
        matchType: "NEGATIVE_PHRASE",
        level: "campaign",
        adGroupId: null,
        adGroupName: null,
        state: "PAUSED",
        firstSeenAt: expect.any(Date),
      },
      {
        id: "amzn-negative-ad-group",
        keywordText: "used books",
        matchType: "NEGATIVE_EXACT",
        level: "ad_group",
        adGroupId: "amzn-ad-group-negatives",
        adGroupName: "Exact ad group",
        state: "ENABLED",
        firstSeenAt: expect.any(Date),
      },
    ]);

    expect(
      await deleteMissingNegativeKeywords(pool, profileId, [
        "amzn-negative-ad-group",
        "amzn-negative-deleted",
      ]),
    ).toBe(1);
    await expect(listNegativeKeywordRows(pool, campaign.id)).resolves.toEqual([
      expect.objectContaining({ id: "amzn-negative-ad-group" }),
    ]);
  });

  it("upserts negative ASIN targets idempotently and drops missing ones", async () => {
    const profileId = await seedProfile(pool);
    const campaign = await upsertCampaign(pool, {
      profileId,
      amazonCampaignId: "amzn-campaign-negative-targets",
      name: "Negative target campaign",
      state: "enabled",
    });
    const adGroup = await upsertAdGroup(pool, {
      profileId,
      campaignId: campaign.id,
      amazonAdGroupId: "amzn-ad-group-negative-targets",
      name: "Product ad group",
      state: "enabled",
    });

    const first = await upsertNegativeTarget(pool, {
      profileId,
      campaignId: campaign.id,
      amazonNegativeTargetId: "amzn-negative-target-campaign",
      expressionAsin: "B0CRHVCT1T",
      state: "ENABLED",
    });
    const repeated = await upsertNegativeTarget(pool, {
      profileId,
      campaignId: campaign.id,
      amazonNegativeTargetId: "amzn-negative-target-campaign",
      expressionAsin: "B0CRHVCT1T",
      state: "PAUSED",
    });
    await upsertNegativeTarget(pool, {
      profileId,
      campaignId: campaign.id,
      adGroupId: adGroup.id,
      amazonNegativeTargetId: "amzn-negative-target-ad-group",
      expressionAsin: "B0FR4NDK6Y",
      state: "ENABLED",
    });
    // Amazon keeps deleted negative targets queryable; the dashboard hides them.
    await upsertNegativeTarget(pool, {
      profileId,
      campaignId: campaign.id,
      amazonNegativeTargetId: "amzn-negative-target-deleted",
      expressionAsin: "B0GONE0000",
      state: "DELETED",
    });

    expect(repeated.id).toBe(first.id);
    await expect(listNegativeTargetRows(pool, campaign.id)).resolves.toEqual([
      {
        id: "amzn-negative-target-campaign",
        asin: "B0CRHVCT1T",
        targetType: "ASIN_SAME_AS",
        level: "campaign",
        adGroupId: null,
        adGroupName: null,
        state: "PAUSED",
        firstSeenAt: expect.any(Date),
      },
      {
        id: "amzn-negative-target-ad-group",
        asin: "B0FR4NDK6Y",
        targetType: "ASIN_SAME_AS",
        level: "ad_group",
        adGroupId: "amzn-ad-group-negative-targets",
        adGroupName: "Product ad group",
        state: "ENABLED",
        firstSeenAt: expect.any(Date),
      },
    ]);

    expect(
      await deleteMissingNegativeTargets(pool, profileId, [
        "amzn-negative-target-ad-group",
        "amzn-negative-target-deleted",
      ]),
    ).toBe(1);
    const remaining = await pool.query<{ n: string }>(
      `select count(*)::text as n from negative_targets where campaign_id = $1`,
      [campaign.id],
    );
    expect(remaining.rows[0]?.n).toBe("2");
    await expect(listNegativeTargetRows(pool, campaign.id)).resolves.toEqual([
      expect.objectContaining({ id: "amzn-negative-target-ad-group" }),
    ]);
  });

  it("maps advertised ASINs into the book catalog idempotently", async () => {
    const profileId = await seedProfile(pool);
    const workspace = await pool.query<{ workspace_id: string }>(
      `select c.workspace_id::text
       from amazon_profiles p join amazon_connections c on c.id = p.connection_id
       where p.id = $1`,
      [profileId],
    );
    const campaign = await upsertCampaign(pool, {
      profileId,
      amazonCampaignId: "amzn-campaign-book-map",
      name: "Book campaign",
      state: "enabled",
    });
    const adGroup = await upsertAdGroup(pool, {
      profileId,
      campaignId: campaign.id,
      amazonAdGroupId: "amzn-ad-group-book-map",
      name: "Book ad group",
      state: "enabled",
    });
    await upsertAd(pool, {
      profileId,
      adGroupId: adGroup.id,
      amazonAdId: "amzn-ad-book-map",
      asin: "B012345678",
      state: "enabled",
    });

    const workspaceId = workspace.rows[0]!.workspace_id;
    const candidates = await listUnmappedAdvertisedProducts(pool, workspaceId);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ asin: "B012345678", adCount: 1 });

    const first = await mapAdvertisedProductToBook(pool, {
      workspaceId,
      profileIds: [profileId],
      asin: "B012345678",
      title: "First title",
      format: "paperback",
    });
    const repeated = await mapAdvertisedProductToBook(pool, {
      workspaceId,
      profileIds: [profileId],
      asin: "B012345678",
      title: "Updated title",
      format: "paperback",
    });

    expect(repeated?.id).toBe(first?.id);
    expect(repeated?.title).toBe("Updated title");
    await upsertBookEconomics(pool, {
      bookId: first!.id,
      profileId,
      effectiveFrom: "2026-08-13",
      currency: "USD",
      listPrice: "12.99",
      estimatedRoyaltyPerSale: "4.25",
      targetAcos: "0.25",
      goalMode: "balanced",
    });
    const metricValues = {
      impressions: 100,
      clicks: 10,
      cost: "5.00",
      sales: "20.00",
      orders: 2,
      units: 2,
      purchases7d: 2,
      sales7d: "20.00",
      purchases14d: 2,
      sales14d: "20.00",
      unitsSoldClicks7d: 2,
      unitsSoldClicks14d: 2,
      currency: "USD",
    };
    await upsertCampaignMetrics(pool, [
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-book-map",
        metricDate: "2026-08-13",
      },
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-book-map",
        metricDate: "2026-08-14",
      },
    ]);
    await upsertAdvertisedProductMetrics(pool, [
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-book-map",
        adGroupId: "amzn-ad-group-book-map",
        adId: "amzn-ad-book-map",
        metricDate: "2026-08-13",
      },
    ]);
    await pool.query(
      `insert into campaign_bid_policies (campaign_id, max_cpc, status)
       values ($1, '0.75', 'active')`,
      [campaign.id],
    );
    await expect(
      campaignDailySeries(
        pool,
        profileId,
        "amzn-campaign-book-map",
        "2026-08-13",
        "2026-08-14",
      ),
    ).resolves.toEqual([
      {
        date: "2026-08-13",
        cost: "5.0000",
        sales: "20.0000",
        orders: 2,
        currency: "USD",
        estimatedRoyalty: "8.5000",
      },
      {
        date: "2026-08-14",
        cost: "5.0000",
        sales: "20.0000",
        orders: 2,
        currency: "USD",
        estimatedRoyalty: "8.5000",
      },
    ]);
    await expect(
      listCampaignRows(pool, workspaceId, "2026-08-13", "2026-08-14"),
    ).resolves.toMatchObject([
      {
        amazonCampaignId: "amzn-campaign-book-map",
        currency: "USD",
        estimatedRoyalty: "17.0000",
        maxCpc: "0.7500",
        economicsMissing: false,
        dataCurrentThrough: "2026-08-14",
        mixedCurrency: false,
      },
    ]);
    await expect(
      listLatestBookEconomicsByWorkspace(pool, workspaceId),
    ).resolves.toMatchObject([
      {
        bookId: first!.id,
        amazonProfileId: expect.stringMatching(/^amzn-profile-/),
        currency: "USD",
        listPrice: "12.9900",
        estimatedRoyaltyPerSale: "4.2500",
        targetAcos: "0.2500",
      },
    ]);
    await expect(
      listUnmappedAdvertisedProducts(pool, workspaceId),
    ).resolves.toEqual([]);
    const counts = await pool.query<{ books: string; links: string }>(
      `select (select count(*)::text from books where workspace_id = $1) as books,
              (select count(*)::text from book_profile_links where profile_id = $2) as links`,
      [workspaceId, profileId],
    );
    expect(counts.rows[0]).toEqual({ books: "1", links: "1" });

    // Do not infer attribution when another current ad is not mapped to the
    // same book. Product-level data remains mandatory in that case.
    await upsertAd(pool, {
      profileId,
      adGroupId: adGroup.id,
      amazonAdId: "amzn-ad-unmapped",
      asin: "B099999999",
      state: "enabled",
    });
    await expect(
      campaignDailySeries(
        pool,
        profileId,
        "amzn-campaign-book-map",
        "2026-08-14",
        "2026-08-14",
      ),
    ).resolves.toEqual([
      expect.objectContaining({
        date: "2026-08-14",
        estimatedRoyalty: null,
      }),
    ]);
  });

  it("automatically links newly advertised ASINs to existing catalog books", async () => {
    const profileId = await seedProfile(pool);
    const workspace = await pool.query<{
      connection_id: string;
      workspace_id: string;
      amazon_profile_id: string;
    }>(
      `select c.id::text as connection_id, c.workspace_id::text, p.profile_id as amazon_profile_id
       from amazon_connections c
       join amazon_profiles p on p.connection_id = c.id where p.id = $1`,
      [profileId],
    );
    const workspaceId = workspace.rows[0]!.workspace_id;
    const amazonProfileId = workspace.rows[0]!.amazon_profile_id;

    // Create an existing book in the workspace catalog (e.g. from another marketplace)
    const book = await createBook(pool, {
      workspaceId,
      asin: "B0AUTO1234",
      title: "Auto Linked Book",
      format: "paperback",
    });

    const campaign = await upsertCampaign(pool, {
      profileId,
      amazonCampaignId: "amzn-campaign-autolink",
      name: "Autolink Campaign",
      state: "enabled",
    });
    const adGroup = await upsertAdGroup(pool, {
      profileId,
      campaignId: campaign.id,
      amazonAdGroupId: "amzn-ad-group-autolink",
      name: "Autolink ad group",
      state: "enabled",
    });
    await upsertAd(pool, {
      profileId,
      adGroupId: adGroup.id,
      amazonAdId: "amzn-ad-autolink",
      asin: "B0AUTO1234",
      state: "enabled",
    });

    // Before autoLink, it appears in unmapped products
    const unmappedBefore = await listUnmappedAdvertisedProducts(
      pool,
      workspaceId,
    );
    expect(unmappedBefore).toContainEqual(
      expect.objectContaining({
        asin: "B0AUTO1234",
        profileId: amazonProfileId,
      }),
    );

    // Run autoLinkMatchingBooks
    await autoLinkMatchingBooks(pool, profileId);

    // After autoLink, it is automatically linked and no longer unmapped
    const unmappedAfter = await listUnmappedAdvertisedProducts(
      pool,
      workspaceId,
    );
    expect(unmappedAfter).not.toContainEqual(
      expect.objectContaining({ asin: "B0AUTO1234" }),
    );

    const reloadedBook = await getBook(pool, book.id);
    expect(reloadedBook?.marketplaceAsins).toContainEqual({
      profileId: amazonProfileId,
      asin: "B0AUTO1234",
    });
  });

  it("leaves an ASIN unmapped when it matches multiple catalog books", async () => {
    const profileId = await seedProfile(pool);
    const workspace = await pool.query<{ workspace_id: string }>(
      `select c.workspace_id::text from amazon_connections c
       join amazon_profiles p on p.connection_id = c.id where p.id = $1`,
      [profileId],
    );
    const workspaceId = workspace.rows[0]!.workspace_id;

    // The same ASIN exists as both a paperback and an ebook catalog book.
    await createBook(pool, {
      workspaceId,
      asin: "B0AMBIG001",
      title: "Ambiguous Book",
      format: "paperback",
    });
    await createBook(pool, {
      workspaceId,
      asin: "B0AMBIG001",
      title: "Ambiguous Book",
      format: "ebook",
    });

    const campaign = await upsertCampaign(pool, {
      profileId,
      amazonCampaignId: "amzn-campaign-ambiguous",
      name: "Ambiguous Campaign",
      state: "enabled",
    });
    const adGroup = await upsertAdGroup(pool, {
      profileId,
      campaignId: campaign.id,
      amazonAdGroupId: "amzn-ad-group-ambiguous",
      name: "Ambiguous ad group",
      state: "enabled",
    });
    await upsertAd(pool, {
      profileId,
      adGroupId: adGroup.id,
      amazonAdId: "amzn-ad-ambiguous",
      asin: "B0AMBIG001",
      state: "enabled",
    });

    // Auto-link must not throw on the ambiguous ASIN and must not guess.
    await autoLinkMatchingBooks(pool, profileId);

    const unmapped = await listUnmappedAdvertisedProducts(pool, workspaceId);
    expect(unmapped).toContainEqual(
      expect.objectContaining({ asin: "B0AMBIG001" }),
    );
    const links = await pool.query<{ count: string }>(
      `select count(*)::text as count from book_profile_links where profile_id = $1`,
      [profileId],
    );
    expect(links.rows[0]).toEqual({ count: "0" });
  });

  it("leaves an ASIN unmapped when it is already linked to another book", async () => {
    const profileId = await seedProfile(pool);
    const workspace = await pool.query<{ workspace_id: string }>(
      `select c.workspace_id::text from amazon_connections c
       join amazon_profiles p on p.connection_id = c.id where p.id = $1`,
      [profileId],
    );
    const workspaceId = workspace.rows[0]!.workspace_id;

    // The owner already linked the ASIN to another book in this profile.
    const linkedBook = await createBook(pool, {
      workspaceId,
      asin: "B0OTHER001",
      title: "Owner Linked Book",
      format: "paperback",
    });
    const linkResult = await linkBookToProfiles(pool, {
      workspaceId,
      bookId: linkedBook.id,
      profileIds: [profileId],
      asin: "B0TAKEN001",
    });
    expect(linkResult.ok).toBe(true);

    // A second catalog book carries the same ASIN as its catalog ASIN.
    const candidateBook = await createBook(pool, {
      workspaceId,
      asin: "B0TAKEN001",
      title: "Candidate Book",
      format: "paperback",
    });

    const campaign = await upsertCampaign(pool, {
      profileId,
      amazonCampaignId: "amzn-campaign-taken",
      name: "Taken Campaign",
      state: "enabled",
    });
    const adGroup = await upsertAdGroup(pool, {
      profileId,
      campaignId: campaign.id,
      amazonAdGroupId: "amzn-ad-group-taken",
      name: "Taken ad group",
      state: "enabled",
    });
    await upsertAd(pool, {
      profileId,
      adGroupId: adGroup.id,
      amazonAdId: "amzn-ad-taken",
      asin: "B0TAKEN001",
      state: "enabled",
    });

    // Auto-link must not throw on the already-resolved ASIN, must not steal
    // the link for the candidate book, and must leave the existing link alone.
    await autoLinkMatchingBooks(pool, profileId);

    const candidate = await getBook(pool, candidateBook.id);
    expect(candidate?.marketplaceAsins).toEqual([]);
    const existingLink = await pool.query<{
      book_id: string;
      marketplace_asin: string;
      enabled: boolean;
    }>(
      `select book_id::text, marketplace_asin, enabled from book_profile_links
       where profile_id = $1 and marketplace_asin = $2`,
      [profileId, "B0TAKEN001"],
    );
    expect(existingLink.rows).toEqual([
      { book_id: linkedBook.id, marketplace_asin: "B0TAKEN001", enabled: true },
    ]);
    const unmapped = await listUnmappedAdvertisedProducts(pool, workspaceId);
    expect(unmapped).not.toContainEqual(
      expect.objectContaining({ asin: "B0TAKEN001" }),
    );
  });

  it("links a catalog book to a marketplace that has no ads yet", async () => {
    const profileId = await seedProfile(pool);
    const workspace = await pool.query<{
      workspace_id: string;
      connection_id: string;
    }>(
      `select c.workspace_id::text, c.id::text as connection_id
       from amazon_profiles p join amazon_connections c on c.id = p.connection_id
       where p.id = $1`,
      [profileId],
    );
    const workspaceId = workspace.rows[0]!.workspace_id;
    const ukProfile = await pool.query<{ id: string }>(
      `insert into amazon_profiles
         (connection_id, profile_id, region, country_code, currency_code)
       values ($1, 'amzn-profile-uk-' || gen_random_uuid(), 'EU', 'UK', 'GBP')
       returning id::text as id`,
      [workspace.rows[0]!.connection_id],
    );
    const ukProfileId = ukProfile.rows[0]!.id;

    const book = await createBook(pool, {
      workspaceId,
      asin: "B0CV4BRP1G",
      title: "Monster Truck Coloring Book",
      format: "paperback",
    });
    const foreign = await createBook(pool, {
      workspaceId,
      asin: "B0C9SG21QX",
      title: "Tractor Coloring Book",
      format: "paperback",
    });

    const first = await linkBookToProfiles(pool, {
      workspaceId,
      bookId: book.id,
      profileIds: [ukProfileId],
      asin: "B0CV4BRP1G",
    });
    expect(first).toMatchObject({
      ok: true,
      book: {
        id: book.id,
        marketplaceAsins: [
          { profileId: expect.any(String), asin: "B0CV4BRP1G" },
        ],
      },
    });
    if (!first.ok) throw new Error("expected link to succeed");
    expect(first.book.marketplaceAsins[0]?.profileId).not.toBe("");

    const repeated = await linkBookToProfiles(pool, {
      workspaceId,
      bookId: book.id,
      profileIds: [ukProfileId],
      asin: "B0CV4BRP1G",
    });
    expect(repeated).toMatchObject({ ok: true, book: { id: book.id } });

    const mismatch = await linkBookToProfiles(pool, {
      workspaceId,
      bookId: book.id,
      profileIds: [ukProfileId],
      asin: "B0C9SG21QX",
    });
    expect(mismatch).toEqual({ ok: false, reason: "asin_mismatch" });

    const taken = await linkBookToProfiles(pool, {
      workspaceId,
      bookId: foreign.id,
      profileIds: [ukProfileId],
      asin: "B0CV4BRP1G",
    });
    expect(taken).toEqual({ ok: false, reason: "asin_already_linked" });

    const unknownProfile = await linkBookToProfiles(pool, {
      workspaceId,
      bookId: book.id,
      profileIds: ["999999999"],
      asin: "B0CV4BRP1G",
    });
    expect(unknownProfile).toEqual({ ok: false, reason: "not_found" });

    const reloaded = await getBook(pool, book.id);
    expect(reloaded?.marketplaceAsins).toEqual([
      expect.objectContaining({ asin: "B0CV4BRP1G" }),
    ]);
  });

  it("aggregates search terms across campaigns with royalty attribution", async () => {
    const profileId = await seedProfile(pool);
    const workspace = await pool.query<{ workspace_id: string }>(
      `select c.workspace_id::text
       from amazon_profiles p join amazon_connections c on c.id = p.connection_id
       where p.id = $1`,
      [profileId],
    );
    const workspaceId = workspace.rows[0]!.workspace_id;

    // Two campaigns advertising the same book, plus one unmapped ad group.
    for (const suffix of ["1", "2"]) {
      const campaign = await upsertCampaign(pool, {
        profileId,
        amazonCampaignId: `amzn-campaign-st-${suffix}`,
        name: `ST campaign ${suffix}`,
        state: "enabled",
      });
      const adGroup = await upsertAdGroup(pool, {
        profileId,
        campaignId: campaign.id,
        amazonAdGroupId: `amzn-ad-group-st-${suffix}`,
        name: `ST ad group ${suffix}`,
        state: "enabled",
      });
      await upsertAd(pool, {
        profileId,
        adGroupId: adGroup.id,
        amazonAdId: `amzn-ad-st-${suffix}`,
        asin: "B0STTERM01",
        state: "enabled",
      });
    }
    const unmappedCampaign = await upsertCampaign(pool, {
      profileId,
      amazonCampaignId: "amzn-campaign-st-unmapped",
      name: "ST unmapped campaign",
      state: "enabled",
    });
    const unmappedAdGroup = await upsertAdGroup(pool, {
      profileId,
      campaignId: unmappedCampaign.id,
      amazonAdGroupId: "amzn-ad-group-st-unmapped",
      name: "ST unmapped ad group",
      state: "enabled",
    });
    await upsertAd(pool, {
      profileId,
      adGroupId: unmappedAdGroup.id,
      amazonAdId: "amzn-ad-st-unmapped",
      asin: "B0UNMAPPED9",
      state: "enabled",
    });

    const book = await mapAdvertisedProductToBook(pool, {
      workspaceId,
      profileIds: [profileId],
      asin: "B0STTERM01",
      title: "Search term book",
      format: "ebook",
    });
    await upsertBookEconomics(pool, {
      bookId: book!.id,
      profileId,
      effectiveFrom: "2026-08-13",
      currency: "USD",
      listPrice: "9.99",
      estimatedRoyaltyPerSale: "4.25",
      targetAcos: "0.30",
      goalMode: "profit",
    });

    const metricValues = {
      impressions: 100,
      clicks: 10,
      purchases7d: 2,
      sales7d: "20.00",
      purchases14d: 2,
      sales14d: "20.00",
      unitsSoldClicks7d: 2,
      unitsSoldClicks14d: 2,
      currency: "USD",
    };
    await upsertSearchTermMetrics(pool, [
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-st-1",
        adGroupId: "amzn-ad-group-st-1",
        targetId: "amzn-target-st-1",
        searchTerm: "fantasy books",
        metricDate: "2026-08-13",
        cost: "5.00",
        sales: "20.00",
        orders: 2,
        units: 2,
      },
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-st-2",
        adGroupId: "amzn-ad-group-st-2",
        targetId: "amzn-target-st-2",
        searchTerm: "fantasy books",
        metricDate: "2026-08-13",
        cost: "3.00",
        sales: "8.00",
        orders: 1,
        units: 1,
        purchases14d: 1,
        sales14d: "8.00",
        unitsSoldClicks14d: 1,
      },
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-st-1",
        adGroupId: "amzn-ad-group-st-1",
        targetId: "amzn-target-st-1",
        searchTerm: "dragons",
        metricDate: "2026-08-13",
        cost: "4.00",
        sales: "0.00",
        orders: 0,
        units: 0,
        purchases14d: 0,
        sales14d: "0.00",
        unitsSoldClicks14d: 0,
      },
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-st-unmapped",
        adGroupId: "amzn-ad-group-st-unmapped",
        targetId: "amzn-target-st-unmapped",
        searchTerm: "unmapped series",
        metricDate: "2026-08-13",
        cost: "6.00",
        sales: "10.00",
        orders: 1,
        units: 1,
        purchases14d: 1,
        sales14d: "10.00",
        unitsSoldClicks14d: 1,
      },
      // One order shipping four copies, on a day outside the windows below.
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-st-1",
        adGroupId: "amzn-ad-group-st-1",
        targetId: "amzn-target-st-1",
        searchTerm: "fantasy books",
        metricDate: "2026-08-20",
        cost: "2.00",
        sales: "40.00",
        orders: 1,
        units: 4,
        purchases14d: 1,
        sales14d: "40.00",
        unitsSoldClicks14d: 4,
      },
    ]);

    const rollup = await listSearchTermRollupRows(
      pool,
      workspaceId,
      "2026-08-13",
      "2026-08-14",
    );
    expect(rollup).toEqual([
      // Ordered by spend desc.
      expect.objectContaining({
        searchTerm: "fantasy books",
        campaignCount: 2,
        countryCodes: ["US"],
        currency: "USD",
        totals: expect.objectContaining({ cost: "8.0000", orders: 3 }),
        // (2 + 1 orders) × 4.25 royalty per sale.
        estimatedRoyalty: "12.7500",
        economicsMissing: false,
        dataCurrentThrough: "2026-08-13",
        mixedCurrency: false,
      }),
      expect.objectContaining({
        searchTerm: "unmapped series",
        campaignCount: 1,
        estimatedRoyalty: null,
        economicsMissing: true,
      }),
      expect.objectContaining({
        searchTerm: "dragons",
        campaignCount: 1,
        // No orders → zero royalty, not missing economics.
        estimatedRoyalty: "0",
        economicsMissing: false,
      }),
    ]);

    const multiCopy = await listSearchTermRollupRows(
      pool,
      workspaceId,
      "2026-08-20",
      "2026-08-20",
    );
    expect(multiCopy).toEqual([
      expect.objectContaining({
        searchTerm: "fantasy books",
        totals: expect.objectContaining({ orders: 1, units: 4 }),
        // 4 copies × 4.25 royalty per copy, not one royalty for the order.
        estimatedRoyalty: "17.0000",
        economicsMissing: false,
      }),
    ]);

    const breakdown = await listSearchTermCampaignRows(
      pool,
      workspaceId,
      "fantasy books",
      "2026-08-13",
      "2026-08-14",
    );
    expect(breakdown).toEqual([
      expect.objectContaining({
        amazonCampaignId: "amzn-campaign-st-1",
        countryCode: "US",
        name: "ST campaign 1",
        totals: expect.objectContaining({ cost: "5.0000", orders: 2 }),
        estimatedRoyalty: "8.5000",
        economicsMissing: false,
      }),
      expect.objectContaining({
        amazonCampaignId: "amzn-campaign-st-2",
        name: "ST campaign 2",
        totals: expect.objectContaining({ cost: "3.0000", orders: 1 }),
        estimatedRoyalty: "4.2500",
        economicsMissing: false,
      }),
    ]);

    // Product filter keeps only ad groups advertising the selected book.
    const filtered = await listSearchTermRollupRows(
      pool,
      workspaceId,
      "2026-08-13",
      "2026-08-14",
      [BigInt(book!.id)],
    );
    expect(filtered.map((row) => row.searchTerm)).toEqual([
      "fantasy books",
      "dragons",
    ]);

    const filteredBreakdown = await listSearchTermCampaignRows(
      pool,
      workspaceId,
      "unmapped series",
      "2026-08-13",
      "2026-08-14",
      [BigInt(book!.id)],
    );
    expect(filteredBreakdown).toEqual([]);

    // Market filter restricts the rollup to one marketplace's facts.
    const usOnly = await listSearchTermRollupRows(
      pool,
      workspaceId,
      "2026-08-13",
      "2026-08-14",
      null,
      "US",
    );
    expect(usOnly.map((row) => row.searchTerm)).toEqual(
      rollup.map((row) => row.searchTerm),
    );
    const deOnly = await listSearchTermRollupRows(
      pool,
      workspaceId,
      "2026-08-13",
      "2026-08-14",
      null,
      "DE",
    );
    expect(deOnly).toEqual([]);

    // Daily series aggregates both campaigns of the selected market per day.
    const daily = await searchTermDailySeries(
      pool,
      workspaceId,
      "fantasy books",
      "US",
      "2026-08-13",
      "2026-08-14",
    );
    expect(daily).toEqual([
      {
        date: "2026-08-13",
        cost: "8.0000",
        sales: "28.0000",
        orders: 3,
        currency: "USD",
        // (2 + 1 orders) × 4.25 royalty per sale.
        estimatedRoyalty: "12.7500",
      },
    ]);

    // A market without data yields no points.
    await expect(
      searchTermDailySeries(
        pool,
        workspaceId,
        "fantasy books",
        "GB",
        "2026-08-13",
        "2026-08-14",
      ),
    ).resolves.toEqual([]);

    // A day with orders but incomplete economics reports null royalty.
    const unmappedDaily = await searchTermDailySeries(
      pool,
      workspaceId,
      "unmapped series",
      "US",
      "2026-08-13",
      "2026-08-14",
    );
    expect(unmappedDaily).toEqual([
      expect.objectContaining({ estimatedRoyalty: null }),
    ]);

    // Presence ignores the date window: all-time markets and latest fact.
    const presence = await listSearchTermPresence(
      pool,
      workspaceId,
      "fantasy books",
    );
    expect(presence).toEqual([
      { countryCode: "US", currency: "USD", lastMetricDate: "2026-08-20" },
    ]);

    // The book filter applies to presence exactly like the windowed rows.
    await expect(
      listSearchTermPresence(pool, workspaceId, "unmapped series", [
        BigInt(book!.id),
      ]),
    ).resolves.toEqual([]);
    await expect(
      listSearchTermPresence(pool, workspaceId, "never served"),
    ).resolves.toEqual([]);
  });

  it("filters dashboard rows and recommendations by selected books", async () => {
    const profileId = await seedProfile(pool);
    const workspace = await pool.query<{ workspace_id: string }>(
      `select c.workspace_id::text
       from amazon_profiles p join amazon_connections c on c.id = p.connection_id
       where p.id = $1`,
      [profileId],
    );
    const workspaceId = workspace.rows[0]!.workspace_id;

    // Campaign A advertises book A, campaign B advertises book B; a third
    // book has no enabled link to any advertised ASIN.
    const pks: Record<string, { campaignId: string; adGroupId: string }> = {};
    for (const suffix of ["a", "b"]) {
      const campaign = await upsertCampaign(pool, {
        profileId,
        amazonCampaignId: `amzn-campaign-bf-${suffix}`,
        name: `BF campaign ${suffix}`,
        state: "enabled",
      });
      const adGroup = await upsertAdGroup(pool, {
        profileId,
        campaignId: campaign.id,
        amazonAdGroupId: `amzn-ad-group-bf-${suffix}`,
        name: `BF ad group ${suffix}`,
        state: "enabled",
      });
      await upsertAd(pool, {
        profileId,
        adGroupId: adGroup.id,
        amazonAdId: `amzn-ad-bf-${suffix}`,
        asin: `B0BF${suffix.toUpperCase()}0001`,
        state: "enabled",
      });
      pks[suffix] = { campaignId: campaign.id, adGroupId: adGroup.id };
    }
    const bookA = await mapAdvertisedProductToBook(pool, {
      workspaceId,
      profileIds: [profileId],
      asin: "B0BFA0001",
      title: "Filter book A",
      format: "ebook",
    });
    const bookB = await mapAdvertisedProductToBook(pool, {
      workspaceId,
      profileIds: [profileId],
      asin: "B0BFB0001",
      title: "Filter book B",
      format: "ebook",
    });
    const unadvertised = await pool.query<{ id: string }>(
      `insert into books (workspace_id, asin, title, format)
       values ($1, 'B0BFNONE01', 'Unadvertised book', 'ebook')
       returning id::text as id`,
      [workspaceId],
    );
    const aOnly = [BigInt(bookA!.id)];
    const both = [BigInt(bookA!.id), BigInt(bookB!.id)];
    const noMatch = [BigInt(unadvertised.rows[0]!.id)];

    const metricValues = {
      impressions: 100,
      clicks: 10,
      purchases7d: 2,
      sales7d: "20.00",
      purchases14d: 2,
      sales14d: "20.00",
      units: 2,
      unitsSoldClicks7d: 2,
      unitsSoldClicks14d: 2,
      currency: "USD",
    };
    await upsertCampaignMetrics(pool, [
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-bf-a",
        metricDate: "2026-08-13",
        cost: "10.00",
        sales: "40.00",
        orders: 4,
      },
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-bf-b",
        metricDate: "2026-08-13",
        cost: "30.00",
        sales: "90.00",
        orders: 9,
      },
    ]);
    await upsertSearchTermMetrics(pool, [
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-bf-a",
        adGroupId: "amzn-ad-group-bf-a",
        targetId: "amzn-target-bf-a",
        searchTerm: "alpha term",
        metricDate: "2026-08-13",
        cost: "10.00",
        sales: "40.00",
        orders: 4,
      },
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-bf-b",
        adGroupId: "amzn-ad-group-bf-b",
        targetId: "amzn-target-bf-b",
        searchTerm: "beta term",
        metricDate: "2026-08-13",
        cost: "30.00",
        sales: "90.00",
        orders: 9,
      },
    ]);

    // Campaign rows: no filter, single book, union of two, no match, and an
    // empty selection behaving like no filter.
    const unfiltered = await listCampaignRows(
      pool,
      workspaceId,
      "2026-08-13",
      "2026-08-14",
    );
    expect(unfiltered).toHaveLength(2);
    expect(
      unfiltered.find((row) => row.amazonCampaignId === "amzn-campaign-bf-a")
        ?.bookIds,
    ).toEqual([bookA!.id]);
    expect(
      unfiltered.find((row) => row.amazonCampaignId === "amzn-campaign-bf-b")
        ?.bookIds,
    ).toEqual([bookB!.id]);

    const onlyA = await listCampaignRows(
      pool,
      workspaceId,
      "2026-08-13",
      "2026-08-14",
      aOnly,
    );
    expect(onlyA.map((row) => row.amazonCampaignId)).toEqual([
      "amzn-campaign-bf-a",
    ]);
    expect(onlyA[0]!.totals.cost).toBe("10.0000");

    const union = await listCampaignRows(
      pool,
      workspaceId,
      "2026-08-13",
      "2026-08-14",
      both,
    );
    expect(union.map((row) => row.amazonCampaignId).sort()).toEqual([
      "amzn-campaign-bf-a",
      "amzn-campaign-bf-b",
    ]);

    const emptySelection = await listCampaignRows(
      pool,
      workspaceId,
      "2026-08-13",
      "2026-08-14",
      [],
    );
    expect(emptySelection).toHaveLength(2);

    await expect(
      listCampaignRows(pool, workspaceId, "2026-08-13", "2026-08-14", noMatch),
    ).resolves.toEqual([]);

    // Cross-campaign search terms follow the same selection.
    const termsA = await listSearchTermRollupRows(
      pool,
      workspaceId,
      "2026-08-13",
      "2026-08-14",
      aOnly,
    );
    expect(termsA.map((row) => row.searchTerm)).toEqual(["alpha term"]);
    expect(termsA[0]!.totals.cost).toBe("10.0000");
    expect(termsA[0]!.bookIds).toEqual([bookA!.id]);

    const termsBoth = await listSearchTermRollupRows(
      pool,
      workspaceId,
      "2026-08-13",
      "2026-08-14",
      both,
    );
    expect(termsBoth.map((row) => row.searchTerm).sort()).toEqual([
      "alpha term",
      "beta term",
    ]);

    await expect(
      listSearchTermRollupRows(
        pool,
        workspaceId,
        "2026-08-13",
        "2026-08-14",
        noMatch,
      ),
    ).resolves.toEqual([]);

    await expect(
      listSearchTermCampaignRows(
        pool,
        workspaceId,
        "beta term",
        "2026-08-13",
        "2026-08-14",
        aOnly,
      ),
    ).resolves.toEqual([]);
    const betaBoth = await listSearchTermCampaignRows(
      pool,
      workspaceId,
      "beta term",
      "2026-08-13",
      "2026-08-14",
      both,
    );
    expect(betaBoth.map((row) => row.amazonCampaignId)).toEqual([
      "amzn-campaign-bf-b",
    ]);

    const dailyA = await searchTermDailySeries(
      pool,
      workspaceId,
      "alpha term",
      "US",
      "2026-08-13",
      "2026-08-14",
      aOnly,
    );
    expect(dailyA).toHaveLength(1);
    await expect(
      searchTermDailySeries(
        pool,
        workspaceId,
        "beta term",
        "US",
        "2026-08-13",
        "2026-08-14",
        aOnly,
      ),
    ).resolves.toEqual([]);

    // The overview summary totals follow the same filter. Conversion counts
    // come from the 14-day columns (purchases14d = 2 per campaign here), not
    // the 7-day `orders` mirror.
    await expect(
      dashboardTotals(pool, profileId, "2026-08-13", "2026-08-14", aOnly),
    ).resolves.toMatchObject({ cost: "10.0000", orders: 2 });
    await expect(
      dashboardTotals(pool, profileId, "2026-08-13", "2026-08-14", both),
    ).resolves.toMatchObject({ cost: "40.0000", orders: 4 });
    await expect(
      dashboardTotals(pool, profileId, "2026-08-13", "2026-08-14", noMatch),
    ).resolves.toBeNull();

    // Recommendations: campaign-linked, ad-group-linked, and one without any
    // book attribution (stays listed under every selection).
    const recDefaults = {
      profileId,
      type: "expensive_target" as const,
      priority: 2,
      evidenceWindowStart: "2026-08-01",
      evidenceWindowEnd: "2026-08-13",
      rationale: "book filter coverage",
      confidence: "0.8",
      ruleVersion: "expensive_target@1",
      dataFreshnessAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      evidenceInputs: {},
    };
    const recCampaignA = await insertRecommendation(pool, {
      ...recDefaults,
      campaignId: pks["a"]!.campaignId,
    });
    const recCampaignB = await insertRecommendation(pool, {
      ...recDefaults,
      campaignId: pks["b"]!.campaignId,
    });
    const recAdGroupA = await insertRecommendation(pool, {
      ...recDefaults,
      campaignId: pks["a"]!.campaignId,
      adGroupId: pks["a"]!.adGroupId,
    });
    const recProfileLevel = await insertRecommendation(pool, recDefaults);

    const recsA = await listRecommendationsByWorkspace(pool, workspaceId, {
      bookIds: aOnly,
    });
    expect(recsA.map((rec) => rec.id).sort()).toEqual(
      [recCampaignA.id, recAdGroupA.id, recProfileLevel.id].map(String).sort(),
    );

    const recsBoth = await listRecommendationsByWorkspace(pool, workspaceId, {
      bookIds: both,
    });
    expect(recsBoth.map((rec) => rec.id).sort()).toEqual(
      [recCampaignA.id, recCampaignB.id, recAdGroupA.id, recProfileLevel.id]
        .map(String)
        .sort(),
    );

    const recsNone = await listRecommendationsByWorkspace(pool, workspaceId, {
      bookIds: noMatch,
    });
    expect(recsNone.map((rec) => rec.id)).toEqual([String(recProfileLevel.id)]);
  });

  it("recommendations store immutable evidence and expire stale rows", async () => {
    const profileId = await seedProfile(pool);
    const rec = await insertRecommendation(pool, {
      profileId,
      type: "expensive_target",
      priority: 2,
      evidenceWindowStart: "2026-07-01",
      evidenceWindowEnd: "2026-07-14",
      currentValue: "0.75",
      proposedValue: "0.64",
      rationale: "ACoS materially above target",
      confidence: "0.8",
      ruleVersion: "expensive_target@1",
      dataFreshnessAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() - 60_000).toISOString(), // already stale
      evidenceInputs: { clicks: 42, cost: "31.50", acos: 0.63 },
    });
    expect(rec.state).toBe("pending");

    const evidence = await pool.query<{ inputs: unknown }>(
      `select inputs from recommendation_evidence where recommendation_id = $1`,
      [rec.id],
    );
    expect(evidence.rows[0]!.inputs).toEqual({
      clicks: 42,
      cost: "31.50",
      acos: 0.63,
    });

    // Guarded transition + stale expiry.
    const approved = await transitionRecommendationState(
      pool,
      rec.id,
      "pending",
      "approved",
    );
    expect(approved?.state).toBe("approved");
    const doubleApprove = await transitionRecommendationState(
      pool,
      rec.id,
      "pending",
      "approved",
    );
    expect(doubleApprove).toBeNull();

    const stale = await insertRecommendation(pool, {
      profileId,
      type: "low_impressions",
      priority: 4,
      evidenceWindowStart: "2026-07-01",
      evidenceWindowEnd: "2026-07-14",
      rationale: "Little traffic",
      confidence: "0.4",
      ruleVersion: "low_impressions@1",
      dataFreshnessAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      evidenceInputs: {},
    });
    expect(await expireStaleRecommendations(pool)).toBeGreaterThanOrEqual(1);
    const states = await pool.query<{ state: string }>(
      `select state from recommendations where id = any($1::bigint[])`,
      [[rec.id, stale.id]],
    );
    expect(states.rows.map((r) => r.state).sort()).toEqual([
      "approved",
      "expired",
    ]);
  });

  it("dismissals suppress a finding by identity until they lapse", async () => {
    const profileId = await seedProfile(pool);
    // Every nullable part of the identity is null here, which is exactly the
    // shape of a cannibalization finding — the unique constraint and the
    // lookup must treat those nulls as equal.
    const identity = {
      profileId,
      type: "cannibalization_conflict",
      searchTerm: "tractor colouring book",
    };
    const soon = new Date(Date.now() + 86_400_000).toISOString();
    await upsertRecommendationDismissal(pool, {
      ...identity,
      dismissedUntil: soon,
    });
    // Re-rejecting refreshes the same row rather than inserting a second one.
    await upsertRecommendationDismissal(pool, {
      ...identity,
      searchTerm: "  Tractor Colouring Book ",
      dismissedUntil: soon,
    });
    const count = await pool.query<{ count: string }>(
      `select count(*)::text as count from recommendation_dismissals
       where profile_id = $1`,
      [profileId],
    );
    expect(count.rows[0]!.count).toBe("1");

    expect(await activeDismissalExists(pool, identity)).toBe(true);
    expect(
      await activeDismissalExists(
        pool,
        identity,
        new Date(Date.now() + 2 * 86_400_000),
      ),
    ).toBe(false);
    expect(
      await activeDismissalExists(pool, {
        ...identity,
        searchTerm: "dinosaur colouring book",
      }),
    ).toBe(false);
  });

  it("search term exclusions add, list, and remove with normalization", async () => {
    const workspace = await pool.query<{ id: string }>(
      `insert into workspaces (name) values ('exclusions workspace') returning id`,
    );
    const workspaceId = workspace.rows[0]!.id;

    // The term is stored trimmed + lowercased, like recommendation_dismissals.
    const first = await addExclusion(
      pool,
      workspaceId,
      "  Tractor Colouring Book ",
    );
    expect(first.created).toBe(true);
    expect(first.exclusion.searchTerm).toBe("tractor colouring book");

    // Re-adding (any casing) converges on the same row instead of duplicating.
    const replay = await addExclusion(
      pool,
      workspaceId,
      "TRACTOR COLOURING BOOK",
    );
    expect(replay.created).toBe(false);
    expect(replay.exclusion.id).toBe(first.exclusion.id);
    await addExclusion(pool, workspaceId, "dinosaur colouring book");
    const listed = await listExclusions(pool, workspaceId);
    expect(listed.map((row) => row.searchTerm)).toEqual([
      "dinosaur colouring book",
      "tractor colouring book",
    ]);

    // Removal is normalized too; removing a missing term reports false.
    expect(
      await removeExclusion(pool, workspaceId, " Tractor Colouring Book"),
    ).toBe(true);
    expect(
      await removeExclusion(pool, workspaceId, "tractor colouring book"),
    ).toBe(false);
    expect(await listExclusions(pool, workspaceId)).toHaveLength(1);
  });

  it("change set creation is idempotent by fingerprint", async () => {
    const profileId = await seedProfile(pool);
    const user = await pool.query<{ id: string }>(
      `insert into users (email) values ('owner@example.com') returning id`,
    );
    const creatorUserId = user.rows[0]!.id;
    const action = {
      actionType: "update_bid" as const,
      beforeValue: "0.75",
      afterValue: "0.64",
      fingerprint: buildChangeActionFingerprint({
        changeSetId: "pending",
        actionType: "update_bid",
        beforeValue: "0.75",
        afterValue: "0.64",
      }),
    };
    const input = {
      profileId,
      creatorUserId,
      fingerprint: buildChangeSetFingerprint({
        profileId,
        creatorUserId,
        actions: [action],
      }),
      actions: [action],
    };
    const first = await createChangeSet(pool, input);
    expect(first.created).toBe(true);
    expect(first.actions).toHaveLength(1);

    // Replay with the same fingerprint returns the original set.
    const replay = await createChangeSet(pool, input);
    expect(replay.created).toBe(false);
    expect(replay.changeSet.id).toBe(first.changeSet.id);
    expect(replay.actions[0]!.id).toBe(first.actions[0]!.id);

    const byFingerprint = await findChangeActionByFingerprint(
      pool,
      action.fingerprint,
    );
    expect(byFingerprint?.id).toBe(first.actions[0]!.id);
  });

  it("listRecentAppliedActions falls back to the Amazon entity id when no internal target exists", async () => {
    const profileId = await seedProfile(pool);
    const user = await pool.query<{ id: string }>(
      `insert into users (email) values ('cooldown@example.com') returning id`,
    );
    const set = await pool.query<{ id: string }>(
      `insert into change_sets (profile_id, creator_user_id, status, fingerprint, applied_at)
       values ($1, $2, 'applied', 'fp-recent-coalesce', now()) returning id`,
      [profileId, user.rows[0]!.id],
    );
    // Live bid applies record only the Amazon entity id; the cooldown input
    // must surface it as targetId or matching degenerates to null = null.
    await pool.query(
      `insert into change_actions (change_set_id, action_type, fingerprint, status, amazon_entity_id)
       values ($1, 'update_bid', 'afp-recent-coalesce', 'applied', '454063756440621')`,
      [set.rows[0]!.id],
    );

    const recent = await listRecentAppliedActions(
      pool,
      profileId,
      new Date(Date.now() - 86_400_000),
    );
    expect(recent).toHaveLength(1);
    expect(recent[0]!.targetId).toBe("454063756440621");
  });

  it("accepts the remove_negative_target action type", async () => {
    const profileId = await seedProfile(pool);
    const user = await pool.query<{ id: string }>(
      `insert into users (email) values ('negative-removal@example.com') returning id`,
    );
    const set = await pool.query<{ id: string }>(
      `insert into change_sets (profile_id, creator_user_id, status, fingerprint)
       values ($1, $2, 'draft', 'fp-remove-negative-target') returning id`,
      [profileId, user.rows[0]!.id],
    );
    const inserted = await pool.query<{ action_type: string }>(
      `insert into change_actions (change_set_id, action_type, fingerprint, status, amazon_entity_id)
       values ($1, 'remove_negative_target', 'afp-remove-negative-target', 'pending', '770123456')
       returning action_type`,
      [set.rows[0]!.id],
    );
    expect(inserted.rows[0]!.action_type).toBe("remove_negative_target");
  });

  it("values overview royalty per book and marketplace, not one rate per country", async () => {
    const profileId = await seedProfile(pool);
    const workspace = await pool.query<{
      workspace_id: string;
      connection_id: string;
    }>(
      `select c.workspace_id::text, c.id::text as connection_id
       from amazon_profiles p join amazon_connections c on c.id = p.connection_id
       where p.id = $1`,
      [profileId],
    );
    const workspaceId = workspace.rows[0]!.workspace_id;
    const ukProfile = await pool.query<{ id: string }>(
      `insert into amazon_profiles
         (connection_id, profile_id, region, country_code, currency_code)
       values ($1, 'amzn-profile-uk-' || gen_random_uuid(), 'EU', 'GB', 'GBP')
       returning id::text as id`,
      [workspace.rows[0]!.connection_id],
    );
    const ukProfileId = ukProfile.rows[0]!.id;

    const usCampaign = await upsertCampaign(pool, {
      profileId,
      amazonCampaignId: "amzn-campaign-ov-us",
      name: "US campaign",
      state: "enabled",
    });
    const usAdGroup = await upsertAdGroup(pool, {
      profileId,
      campaignId: usCampaign.id,
      amazonAdGroupId: "amzn-ad-group-ov-us",
      name: "US ad group",
      state: "enabled",
    });
    await upsertAd(pool, {
      profileId,
      adGroupId: usAdGroup.id,
      amazonAdId: "amzn-ad-ov-tractor",
      asin: "B0TRACTOR1",
      state: "enabled",
    });
    await upsertAd(pool, {
      profileId,
      adGroupId: usAdGroup.id,
      amazonAdId: "amzn-ad-ov-other",
      asin: "B0OTHER0001",
      state: "enabled",
    });

    const ukCampaign = await upsertCampaign(pool, {
      profileId: ukProfileId,
      amazonCampaignId: "amzn-campaign-ov-uk",
      name: "UK campaign",
      state: "enabled",
    });
    const ukAdGroup = await upsertAdGroup(pool, {
      profileId: ukProfileId,
      campaignId: ukCampaign.id,
      amazonAdGroupId: "amzn-ad-group-ov-uk",
      name: "UK ad group",
      state: "enabled",
    });
    await upsertAd(pool, {
      profileId: ukProfileId,
      adGroupId: ukAdGroup.id,
      amazonAdId: "amzn-ad-ov-tractor-uk",
      asin: "B0TRACTOR1",
      state: "enabled",
    });

    const tractor = await mapAdvertisedProductToBook(pool, {
      workspaceId,
      profileIds: [profileId, ukProfileId],
      asin: "B0TRACTOR1",
      title: "Tractor Coloring Book",
      format: "paperback",
    });
    const other = await mapAdvertisedProductToBook(pool, {
      workspaceId,
      profileIds: [profileId],
      asin: "B0OTHER0001",
      title: "Other Coloring Book",
      format: "paperback",
    });

    await upsertBookEconomics(pool, {
      bookId: tractor!.id,
      profileId,
      effectiveFrom: "2026-08-13",
      currency: "USD",
      listPrice: "10.45",
      estimatedRoyaltyPerSale: "3.43",
      goalMode: "balanced",
    });
    await upsertBookEconomics(pool, {
      bookId: tractor!.id,
      profileId: ukProfileId,
      effectiveFrom: "2026-08-13",
      currency: "GBP",
      listPrice: "8.99",
      estimatedRoyaltyPerSale: "1.50",
      goalMode: "balanced",
    });
    await upsertBookEconomics(pool, {
      bookId: other!.id,
      profileId,
      effectiveFrom: "2026-08-18",
      currency: "USD",
      listPrice: "9.99",
      estimatedRoyaltyPerSale: "2.09",
      goalMode: "balanced",
    });

    const metricValues = {
      impressions: 100,
      clicks: 10,
      cost: "5.00",
      sales: "20.00",
      purchases7d: 2,
      sales7d: "20.00",
      purchases14d: 2,
      sales14d: "20.00",
      units: 2,
      unitsSoldClicks7d: 2,
      unitsSoldClicks14d: 2,
    };
    await upsertAdvertisedProductMetrics(pool, [
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-ov-us",
        adGroupId: "amzn-ad-group-ov-us",
        adId: "amzn-ad-ov-tractor",
        metricDate: "2026-08-13",
        orders: 6,
        purchases14d: 6,
        currency: "USD",
      },
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-ov-us",
        adGroupId: "amzn-ad-group-ov-us",
        adId: "amzn-ad-ov-other",
        metricDate: "2026-08-18",
        orders: 4,
        purchases14d: 4,
        currency: "USD",
      },
      {
        ...metricValues,
        profileId: ukProfileId,
        campaignId: "amzn-campaign-ov-uk",
        adGroupId: "amzn-ad-group-ov-uk",
        adId: "amzn-ad-ov-tractor-uk",
        metricDate: "2026-08-13",
        orders: 2,
        currency: "GBP",
      },
      // Six orders shipping eight copies (someone bought several at once).
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-ov-us",
        adGroupId: "amzn-ad-group-ov-us",
        adId: "amzn-ad-ov-tractor",
        metricDate: "2026-08-19",
        orders: 6,
        units: 8,
        purchases14d: 6,
        unitsSoldClicks14d: 8,
        currency: "USD",
      },
      // Imported before the units columns existed: units stay 0 with orders.
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-campaign-ov-us",
        adGroupId: "amzn-ad-group-ov-us",
        adId: "amzn-ad-ov-tractor",
        metricDate: "2026-08-20",
        orders: 3,
        units: 0,
        purchases14d: 3,
        unitsSoldClicks14d: 0,
        currency: "USD",
      },
    ]);

    const tractorOnly = [BigInt(tractor!.id)];
    const usTractor = await overviewRoyaltySeries(
      pool,
      [profileId],
      "2026-08-13",
      "2026-08-13",
      tractorOnly,
    );
    expect(usTractor).toEqual([
      {
        date: "2026-08-13",
        profilePk: profileId,
        currency: "USD",
        estimatedRoyalty: "20.5800",
        economicsMissing: false,
      },
    ]);

    // Royalty is earned per copy, so a multi-copy order counts every copy;
    // a day whose units were never imported falls back to its orders.
    const usTractorCopies = await overviewRoyaltySeries(
      pool,
      [profileId],
      "2026-08-19",
      "2026-08-20",
      tractorOnly,
    );
    expect(usTractorCopies).toEqual([
      {
        date: "2026-08-19",
        profilePk: profileId,
        currency: "USD",
        estimatedRoyalty: "27.4400",
        economicsMissing: false,
      },
      {
        date: "2026-08-20",
        profilePk: profileId,
        currency: "USD",
        estimatedRoyalty: "10.2900",
        economicsMissing: false,
      },
    ]);

    const usAll = await overviewRoyaltySeries(
      pool,
      [profileId],
      "2026-08-13",
      "2026-08-18",
    );
    expect(usAll).toEqual([
      {
        date: "2026-08-13",
        profilePk: profileId,
        currency: "USD",
        estimatedRoyalty: "20.5800",
        economicsMissing: false,
      },
      {
        date: "2026-08-18",
        profilePk: profileId,
        currency: "USD",
        estimatedRoyalty: "8.3600",
        economicsMissing: false,
      },
    ]);

    const ukTractor = await overviewRoyaltySeries(
      pool,
      [ukProfileId],
      "2026-08-13",
      "2026-08-13",
      tractorOnly,
    );
    expect(ukTractor).toEqual([
      {
        date: "2026-08-13",
        profilePk: ukProfileId,
        currency: "GBP",
        estimatedRoyalty: "3.0000",
        economicsMissing: false,
      },
    ]);
  });

  it("stores api tokens hash-only and revokes them per workspace", async () => {
    const workspace = await pool.query<{ id: string }>(
      `insert into workspaces (name) values ('token workspace') returning id`,
    );
    const workspaceId = workspace.rows[0]!.id;

    const created = await createApiToken(pool, {
      workspaceId,
      label: "ci-agent",
      tokenHash: "a".repeat(64),
    });
    expect(created.scopes).toEqual(["mcp:read"]);
    expect(created.revokedAt).toBeNull();

    // The hash is unique; a duplicate presentation converges to an error.
    await expect(
      createApiToken(pool, {
        workspaceId,
        label: "duplicate",
        tokenHash: "a".repeat(64),
      }),
    ).rejects.toThrow();

    const found = await findActiveApiTokenByHash(pool, "a".repeat(64));
    expect(found?.id).toBe(created.id);
    expect(await findActiveApiTokenByHash(pool, "b".repeat(64))).toBeNull();

    await touchApiToken(pool, created.id);
    const listed = await listApiTokens(pool, workspaceId);
    expect(listed[0]?.lastUsedAt).not.toBeNull();

    // Tokens are workspace-scoped: a foreign workspace cannot revoke them.
    expect(await revokeApiToken(pool, "999999", created.id)).toBe(false);
    expect(await revokeApiToken(pool, workspaceId, created.id)).toBe(true);
    expect(await findActiveApiTokenByHash(pool, "a".repeat(64))).toBeNull();
  });

  it("rolls up workspace negatives with before/window facts and campaign coverage", async () => {
    const profileId = await seedProfile(pool);
    const workspace = await pool.query<{
      workspace_id: string;
      connection_id: string;
    }>(
      `select c.workspace_id::text, c.id::text as connection_id
       from amazon_profiles p join amazon_connections c on c.id = p.connection_id
       where p.id = $1`,
      [profileId],
    );
    const workspaceId = workspace.rows[0]!.workspace_id;
    const connectionId = workspace.rows[0]!.connection_id;

    async function seedCampaign(
      suffix: string,
      asin: string,
      state = "enabled",
    ) {
      const campaign = await upsertCampaign(pool, {
        profileId,
        amazonCampaignId: `amzn-inv-c-${suffix}`,
        name: `Inventory ${suffix}`,
        state,
      });
      const adGroup = await upsertAdGroup(pool, {
        profileId,
        campaignId: campaign.id,
        amazonAdGroupId: `amzn-inv-ag-${suffix}`,
        name: `Inventory ag ${suffix}`,
        state: "enabled",
      });
      await upsertAd(pool, {
        profileId,
        adGroupId: adGroup.id,
        amazonAdId: `amzn-inv-ad-${suffix}`,
        asin,
        state: "enabled",
      });
      return campaign;
    }

    const blocked = await seedCampaign("blocked", "B0INVBOOK1");
    await seedCampaign("leak", "B0INVBOOK1");
    const paused = await seedCampaign("paused", "B0INVBOOK1", "paused");
    const otherBook = await seedCampaign("other", "B0INVBOOK2");
    const product = await seedCampaign("product", "B0INVBOOK1");
    const deleted = await seedCampaign("deleted", "B0INVBOOK1");

    await upsertNegativeKeyword(pool, {
      profileId,
      campaignId: blocked.id,
      amazonNegativeKeywordId: "amzn-inv-neg-blocked",
      keywordText: "free books",
      matchType: "NEGATIVE_EXACT",
      state: "ENABLED",
    });
    await upsertNegativeKeyword(pool, {
      profileId,
      campaignId: blocked.id,
      amazonNegativeKeywordId: "amzn-inv-neg-blocked-phrase",
      keywordText: "free books",
      matchType: "NEGATIVE_PHRASE",
      state: "ENABLED",
    });
    await upsertNegativeKeyword(pool, {
      profileId,
      campaignId: paused.id,
      amazonNegativeKeywordId: "amzn-inv-neg-paused",
      keywordText: "free books",
      matchType: "NEGATIVE_EXACT",
      state: "ENABLED",
    });
    await upsertNegativeKeyword(pool, {
      profileId,
      campaignId: otherBook.id,
      amazonNegativeKeywordId: "amzn-inv-neg-other",
      keywordText: "other term",
      matchType: "NEGATIVE_EXACT",
      state: "ENABLED",
    });
    await upsertNegativeKeyword(pool, {
      profileId,
      campaignId: deleted.id,
      amazonNegativeKeywordId: "amzn-inv-neg-deleted",
      keywordText: "gone books",
      matchType: "NEGATIVE_EXACT",
      state: "DELETED",
    });
    await upsertNegativeTarget(pool, {
      profileId,
      campaignId: product.id,
      amazonNegativeTargetId: "amzn-inv-neg-product",
      expressionAsin: "B0INVBOOK1",
      state: "ENABLED",
    });

    await pool.query(
      `update negative_keywords
       set created_at = '2026-08-10T00:00:00Z'
       where amazon_negative_keyword_id in
         ('amzn-inv-neg-blocked', 'amzn-inv-neg-blocked-phrase',
          'amzn-inv-neg-paused')`,
    );

    const bookA = await mapAdvertisedProductToBook(pool, {
      workspaceId,
      profileIds: [profileId],
      asin: "B0INVBOOK1",
      title: "Inventory book A",
      format: "ebook",
    });
    const bookB = await mapAdvertisedProductToBook(pool, {
      workspaceId,
      profileIds: [profileId],
      asin: "B0INVBOOK2",
      title: "Inventory book B",
      format: "ebook",
    });
    await addExclusion(pool, workspaceId, "free books");

    const deProfile = await pool.query<{ id: string }>(
      `insert into amazon_profiles
         (connection_id, profile_id, region, country_code, currency_code)
       values ($1, $2, 'EU', 'DE', 'EUR')
       returning id`,
      [connectionId, "amzn-inv-profile-de"],
    );
    const deProfileId = deProfile.rows[0]!.id;
    const deCampaign = await upsertCampaign(pool, {
      profileId: deProfileId,
      amazonCampaignId: "amzn-inv-c-de",
      name: "Inventory DE",
      state: "enabled",
    });
    await upsertNegativeKeyword(pool, {
      profileId: deProfileId,
      campaignId: deCampaign.id,
      amazonNegativeKeywordId: "amzn-inv-neg-de",
      keywordText: "deutsch",
      matchType: "NEGATIVE_EXACT",
      state: "ENABLED",
    });

    const metricValues = {
      impressions: 50,
      clicks: 5,
      purchases7d: 1,
      sales7d: "10.00",
      purchases14d: 1,
      sales14d: "10.00",
      unitsSoldClicks7d: 1,
      unitsSoldClicks14d: 1,
      currency: "USD",
    };
    await upsertSearchTermMetrics(pool, [
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-inv-c-blocked",
        adGroupId: "amzn-inv-ag-blocked",
        targetId: "amzn-inv-t-blocked-before",
        searchTerm: "free books",
        metricDate: "2026-08-05",
        cost: "4.00",
        sales: "12.00",
        orders: 2,
        units: 2,
      },
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-inv-c-blocked",
        adGroupId: "amzn-inv-ag-blocked",
        targetId: "amzn-inv-t-blocked-window",
        searchTerm: "free books",
        metricDate: "2026-08-12",
        cost: "3.00",
        sales: "8.00",
        orders: 1,
        units: 1,
      },
      {
        ...metricValues,
        profileId,
        campaignId: "amzn-inv-c-leak",
        adGroupId: "amzn-inv-ag-leak",
        targetId: "amzn-inv-t-leak",
        searchTerm: "free books",
        metricDate: "2026-08-12",
        cost: "2.00",
        sales: "0.00",
        orders: 0,
        units: 0,
      },
    ]);

    const rows = await listNegativeRollupRows(
      pool,
      workspaceId,
      "2026-08-07",
      "2026-08-13",
    );
    const freeBooks = rows.find(
      (row) => row.kind === "keyword" && row.valueKey === "free books",
    )!;
    const other = rows.find(
      (row) => row.kind === "keyword" && row.valueKey === "other term",
    )!;
    const productRow = rows.find(
      (row) => row.kind === "product" && row.valueKey === "b0invbook1",
    )!;
    const deutsch = rows.find(
      (row) => row.kind === "keyword" && row.valueKey === "deutsch",
    )!;

    expect(rows.some((row) => row.valueKey === "gone books")).toBe(false);
    expect(freeBooks.matchTypes.sort()).toEqual([
      "NEGATIVE_EXACT",
      "NEGATIVE_PHRASE",
    ]);
    expect(freeBooks.countryCodes).toEqual(["US"]);
    expect(freeBooks.blockingCampaignCount).toBe(1);
    expect(freeBooks.pausedCampaignCount).toBe(1);
    expect(freeBooks.excludedEverywhere).toBe(true);
    // Conversion counts read the 14-day columns: purchases14d is 1 on every
    // seeded "free books" fact, including the leak row whose 7d orders are 0.
    expect(freeBooks.before.totals.orders).toBe(1);
    expect(freeBooks.before.totals.cost).toBe("4.0000");
    expect(freeBooks.window.totals.orders).toBe(2);
    expect(freeBooks.window.totals.cost).toBe("5.0000");
    expect(freeBooks.lastServedAt).toBe("2026-08-12");
    expect(productRow.catalogBookId).toBe(bookA!.id);
    expect(productRow.value).toBe("B0INVBOOK1");
    expect(deutsch.countryCodes).toEqual(["DE"]);
    expect(other.bookIds).toEqual([bookB!.id]);

    const usOnly = await listNegativeRollupRows(
      pool,
      workspaceId,
      "2026-08-07",
      "2026-08-13",
      null,
      "US",
    );
    expect(usOnly.some((row) => row.valueKey === "deutsch")).toBe(false);
    expect(usOnly.some((row) => row.valueKey === "free books")).toBe(true);

    const keywordsOnly = await listNegativeRollupRows(
      pool,
      workspaceId,
      "2026-08-07",
      "2026-08-13",
      null,
      null,
      "keyword",
    );
    expect(keywordsOnly.every((row) => row.kind === "keyword")).toBe(true);

    const bookAOnly = await listNegativeRollupRows(
      pool,
      workspaceId,
      "2026-08-07",
      "2026-08-13",
      [BigInt(bookA!.id)],
    );
    expect(bookAOnly.some((row) => row.valueKey === "other term")).toBe(false);
    expect(bookAOnly.some((row) => row.valueKey === "free books")).toBe(true);

    const specs = await listNegativeSpecRows(
      pool,
      workspaceId,
      null,
      "US",
      "keyword",
      "free books",
    );
    expect(specs).toHaveLength(3);
    expect(
      [...new Set(specs.map((spec) => spec.amazonCampaignId))].sort(),
    ).toEqual(["amzn-inv-c-blocked", "amzn-inv-c-paused"]);

    const serving = await listNegativeServingRows(
      pool,
      workspaceId,
      "2026-08-07",
      "2026-08-13",
      null,
      "US",
      "keyword",
      "free books",
    );
    expect(
      [...new Set(serving.map((row) => row.amazonCampaignId))].sort(),
    ).toEqual(["amzn-inv-c-blocked", "amzn-inv-c-leak"]);

    const campaigns = await listNegativeTermCampaignRows(
      pool,
      workspaceId,
      "free books",
      "2026-08-07",
      "2026-08-13",
    );
    expect(campaigns.map((row) => row.amazonCampaignId).sort()).toEqual([
      "amzn-inv-c-blocked",
      "amzn-inv-c-leak",
    ]);
  });

  it("kdp royalty imports dedupe by payload hash and apply exactly once", async () => {
    const workspace = await pool.query<{ id: string }>(
      `insert into workspaces (name) values ('kdp test') returning id`,
    );
    const kdpWorkspaceId = workspace.rows[0]!.id;
    const input = {
      workspaceId: kdpWorkspaceId,
      fileName: "kdp.xlsx",
      payloadSha256: "a".repeat(64),
      periodStart: "2026-08-01",
      periodEnd: "2026-08-25",
      rowCount: 2,
      suggestions: [{ bookId: "1", suggestedRoyaltyPerSale: "3.43" }],
      skipped: [],
      rows: [{ asin: "B0TEST", royalty: "3.43" }],
    };

    const first = await insertKdpRoyaltyImport(pool, input);
    expect(first.created).toBe(true);
    const replay = await insertKdpRoyaltyImport(pool, input);
    expect(replay.created).toBe(false);
    expect(replay.import.id).toBe(first.import.id);

    const listed = await listKdpRoyaltyImports(pool, kdpWorkspaceId);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.suggestions).toEqual(input.suggestions);

    // Coverage windows drive the daily-profit read: the batch's period
    // answers inside the range, an earlier month answers nothing, and a
    // foreign workspace is invisible.
    expect(
      await listKdpImportPeriods(pool, kdpWorkspaceId, {
        start: "2026-08-10",
        end: "2026-08-31",
      }),
    ).toEqual([{ start: "2026-08-01", end: "2026-08-25" }]);
    expect(
      await listKdpImportPeriods(pool, kdpWorkspaceId, {
        start: "2026-07-01",
        end: "2026-07-31",
      }),
    ).toEqual([]);
    expect(
      await listKdpImportPeriods(pool, "999999", {
        start: "2026-08-01",
        end: "2026-08-31",
      }),
    ).toEqual([]);

    // The stored report rows are what scripts/rebuild-kdp-history.ts replays.
    const payloads = await listKdpRoyaltyImportPayloads(pool, kdpWorkspaceId);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]!.rows).toEqual(input.rows);

    const marked = await markKdpRoyaltyImportApplied(
      pool,
      kdpWorkspaceId,
      first.import.id,
    );
    expect(marked?.appliedAt).not.toBeNull();
    const secondMark = await markKdpRoyaltyImportApplied(
      pool,
      kdpWorkspaceId,
      first.import.id,
    );
    expect(secondMark).toBeNull();
    expect(
      await getKdpRoyaltyImport(pool, "999999", first.import.id),
    ).toBeNull();
  });

  it("replays matching KDP groups in upload order and rolls back interrupted uploads", async () => {
    const { rows } = await pool.query<{ id: string }>(
      `insert into workspaces (name) values ('kdp revisions') returning id`,
    );
    const workspaceId = rows[0]!.id;
    const sale = {
      workspaceId,
      bookId: null,
      profileId: null,
      asin: "B0KDPREV01",
      marketplace: "Amazon.com",
      format: "paperback",
      royaltyType: "60%",
      transactionType: "Standard - Paperback",
      currency: "USD",
      orderDate: "2026-11-30",
      royaltyDate: "2026-12-05",
      netUnits: 1,
      royalty: "3.43",
    };
    const other = { ...sale, orderDate: "2026-12-01" };
    const earlier = [sale, sale];
    const later = [{ ...sale, netUnits: 5, royalty: "17.15" }, other];
    const upload = (hash: string, group: typeof earlier, interrupt = false) =>
      withKdpHistoryTransaction(pool, workspaceId, async (db) => {
        const { import: batch } = await insertKdpRoyaltyImport(db, {
          workspaceId,
          fileName: "report.xlsx",
          payloadSha256: hash.repeat(64),
          periodStart: sale.royaltyDate,
          periodEnd: sale.royaltyDate,
          rowCount: group.length,
          suggestions: [],
          skipped: [],
          rows: group,
        });
        await mergeKdpSaleTransactions(
          db,
          group.map((row) => ({ ...row, importId: batch.id })),
        );
        await insertAuditEvent(db, {
          workspaceId,
          event: "kdp.royalty_import.create",
          entityType: "kdp_royalty_import",
          entityId: batch.id,
          details: { historyReconciled: true },
        });
        if (interrupt) throw new Error("interrupted");
        return batch.id;
      });
    const total = async () =>
      (
        await listKdpDailyRoyalty(pool, workspaceId, {
          start: sale.royaltyDate,
          end: sale.royaltyDate,
          dateBasis: "royalty",
          marketplaces: null,
          bookPks: null,
          displayCurrency: "USD",
        })
      )[0]?.royalty;

    const a = await upload("a", earlier);
    expect(await total()).toBe("6.8600");
    const b = await upload("b", later);
    expect(await total()).toBe("20.5800");
    await expect(upload("a", earlier, true)).rejects.toThrow("interrupted");
    expect(await total()).toBe("20.5800");
    // Old replays recorded an audit event but did not change history.
    await insertAuditEvent(pool, {
      workspaceId,
      event: "kdp.royalty_import.create",
      entityType: "kdp_royalty_import",
      entityId: a,
      details: { replay: true },
    });
    const ordered = () => listKdpRoyaltyImportPayloads(pool, workspaceId);
    expect((await ordered()).map((row) => row.id)).toEqual([a, b]);
    expect(await upload("a", earlier)).toBe(a);
    expect(await total()).toBe("10.2900");
    const batches = await ordered();
    expect(batches.map((row) => row.id)).toEqual([b, a]);
    await pool.query(
      "delete from kdp_sale_transactions where workspace_id = $1",
      [workspaceId],
    );
    for (const batch of batches) {
      await mergeKdpSaleTransactions(
        pool,
        (batch.rows as typeof earlier).map((row) => ({
          ...row,
          importId: batch.id,
        })),
      );
    }
    expect(await total()).toBe("10.2900");
    expect((await listKdpSaleTransactions(pool, workspaceId)).total).toBe(3);
  });

  it("kdp sales history: overlapping reports, derived monthly, royalty-month filters", async () => {
    const workspace = await pool.query<{ id: string }>(
      `insert into workspaces (name) values ('kdp history') returning id`,
    );
    const workspaceId = workspace.rows[0]!.id;
    const profile = await pool.query<{ id: string }>(
      `with c as (
         insert into amazon_connections
           (workspace_id, encrypted_refresh_token, encryption_key_version, status)
         values ($1, '\\xdeadbeef'::bytea, 1, 'connected')
         returning id
       )
       insert into amazon_profiles
         (connection_id, profile_id, region, country_code, currency_code)
       select c.id, 'amzn-profile-kdp-hist', 'NA', 'US', 'USD' from c
       returning id`,
      [workspaceId],
    );
    const profileId = profile.rows[0]!.id;
    const book = await pool.query<{ id: string }>(
      `insert into books (workspace_id, asin, title, format)
       values ($1, 'B0KDPHIST1', 'History book', 'paperback')
       returning id`,
      [workspaceId],
    );
    const bookId = book.rows[0]!.id;

    const firstImport = await insertKdpRoyaltyImport(pool, {
      workspaceId,
      fileName: "kdp-aug-partial.xlsx",
      payloadSha256: "b".repeat(64),
      periodStart: "2026-08-01",
      periodEnd: "2026-08-15",
      rowCount: 1,
      suggestions: [],
      skipped: [],
      rows: [],
    });
    const secondImport = await insertKdpRoyaltyImport(pool, {
      workspaceId,
      fileName: "kdp-aug-full.xlsx",
      payloadSha256: "c".repeat(64),
      periodStart: "2026-08-01",
      periodEnd: "2026-08-31",
      rowCount: 2,
      suggestions: [],
      skipped: [],
      rows: [],
    });

    const tx = (
      importId: string,
      overrides: Partial<{
        bookId: string | null;
        profileId: string | null;
        royaltyType: string;
        transactionType: string;
        orderDate: string;
        royaltyDate: string;
        netUnits: number;
        royalty: string;
      }> = {},
    ) => ({
      workspaceId,
      importId,
      bookId,
      profileId,
      asin: "B0KDPHIST1",
      marketplace: "Amazon.com",
      format: "paperback",
      royaltyType: "60%",
      transactionType: "Standard - Paperback",
      orderDate: "2026-07-20",
      royaltyDate: "2026-07-22",
      netUnits: 1,
      royalty: "3.50",
      currency: "USD",
      ...overrides,
    });

    // The July file: a linked standard sale reported twice (two identical
    // one-copy orders — multiplicity must survive the merge), a linked
    // expanded-distribution row, and an unlinked-ASIN row.
    const julyFile = [
      tx(firstImport.import.id),
      tx(firstImport.import.id),
      tx(firstImport.import.id, {
        royaltyType: "40%",
        transactionType: "Expanded Distribution Channels",
        orderDate: "2026-07-21",
        royaltyDate: "2026-07-25",
        netUnits: 2,
        royalty: "2.20",
      }),
      tx(firstImport.import.id, {
        bookId: null,
        profileId: null,
        orderDate: "2026-07-22",
        royaltyDate: "2026-07-26",
      }),
    ];
    await mergeKdpSaleTransactions(pool, julyFile);
    expect(
      (await listKdpSaleTransactions(pool, workspaceId)).transactions,
    ).toHaveLength(4);

    // Re-importing the identical file is a no-op: same rows, same count.
    await mergeKdpSaleTransactions(pool, julyFile);
    expect(
      (await listKdpSaleTransactions(pool, workspaceId)).transactions,
    ).toHaveLength(4);

    // The August file carries a one-row July-order tail (its royalty posted
    // in August). The merge must leave every July-file row untouched — the
    // 2026-08-29 incident was the old delete-covered-months model wiping
    // exactly these rows.
    await mergeKdpSaleTransactions(pool, [
      tx(secondImport.import.id, {
        orderDate: "2026-07-31",
        royaltyDate: "2026-08-02",
      }),
      tx(secondImport.import.id, {
        orderDate: "2026-08-10",
        royaltyDate: "2026-08-13",
      }),
    ]);
    expect(
      (await listKdpSaleTransactions(pool, workspaceId)).transactions,
    ).toHaveLength(6);

    // Monthly aggregates derive from the transactions at read time, grouped
    // by the KDP report month (royalty_date): the July-31 order counts as
    // August, the unlinked row is excluded, and royalty sums standard rows.
    expect(await listKdpMonthlyBookSales(pool, workspaceId)).toEqual([
      {
        bookId,
        profileId,
        month: "2026-07-01",
        standardUnits: 2,
        expandedUnits: 2,
        royalty: "7.0000",
        currency: "USD",
      },
      {
        bookId,
        profileId,
        month: "2026-08-01",
        standardUnits: 2,
        expandedUnits: 0,
        royalty: "7.0000",
        currency: "USD",
      },
    ]);

    // The daily royalty series buckets by ORDER date, so a sale's royalty
    // lands next to the spend that produced it (posting lags 1–3 days): the
    // July-31 order counts on 2026-07-31 even though its royalty posted
    // 2026-08-02, the unlinked row counts (no book filter), and USD→USD
    // needs no fx rows.
    expect(
      await listKdpDailyRoyalty(pool, workspaceId, {
        start: "2026-07-01",
        end: "2026-08-31",
        bookPks: null,
        marketplaces: null,
        displayCurrency: "USD",
      }),
    ).toEqual([
      { date: "2026-07-20", royalty: "7.0000", ratesMissing: false },
      { date: "2026-07-21", royalty: "2.2000", ratesMissing: false },
      { date: "2026-07-22", royalty: "3.5000", ratesMissing: false },
      { date: "2026-07-31", royalty: "3.5000", ratesMissing: false },
      { date: "2026-08-10", royalty: "3.5000", ratesMissing: false },
    ]);

    // The posting-date basis reconciles with KDP's own month and daily view:
    // the July-31 order belongs to August here, not July.
    expect(
      await listKdpDailyRoyalty(pool, workspaceId, {
        start: "2026-07-01",
        end: "2026-08-31",
        bookPks: null,
        marketplaces: null,
        displayCurrency: "USD",
        dateBasis: "royalty",
      }),
    ).toEqual([
      { date: "2026-07-22", royalty: "7.0000", ratesMissing: false },
      { date: "2026-07-25", royalty: "2.2000", ratesMissing: false },
      { date: "2026-07-26", royalty: "3.5000", ratesMissing: false },
      { date: "2026-08-02", royalty: "3.5000", ratesMissing: false },
      { date: "2026-08-13", royalty: "3.5000", ratesMissing: false },
    ]);

    // The book and marketplace filters are lists: a book filter drops the
    // unlinked row, a marketplace the workspace never sold in matches
    // nothing.
    expect(
      await listKdpDailyRoyalty(pool, workspaceId, {
        start: "2026-07-01",
        end: "2026-08-31",
        bookPks: [BigInt(bookId)],
        marketplaces: null,
        displayCurrency: "USD",
      }),
    ).toEqual([
      { date: "2026-07-20", royalty: "7.0000", ratesMissing: false },
      { date: "2026-07-21", royalty: "2.2000", ratesMissing: false },
      { date: "2026-07-31", royalty: "3.5000", ratesMissing: false },
      { date: "2026-08-10", royalty: "3.5000", ratesMissing: false },
    ]);
    expect(
      await listKdpDailyRoyalty(pool, workspaceId, {
        start: "2026-07-01",
        end: "2026-08-31",
        bookPks: null,
        marketplaces: ["Amazon.de"],
        displayCurrency: "USD",
      }),
    ).toEqual([]);

    // The native single-market variant groups by currency, no conversion.
    expect(
      await listKdpDailyRoyaltyNative(pool, workspaceId, {
        start: "2026-07-01",
        end: "2026-08-31",
        bookPks: null,
        marketplaces: ["Amazon.com"],
      }),
    ).toEqual([
      { date: "2026-07-20", royalty: "7.0000", currency: "USD" },
      { date: "2026-07-21", royalty: "2.2000", currency: "USD" },
      { date: "2026-07-22", royalty: "3.5000", currency: "USD" },
      { date: "2026-07-31", royalty: "3.5000", currency: "USD" },
      { date: "2026-08-10", royalty: "3.5000", currency: "USD" },
    ]);
    expect(
      await listKdpDailyRoyaltyNative(pool, workspaceId, {
        start: "2026-07-01",
        end: "2026-08-31",
        bookPks: null,
        marketplaces: ["Amazon.com"],
        dateBasis: "royalty",
      }),
    ).toEqual([
      { date: "2026-07-22", royalty: "7.0000", currency: "USD" },
      { date: "2026-07-25", royalty: "2.2000", currency: "USD" },
      { date: "2026-07-26", royalty: "3.5000", currency: "USD" },
      { date: "2026-08-02", royalty: "3.5000", currency: "USD" },
      { date: "2026-08-13", royalty: "3.5000", currency: "USD" },
    ]);

    // The transactions month filter is the KDP report month (royalty_date).
    expect(
      await listKdpSaleTransactions(pool, workspaceId, { month: "2026-07-01" }),
    ).toMatchObject({ total: 4 });
    expect(
      await listKdpSaleTransactions(pool, workspaceId, { month: "2026-08-01" }),
    ).toMatchObject({ total: 2 });
    expect(
      await listKdpSaleTransactions(pool, workspaceId, { month: "2026-09-01" }),
    ).toMatchObject({ total: 0 });
    expect(
      await listKdpSaleTransactions(pool, workspaceId, { bookId: "999999" }),
    ).toMatchObject({ total: 0 });

    // Date mapping (pg returns date columns as Date objects — the repository
    // casts to text so ISO strings cross the boundary) and paging: past the
    // end returns no rows but keeps the filtered total.
    const all = await listKdpSaleTransactions(pool, workspaceId);
    expect(all.total).toBe(6);
    expect(all.transactions[0]).toMatchObject({
      importId: secondImport.import.id,
      orderDate: "2026-08-10",
      royaltyDate: "2026-08-13",
      royalty: "3.5000",
    });
    const pastEnd = await listKdpSaleTransactions(pool, workspaceId, {
      limit: 1,
      offset: 6,
    });
    expect(pastEnd.transactions).toHaveLength(0);
    expect(pastEnd.total).toBe(6);
  });

  it("kdp history reads: ad units by month, fulfillment stats, economics history", async () => {
    const workspace = await pool.query<{ id: string }>(
      `insert into workspaces (name) values ('kdp history reads') returning id`,
    );
    const workspaceId = workspace.rows[0]!.id;
    const profile = await pool.query<{ id: string }>(
      `with c as (
         insert into amazon_connections
           (workspace_id, encrypted_refresh_token, encryption_key_version, status)
         values ($1, '\\xdeadbeef'::bytea, 1, 'connected')
         returning id
       )
       insert into amazon_profiles
         (connection_id, profile_id, region, country_code, currency_code)
       select c.id, 'amzn-profile-kdp-reads', 'NA', 'US', 'USD' from c
       returning id`,
      [workspaceId],
    );
    const profileId = profile.rows[0]!.id;
    const campaign = await upsertCampaign(pool, {
      profileId,
      amazonCampaignId: "amzn-campaign-kdp-reads",
      name: "KDP reads campaign",
      state: "enabled",
    });
    const adGroup = await upsertAdGroup(pool, {
      profileId,
      campaignId: campaign.id,
      amazonAdGroupId: "amzn-ad-group-kdp-reads",
      name: "KDP reads ad group",
      state: "enabled",
    });
    await upsertAd(pool, {
      profileId,
      adGroupId: adGroup.id,
      amazonAdId: "amzn-ad-kdp-reads",
      asin: "B0KDPREADS1",
      state: "enabled",
    });
    const book = await mapAdvertisedProductToBook(pool, {
      workspaceId,
      profileIds: [profileId],
      asin: "B0KDPREADS1",
      title: "Reads book",
      format: "paperback",
    });
    const bookId = book!.id;

    // Ad-attributed copies follow greatest(units_sold_clicks14d, purchases14d)
    // and group by the fact's month.
    await upsertAdvertisedProductMetrics(pool, [
      {
        profileId,
        campaignId: "amzn-campaign-kdp-reads",
        adGroupId: "amzn-ad-group-kdp-reads",
        adId: "amzn-ad-kdp-reads",
        metricDate: "2026-08-03",
        impressions: 10,
        clicks: 1,
        cost: "0.5000",
        sales: "10.0000",
        orders: 1,
        purchases7d: 1,
        sales7d: "10.0000",
        purchases14d: 1,
        sales14d: "10.0000",
        units: 2,
        unitsSoldClicks7d: 2,
        unitsSoldClicks14d: 2,
        currency: "USD",
      },
      {
        profileId,
        campaignId: "amzn-campaign-kdp-reads",
        adGroupId: "amzn-ad-group-kdp-reads",
        adId: "amzn-ad-kdp-reads",
        metricDate: "2026-08-20",
        impressions: 5,
        clicks: 1,
        cost: "0.5000",
        sales: "10.0000",
        orders: 3,
        purchases7d: 3,
        sales7d: "10.0000",
        purchases14d: 3,
        sales14d: "10.0000",
        units: 0,
        unitsSoldClicks7d: 0,
        unitsSoldClicks14d: 0,
        currency: "USD",
      },
      {
        profileId,
        campaignId: "amzn-campaign-kdp-reads",
        adGroupId: "amzn-ad-group-kdp-reads",
        adId: "amzn-ad-kdp-reads",
        metricDate: "2026-09-01",
        impressions: 5,
        clicks: 1,
        cost: "0.5000",
        sales: "10.0000",
        orders: 1,
        purchases7d: 1,
        sales7d: "10.0000",
        purchases14d: 1,
        sales14d: "10.0000",
        units: 1,
        unitsSoldClicks7d: 1,
        unitsSoldClicks14d: 1,
        currency: "USD",
      },
    ]);
    expect(await listKdpAdUnitsByBookMonth(pool, workspaceId)).toEqual([
      // August: 2 copies (units win) + 3 copies (units 0 → orders).
      { bookId, profileId, month: "2026-08-01", adUnits: 5 },
      { bookId, profileId, month: "2026-09-01", adUnits: 1 },
    ]);

    // Fulfillment: standard-rate rows only, per month of order_date; the
    // expanded-distribution row and the unlinked row are excluded.
    const batch = await insertKdpRoyaltyImport(pool, {
      workspaceId,
      fileName: "kdp-reads.xlsx",
      payloadSha256: "d".repeat(64),
      periodStart: "2026-08-01",
      periodEnd: "2026-08-31",
      rowCount: 5,
      suggestions: [],
      skipped: [],
      rows: [],
    });
    const tx = (
      overrides: Partial<{
        royaltyType: string;
        transactionType: string;
        orderDate: string;
        royaltyDate: string;
        bookId: string | null;
        profileId: string | null;
        netUnits: number;
      }>,
    ) => ({
      workspaceId,
      importId: batch.import.id,
      bookId,
      profileId,
      asin: "B0KDPREADS1",
      marketplace: "Amazon.com",
      format: "paperback",
      royaltyType: "60%",
      transactionType: "Standard - Paperback",
      orderDate: "2026-08-10",
      royaltyDate: "2026-08-12",
      netUnits: 1,
      royalty: "3.50",
      currency: "USD",
      ...overrides,
    });
    await mergeKdpSaleTransactions(pool, [
      tx({ orderDate: "2026-08-10", royaltyDate: "2026-08-12" }), // lag 2
      tx({ orderDate: "2026-08-11", royaltyDate: "2026-08-15" }), // lag 4
      tx({ orderDate: "2026-08-12", royaltyDate: "2026-08-18" }), // lag 6
      tx({ orderDate: "2026-09-02", royaltyDate: "2026-09-03" }), // lag 1
      tx({
        royaltyType: "40%",
        transactionType: "Expanded Distribution Channels",
        orderDate: "2026-08-10",
        royaltyDate: "2026-08-30", // lag 20 — must not move the median
      }),
      tx({
        bookId: null,
        profileId: null,
        orderDate: "2026-08-10",
        royaltyDate: "2026-08-11",
      }),
    ]);
    expect(await listKdpFulfillmentStats(pool, workspaceId)).toEqual([
      {
        profileId,
        month: "2026-08-01",
        medianDays: 4,
        averageDays: 4,
        standardUnits: 3,
      },
      {
        profileId,
        month: "2026-09-01",
        medianDays: 1,
        averageDays: 1,
        standardUnits: 1,
      },
    ]);

    // Economics history: every row of the workspace, oldest effective first.
    await upsertBookEconomics(pool, {
      bookId,
      profileId,
      effectiveFrom: "2026-08-15",
      currency: "USD",
      listPrice: "12.00",
      estimatedRoyaltyPerSale: "3.60",
      goalMode: "balanced",
    });
    await upsertBookEconomics(pool, {
      bookId,
      profileId,
      effectiveFrom: "2026-07-01",
      currency: "USD",
      listPrice: "12.00",
      estimatedRoyaltyPerSale: "3.40",
      goalMode: "balanced",
    });
    const history = await listBookEconomicsHistoryByWorkspace(
      pool,
      workspaceId,
    );
    expect(
      history.map((row) => [row.effectiveFrom, row.estimatedRoyaltyPerSale]),
    ).toEqual([
      ["2026-07-01", "3.4000"],
      ["2026-08-15", "3.6000"],
    ]);
    expect(history[0]!.amazonProfileId).toBe("amzn-profile-kdp-reads");
  });

  it("keeps max_cpc policy-only and exposes an unambiguous default_bid", async () => {
    const profileId = await seedProfile(pool);
    const workspace = await pool.query<{ workspace_id: string }>(
      `select c.workspace_id::text
       from amazon_profiles p join amazon_connections c on c.id = p.connection_id
       where p.id = $1`,
      [profileId],
    );
    const workspaceId = workspace.rows[0]!.workspace_id;
    const campaign = await upsertCampaign(pool, {
      profileId,
      amazonCampaignId: "amzn-campaign-bid-fallback",
      name: "Bid fallback campaign",
      state: "enabled",
    });
    const adGroupInput = {
      profileId,
      campaignId: campaign.id,
      state: "enabled",
    };
    await upsertAdGroup(pool, {
      ...adGroupInput,
      amazonAdGroupId: "amzn-ad-group-bid-fallback-a",
      name: "Ad group A",
      defaultBid: "0.45",
    });
    await upsertAdGroup(pool, {
      ...adGroupInput,
      amazonAdGroupId: "amzn-ad-group-bid-fallback-b",
      name: "Ad group B",
      defaultBid: "0.45",
    });

    const readRow = async () => {
      const rows = await listCampaignRows(
        pool,
        workspaceId,
        "2026-08-13",
        "2026-08-14",
      );
      const row = rows.find(
        (r) => r.amazonCampaignId === "amzn-campaign-bid-fallback",
      );
      expect(row).toBeDefined();
      return row!;
    };

    // No policy: max_cpc stays null (the "Max CPC not configured" signal)
    // while the shared ad-group default bid surfaces separately.
    expect(await readRow()).toMatchObject({
      maxCpc: null,
      defaultBid: "0.4500",
    });

    // A configured ceiling is reported as max_cpc; the default bid stays
    // available alongside instead of being coalesced away.
    await pool.query(
      `insert into campaign_bid_policies (campaign_id, max_cpc, status)
       values ($1, '0.75', 'active')`,
      [campaign.id],
    );
    expect(await readRow()).toMatchObject({
      maxCpc: "0.7500",
      defaultBid: "0.4500",
    });

    // Ad groups disagreeing on default_bid make the fallback ambiguous:
    // default_bid is null rather than an arbitrary ad group's value.
    await upsertAdGroup(pool, {
      ...adGroupInput,
      amazonAdGroupId: "amzn-ad-group-bid-fallback-b",
      name: "Ad group B",
      defaultBid: "0.60",
    });
    expect(await readRow()).toMatchObject({
      maxCpc: "0.7500",
      defaultBid: null,
    });
  });

  it("falls back a null target bid to its own ad group default", async () => {
    const profileId = await seedProfile(pool);
    const campaign = await upsertCampaign(pool, {
      profileId,
      amazonCampaignId: "amzn-campaign-target-bid",
      name: "Target bid campaign",
      state: "enabled",
    });
    const adGroup = await upsertAdGroup(pool, {
      profileId,
      campaignId: campaign.id,
      amazonAdGroupId: "amzn-ad-group-target-bid",
      name: "Target bid ad group",
      state: "enabled",
      defaultBid: "0.55",
    });
    await upsertTarget(pool, {
      profileId,
      campaignId: campaign.id,
      adGroupId: adGroup.id,
      amazonTargetId: "amzn-target-inherited-bid",
      targetKind: "keyword",
      expression: { type: "keyword", value: "inherited bid" },
      matchType: "EXACT",
      bid: null,
      state: "ENABLED",
    });
    await upsertTarget(pool, {
      profileId,
      campaignId: campaign.id,
      adGroupId: adGroup.id,
      amazonTargetId: "amzn-target-explicit-bid",
      targetKind: "keyword",
      expression: { type: "keyword", value: "explicit bid" },
      matchType: "EXACT",
      bid: "0.90",
      state: "ENABLED",
    });

    const rows = await listTargetRows(
      pool,
      campaign.id,
      "2026-08-13",
      "2026-08-14",
    );
    expect(
      rows.find((row) => row.id === "amzn-target-inherited-bid")?.bid,
    ).toBe("0.5500");
    expect(rows.find((row) => row.id === "amzn-target-explicit-bid")?.bid).toBe(
      "0.9000",
    );
  });
});
