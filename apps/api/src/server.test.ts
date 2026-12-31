import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createLogger } from "@amazon-king/observability";
import type { ApiConfig } from "./config.js";
import { buildServer } from "./server.js";
import type {
  AuthContext,
  ApiServices,
  ChangeService,
  SessionService,
} from "./services/types.js";

function testConfig(overrides: Partial<ApiConfig> = {}): ApiConfig {
  return {
    nodeEnv: "development",
    port: 3000,
    databaseUrl: "postgres://localhost/test",
    sessionSecret: "test-session-secret-0123456789",
    webOrigin: "http://localhost:5173",
    lwaClientId: "lwa-client-id",
    lwaClientSecret: "lwa-client-secret",
    amazonRedirectUri: "http://localhost:3000/api/integrations/amazon/callback",
    killSwitch: false,
    trustProxy: false,
    smtpPort: 587,
    smtpSecure: false,
    isDevelopment: true,
    ...overrides,
  };
}

const AUTH: AuthContext = {
  sessionId: "session-1",
  userId: "1",
  workspaceId: "1",
  email: "owner@example.com",
  sessionTokenHash: "hash-1",
  sessionCreatedAt: new Date(),
  expiresAt: new Date(Date.now() + 86_400_000),
};

const VALID_BODY = {
  profileIds: ["amz-profile-1"],
  campaign: {
    name: "Tractor Launch",
    dailyBudget: "5.00",
    targetingType: "MANUAL",
    startDate: "2026-09-01",
  },
  adGroup: { name: "Core", defaultBid: "0.40" },
  bookId: "book-1",
  keywords: [{ text: "tractor book", matchType: "EXACT", bid: "0.45" }],
};

function stubServices(
  options: { recentAuth?: boolean; changeSetStatus?: string } = {},
) {
  const session = {
    authenticate: vi.fn(async () => AUTH),
    verifyCsrf: vi.fn(() => true),
    isRecentAuth: vi.fn(() => options.recentAuth ?? true),
  } as unknown as SessionService;
  const changes = {
    createCampaignCreationChangeSets: vi.fn(async () => ({
      changeSets: [
        {
          id: "set-1",
          profileId: "amz-profile-1",
          status: "draft",
          createdAt: "2026-08-14T10:00:00.000Z",
          kind: "campaign_creation",
        },
      ],
    })),
    getChangeSetStatus: vi.fn(
      async () => options.changeSetStatus ?? "previewed",
    ),
    applyChangeSet: vi.fn(async () => ({ id: "set-1", status: "applied" })),
    rejectChangeSet: vi.fn(async () => ({ id: "set-1", status: "rejected" })),
  } as unknown as ChangeService;
  const services = {
    session,
    changes,
    amazon: {},
    read: {},
  } as unknown as ApiServices;
  return { services, changes };
}

describe("POST /api/campaign-creation-change-sets", () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  async function start(options: { recentAuth?: boolean } = {}) {
    const stubs = stubServices(options);
    app = await buildServer({
      config: testConfig(),
      logger: createLogger("test", { level: "silent" }),
      services: stubs.services,
    });
    return stubs;
  }

  it("creates change sets and defaults the campaign to paused", async () => {
    const { changes } = await start();

    const response = await app!.inject({
      method: "POST",
      url: "/api/campaign-creation-change-sets",
      headers: { "x-csrf-token": "csrf", "user-agent": "vitest" },
      payload: VALID_BODY,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      changeSets: [
        {
          id: "set-1",
          profileId: "amz-profile-1",
          status: "draft",
          createdAt: "2026-08-14T10:00:00.000Z",
          kind: "campaign_creation",
        },
      ],
    });
    expect(changes.createCampaignCreationChangeSets).toHaveBeenCalledWith(
      AUTH,
      expect.objectContaining({
        campaign: expect.objectContaining({ state: "paused" }),
      }),
      expect.objectContaining({ userAgent: "vitest" }),
    );
  });

  it("accepts a targets-only payload", async () => {
    const { changes } = await start();

    const response = await app!.inject({
      method: "POST",
      url: "/api/campaign-creation-change-sets",
      headers: { "x-csrf-token": "csrf", "user-agent": "vitest" },
      payload: {
        ...VALID_BODY,
        keywords: [],
        targets: [{ asin: "B0ABCDEF12", bid: "0.50" }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(changes.createCampaignCreationChangeSets).toHaveBeenCalledWith(
      AUTH,
      expect.objectContaining({
        keywords: [],
        targets: [{ asin: "B0ABCDEF12", bid: "0.50" }],
      }),
      expect.anything(),
    );
  });

  it("rejects an invalid body with 400", async () => {
    const { changes } = await start();

    const response = await app!.inject({
      method: "POST",
      url: "/api/campaign-creation-change-sets",
      headers: { "x-csrf-token": "csrf" },
      payload: { ...VALID_BODY, keywords: [] },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("VALIDATION_ERROR");
    expect(changes.createCampaignCreationChangeSets).not.toHaveBeenCalled();
  });

  it("drafts without a recent sign-in (nothing reaches Amazon until apply)", async () => {
    const { changes } = await start({ recentAuth: false });

    const response = await app!.inject({
      method: "POST",
      url: "/api/campaign-creation-change-sets",
      headers: { "x-csrf-token": "csrf" },
      payload: VALID_BODY,
    });

    expect(response.statusCode).toBe(200);
    expect(changes.createCampaignCreationChangeSets).toHaveBeenCalled();
  });
});

describe("POST /api/change-sets/:id/apply", () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  async function start(
    options: { recentAuth?: boolean; changeSetStatus?: string } = {},
  ) {
    const stubs = stubServices(options);
    app = await buildServer({
      config: testConfig(),
      logger: createLogger("test", { level: "silent" }),
      services: stubs.services,
    });
    return stubs;
  }

  function apply() {
    return app!.inject({
      method: "POST",
      url: "/api/change-sets/set-1/apply",
      headers: { "x-csrf-token": "csrf" },
    });
  }

  it("applies a previewed set with a recent sign-in", async () => {
    const { changes } = await start({ changeSetStatus: "previewed" });

    const response = await apply();

    expect(response.statusCode).toBe(200);
    expect(changes.applyChangeSet).toHaveBeenCalledWith(
      AUTH,
      "set-1",
      expect.anything(),
    );
  });

  it("requires a recent sign-in for a first-time apply", async () => {
    const { changes } = await start({
      recentAuth: false,
      changeSetStatus: "previewed",
    });

    const response = await apply();

    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("REAUTH_REQUIRED");
    expect(changes.applyChangeSet).not.toHaveBeenCalled();
  });

  it("retries a failed set without a recent sign-in", async () => {
    const { changes } = await start({
      recentAuth: false,
      changeSetStatus: "failed",
    });

    const response = await apply();

    expect(response.statusCode).toBe(200);
    expect(changes.applyChangeSet).toHaveBeenCalledWith(
      AUTH,
      "set-1",
      expect.anything(),
    );
  });
});

describe("POST /api/change-sets/:id/reject", () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  async function start(
    options: { recentAuth?: boolean; changeSetStatus?: string } = {},
  ) {
    const stubs = stubServices(options);
    app = await buildServer({
      config: testConfig(),
      logger: createLogger("test", { level: "silent" }),
      services: stubs.services,
    });
    return stubs;
  }

  function reject() {
    return app!.inject({
      method: "POST",
      url: "/api/change-sets/set-1/reject",
      headers: { "x-csrf-token": "csrf" },
    });
  }

  it("rejects a change set without requiring recent sign-in", async () => {
    const { changes } = await start({ recentAuth: false });

    const response = await reject();

    expect(response.statusCode).toBe(200);
    expect(changes.rejectChangeSet).toHaveBeenCalledWith(
      AUTH,
      "set-1",
      expect.anything(),
    );
  });
});

describe("GET metric endpoints: books query param", () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  async function start() {
    const session = {
      authenticate: vi.fn(async () => AUTH),
      verifyCsrf: vi.fn(() => true),
      isRecentAuth: vi.fn(() => true),
    } as unknown as SessionService;
    const read = {
      dashboardSummary: vi.fn(async () => ({ ok: true })),
      dashboardCountrySpend: vi.fn(async () => ({ ok: true })),
      listCampaigns: vi.fn(async () => []),
      getCampaignDetail: vi.fn(async () => ({ ok: true })),
      listSearchTerms: vi.fn(async () => []),
      getSearchTermDetail: vi.fn(async () => ({ ok: true })),
      listNegatives: vi.fn(async () => []),
      getNegativeDetail: vi.fn(async () => ({ ok: true })),
      listRecommendations: vi.fn(async () => []),
    };
    const services = {
      session,
      changes: {},
      amazon: {},
      read,
    } as unknown as ApiServices;
    app = await buildServer({
      config: testConfig(),
      logger: createLogger("test", { level: "silent" }),
      services,
    });
    return { read };
  }

  it("parses a comma-separated list, trimming and dropping empties", async () => {
    const { read } = await start();

    const response = await app!.inject({
      method: "GET",
      url: "/api/campaigns?days=7&books=7,%209,,",
    });

    expect(response.statusCode).toBe(200);
    expect(read.listCampaigns).toHaveBeenCalledWith("1", 7, ["7", "9"]);
  });

  it("threads the filter through every metric endpoint", async () => {
    const { read } = await start();

    await app!.inject({ method: "GET", url: "/api/dashboard/summary?books=7" });
    expect(read.dashboardSummary).toHaveBeenCalledWith("1", 30, "US", ["7"]);

    await app!.inject({
      method: "GET",
      url: "/api/dashboard/country-spend?books=7,9",
    });
    expect(read.dashboardCountrySpend).toHaveBeenCalledWith("1", 30, [
      "7",
      "9",
    ]);

    await app!.inject({ method: "GET", url: "/api/campaigns/camp-1?books=7" });
    expect(read.getCampaignDetail).toHaveBeenCalledWith("1", "camp-1", 30, [
      "7",
    ]);

    await app!.inject({
      method: "GET",
      url: "/api/search-terms?books=7&country=de",
    });
    expect(read.listSearchTerms).toHaveBeenCalledWith("1", 30, ["7"], "DE");

    await app!.inject({
      method: "GET",
      url: "/api/search-terms/fantasy%20books?books=7,9",
    });
    expect(read.getSearchTermDetail).toHaveBeenCalledWith(
      "1",
      "fantasy books",
      30,
      ["7", "9"],
      null,
    );

    await app!.inject({
      method: "GET",
      url: "/api/negatives?books=7&country=de&kind=keyword",
    });
    expect(read.listNegatives).toHaveBeenCalledWith(
      "1",
      30,
      ["7"],
      "DE",
      "keyword",
    );

    await app!.inject({
      method: "GET",
      url: "/api/negatives/product/B0CRHVCT1T?books=7,9",
    });
    expect(read.getNegativeDetail).toHaveBeenCalledWith(
      "1",
      "product",
      "B0CRHVCT1T",
      30,
      ["7", "9"],
      null,
    );

    await app!.inject({ method: "GET", url: "/api/recommendations?books=9" });
    expect(read.listRecommendations).toHaveBeenCalledWith("1", {
      type: undefined,
      state: undefined,
      bookIds: ["9"],
    });
  });

  it("leaves the filter unset when the param is absent", async () => {
    const { read } = await start();

    await app!.inject({ method: "GET", url: "/api/campaigns" });
    expect(read.listCampaigns).toHaveBeenCalledWith("1", 30, undefined);

    await app!.inject({ method: "GET", url: "/api/search-terms" });
    expect(read.listSearchTerms).toHaveBeenCalledWith("1", 30, null, null);
  });

  it("ignores the retired single book param on search terms", async () => {
    const { read } = await start();

    const response = await app!.inject({
      method: "GET",
      url: "/api/search-terms?book=7",
    });

    expect(response.statusCode).toBe(200);
    expect(read.listSearchTerms).toHaveBeenCalledWith("1", 30, null, null);
  });

  it("accepts days=mtd as a metric window", async () => {
    const { read } = await start();

    const response = await app!.inject({
      method: "GET",
      url: "/api/dashboard/summary?days=mtd&country=US",
    });

    expect(response.statusCode).toBe(200);
    expect(read.dashboardSummary).toHaveBeenCalledWith(
      "1",
      "mtd",
      "US",
      undefined,
    );
  });
});

describe("POST /api/session/login", () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  async function start() {
    const session = {
      authenticate: vi.fn(async () => AUTH),
      verifyCsrf: vi.fn(() => true),
      isRecentAuth: vi.fn(() => true),
      startLogin: vi.fn(async () => ({})),
    } as unknown as SessionService;
    const services = {
      session,
      changes: {},
      amazon: {},
      read: {},
    } as unknown as ApiServices;
    app = await buildServer({
      config: testConfig(),
      logger: createLogger("test", { level: "silent" }),
      services,
    });
    return { session };
  }

  it("passes the requested post-verify path to the session service", async () => {
    const { session } = await start();

    const response = await app!.inject({
      method: "POST",
      url: "/api/session/login",
      payload: { email: "owner@example.com", next: "/changes" },
    });

    expect(response.statusCode).toBe(200);
    expect(session.startLogin).toHaveBeenCalledWith(
      "owner@example.com",
      expect.anything(),
      undefined,
      "/changes",
    );
  });

  it("accepts the bare root as the post-verify path", async () => {
    const { session } = await start();

    const response = await app!.inject({
      method: "POST",
      url: "/api/session/login",
      payload: { email: "owner@example.com", next: "/" },
    });

    expect(response.statusCode).toBe(200);
    expect(session.startLogin).toHaveBeenCalledWith(
      "owner@example.com",
      expect.anything(),
      undefined,
      "/",
    );
  });

  it("rejects a post-verify path that could leave the origin", async () => {
    const { session } = await start();

    const response = await app!.inject({
      method: "POST",
      url: "/api/session/login",
      payload: { email: "owner@example.com", next: "//evil.example.com" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("VALIDATION_ERROR");
    expect(session.startLogin).not.toHaveBeenCalled();
  });
});

describe("GET /api/session/verify", () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  async function start(nextPath: string | null) {
    const session = {
      verifyLogin: vi.fn(async () => ({
        sessionToken: "raw-session-token",
        auth: AUTH,
        webOrigin: "http://localhost:5173",
        nextPath,
      })),
    } as unknown as SessionService;
    const services = {
      session,
      changes: {},
      amazon: {},
      read: {},
    } as unknown as ApiServices;
    app = await buildServer({
      config: testConfig(),
      logger: createLogger("test", { level: "silent" }),
      services,
    });
    return { session };
  }

  it("redirects back to the requested in-app path after verify", async () => {
    await start("/changes");

    const response = await app!.inject({
      method: "GET",
      url: "/api/session/verify?token=abc",
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/changes");
  });

  it("redirects to the bare web origin when no path was requested", async () => {
    await start(null);

    const response = await app!.inject({
      method: "GET",
      url: "/api/session/verify?token=abc",
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173");
  });
});

describe("POST /api/search-terms/:term/negatives", () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  const DETAIL = { searchTerm: "tractor colouring book", campaigns: [] };

  async function start(options: { recentAuth?: boolean } = {}) {
    const session = {
      authenticate: vi.fn(async () => AUTH),
      verifyCsrf: vi.fn(() => true),
      isRecentAuth: vi.fn(() => options.recentAuth ?? true),
    } as unknown as SessionService;
    const read = {
      getSearchTermDetail: vi.fn(
        async (): Promise<typeof DETAIL | null> => DETAIL,
      ),
    };
    const changes = {
      createSearchTermNegativesChangeSets: vi.fn(async () => ({
        changeSetIds: ["set-1"],
        skippedCampaignIds: [],
      })),
    } as unknown as ChangeService;
    const services = {
      session,
      changes,
      amazon: {},
      read,
    } as unknown as ApiServices;
    app = await buildServer({
      config: testConfig(),
      logger: createLogger("test", { level: "silent" }),
      services,
    });
    return { read, changes };
  }

  function post(payload: unknown, query = "") {
    return app!.inject({
      method: "POST",
      url: `/api/search-terms/tractor%20colouring%20book/negatives${query}`,
      headers: { "x-csrf-token": "csrf" },
      payload: payload as Record<string, unknown>,
    });
  }

  it("resolves the term like the detail route and drafts per campaign", async () => {
    const { read, changes } = await start();

    const response = await post(
      { campaignIds: ["camp-1"] },
      "?days=14&country=de&books=7,9",
    );

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      changeSetIds: ["set-1"],
      skippedCampaignIds: [],
    });
    expect(read.getSearchTermDetail).toHaveBeenCalledWith(
      "1",
      "tractor colouring book",
      14,
      ["7", "9"],
      "DE",
    );
    expect(changes.createSearchTermNegativesChangeSets).toHaveBeenCalledWith(
      AUTH,
      DETAIL,
      ["camp-1"],
      expect.anything(),
    );
  });

  it("drafts without a recent sign-in (nothing reaches Amazon until apply)", async () => {
    const { changes } = await start({ recentAuth: false });

    const response = await post({ campaignIds: ["camp-1"] });

    expect(response.statusCode).toBe(200);
    expect(changes.createSearchTermNegativesChangeSets).toHaveBeenCalled();
  });

  it("404s on an unknown search term", async () => {
    const { read, changes } = await start();
    read.getSearchTermDetail.mockResolvedValue(null);

    const response = await post({ campaignIds: ["camp-1"] });

    expect(response.statusCode).toBe(404);
    expect(changes.createSearchTermNegativesChangeSets).not.toHaveBeenCalled();
  });

  it("rejects an empty campaign list with 400", async () => {
    const { changes } = await start();

    const response = await post({ campaignIds: [] });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("VALIDATION_ERROR");
    expect(changes.createSearchTermNegativesChangeSets).not.toHaveBeenCalled();
  });
});

describe("GET /api/kdp history and transactions", () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  const HISTORY = {
    series: [
      {
        bookId: "7",
        title: "Tractor",
        profileId: "amz-us",
        countryCode: "US",
        currency: "USD",
        coverImageUrl: null,
        months: [
          {
            month: "2026-08-01",
            kdpStandardUnits: 3,
            kdpExpandedUnits: 1,
            adUnits: 5,
            royaltyPerSale: "3.6000",
          },
        ],
      },
    ],
    fulfillment: [
      {
        profileId: "amz-us",
        countryCode: "US",
        months: [
          {
            month: "2026-08-01",
            medianDays: 1.5,
            averageDays: 1.5,
            standardUnits: 2,
          },
        ],
      },
    ],
  };
  const TRANSACTION = {
    id: "11",
    bookId: "7",
    title: "Tractor",
    profileId: "amz-us",
    asin: "B0TRCUS001",
    marketplace: "Amazon.com",
    format: "paperback",
    royaltyType: "60%",
    transactionType: "Standard - Paperback",
    orderDate: "2026-08-22",
    royaltyDate: "2026-08-25",
    netUnits: 1,
    royalty: "3.50",
    currency: "USD",
  };
  const DAILY_PROFIT = {
    start: "2026-08-01",
    end: "2026-08-31",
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
        date: "2026-08-01",
        spendStatus: "complete" as const,
        missingSpendMarkets: [],
        missingRoyaltyMarkets: [],
        adSpend: "10.0000",
        adRoyalty: "6.8000",
        organicRoyalty: "1.2000",
        totalRoyalty: "8.0000",
        profit: "-2.0000",
      },
      {
        date: "2026-08-02",
        spendStatus: "missing" as const,
        missingSpendMarkets: ["DE"],
        missingRoyaltyMarkets: [],
        adSpend: null,
        adRoyalty: "0.0000",
        organicRoyalty: "4.0000",
        totalRoyalty: "4.0000",
        profit: null,
      },
    ],
  };

  async function start(options: { authenticated?: boolean } = {}) {
    const session = {
      authenticate: vi.fn(async () =>
        options.authenticated === false ? null : AUTH,
      ),
      verifyCsrf: vi.fn(() => true),
      isRecentAuth: vi.fn(() => true),
    } as unknown as SessionService;
    const read = {
      getKdpHistory: vi.fn(async () => HISTORY),
      listKdpTransactions: vi.fn(async () => ({
        transactions: [TRANSACTION],
        total: 1,
      })),
      kdpDailyProfit: vi.fn(async () => DAILY_PROFIT),
    };
    const services = {
      session,
      changes: {},
      amazon: {},
      read,
    } as unknown as ApiServices;
    app = await buildServer({
      config: testConfig(),
      logger: createLogger("test", { level: "silent" }),
      services,
    });
    return { read };
  }

  it("returns the history payload for the workspace", async () => {
    const { read } = await start();

    const response = await app!.inject({
      method: "GET",
      url: "/api/kdp/history",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(HISTORY);
    expect(read.getKdpHistory).toHaveBeenCalledWith("1");
  });

  it("requires a session", async () => {
    const { read } = await start({ authenticated: false });

    const historyResponse = await app!.inject({
      method: "GET",
      url: "/api/kdp/history",
    });
    const transactionsResponse = await app!.inject({
      method: "GET",
      url: "/api/kdp/transactions",
    });

    expect(historyResponse.statusCode).toBe(401);
    expect(transactionsResponse.statusCode).toBe(401);
    expect(read.getKdpHistory).not.toHaveBeenCalled();
    expect(read.listKdpTransactions).not.toHaveBeenCalled();
  });

  it("parses the transaction filters and defaults the paging params", async () => {
    const { read } = await start();

    const response = await app!.inject({
      method: "GET",
      url: "/api/kdp/transactions?bookId=7&profileId=amz-us&month=2026-08-01",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      transactions: [TRANSACTION],
      total: 1,
    });
    expect(read.listKdpTransactions).toHaveBeenCalledWith("1", {
      bookId: "7",
      profileId: "amz-us",
      month: "2026-08-01",
      limit: 500,
      offset: 0,
    });

    const pagedResponse = await app!.inject({
      method: "GET",
      url: "/api/kdp/transactions?limit=50&offset=100",
    });

    expect(pagedResponse.statusCode).toBe(200);
    expect(read.listKdpTransactions).toHaveBeenLastCalledWith("1", {
      limit: 50,
      offset: 100,
    });
  });

  it("rejects an over-cap limit and a malformed month", async () => {
    const { read } = await start();

    const limitResponse = await app!.inject({
      method: "GET",
      url: "/api/kdp/transactions?limit=5000",
    });
    const monthResponse = await app!.inject({
      method: "GET",
      url: "/api/kdp/transactions?month=2026-08",
    });

    expect(limitResponse.statusCode).toBe(400);
    expect(limitResponse.json().error.code).toBe("VALIDATION_ERROR");
    expect(monthResponse.statusCode).toBe(400);
    expect(read.listKdpTransactions).not.toHaveBeenCalled();
  });

  it("serves the daily-profit month for the workspace", async () => {
    const { read } = await start();

    const response = await app!.inject({
      method: "GET",
      url: "/api/kdp/daily-profit?month=2026-08-01&books=7,3&country=de",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(DAILY_PROFIT);
    expect(read.kdpDailyProfit).toHaveBeenCalledWith("1", {
      month: "2026-08-01",
      books: ["7", "3"],
      country: "DE",
    });

    const badMonth = await app!.inject({
      method: "GET",
      url: "/api/kdp/daily-profit?month=2026-08",
    });
    expect(badMonth.statusCode).toBe(400);

    const range = await app!.inject({
      method: "GET",
      url: "/api/kdp/daily-profit?start=2026-08-10&end=2026-09-08",
    });
    expect(range.statusCode).toBe(200);
    expect(read.kdpDailyProfit).toHaveBeenCalledWith("1", {
      start: "2026-08-10",
      end: "2026-09-08",
    });

    for (const url of [
      // Mixing month with a range, a partial range, an inverted range, and
      // an over-long range all fail validation.
      "/api/kdp/daily-profit?month=2026-08-01&start=2026-08-01&end=2026-08-31",
      "/api/kdp/daily-profit?start=2026-08-01",
      "/api/kdp/daily-profit?start=2026-09-08&end=2026-08-10",
      "/api/kdp/daily-profit?start=2026-01-01&end=2026-12-31",
    ]) {
      const invalid = await app!.inject({ method: "GET", url });
      expect(invalid.statusCode, url).toBe(400);
    }

    const unauthenticated = await start({ authenticated: false });
    const unauthorized = await app!.inject({
      method: "GET",
      url: "/api/kdp/daily-profit?month=2026-08-01",
    });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthenticated.read.kdpDailyProfit).not.toHaveBeenCalled();
  });
});
