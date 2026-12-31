import { describe, expect, it } from "vitest";
import { FakeDb } from "@amazon-king/database/testing";
import { kdpRoyaltyImports } from "@amazon-king/database";
import type {
  KdpRoyaltyImportInput,
  KdpRoyaltyRow,
} from "@amazon-king/contracts";
import { createReadService } from "./read.js";
import type {
  AuthContext,
  ReadServiceConfig,
  ReadServiceLogger,
} from "./types.js";

const auth: AuthContext = {
  sessionId: "session-1",
  userId: "user-1",
  workspaceId: "1",
  email: "owner@example.com",
  sessionTokenHash: "hash",
  sessionCreatedAt: new Date("2026-08-27T00:00:00Z"),
  expiresAt: new Date("2026-08-28T00:00:00Z"),
};
const meta = { ip: "127.0.0.1", userAgent: "test" };

function makeService(db: FakeDb) {
  return createReadService({
    db: db.asPool() as never,
    config: {} as ReadServiceConfig,
    logger: {} as ReadServiceLogger,
  });
}

function seedCatalog(db: FakeDb) {
  db.seedWorkspace("1");
  db.seedConnection({ id: "c1", workspace_id: "1" });
  db.seedProfile({
    id: "p1",
    connection_id: "c1",
    profile_id: "amz-us",
    country_code: "US",
    currency_code: "USD",
  });
  db.seedProfile({
    id: "p2",
    connection_id: "c1",
    profile_id: "amz-uk",
    country_code: "GB",
    currency_code: "GBP",
  });
  db.seedBook({ id: "b1", workspace_id: "1", title: "Tractor" });
  db.seedBookProfileLink({
    book_id: "b1",
    profile_id: "p1",
    marketplace_asin: "B0TRCUS001",
  });
  db.seedBookProfileLink({
    book_id: "b1",
    profile_id: "p2",
    marketplace_asin: "B0TRCUK01",
  });
  db.seedBookEconomics({
    book_id: "b1",
    profile_id: "p1",
    list_price: "10.4500",
    estimated_royalty_per_sale: "3.4000",
    effective_from: "2026-01-01",
  });
}

function row(overrides: Partial<KdpRoyaltyRow> = {}): KdpRoyaltyRow {
  return {
    format: "paperback",
    orderDate: "2026-08-20",
    royaltyDate: "2026-08-22",
    asin: "B0TRCUS001",
    title: "Tractor",
    marketplace: "Amazon.com",
    royaltyType: "60%",
    transactionType: "Standard - Paperback",
    netUnits: 1,
    royalty: "3.43",
    currency: "USD",
    ...overrides,
  };
}

function input(rows: KdpRoyaltyRow[]): KdpRoyaltyImportInput {
  return {
    fileName: "kdp.xlsx",
    periodStart: "2026-08-01",
    periodEnd: "2026-08-25",
    rows,
  };
}

describe("kdp royalty import derivation", () => {
  it("derives from standard-rate rows, keeping expanded units as context", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);

    const result = await service.createKdpRoyaltyImport(
      auth,
      input([
        row(),
        row(),
        row(),
        row({
          royaltyType: "40%",
          transactionType: "Expanded Distribution Channels",
          royalty: "1.10",
        }),
      ]),
      meta,
    );

    expect(result.alreadyExisted).toBe(false);
    expect(result.skipped).toEqual([]);
    expect(result.suggestions).toHaveLength(1);
    const suggestion = result.suggestions[0]!;
    expect(suggestion.bookId).toBe("b1");
    expect(suggestion.profileId).toBe("amz-us");
    expect(suggestion.suggestedRoyaltyPerSale).toBe("3.43");
    expect(suggestion.standardUnits).toBe(3);
    expect(suggestion.expandedUnits).toBe(1);
    expect(suggestion.currentRoyaltyPerSale).toBe("3.4000");
    expect(suggestion.lowEvidence).toBe(true);
    expect(suggestion.deviationWarning).toBe(false);
  });

  it("matches a UK-country Amazon profile to Amazon.co.uk rows", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    // The real Amazon Ads API reports the United Kingdom profile as "UK",
    // not the ISO "GB" that the KDP marketplace map produces.
    db.tables.amazonProfiles.find((p) => p.id === "p2")!.country_code = "UK";
    const service = makeService(db);

    const result = await service.createKdpRoyaltyImport(
      auth,
      input([
        row({
          marketplace: "Amazon.co.uk",
          asin: "B0TRCUK01",
          royalty: "2.83",
          currency: "GBP",
        }),
      ]),
      meta,
    );

    expect(result.skipped).toEqual([]);
    expect(result.suggestions).toHaveLength(1);
    expect(result.suggestions[0]!.profileId).toBe("amz-uk");
    expect(result.suggestions[0]!.suggestedRoyaltyPerSale).toBe("2.83");
  });

  it("weights the suggestion over the actual per-row royalties", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);

    const result = await service.createKdpRoyaltyImport(
      auth,
      input([row({ royalty: "3.43" }), row({ royalty: "3.50" })]),
      meta,
    );

    expect(result.suggestions[0]!.suggestedRoyaltyPerSale).toBe("3.465");
  });

  it("skips row groups with explicit reasons", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);

    const result = await service.createKdpRoyaltyImport(
      auth,
      input([
        row({ asin: "B0UNKNOWN1" }),
        row({ marketplace: "Amazon.eg", asin: "B0TRCUS001" }),
        row({ marketplace: "Amazon.co.jp" }),
        row({ currency: "EUR" }),
        row({
          marketplace: "Amazon.co.uk",
          asin: "B0TRCUK01",
          royaltyType: "40%",
          transactionType: "Expanded Distribution Channels",
          royalty: "1.10",
          currency: "GBP",
        }),
      ]),
      meta,
    );

    expect(result.suggestions).toEqual([]);
    expect(result.skipped.map((entry) => entry.reason).sort()).toEqual([
      "asin_not_linked",
      "currency_mismatch",
      "no_ads_profile",
      "no_standard_rows",
      "unknown_marketplace",
    ]);
  });

  it("replays an identical upload instead of duplicating the batch", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);
    const payload = input([row()]);

    const first = await service.createKdpRoyaltyImport(auth, payload, meta);
    const second = await service.createKdpRoyaltyImport(auth, payload, meta);

    expect(second.id).toBe(first.id);
    expect(second.alreadyExisted).toBe(true);
    expect(db.tables.kdpRoyaltyImports).toHaveLength(1);
  });

  it("flags deviations above 15% of the current value", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    db.tables.bookEconomics[0]!.estimated_royalty_per_sale = "2.0000";
    const service = makeService(db);

    const result = await service.createKdpRoyaltyImport(
      auth,
      input([row()]),
      meta,
    );

    expect(result.suggestions[0]!.deviationWarning).toBe(true);
  });

  it("treats five or more standard units as sufficient evidence", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);

    const result = await service.createKdpRoyaltyImport(
      auth,
      input([row(), row(), row(), row(), row()]),
      meta,
    );

    expect(result.suggestions[0]!.lowEvidence).toBe(false);
  });
});

describe("kdp royalty import apply", () => {
  async function createBatch(db: FakeDb) {
    const service = makeService(db);
    const batch = await service.createKdpRoyaltyImport(
      auth,
      input([row(), row(), row(), row(), row()]),
      meta,
    );
    return { service, batch };
  }

  it("writes economics with only royalty changed and marks the batch", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const { service, batch } = await createBatch(db);

    const result = await service.applyKdpRoyaltyImport(
      auth,
      batch.id,
      {
        selections: [{ bookId: "b1", profileId: "amz-us" }],
        effectiveFrom: "2026-08-27",
      },
      meta,
    );

    expect(result).toEqual({ applied: 1, skipped: [] });
    const written = db.tables.bookEconomics.find(
      (entry) =>
        entry.book_id === "b1" && entry.effective_from === "2026-08-27",
    );
    expect(written).toMatchObject({
      profile_id: "p1",
      estimated_royalty_per_sale: "3.43",
      list_price: "10.4500",
      goal_mode: "balanced",
      currency: "USD",
    });
    expect(db.tables.kdpRoyaltyImports[0]!.applied_at).not.toBeNull();
  });

  it("rejects applying the same batch twice", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const { service, batch } = await createBatch(db);
    const selections = [{ bookId: "b1", profileId: "amz-us" }];
    await service.applyKdpRoyaltyImport(auth, batch.id, { selections }, meta);

    await expect(
      service.applyKdpRoyaltyImport(auth, batch.id, { selections }, meta),
    ).rejects.toMatchObject({ code: "KDP_IMPORT_ALREADY_APPLIED" });
  });

  it("skips selections without existing economics and unknown selections", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    db.seedBook({ id: "b2", workspace_id: "1", title: "No Econ" });
    db.seedBookProfileLink({
      book_id: "b2",
      profile_id: "p1",
      marketplace_asin: "B0NOECON01",
    });
    const service = makeService(db);
    const batch = await service.createKdpRoyaltyImport(
      auth,
      input([row(), row({ asin: "B0NOECON01", title: "No Econ" })]),
      meta,
    );

    const result = await service.applyKdpRoyaltyImport(
      auth,
      batch.id,
      {
        selections: [
          { bookId: "b1", profileId: "amz-us" },
          { bookId: "b2", profileId: "amz-us" },
          { bookId: "bogus", profileId: "amz-us" },
        ],
      },
      meta,
    );

    expect(result.applied).toBe(1);
    expect(result.skipped).toEqual([
      { bookId: "b2", profileId: "amz-us", reason: "no_existing_economics" },
      { bookId: "bogus", profileId: "amz-us", reason: "unknown_selection" },
    ]);
  });

  it("hides batches of other workspaces", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const { service, batch } = await createBatch(db);

    await expect(
      service.applyKdpRoyaltyImport(
        { ...auth, workspaceId: "2" },
        batch.id,
        { selections: [{ bookId: "b1", profileId: "amz-us" }] },
        meta,
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("kdp royalty import listing", () => {
  it("lists batches newest first with suggestion counts", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);
    await service.createKdpRoyaltyImport(auth, input([row()]), meta);
    await service.createKdpRoyaltyImport(
      auth,
      input([row({ royaltyDate: "2026-08-23" })]),
      meta,
    );

    const list = await service.listKdpRoyaltyImports("1");

    expect(list).toHaveLength(2);
    expect(Number(list[0]!.id)).toBeGreaterThan(Number(list[1]!.id));
    expect(list[0]!.suggestionCount).toBe(1);
    expect(list[0]!.appliedAt).toBeNull();
  });

  it("normalizes period dates when the driver returns Date objects", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);
    // pg returns `date` columns as Date objects in some versions; the API
    // contract requires "YYYY-MM-DD" strings.
    db.seedKdpRoyaltyImport({
      period_start: new Date(2026, 7, 1) as unknown as string,
      period_end: new Date(2026, 7, 25) as unknown as string,
    });

    const list = await service.listKdpRoyaltyImports("1");

    expect(list[0]!.periodStart).toBe("2026-08-01");
    expect(list[0]!.periodEnd).toBe("2026-08-25");
  });
});

describe("kdp sales history population", () => {
  it("populates verbatim transactions and stores the report rows on a new import", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);

    await service.createKdpRoyaltyImport(
      auth,
      input([
        row(),
        row({ royalty: "3.50" }),
        row({
          royaltyType: "40%",
          transactionType: "Expanded Distribution Channels",
          royalty: "1.10",
        }),
        row({ orderDate: "2026-09-02", royaltyDate: "2026-09-05" }),
      ]),
      meta,
    );

    expect(db.tables.kdpSaleTransactions).toHaveLength(4);
    expect(
      db.tables.kdpSaleTransactions.every(
        (tx) => tx.book_id === "b1" && tx.profile_id === "p1",
      ),
    ).toBe(true);
    expect(db.tables.kdpSaleTransactions[2]).toMatchObject({
      royalty_type: "40%",
      transaction_type: "Expanded Distribution Channels",
    });
    // The stored rows are what scripts/rebuild-kdp-history.ts replays.
    expect(db.tables.kdpRoyaltyImports[0]!.rows).toHaveLength(4);
  });

  it("keeps linked ids on transactions of skipped groups", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);

    await service.createKdpRoyaltyImport(
      auth,
      input([
        row({ currency: "EUR" }), // currency_mismatch, but the ASIN is linked
        row({ asin: "B0UNKNOWN1" }), // unlinked ASIN
      ]),
      meta,
    );

    expect(db.tables.kdpSaleTransactions).toHaveLength(2);
    expect(db.tables.kdpSaleTransactions[0]).toMatchObject({
      book_id: "b1",
      profile_id: "p1",
    });
    expect(db.tables.kdpSaleTransactions[1]).toMatchObject({
      book_id: null,
      profile_id: null,
      asin: "B0UNKNOWN1",
    });
  });

  it("does not duplicate history on a replayed upload", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);
    const payload = input([row()]);

    await service.createKdpRoyaltyImport(auth, payload, meta);
    const second = await service.createKdpRoyaltyImport(auth, payload, meta);

    expect(second.alreadyExisted).toBe(true);
    expect(db.tables.kdpSaleTransactions).toHaveLength(1);
  });

  it("recovers missing legacy report rows when the same workbook is uploaded", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);
    const payload = input([row()]);
    const first = await service.createKdpRoyaltyImport(auth, payload, meta);
    db.tables.kdpRoyaltyImports[0]!.rows = [];
    const replay = await service.createKdpRoyaltyImport(auth, payload, meta);
    expect(replay.id).toBe(first.id);
    expect(db.tables.kdpRoyaltyImports[0]!.rows).toEqual(payload.rows);
    expect(db.tables.kdpSaleTransactions).toHaveLength(1);
  });

  it("does not infer a revision across books without an ASIN or ISBN", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);
    const first = input([row({ asin: "" })]);
    const second = input([
      row({ asin: "", title: "Other title", royalty: "3.50" }),
    ]);
    for (const report of [first, second, first]) {
      await service.createKdpRoyaltyImport(auth, report, meta);
    }
    expect(db.tables.kdpSaleTransactions.map((r) => r.royalty).sort()).toEqual([
      "3.43",
      "3.50",
    ]);
  });

  it("replaces revised quantities, including earlier orders, without touching other groups", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);
    const prior = row({ orderDate: "2026-07-31", royaltyDate: "2026-08-05" });
    const original = row({ netUnits: 3, royalty: "10.29" });
    const refund = row({
      transactionType: "Refund",
      netUnits: -1,
      royalty: "-3.43",
    });
    const others = [
      refund,
      row({ asin: "B0OTHER" }),
      row({ format: "ebook" }),
      row({ marketplace: "Amazon.ca" }),
      row({ currency: "CAD" }),
      row({ royaltyType: "40%" }),
      row({ royaltyDate: "2026-08-23" }),
      row({ orderDate: "2026-08-21" }),
    ];
    const first = await service.createKdpRoyaltyImport(
      auth,
      input([prior, original, ...others]),
      meta,
    );
    const second = await service.createKdpRoyaltyImport(
      auth,
      input([
        { ...prior, netUnits: 2, royalty: "6.86" },
        { ...original, netUnits: 5, royalty: "17.15" },
      ]),
      meta,
    );
    const rows = db.tables.kdpSaleTransactions;
    expect(rows.filter((r) => r.import_id === first.id)).toHaveLength(
      others.length,
    );
    expect(rows.filter((r) => r.import_id === second.id)).toMatchObject([
      { net_units: 2, royalty: "6.86" },
      { net_units: 5, royalty: "17.15" },
    ]);
    expect(rows).toContainEqual(
      expect.objectContaining({ transaction_type: "Refund", net_units: -1 }),
    );
  });

  it("keeps the latest complete group on decreases, amount-only changes and A → B → A", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);
    const a = input([row(), row()]);
    const original = await service.createKdpRoyaltyImport(auth, a, meta);
    await service.applyKdpRoyaltyImport(
      auth,
      original.id,
      {
        selections: [{ bookId: "b1", profileId: "amz-us" }],
      },
      meta,
    );
    const economics = structuredClone(db.tables.bookEconomics);
    const upload = (rows: KdpRoyaltyRow[]) =>
      service.createKdpRoyaltyImport(auth, input(rows), meta);
    await upload([row({ royalty: "3.50" })]);
    expect(db.tables.kdpSaleTransactions).toMatchObject([
      { net_units: 1, royalty: "3.50" },
    ]);
    await upload([row({ royalty: "3.51" })]);
    expect(db.tables.kdpSaleTransactions).toMatchObject([
      { net_units: 1, royalty: "3.51" },
    ]);
    const b = await upload([row({ netUnits: 5, royalty: "17.15" })]);
    const replay = await upload(a.rows);
    expect(replay.id).toBe(original.id);
    expect(replay.alreadyExisted).toBe(true);
    expect(replay.appliedAt).not.toBeNull();
    expect(db.tables.bookEconomics).toEqual(economics);
    expect(db.tables.kdpSaleTransactions).toMatchObject([
      { import_id: original.id, net_units: 1 },
      { import_id: original.id, net_units: 1 },
    ]);
    const payloads = await kdpRoyaltyImports.listKdpRoyaltyImportPayloads(
      db as never,
      auth.workspaceId,
    );
    expect(payloads.slice(-2).map((p) => p.id)).toEqual([b.id, original.id]);
  });

  it("merges an overlapping later file instead of replacing the month", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);

    // Partial August file.
    await service.createKdpRoyaltyImport(
      auth,
      input([row({ orderDate: "2026-08-10", royaltyDate: "2026-08-12" })]),
      meta,
    );
    // Later file: two August sales plus a July-order tail whose royalty
    // posted in August (every KDP monthly file carries such a tail).
    await service.createKdpRoyaltyImport(
      auth,
      input([
        row(),
        row({ royalty: "3.50" }),
        row({ orderDate: "2026-07-31", royaltyDate: "2026-08-02" }),
      ]),
      meta,
    );

    // Every row of both files survives; nothing is deleted or duplicated.
    expect(db.tables.kdpSaleTransactions).toHaveLength(4);
    expect(
      db.tables.kdpSaleTransactions.some(
        (tx) => tx.order_date === "2026-08-10",
      ),
    ).toBe(true);
    expect(
      db.tables.kdpSaleTransactions.some(
        (tx) => tx.order_date === "2026-07-31",
      ),
    ).toBe(true);
  });

  it("keeps true duplicate rows with their multiplicity", async () => {
    const db = new FakeDb();
    seedCatalog(db);
    const service = makeService(db);

    // Two identical one-copy sales on the same day (observed in real KDP
    // files) are two transactions, not one.
    await service.createKdpRoyaltyImport(auth, input([row(), row()]), meta);
    expect(db.tables.kdpSaleTransactions).toHaveLength(2);

    // A later file that reports the same day again replaces the matching
    // multiset with its own: the two identical rows plus a new sale.
    await service.createKdpRoyaltyImport(
      auth,
      input([row(), row(), row({ royalty: "3.50" })]),
      meta,
    );
    expect(db.tables.kdpSaleTransactions).toHaveLength(3);
    expect(
      db.tables.kdpSaleTransactions.filter((tx) => tx.royalty === "3.43"),
    ).toHaveLength(2);
  });
});
