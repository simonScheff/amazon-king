import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { z } from "zod";
import {
  amazonConnectionStatusSchema,
  amazonProfileSchema,
  advertisedBookCandidateSchema,
  auditEventSchema,
  bookSchema,
  campaignCreationResultSchema,
  campaignDetailSchema,
  campaignListRowSchema,
  campaignMaxCpcSchema,
  campaignUpdateResultSchema,
  cannibalizationResolutionContextSchema,
  changeActionSchema,
  changeSetSchema,
  conversionResolutionContextSchema,
  countrySpendSchema,
  dashboardSummarySchema,
  dataFreshnessResponseSchema,
  fxSyncResultSchema,
  kdpHistorySchema,
  kdpDailyProfitSchema,
  kdpRoyaltyApplyResultSchema,
  kdpRoyaltyImportSchema,
  kdpRoyaltyImportSummarySchema,
  kdpTransactionsPageSchema,
  maxCpcChangeSetResultSchema,
  recommendationSchema,
  searchTermDetailSchema,
  searchTermExclusionListSchema,
  searchTermExclusionRemovalSchema,
  searchTermExclusionResultSchema,
  searchTermListRowSchema,
  searchTermNegativesResultSchema,
  negativeDetailSchema,
  negativeListRowSchema,
  sessionInfoSchema,
  spendBreakdownSchema,
  spendTreeSchema,
  syncRunSchema,
  syncRunSummarySchema,
  workspaceSettingsSchema,
  type Book,
  type BookMappingInput,
  type BookEconomicsInput,
  type BookCoverInput,
  type BookProfileLinkInput,
  type CampaignCreationCreate,
  type CampaignNegativesCreate,
  type ChangeSetCreate,
  type KdpRoyaltyApplyInput,
  type KdpRoyaltyImportInput,
  type LoginRequest,
  type MetricWindow,
  type NegativeKind,
  type NegativeRemovalCreate,
  type ProfileUpdate,
  type RecommendationState,
  type RecommendationType,
  type RejectRecommendation,
  type SearchTermNegativesCreate,
  type SpendGrain,
  type WorkspaceSettings,
  type WorkspaceSettingsUpdate,
} from "@amazon-king/contracts";
import { ApiError, apiFetch, redeemLoginToken, setCsrfToken } from "./client";
import { parseLoginToken } from "../lib/login-link";

// ---------------------------------------------------------------------------
// Response schemas. Where the contracts package does not yet define a shape
// for an endpoint, a local schema is defined here (see API-GAPS notes).
// ---------------------------------------------------------------------------

// API-GAP: SessionInfo in contracts has no csrfToken field, but the browser
// needs one to send x-csrf-token on mutations.
const sessionResponseSchema = sessionInfoSchema.extend({
  csrfToken: z.string(),
});

const loginResponseSchema = z.object({
  ok: z.literal(true),
  devLoginUrl: z.url().optional(),
});

export const dashboardSummaryResponseSchema = dashboardSummarySchema;
export type DashboardSummaryResponse = z.infer<
  typeof dashboardSummaryResponseSchema
>;

const amazonStartResponseSchema = z.object({ url: z.string() });
export type CampaignDetail = z.infer<typeof campaignDetailSchema>;

// API-GAP: no contract for GET /api/change-sets/:id/preview.
export const changeSetPreviewSchema = z.object({
  changeSet: changeSetSchema,
  actions: z.array(changeActionSchema),
  guardrails: z.array(z.string()).default([]),
});
export type ChangeSetPreview = z.infer<typeof changeSetPreviewSchema>;

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export function useSession() {
  return useQuery({
    queryKey: ["session"],
    queryFn: async () => {
      const session = await apiFetch("/api/session", {
        schema: sessionResponseSchema,
      });
      setCsrfToken(session.csrfToken);
      return session;
    },
    staleTime: 60_000,
    retry: false,
  });
}

export function useLogin() {
  return useMutation({
    mutationFn: (body: LoginRequest) =>
      apiFetch("/api/session/login", {
        method: "POST",
        body,
        schema: loginResponseSchema,
      }),
  });
}

/**
 * Signs in from a pasted sign-in link. The link's own session lives in the
 * browser that opened it, so the installed app redeems the token itself and
 * then reads the session it just established.
 */
export function useRedeemLoginLink() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (pasted: string) => {
      const token = parseLoginToken(pasted);
      if (!token) {
        throw new ApiError(
          400,
          "That is not a sign-in link. Paste the whole link from the email.",
          "INVALID_LINK",
        );
      }
      await redeemLoginToken(token);
      const session = await apiFetch("/api/session", {
        schema: sessionResponseSchema,
      });
      setCsrfToken(session.csrfToken);
      return session;
    },
    onSuccess: (session) => {
      qc.setQueryData(["session"], session);
    },
  });
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      try {
        await apiFetch("/api/session/logout", { method: "POST" });
      } catch (error) {
        // An expired session is already signed out. A stale CSRF token can
        // happen in a long-open tab; refresh it once from the live session and
        // retry instead of trapping the user in the authenticated layout.
        if (error instanceof ApiError && error.status === 401) return;
        if (!(error instanceof ApiError) || error.status !== 403) throw error;

        const session = await apiFetch("/api/session", {
          schema: sessionResponseSchema,
        });
        setCsrfToken(session.csrfToken);
        await apiFetch("/api/session/logout", { method: "POST" });
      }
    },
    onSuccess: () => {
      setCsrfToken(null);
      // Remove only the stale authenticated session. Clearing or refetching
      // from inside this mutation can dispose the observer or race navigation.
      qc.removeQueries({ queryKey: ["session"], exact: true });
    },
  });
}

// ---------------------------------------------------------------------------
// Amazon connection and profiles
// ---------------------------------------------------------------------------

export function useAmazonStatus() {
  return useQuery({
    queryKey: ["amazon-status"],
    queryFn: () =>
      apiFetch("/api/integrations/amazon/status", {
        schema: amazonConnectionStatusSchema,
      }),
  });
}

export function useAmazonStart() {
  return useMutation({
    mutationFn: () =>
      apiFetch("/api/integrations/amazon/start", {
        method: "POST",
        schema: amazonStartResponseSchema,
      }),
  });
}

export function useAmazonDisconnect() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch("/api/integrations/amazon/disconnect", { method: "POST" }),
    onSuccess: () => qc.invalidateQueries(),
  });
}

export function useProfiles() {
  return useQuery({
    queryKey: ["profiles"],
    queryFn: () =>
      apiFetch("/api/profiles", { schema: z.array(amazonProfileSchema) }),
  });
}

export function useUpdateProfile(profileId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ProfileUpdate) =>
      apiFetch(`/api/profiles/${profileId}`, { method: "PATCH", body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["profiles"] }),
  });
}

export function useEnqueueSync(profileId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch(`/api/profiles/${profileId}/syncs`, {
        method: "POST",
        schema: syncRunSchema,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["sync-runs"] });
      qc.invalidateQueries({ queryKey: ["data-freshness"] });
    },
  });
}

/**
 * Recent sync runs with per-report progress. Polls only while a run is
 * active, so an in-flight sync flips to done without a manual refresh. When
 * the last active run finishes, freshness and summary are invalidated so the
 * just-imported data shows up everywhere on the page.
 */
export function useSyncRuns() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ["sync-runs"],
    queryFn: () =>
      apiFetch("/api/syncs", { schema: z.array(syncRunSummarySchema) }),
    refetchInterval: (q) =>
      q.state.data?.some((run) => run.status === "running") ? 10_000 : false,
  });
  const anyRunning =
    query.data?.some((run) => run.status === "running") ?? false;
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !anyRunning) {
      qc.invalidateQueries({ queryKey: ["data-freshness"] });
      qc.invalidateQueries({ queryKey: ["dashboard-summary"] });
      qc.invalidateQueries({ queryKey: ["kdp-daily-profit"] });
      qc.invalidateQueries({ queryKey: ["dashboard-country-spend"] });
    }
    wasRunning.current = anyRunning;
  }, [anyRunning, qc]);
  return query;
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

/**
 * Normalizes the global product filter into the API's comma-separated `books`
 * query param (sorted so the query key is stable regardless of check order).
 * Returns undefined when no books are selected.
 */
function booksParam(bookIds?: string[]): string | undefined {
  return bookIds && bookIds.length > 0
    ? [...bookIds].sort().join(",")
    : undefined;
}

/**
 * Dashboard summary. `country` is a two-letter code or `"all"` (the
 * FX-converted all-market view). `currency` overrides the workspace display
 * currency for converted views; when omitted the API applies the workspace
 * setting, so the display-currency pickers PATCH the setting and invalidate
 * instead of threading the value through every request. The query key
 * carries every filter dimension (days, country incl. "all", books,
 * currency) or the cache would serve another view's numbers.
 */
export function useDashboardSummary(
  days: MetricWindow,
  country = "US",
  bookIds?: string[],
  currency?: string,
) {
  const books = booksParam(bookIds);
  return useQuery({
    queryKey: [
      "dashboard-summary",
      days,
      country,
      books ?? null,
      currency ?? null,
    ],
    queryFn: () =>
      apiFetch("/api/dashboard/summary", {
        query: { days, country, books, currency },
        schema: dashboardSummaryResponseSchema,
      }),
  });
}

export function useCountrySpend(
  days: MetricWindow,
  bookIds?: string[],
  currency?: string,
) {
  const books = booksParam(bookIds);
  return useQuery({
    queryKey: [
      "dashboard-country-spend",
      days,
      books ?? null,
      currency ?? null,
    ],
    queryFn: () =>
      apiFetch("/api/dashboard/country-spend", {
        query: { days, books, currency },
        schema: countrySpendSchema,
      }),
  });
}

/**
 * Spend explorer breakdown (/spend composition + movers tabs). `country` is a
 * two-letter code or `"all"` (converted into the workspace display currency
 * when `currency` is omitted — the API applies the workspace setting). The
 * query key carries every filter dimension or the cache would serve another
 * view's numbers.
 */
export function useSpendBreakdown(
  grain: SpendGrain,
  days: MetricWindow,
  country: string,
  currency?: string,
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: ["spend-breakdown", grain, days, country, currency ?? null],
    enabled: options?.enabled ?? true,
    queryFn: () =>
      apiFetch("/api/spend/breakdown", {
        query: { grain, days, country, currency },
        schema: spendBreakdownSchema,
      }),
  });
}

/** Spend explorer treemap (/spend map tab); same currency conventions. */
export function useSpendTree(
  days: MetricWindow,
  country: string,
  currency?: string,
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: ["spend-tree", days, country, currency ?? null],
    enabled: options?.enabled ?? true,
    queryFn: () =>
      apiFetch("/api/spend/tree", {
        query: { days, country, currency },
        schema: spendTreeSchema,
      }),
  });
}

export function useDataFreshness(options?: {
  poll?: boolean;
  watchReports?: boolean;
}) {
  const forcePoll = options?.poll ?? false;
  return useQuery({
    queryKey: ["data-freshness"],
    queryFn: () =>
      apiFetch("/api/system/data-freshness", {
        schema: dataFreshnessResponseSchema,
      }),
    // Poll while an fx_sync run is active (mirroring how the overview polls
    // sync runs) — or while forced by a just-triggered manual FX sync the
    // worker has not claimed yet — so the badge flips without a refresh.
    ...(options?.watchReports
      ? { refetchOnWindowFocus: "always" as const }
      : {}),
    refetchInterval: (query) =>
      forcePoll ||
      query.state.data?.fxRates.lastRunState === "running" ||
      (options?.watchReports &&
        query.state.data?.profiles.some((p) => p.coverage?.active))
        ? 10_000
        : options?.watchReports
          ? 60_000
          : false,
  });
}

/**
 * Trigger a manual FX-rates sync. Deduped server-side: a pending/running
 * fx_sync job means no duplicate (`queued: false` in the result). Freshness
 * is invalidated so the polling above picks up the run.
 */
export function useEnqueueFxSync() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch("/api/fx-rates/sync", {
        method: "POST",
        schema: fxSyncResultSchema,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["data-freshness"] });
    },
  });
}

/**
 * Workspace display currency. There is no GET endpoint: the value is known
 * from summary responses (their `currency` field under `country=all`) and
 * from the PATCH result, which seeds this cache entry. This hook subscribes
 * to that cache without fetching.
 */
export function useWorkspaceSettings() {
  return useQuery({
    queryKey: ["workspace-settings"],
    queryFn: (): Promise<WorkspaceSettings> =>
      Promise.reject(new Error("workspace settings are write-only")),
    enabled: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** Set the workspace display currency (local write, CSRF, no recent-auth). */
export function useUpdateWorkspaceSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: WorkspaceSettingsUpdate) =>
      apiFetch("/api/workspace/settings", {
        method: "PATCH",
        body,
        schema: workspaceSettingsSchema,
      }),
    onSuccess: async (settings) => {
      qc.setQueryData(["workspace-settings"], settings);
      // Converted dashboard numbers now come back in the new currency.
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["dashboard-summary"] }),
        qc.invalidateQueries({ queryKey: ["dashboard-country-spend"] }),
        qc.invalidateQueries({ queryKey: ["spend-breakdown"] }),
        qc.invalidateQueries({ queryKey: ["spend-tree"] }),
        qc.invalidateQueries({ queryKey: ["kdp-daily-profit"] }),
      ]);
    },
  });
}

// ---------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------

export function useCampaigns(days: MetricWindow = 30, bookIds?: string[]) {
  const books = booksParam(bookIds);
  return useQuery({
    queryKey: ["campaigns", days, books ?? null],
    queryFn: () =>
      apiFetch("/api/campaigns", {
        query: { days, books },
        schema: z.array(campaignListRowSchema),
      }),
  });
}

export function useCampaign(
  campaignId: string,
  days: MetricWindow,
  bookIds?: string[],
) {
  const books = booksParam(bookIds);
  return useQuery({
    queryKey: ["campaign", campaignId, days, books ?? null],
    placeholderData: keepPreviousData,
    queryFn: () =>
      apiFetch(`/api/campaigns/${campaignId}`, {
        query: { days, books },
        schema: campaignDetailSchema,
      }),
  });
}

export function useCampaignMaxCpc(campaignId: string) {
  return useQuery({
    queryKey: ["campaign-max-cpc", campaignId],
    queryFn: () =>
      apiFetch(`/api/campaigns/${campaignId}/max-cpc`, {
        schema: campaignMaxCpcSchema,
      }),
  });
}

export function useSetCampaignMaxCpc(campaignId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { maxCpc: string }) =>
      apiFetch(`/api/campaigns/${campaignId}/max-cpc`, {
        method: "POST",
        body,
        schema: maxCpcChangeSetResultSchema,
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["campaign-max-cpc", campaignId] }),
        qc.invalidateQueries({ queryKey: ["campaigns"] }),
        qc.invalidateQueries({ queryKey: ["change-sets"] }),
      ]);
    },
  });
}

/** One-click guarded pause/enable of a campaign. */
export function useUpdateCampaignState(campaignId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { state: "enabled" | "paused" }) =>
      apiFetch(`/api/campaigns/${campaignId}/state`, {
        method: "POST",
        body,
        schema: campaignUpdateResultSchema,
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["campaign", campaignId] }),
        qc.invalidateQueries({ queryKey: ["campaigns"] }),
        qc.invalidateQueries({ queryKey: ["change-sets"] }),
      ]);
    },
  });
}

/** One-click guarded rename of a campaign. */
export function useRenameCampaign(campaignId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { name: string }) =>
      apiFetch(`/api/campaigns/${campaignId}/name`, {
        method: "POST",
        body,
        schema: campaignUpdateResultSchema,
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["campaign", campaignId] }),
        qc.invalidateQueries({ queryKey: ["campaigns"] }),
        qc.invalidateQueries({ queryKey: ["change-sets"] }),
      ]);
    },
  });
}

export function useCreateCampaignDrafts() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CampaignCreationCreate) =>
      apiFetch("/api/campaign-creation-change-sets", {
        method: "POST",
        body,
        schema: campaignCreationResultSchema,
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["change-sets"] }),
        qc.invalidateQueries({ queryKey: ["campaigns"] }),
      ]);
    },
  });
}

// ---------------------------------------------------------------------------
// Search terms
// ---------------------------------------------------------------------------

export function useSearchTerms(
  days: MetricWindow = 30,
  bookIds?: string[],
  countryCode?: string,
) {
  const books = booksParam(bookIds);
  // The search-terms API takes a two-letter market or nothing; the
  // all-market dashboard value means "unfiltered" here.
  const country = countryCode === "all" ? undefined : countryCode;
  return useQuery({
    queryKey: ["search-terms", days, books ?? null, country ?? null],
    queryFn: () =>
      apiFetch("/api/search-terms", {
        query: { days, books, country },
        schema: z.array(searchTermListRowSchema),
      }),
  });
}

export function useSearchTerm(
  term: string,
  days: MetricWindow,
  bookIds?: string[],
  countryCode?: string,
) {
  const books = booksParam(bookIds);
  const country = countryCode === "all" ? undefined : countryCode;
  return useQuery({
    queryKey: ["search-term", term, days, books ?? null, country ?? null],
    placeholderData: keepPreviousData,
    queryFn: () =>
      apiFetch(`/api/search-terms/${encodeURIComponent(term)}`, {
        query: { days, books, country },
        schema: searchTermDetailSchema,
      }),
  });
}

// ---------------------------------------------------------------------------
// Negatives (workspace inventory of synced keyword/product exclusions)
// ---------------------------------------------------------------------------

export function useNegatives(
  days: MetricWindow = 30,
  bookIds?: string[],
  countryCode?: string,
  kind?: NegativeKind,
) {
  const books = booksParam(bookIds);
  const country = countryCode === "all" ? undefined : countryCode;
  return useQuery({
    queryKey: ["negatives", days, books ?? null, country ?? null, kind ?? null],
    queryFn: () =>
      apiFetch("/api/negatives", {
        query: { days, books, country, kind },
        schema: z.array(negativeListRowSchema),
      }),
  });
}

export function useNegative(
  kind: NegativeKind,
  value: string,
  days: MetricWindow,
  bookIds?: string[],
  countryCode?: string,
) {
  const books = booksParam(bookIds);
  const country = countryCode === "all" ? undefined : countryCode;
  return useQuery({
    queryKey: ["negative", kind, value, days, books ?? null, country ?? null],
    placeholderData: keepPreviousData,
    queryFn: () =>
      apiFetch(
        `/api/negatives/${encodeURIComponent(kind)}/${encodeURIComponent(value)}`,
        {
          query: { days, books, country },
          schema: negativeDetailSchema,
        },
      ),
  });
}

// ---------------------------------------------------------------------------
// Search-term exclusions (persistent, all markets)
// ---------------------------------------------------------------------------

/**
 * The workspace exclusion list: terms blocked wherever they serve, in every
 * market, with the worker drafting an approval-gated negative once a future
 * campaign starts serving an excluded term. The search-terms list and detail
 * pages read it to render the "Excluded everywhere" state.
 */
export function useSearchTermExclusions() {
  return useQuery({
    queryKey: ["search-term-exclusions"],
    queryFn: () =>
      apiFetch("/api/search-terms/exclusions", {
        schema: searchTermExclusionListSchema,
      }),
  });
}

/**
 * Exclude a term everywhere: records it in the exclusion list and drafts one
 * negatives change set per profile covering the campaigns that served the
 * term recently and do not already block it. Drafts stay approval-gated in
 * Change center.
 */
export function useCreateSearchTermExclusion(term: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch(`/api/search-terms/${encodeURIComponent(term)}/exclusion`, {
        method: "POST",
        schema: searchTermExclusionResultSchema,
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["search-term-exclusions"] }),
        qc.invalidateQueries({ queryKey: ["search-terms"] }),
        qc.invalidateQueries({ queryKey: ["search-term"] }),
        qc.invalidateQueries({ queryKey: ["change-sets"] }),
      ]);
    },
  });
}

/**
 * Remove a term from the exclusion list. Negatives already applied on Amazon
 * stay — re-including those is the per-campaign removal flow.
 */
export function useDeleteSearchTermExclusion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (term: string) =>
      apiFetch(`/api/search-terms/${encodeURIComponent(term)}/exclusion`, {
        method: "DELETE",
        schema: searchTermExclusionRemovalSchema,
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["search-term-exclusions"] }),
        qc.invalidateQueries({ queryKey: ["search-terms"] }),
        qc.invalidateQueries({ queryKey: ["search-term"] }),
      ]);
    },
  });
}

// ---------------------------------------------------------------------------
// Recommendations
// ---------------------------------------------------------------------------

export function useRecommendations(
  filters?: {
    type?: RecommendationType;
    state?: RecommendationState;
  },
  bookIds?: string[],
) {
  const books = booksParam(bookIds);
  return useQuery({
    queryKey: ["recommendations", filters ?? {}, books ?? null],
    queryFn: () =>
      apiFetch("/api/recommendations", {
        query: { type: filters?.type, state: filters?.state, books },
        schema: z.array(recommendationSchema),
      }),
  });
}

export function useRecommendation(id: string) {
  return useQuery({
    queryKey: ["recommendation", id],
    queryFn: () =>
      apiFetch(`/api/recommendations/${id}`, {
        schema: recommendationSchema,
      }),
  });
}

export function useCannibalizationResolutionContext(id: string) {
  return useQuery({
    queryKey: ["recommendation", id, "cannibalization-context"],
    queryFn: () =>
      apiFetch(`/api/recommendations/${id}/cannibalization-context`, {
        schema: cannibalizationResolutionContextSchema,
      }),
  });
}

export function useCreateCannibalizationChangeSet(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { destinationCampaignId: string }) =>
      apiFetch(`/api/recommendations/${id}/cannibalization-change-set`, {
        method: "POST",
        body,
        schema: changeSetSchema,
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["recommendations"] }),
        qc.invalidateQueries({ queryKey: ["recommendation", id] }),
        qc.invalidateQueries({ queryKey: ["change-sets"] }),
      ]);
    },
  });
}

export function useConversionResolutionContext(id: string) {
  return useQuery({
    queryKey: ["recommendation", id, "conversion-context"],
    queryFn: () =>
      apiFetch(`/api/recommendations/${id}/conversion-context`, {
        schema: conversionResolutionContextSchema,
      }),
  });
}

/** Draft campaign-level negatives for chosen shopper terms (no apply). */
export function useCreateCampaignNegatives(campaignId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CampaignNegativesCreate) =>
      apiFetch(`/api/campaigns/${campaignId}/negatives`, {
        method: "POST",
        body,
        schema: changeSetSchema,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["change-sets"] }),
  });
}

/**
 * Re-include a shopper term or product: draft the removal of a synced
 * negative (no apply — the draft is reviewed and applied in Change center).
 */
export function useRemoveNegative(campaignId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: NegativeRemovalCreate) =>
      apiFetch(`/api/campaigns/${campaignId}/negatives/removals`, {
        method: "POST",
        body,
        schema: changeSetSchema,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["change-sets"] }),
  });
}

/**
 * Draft a campaign-level negative for one shopper term in every given
 * campaign at once (search-term detail "Exclude everywhere"; no apply). The
 * current view window/market go along as query params so the API resolves
 * the same per-campaign rows the page shows.
 */
export function useCreateSearchTermNegatives(
  term: string,
  days: MetricWindow,
  bookIds?: string[],
  countryCode?: string,
) {
  const qc = useQueryClient();
  const books = booksParam(bookIds);
  const country = countryCode === "all" ? undefined : countryCode;
  return useMutation({
    mutationFn: (body: SearchTermNegativesCreate) =>
      apiFetch(`/api/search-terms/${encodeURIComponent(term)}/negatives`, {
        method: "POST",
        query: { days, books, country },
        body,
        schema: searchTermNegativesResultSchema,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["change-sets"] }),
  });
}

/** Reject a finding; `snoozeDays` asks to be reminded sooner than the default. */
export function useRejectRecommendation(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body?: RejectRecommendation) =>
      apiFetch(`/api/recommendations/${id}/reject`, {
        method: "POST",
        body: body ?? {},
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["recommendations"] });
      qc.invalidateQueries({ queryKey: ["recommendation", id] });
    },
  });
}

export function useCreateChangeSet() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ChangeSetCreate) =>
      apiFetch("/api/recommendations/change-sets", {
        method: "POST",
        body,
        schema: changeSetSchema,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["change-sets"] }),
  });
}

// ---------------------------------------------------------------------------
// Change center
// ---------------------------------------------------------------------------

// API-GAP: plan §11 has no GET /api/change-sets list route; the change center
// needs one. Assumed to return ChangeSet[].
export function useChangeSets() {
  return useQuery({
    queryKey: ["change-sets"],
    queryFn: () =>
      apiFetch("/api/change-sets", { schema: z.array(changeSetSchema) }),
  });
}

export function useChangeSetPreview(changeSetId: string | null) {
  return useQuery({
    queryKey: ["change-set-preview", changeSetId],
    enabled: changeSetId != null,
    queryFn: () =>
      apiFetch(`/api/change-sets/${changeSetId}/preview`, {
        schema: changeSetPreviewSchema,
      }),
  });
}

export function useApplyChangeSet(changeSetId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch(`/api/change-sets/${changeSetId}/apply`, { method: "POST" }),
    // onSettled: even a failed request can change server state (the guarded
    // path records per-item failures and flips the set to failed before
    // throwing), so always refresh both the list and the action rows.
    onSettled: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["change-sets"] }),
        qc.invalidateQueries({ queryKey: ["change-set-preview"] }),
        qc.invalidateQueries({ queryKey: ["campaign-max-cpc"] }),
        qc.invalidateQueries({ queryKey: ["campaign"] }),
      ]);
    },
  });
}

export function useRejectChangeSet(changeSetId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => {
      if (!changeSetId) throw new Error("No change set selected");
      return apiFetch(`/api/change-sets/${changeSetId}/reject`, {
        method: "POST",
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["change-sets"] });
      qc.invalidateQueries({ queryKey: ["change-set-preview"] });
      qc.invalidateQueries({ queryKey: ["recommendations"] });
    },
  });
}

export function useRollbackChangeAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (actionId: string) =>
      apiFetch(`/api/change-actions/${actionId}/rollback`, { method: "POST" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["change-sets"] });
      qc.invalidateQueries({ queryKey: ["change-set-preview"] });
    },
  });
}

// ---------------------------------------------------------------------------
// Books, audit
// ---------------------------------------------------------------------------

export function useBooks() {
  return useQuery({
    queryKey: ["books"],
    queryFn: () => apiFetch("/api/books", { schema: z.array(bookSchema) }),
  });
}

export function useUnmappedAdvertisedProducts() {
  return useQuery({
    queryKey: ["books", "unmapped-products"],
    queryFn: () =>
      apiFetch("/api/books/unmapped-products", {
        schema: z.array(advertisedBookCandidateSchema),
      }),
  });
}

export function useMapAdvertisedBook() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: BookMappingInput) =>
      apiFetch("/api/books/mappings", {
        method: "POST",
        body,
        schema: bookSchema,
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["books"] }),
        qc.invalidateQueries({ queryKey: ["audit-events"] }),
      ]);
    },
  });
}

export function useLinkBookToMarkets() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      bookId,
      ...body
    }: BookProfileLinkInput & { bookId: string }) =>
      apiFetch(`/api/books/${bookId}/profile-links`, {
        method: "POST",
        body,
        schema: bookSchema,
      }),
    onSuccess: async (updated) => {
      qc.setQueryData<Book[]>(["books"], (previous) => {
        if (!previous) return [updated];
        return previous.map((book) =>
          book.id === updated.id ? updated : book,
        );
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["books"] }),
        qc.invalidateQueries({ queryKey: ["audit-events"] }),
      ]);
    },
  });
}

export function useSaveBookEconomics(bookId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: BookEconomicsInput) =>
      apiFetch(`/api/books/${bookId}/economics`, { method: "POST", body }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["books"] }),
        qc.invalidateQueries({ queryKey: ["campaign"] }),
        qc.invalidateQueries({ queryKey: ["dashboard-summary"] }),
      ]);
    },
  });
}

export function useSaveBookCover(bookId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: BookCoverInput) =>
      apiFetch(`/api/books/${bookId}/cover`, { method: "PUT", body }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["books"] }),
        qc.invalidateQueries({ queryKey: ["audit-events"] }),
      ]);
    },
  });
}

export function useKdpRoyaltyImports() {
  return useQuery({
    queryKey: ["kdp-royalty-imports"],
    queryFn: () =>
      apiFetch("/api/kdp/imports", {
        schema: z.array(kdpRoyaltyImportSummarySchema),
      }),
  });
}

/**
 * Phase-2 sales history for the /kdp-history page (docs/kdp-royalty-import-plan.md
 * §6): per book × market monthly series plus fulfillment-time stats. Whole
 * history is one query at single-owner scale.
 */
export function useKdpHistory() {
  return useQuery({
    queryKey: ["kdp-history"],
    queryFn: () => apiFetch("/api/kdp/history", { schema: kdpHistorySchema }),
  });
}

/** Page size of the per-sale transaction browser on /kdp-history. */
export const KDP_SALES_PAGE_SIZE = 50;

/** Per-sale transaction browser. Query key carries the filters and page. */
export function useKdpSaleTransactions(filters: {
  bookId?: string;
  profileId?: string;
  month?: string;
  /** Zero-based page index; each page holds KDP_SALES_PAGE_SIZE rows. */
  page?: number;
}) {
  const { bookId, profileId, month, page = 0 } = filters;
  return useQuery({
    queryKey: [
      "kdp-sale-transactions",
      bookId ?? null,
      profileId ?? null,
      month ?? null,
      page,
    ],
    queryFn: () =>
      apiFetch("/api/kdp/transactions", {
        query: {
          bookId,
          profileId,
          month,
          limit: KDP_SALES_PAGE_SIZE,
          offset: page * KDP_SALES_PAGE_SIZE,
        },
        schema: kdpTransactionsPageSchema,
      }),
    placeholderData: keepPreviousData,
  });
}

/**
 * Daily profitability (ads + organic) over a calendar month (the /kdp-history
 * organic tab) or an explicit day range (the overview card, fed by the
 * page's shared timeframe window). `books` is the global product filter;
 * `country` scopes the card to one market in its native currency (absent =
 * all markets converted into the display currency). The query key carries
 * every filter dimension or the cache would serve another view's numbers.
 */
export function useKdpDailyProfit(params: {
  month?: string;
  start?: string;
  end?: string;
  books?: string[];
  country?: string;
}) {
  const { month, start, end, country } = params;
  const books = booksParam(params.books);
  const qc = useQueryClient();
  const freshness = useDataFreshness({ watchReports: true });
  const daily = useQuery({
    queryKey: [
      "kdp-daily-profit",
      month ?? null,
      start ?? null,
      end ?? null,
      books ?? null,
      country ?? null,
    ],
    queryFn: () =>
      apiFetch("/api/kdp/daily-profit", {
        query: { month, start, end, books, country },
        schema: kdpDailyProfitSchema,
      }),
  });

  // Observe imports on both routes, including runs which started and ended
  // between polls. Compare the chart's first snapshot too (page-load race).
  const handled = useRef<string | null>(null);
  useEffect(() => {
    const revisions = daily.data?.reportRevisions;
    if (!freshness.data || !revisions) return;
    const changed = freshness.data.profiles.filter(
      (p) =>
        p.coverage &&
        p.profileId in revisions &&
        revisions[p.profileId] !== p.coverage.revision,
    );
    if (!changed.length) {
      handled.current = null;
      return;
    }
    const key = JSON.stringify(
      changed.map((p) => [p.profileId, p.coverage?.revision]),
    );
    if (handled.current === key) return;
    handled.current = key;
    for (const name of [
      "kdp-daily-profit",
      "dashboard-summary",
      "dashboard-country-spend",
    ]) {
      void qc.invalidateQueries({ queryKey: [name] });
    }
  }, [qc, freshness.data, daily.data]);
  return daily;
}

export function useCreateKdpRoyaltyImport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: KdpRoyaltyImportInput) =>
      apiFetch("/api/kdp/imports", {
        method: "POST",
        body,
        schema: kdpRoyaltyImportSchema,
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["kdp-royalty-imports"] }),
        qc.invalidateQueries({ queryKey: ["kdp-history"] }),
        qc.invalidateQueries({ queryKey: ["kdp-sale-transactions"] }),
        qc.invalidateQueries({ queryKey: ["kdp-daily-profit"] }),
        qc.invalidateQueries({ queryKey: ["audit-events"] }),
      ]);
    },
  });
}

export function useApplyKdpRoyaltyImport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: KdpRoyaltyApplyInput & { id: string }) =>
      apiFetch(`/api/kdp/imports/${id}/apply`, {
        method: "POST",
        body,
        schema: kdpRoyaltyApplyResultSchema,
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["books"] }),
        qc.invalidateQueries({ queryKey: ["kdp-royalty-imports"] }),
        qc.invalidateQueries({ queryKey: ["kdp-history"] }),
        qc.invalidateQueries({ queryKey: ["kdp-daily-profit"] }),
        qc.invalidateQueries({ queryKey: ["audit-events"] }),
        qc.invalidateQueries({ queryKey: ["dashboard-summary"] }),
      ]);
    },
  });
}

export function useAuditEvents() {
  return useQuery({
    queryKey: ["audit-events"],
    queryFn: () =>
      apiFetch("/api/audit-events", { schema: z.array(auditEventSchema) }),
  });
}
