import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  bookFormatSchema,
  goalModeSchema,
  type AdvertisedBookCandidate,
  type AmazonProfile,
  type Book,
  type BookEconomics,
  type BookFormat,
  type GoalMode,
  type KdpRoyaltyImport,
  type SyncRunSummary,
} from "@amazon-king/contracts";
import {
  useAuditEvents,
  useBooks,
  useDataFreshness,
  useDeleteSearchTermExclusion,
  useEnqueueFxSync,
  useEnqueueSync,
  useKdpRoyaltyImports,
  useMapAdvertisedBook,
  useProfiles,
  useSaveBookCover,
  useSaveBookEconomics,
  useSearchTermExclusions,
  useSyncRuns,
  useUnmappedAdvertisedProducts,
  useUpdateProfile,
  useWorkspaceSettings,
} from "../api/endpoints";
import { useToast } from "../components/toast";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardHeader } from "../components/ui/card";
import { Input, Select } from "../components/ui/input";
import { Table, Td, Th } from "../components/ui/table";
import { EmptyState, ErrorState, Loading } from "../components/states";
import { Flag } from "../components/flag";
import { FxRatesRow } from "../components/fx-rates-row";
import { BookCoverThumb } from "../components/book-covers";
import { formatDate, formatDateTime, labelize } from "../lib/format";
import { countryNameForCode, marketplaceOptions } from "../lib/marketplaces";
import { LinkBookToMarketsForm } from "../components/link-book-to-markets";
import { DisplayCurrencySelect } from "../components/display-currency-select";
import {
  KdpDropZone,
  KdpImportButton,
  KdpImportReview,
} from "../components/kdp-royalty-import";

export const SETTINGS_TABS = [
  "profiles",
  "books",
  "kdp",
  "asins",
  "audit",
] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

const TAB_LABELS: Record<SettingsTab, string> = {
  profiles: "Profiles & sync",
  books: "Books & economics",
  kdp: "KDP imports",
  asins: "New ASINs",
  audit: "Audit log",
};

interface AdvertisedBookGroup {
  asin: string;
  candidates: AdvertisedBookCandidate[];
}

function groupAdvertisedBooks(
  candidates: AdvertisedBookCandidate[],
): AdvertisedBookGroup[] {
  const groups = new Map<string, AdvertisedBookCandidate[]>();
  for (const candidate of candidates) {
    const group = groups.get(candidate.asin);
    if (group) {
      group.push(candidate);
    } else {
      groups.set(candidate.asin, [candidate]);
    }
  }
  return [...groups].map(([asin, groupedCandidates]) => ({
    asin,
    candidates: groupedCandidates,
  }));
}

const BOOK_FORMAT_LABELS: Record<BookFormat, string> = {
  paperback: "Paperback",
  hardcover: "Hardcover",
  kindle: "Kindle eBook",
  other: "Other",
};

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`h-4 w-4 shrink-0 text-zinc-500 transition-transform ${open ? "rotate-180" : ""}`}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function AdvertisedBookMappingForm({ asin, candidates }: AdvertisedBookGroup) {
  const mapBook = useMapAdvertisedBook();
  const toast = useToast();
  const [title, setTitle] = useState("");
  const [format, setFormat] = useState<BookFormat>("paperback");
  const [coverUrl, setCoverUrl] = useState("");
  const marketplaces = candidates
    .map((candidate) => `${candidate.countryCode} (${candidate.currencyCode})`)
    .join(" · ");
  const adCount = candidates.reduce(
    (total, candidate) => total + candidate.adCount,
    0,
  );

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmedCoverUrl = coverUrl.trim();
    mapBook.mutate(
      {
        profileIds: candidates.map((candidate) => candidate.profileId),
        asin,
        title,
        format,
        ...(trimmedCoverUrl ? { coverImageUrl: trimmedCoverUrl } : {}),
      },
      {
        onSuccess: (book) => toast(`${book.title} added to your book catalog`),
        onError: (error) =>
          toast(`Book mapping failed: ${error.message}`, "error"),
      },
    );
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-3 px-4 py-4">
      <div>
        <p className="font-mono text-sm font-medium text-zinc-200">{asin}</p>
        <p className="mt-0.5 text-xs text-zinc-500">
          {marketplaces} · {adCount} {adCount === 1 ? "ad" : "ads"}
        </p>
      </div>
      <div className="grid gap-3 md:grid-cols-[minmax(0,2fr)_minmax(10rem,1fr)_auto] md:items-end">
        <label className="flex flex-col gap-1 text-xs text-zinc-500">
          Book title
          <Input
            required
            maxLength={500}
            placeholder="Enter the KDP book title"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs text-zinc-500">
          Format
          <Select
            value={format}
            onChange={(event) =>
              setFormat(bookFormatSchema.parse(event.target.value))
            }
          >
            {bookFormatSchema.options.map((option) => (
              <option key={option} value={option}>
                {BOOK_FORMAT_LABELS[option]}
              </option>
            ))}
          </Select>
        </label>
        <Button
          type="submit"
          variant="primary"
          disabled={mapBook.isPending || title.trim().length === 0}
        >
          {mapBook.isPending ? "Adding…" : "Add book"}
        </Button>
      </div>
      <label className="flex flex-col gap-1 text-xs text-zinc-500">
        Cover image URL (optional)
        <Input
          aria-label="Cover image URL"
          type="url"
          maxLength={2048}
          placeholder="https://…"
          value={coverUrl}
          onChange={(event) => setCoverUrl(event.target.value)}
        />
      </label>
    </form>
  );
}

function BookCoverForm({ book }: { book: Book }) {
  const save = useSaveBookCover(book.id);
  const toast = useToast();
  const [url, setUrl] = useState(book.coverImageUrl ?? "");

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = url.trim();
    save.mutate(
      { coverImageUrl: trimmed === "" ? null : trimmed },
      {
        onSuccess: () =>
          toast(trimmed === "" ? "Cover image removed" : "Cover image saved"),
        onError: (error) =>
          toast(`Cover save failed: ${error.message}`, "error"),
      },
    );
  }

  return (
    <form
      aria-label={`${book.title} cover image`}
      onSubmit={onSubmit}
      className="flex flex-wrap items-end gap-3"
    >
      {book.coverImageUrl ? (
        <img
          src={book.coverImageUrl}
          alt={`${book.title} cover`}
          className="h-16 w-12 rounded border border-zinc-800 object-cover"
        />
      ) : null}
      <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-zinc-500">
        Cover image URL (optional)
        <Input
          aria-label={`${book.title} cover image URL`}
          type="url"
          maxLength={2048}
          placeholder="https://…"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
        />
      </label>
      <Button type="submit" variant="primary" disabled={save.isPending}>
        {save.isPending ? "Saving…" : "Save cover"}
      </Button>
    </form>
  );
}

function inputDecimal(value: string | null | undefined): string {
  if (value == null || value === "") return "";
  const numeric = Number(value);
  return Number.isFinite(numeric) ? String(numeric) : value;
}

const ECONOMICS_COLUMN_COUNT = 6;

enum UpdateStrategy {
  Overwrite = "overwrite",
  History = "history",
}

const DEFAULT_GOAL_MODE: GoalMode = "balanced";

function decimalInputEquals(
  input: string,
  saved: string | null | undefined,
): boolean {
  const typed = input.trim();
  const normalized = inputDecimal(saved);
  if (typed === normalized) return true;
  if (typed === "" || normalized === "") return false;
  const typedNumber = Number(typed);
  const savedNumber = Number(normalized);
  return (
    Number.isFinite(typedNumber) &&
    Number.isFinite(savedNumber) &&
    typedNumber === savedNumber
  );
}

function acosInputEquals(
  input: string,
  saved: number | null | undefined,
): boolean {
  const typed = input.trim() === "" ? null : Number(input.trim()) / 100;
  const target = saved == null ? null : Number(saved);
  return typed === target;
}

interface EconomicsFormValues {
  listPrice: string;
  royalty: string;
  targetAcosPct: string;
  goalMode: GoalMode;
  notes: string;
}

function economicsFormValuesMatch(
  form: EconomicsFormValues,
  economics: BookEconomics | undefined,
): boolean {
  return (
    decimalInputEquals(form.listPrice, economics?.listPrice) &&
    decimalInputEquals(form.royalty, economics?.estimatedRoyaltyPerSale) &&
    acosInputEquals(form.targetAcosPct, economics?.targetAcos) &&
    form.goalMode === (economics?.goalMode ?? DEFAULT_GOAL_MODE) &&
    form.notes.trim() === (economics?.notes ?? "").trim()
  );
}

/**
 * One country's economics as a single editable table row. The rarely changed
 * fields (effective-from date, notes) live behind a per-row Details toggle so
 * the common case — price, royalty, target ACoS — fits on one line.
 */
function BookEconomicsRow({
  book,
  profile,
  economics,
}: {
  book: Book;
  profile: AmazonProfile;
  economics?: BookEconomics;
}) {
  const save = useSaveBookEconomics(book.id);
  const toast = useToast();
  const [listPrice, setListPrice] = useState(() =>
    inputDecimal(economics?.listPrice),
  );
  const [royalty, setRoyalty] = useState(() =>
    inputDecimal(economics?.estimatedRoyaltyPerSale),
  );
  const [effectiveFrom, setEffectiveFrom] = useState(
    () => economics?.effectiveFrom ?? new Date().toISOString().slice(0, 10),
  );
  const [targetAcosPct, setTargetAcosPct] = useState(() =>
    economics?.targetAcos == null
      ? ""
      : inputDecimal(String(economics.targetAcos * 100)),
  );
  const [goalMode, setGoalMode] = useState<GoalMode>(
    economics?.goalMode ?? DEFAULT_GOAL_MODE,
  );
  const [notes, setNotes] = useState(economics?.notes ?? "");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [updateStrategy, setUpdateStrategy] = useState<UpdateStrategy>(
    UpdateStrategy.Overwrite,
  );

  const prevEconomicsRef = useRef(economics);
  useEffect(() => {
    const prev = prevEconomicsRef.current;
    prevEconomicsRef.current = economics;
    // A prop change while the row has unsaved edits (e.g. a KDP royalty
    // import landing mid-edit) must not discard the typed values.
    const formDirty =
      !economicsFormValuesMatch(
        { listPrice, royalty, targetAcosPct, goalMode, notes },
        prev,
      ) ||
      effectiveFrom !==
        (prev?.effectiveFrom ?? new Date().toISOString().slice(0, 10));
    if (formDirty) return;
    setListPrice(inputDecimal(economics?.listPrice));
    setRoyalty(inputDecimal(economics?.estimatedRoyaltyPerSale));
    setEffectiveFrom(
      economics?.effectiveFrom ?? new Date().toISOString().slice(0, 10),
    );
    setTargetAcosPct(
      economics?.targetAcos == null
        ? ""
        : inputDecimal(String(economics.targetAcos * 100)),
    );
    setGoalMode(economics?.goalMode ?? DEFAULT_GOAL_MODE);
    setNotes(economics?.notes ?? "");
    setUpdateStrategy(UpdateStrategy.Overwrite);
  }, [economics]);

  const countryName = countryNameForCode(profile.countryCode);
  const saved = economics !== undefined;

  const valuesDiffer = !economicsFormValuesMatch(
    { listPrice, royalty, targetAcosPct, goalMode, notes },
    economics,
  );
  const dateMatches = effectiveFrom === economics?.effectiveFrom;
  const showStrategyChoice = saved && valuesDiffer && dateMatches;

  const canSave =
    listPrice.trim() !== "" && royalty.trim() !== "" && effectiveFrom !== "";

  function onSave() {
    const pct = targetAcosPct.trim();
    save.mutate(
      {
        profileId: profile.profileId,
        effectiveFrom,
        currency: profile.currencyCode,
        listPrice,
        estimatedRoyaltyPerSale: royalty,
        targetAcos: pct === "" ? null : Number(pct) / 100,
        goalMode,
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      },
      {
        onSuccess: () => toast(`${countryName} economics saved`),
        onError: (err) => toast(`Save failed: ${err.message}`, "error"),
      },
    );
  }

  return (
    <>
      <tr className={saved ? undefined : "bg-amber-950/10"}>
        <Td className="whitespace-nowrap align-middle">
          <span className="inline-flex items-center gap-2 text-sm text-zinc-200">
            <Flag countryCode={profile.countryCode} />
            {countryName}
            <span className="text-xs text-zinc-500">
              {profile.currencyCode}
            </span>
          </span>
        </Td>
        <Td className="align-middle">
          <Input
            aria-label={`${countryName} list price`}
            inputMode="decimal"
            placeholder="9.99"
            value={listPrice}
            onChange={(e) => setListPrice(e.target.value)}
            className={`w-20 px-2 py-1.5 ${saved ? "" : "border-amber-700/50"}`}
          />
        </Td>
        <Td className="align-middle">
          <Input
            aria-label={`${countryName} net royalty per sale`}
            inputMode="decimal"
            placeholder="2.04"
            value={royalty}
            onChange={(e) => setRoyalty(e.target.value)}
            className={`w-20 px-2 py-1.5 ${saved ? "" : "border-amber-700/50"}`}
          />
        </Td>
        <Td className="align-middle">
          <Input
            aria-label={`${countryName} target ACoS`}
            inputMode="decimal"
            placeholder="e.g. 25"
            value={targetAcosPct}
            onChange={(e) => setTargetAcosPct(e.target.value)}
            className="w-[4.5rem] px-2 py-1.5"
          />
        </Td>
        <Td className="align-middle">
          <Select
            aria-label={`${countryName} goal mode`}
            value={goalMode}
            onChange={(e) => setGoalMode(goalModeSchema.parse(e.target.value))}
            className="px-2 py-1.5"
          >
            {goalModeSchema.options.map((g) => (
              <option key={g} value={g}>
                {labelize(g)}
              </option>
            ))}
          </Select>
        </Td>
        <Td className="whitespace-nowrap align-middle">
          <span className="flex flex-col items-end gap-1.5">
            {saved ? (
              <span className="text-xs text-emerald-400">
                Saved {formatDate(economics.effectiveFrom)}
              </span>
            ) : (
              <span className="text-xs text-amber-300">Needs setup</span>
            )}
            <span className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-expanded={detailsOpen}
                aria-label={`${countryName} economics details`}
                onClick={() => setDetailsOpen((open) => !open)}
              >
                Details
              </Button>
              {showStrategyChoice && !detailsOpen ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  aria-label={`Review ${countryName} update options`}
                  onClick={() => setDetailsOpen(true)}
                >
                  Review options
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  aria-label={`${saved ? "Update" : "Save"} ${countryName}`}
                  disabled={save.isPending || !canSave}
                  onClick={onSave}
                >
                  {save.isPending ? "Saving…" : saved ? "Update" : "Save"}
                </Button>
              )}
            </span>
          </span>
        </Td>
      </tr>
      {detailsOpen ? (
        <tr>
          <Td colSpan={ECONOMICS_COLUMN_COUNT} className="bg-zinc-950/40">
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
              <label className="flex flex-col gap-1 text-xs text-zinc-500">
                Effective from
                <Input
                  aria-label={`${countryName} economics effective from`}
                  type="date"
                  max={new Date().toISOString().slice(0, 10)}
                  value={effectiveFrom}
                  onChange={(e) => setEffectiveFrom(e.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-zinc-500">
                Notes (optional)
                <Input
                  aria-label={`${countryName} notes`}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </label>
            </div>
            {showStrategyChoice && economics && (
              <div className="mt-3 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200">
                <p className="font-semibold">
                  You are updating the economics values, but the effective date
                  remains{" "}
                  <code className="bg-amber-950 px-1 py-0.5 rounded">
                    {formatDate(economics.effectiveFrom)}
                  </code>
                  .
                </p>
                <div className="mt-2.5 flex flex-col gap-2">
                  <label className="flex items-start gap-2 cursor-pointer select-none">
                    <input
                      type="radio"
                      name={`update-strategy-${profile.profileId}`}
                      checked={updateStrategy === UpdateStrategy.Overwrite}
                      aria-label="Correct typo (overwrite in place)"
                      onChange={() => {
                        setUpdateStrategy(UpdateStrategy.Overwrite);
                        setEffectiveFrom(economics.effectiveFrom);
                      }}
                      className="mt-0.5 text-sky-600 focus:ring-sky-500"
                    />
                    <span>
                      <strong>Correct typo (overwrite in place)</strong>:
                      Overwrites the record in effect since{" "}
                      {formatDate(economics.effectiveFrom)}. All historical
                      profit since this date will be updated.
                    </span>
                  </label>
                  <label className="flex items-start gap-2 cursor-pointer select-none">
                    <input
                      type="radio"
                      name={`update-strategy-${profile.profileId}`}
                      checked={updateStrategy === UpdateStrategy.History}
                      aria-label="Keep history (new version starting today)"
                      onChange={() => {
                        setUpdateStrategy(UpdateStrategy.History);
                        setEffectiveFrom(new Date().toISOString().slice(0, 10));
                      }}
                      className="mt-0.5 text-sky-600 focus:ring-sky-500"
                    />
                    <span>
                      <strong>Keep history (new version starting today)</strong>
                      : Inserts a new economics version starting today. Past
                      profit calculations remain unchanged.
                    </span>
                  </label>
                </div>
              </div>
            )}
            <p className="mt-2 max-w-xl text-xs text-zinc-600">
              Use the first date these economics were valid. Historical profit
              is available only for data on or after that date.
            </p>
          </Td>
        </tr>
      ) : null}
    </>
  );
}

function BookSettingsCard({
  book,
  profiles,
}: {
  book: Book;
  profiles: AmazonProfile[];
}) {
  const linkedProfiles = profiles
    .filter((profile) => book.profileIds.includes(profile.profileId))
    .sort((a, b) => {
      if (a.countryCode === "US") return -1;
      if (b.countryCode === "US") return 1;
      return countryNameForCode(a.countryCode).localeCompare(
        countryNameForCode(b.countryCode),
      );
    });
  const unlinkedEnabledProfiles = profiles
    .filter(
      (profile) =>
        profile.enabled && !book.profileIds.includes(profile.profileId),
    )
    .sort((a, b) => {
      if (a.countryCode === "US") return -1;
      if (b.countryCode === "US") return 1;
      return countryNameForCode(a.countryCode).localeCompare(
        countryNameForCode(b.countryCode),
      );
    });
  const economicsByProfile = new Map(
    book.economics.map((economics) => [economics.profileId, economics]),
  );
  const configuredCount = linkedProfiles.filter((profile) =>
    economicsByProfile.has(profile.profileId),
  ).length;
  const asinByProfile = new Map(
    (book.marketplaceAsins ?? []).map((entry) => [entry.profileId, entry.asin]),
  );
  const complete =
    linkedProfiles.length > 0 && configuredCount === linkedProfiles.length;
  // Books that still need setup open on their own; finished ones collapse.
  const [open, setOpen] = useState(!complete);

  return (
    <article>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full flex-wrap items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-zinc-800/40"
      >
        <BookCoverThumb
          title={book.title}
          coverImageUrl={book.coverImageUrl}
          decorative
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold text-zinc-100">
            {book.title}
          </span>
          <span className="mt-0.5 block text-xs text-zinc-500">
            <span className="font-mono">{book.asin}</span> ·{" "}
            {labelize(book.format)}
          </span>
        </span>
        <Badge tone={complete ? "success" : "warning"}>
          {configuredCount} of {linkedProfiles.length} countries configured
        </Badge>
        <Chevron open={open} />
      </button>

      {open ? (
        <div className="flex flex-col gap-4 border-t border-zinc-800/60 px-4 py-4">
          <BookCoverForm book={book} />
          {linkedProfiles.length > 0 ? (
            <ul className="flex flex-col gap-1.5 text-xs text-zinc-400">
              {linkedProfiles.map((profile) => (
                <li
                  key={profile.profileId}
                  className="inline-flex items-center gap-2"
                >
                  <Flag countryCode={profile.countryCode} />
                  {countryNameForCode(profile.countryCode)}
                  <span className="font-mono text-zinc-500">
                    {asinByProfile.get(profile.profileId) ?? book.asin}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-zinc-500">
              No profile is linked to this book.
            </p>
          )}
          {unlinkedEnabledProfiles.length > 0 ? (
            <details className="rounded-md border border-zinc-800 bg-zinc-950/40">
              <summary className="cursor-pointer px-3 py-2.5 text-xs font-medium text-zinc-400 hover:text-zinc-200">
                Link another market ({unlinkedEnabledProfiles.length})
              </summary>
              <div className="flex flex-col gap-2 border-t border-zinc-800/60 px-3 py-3">
                <p className="text-xs leading-5 text-zinc-500">
                  Link a market where this paperback is already for sale.
                  amazon-king does not publish the listing — it only records the
                  ASIN for a product ad. Amazon rejects apply if the ASIN is not
                  yours there.
                </p>
                {unlinkedEnabledProfiles.map((profile) => (
                  <LinkBookToMarketsForm
                    key={profile.profileId}
                    book={book}
                    targets={[
                      {
                        profileId: profile.profileId,
                        countryCode: profile.countryCode,
                      },
                    ]}
                    submitLabel={`Add to ${countryNameForCode(profile.countryCode)}`}
                  />
                ))}
              </div>
            </details>
          ) : null}
          {linkedProfiles.length === 0 ? null : (
            <Table>
              <thead>
                <tr>
                  <Th>Country</Th>
                  <Th>List price</Th>
                  <Th>Net royalty</Th>
                  <Th>Target ACoS %</Th>
                  <Th>Goal</Th>
                  <Th>
                    <span className="sr-only">Actions</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {linkedProfiles.map((profile) => (
                  <BookEconomicsRow
                    key={profile.profileId}
                    book={book}
                    profile={profile}
                    economics={economicsByProfile.get(profile.profileId)}
                  />
                ))}
              </tbody>
            </Table>
          )}
        </div>
      ) : null}
    </article>
  );
}

function WorkspaceCard() {
  const profiles = useProfiles();
  const settings = useWorkspaceSettings();
  const fxSync = useEnqueueFxSync();
  const toast = useToast();
  const [triggeredAt, setTriggeredAt] = useState<string | null>(null);
  // A just-enqueued fx_sync job is invisible in the status until the worker
  // claims it, so force polling until the run shows up; from then on
  // useDataFreshness polls on its own while the run is active.
  const freshness = useDataFreshness({ poll: triggeredAt !== null });
  const fxRates = freshness.data?.fxRates;

  useEffect(() => {
    if (triggeredAt === null || !fxRates) return;
    const claimed = fxRates.lastRunState === "running";
    const finished =
      (fxRates.lastRunState === "succeeded" ||
        fxRates.lastRunState === "failed") &&
      fxRates.lastRunAt !== null &&
      fxRates.lastRunAt >= triggeredAt;
    if (claimed || finished) setTriggeredAt(null);
  }, [triggeredAt, fxRates]);

  // No GET endpoint: the cache holds the last PATCH result; fresh installs
  // default to USD on the server (workspaces.display_currency).
  const displayCurrency = settings.data?.displayCurrency ?? "USD";
  return (
    <Card>
      <CardHeader title="Workspace" />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-4">
        <label className="flex items-center gap-2 text-sm text-zinc-400">
          <span>Display currency</span>
          <DisplayCurrencySelect
            value={displayCurrency}
            options={marketplaceOptions(profiles.data ?? [])}
          />
        </label>
        <p className="text-xs text-zinc-500">
          Used by the All markets overview. Stored figures keep their native
          marketplace currency.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-zinc-800 px-4 py-4 text-sm">
        <FxRatesRow fxRates={fxRates} />
        <Button
          size="sm"
          className="ml-auto"
          disabled={
            fxSync.isPending ||
            triggeredAt !== null ||
            fxRates?.lastRunState === "running"
          }
          onClick={() =>
            fxSync.mutate(undefined, {
              onSuccess: (result) => {
                setTriggeredAt(new Date().toISOString());
                toast(
                  result.queued
                    ? "FX rates sync queued"
                    : "An FX rates sync is already queued",
                );
              },
              onError: (error) =>
                toast(`FX sync failed: ${error.message}`, "error"),
            })
          }
        >
          {fxSync.isPending ? "Queuing…" : "Sync rates now"}
        </Button>
        <p className="w-full text-xs text-zinc-500">
          Daily exchange rates behind the All markets overview. They sync
          automatically every day after 17:00 UTC.
        </p>
      </div>
    </Card>
  );
}

/**
 * The persistent workspace exclusion list: terms blocked wherever they serve,
 * in every market, with the worker drafting an approval-gated negative once a
 * future campaign starts serving an excluded term. Removing an entry stops
 * future enforcement only — negatives already applied on Amazon stay and are
 * re-included per campaign from the campaign page.
 */
function ExclusionsCard() {
  const exclusions = useSearchTermExclusions();
  const removeExclusion = useDeleteSearchTermExclusion();
  const toast = useToast();
  return (
    <Card>
      <CardHeader title="Excluded search terms" />
      <div className="border-b border-zinc-800 px-4 py-3">
        <p className="text-xs leading-5 text-zinc-500">
          Excluded terms are blocked in every campaign that serves them, in
          every market — and when a future campaign starts serving an excluded
          term, an approval-gated draft appears in Change center. Removing a
          term here does not remove negatives already applied on Amazon —
          re-including those stays the per-campaign flow on the campaign page.
        </p>
      </div>
      {exclusions.isPending ? (
        <Loading />
      ) : exclusions.error ? (
        <ErrorState error={exclusions.error} />
      ) : exclusions.data.exclusions.length === 0 ? (
        <EmptyState>
          No excluded search terms. Exclude one from the search terms list or a
          search term's detail page.
        </EmptyState>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Search term</Th>
              <Th>Excluded since</Th>
              <Th>
                <span className="sr-only">Actions</span>
              </Th>
            </tr>
          </thead>
          <tbody>
            {exclusions.data.exclusions.map((entry) => (
              <tr key={entry.term}>
                <Td className="break-words">{entry.term}</Td>
                <Td className="whitespace-nowrap text-xs text-zinc-500">
                  {formatDate(entry.createdAt.slice(0, 10))}
                </Td>
                <Td className="whitespace-nowrap text-right">
                  <Button
                    size="sm"
                    disabled={removeExclusion.isPending}
                    onClick={() =>
                      removeExclusion.mutate(entry.term, {
                        onSuccess: () =>
                          toast(`“${entry.term}” removed from the list`),
                        onError: (error) =>
                          toast(`Remove failed: ${error.message}`, "error"),
                      })
                    }
                  >
                    Remove
                  </Button>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

function ProfilesCard() {
  const profiles = useProfiles();
  const freshness = useDataFreshness();
  const syncRuns = useSyncRuns();
  return (
    <Card>
      <CardHeader title="Profiles: sync & write access" />
      {profiles.isPending ? (
        <Loading />
      ) : profiles.error ? (
        <ErrorState error={profiles.error} />
      ) : profiles.data.length === 0 ? (
        <EmptyState>No profiles connected.</EmptyState>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th className="whitespace-nowrap">Profile</Th>
              <Th className="whitespace-nowrap">Country</Th>
              <Th className="whitespace-nowrap">Region</Th>
              <Th className="whitespace-nowrap">Currency</Th>
              <Th className="whitespace-nowrap">Read (sync)</Th>
              <Th className="whitespace-nowrap">Last synced</Th>
              <Th className="whitespace-nowrap">Writes</Th>
              <Th className="whitespace-nowrap">
                <span className="sr-only">Actions</span>
              </Th>
            </tr>
          </thead>
          <tbody>
            {profiles.data.map((p) => {
              // Freshness is per (profile × dataset); the cell shows the
              // latest success across all of the profile's datasets.
              const lastSuccessAt = freshness.data?.profiles
                .filter((f) => f.profileId === p.profileId)
                .reduce<string | null>(
                  (max, f) =>
                    f.lastSuccessAt !== null &&
                    (max === null || f.lastSuccessAt > max)
                      ? f.lastSuccessAt
                      : max,
                  null,
                );
              const latestRun = syncRuns.data?.find(
                (r) => r.profileId === p.profileId,
              );
              return (
                <ProfileSettingsRow
                  key={p.profileId}
                  profile={p}
                  lastSuccessAt={lastSuccessAt ?? null}
                  latestRun={latestRun}
                />
              );
            })}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

function BooksCard() {
  const books = useBooks();
  const profiles = useProfiles();
  const [kdpBatch, setKdpBatch] = useState<KdpRoyaltyImport | null>(null);
  return (
    <Card>
      <CardHeader
        title="Books & economics"
        action={<KdpImportButton onImported={setKdpBatch} />}
      />
      {kdpBatch ? (
        <KdpImportReview batch={kdpBatch} onClose={() => setKdpBatch(null)} />
      ) : null}
      {books.isPending ? (
        <Loading label="Loading book economics…" />
      ) : books.error ? (
        <ErrorState error={books.error} />
      ) : books.data.length === 0 ? (
        <EmptyState>
          No advertised books found yet. Run Sync now for a profile that has
          Sponsored Products ads.
        </EmptyState>
      ) : (
        <>
          <div className="border-b border-zinc-800 bg-emerald-950/15 px-4 py-3">
            <p className="text-sm font-medium text-emerald-200">Your books</p>
            <p className="mt-1 text-xs leading-5 text-zinc-400">
              Enter the list price and net KDP royalty separately for every
              country where the book is advertised.
            </p>
          </div>
          <div className="divide-y divide-zinc-800">
            {books.data.map((book) => (
              <BookSettingsCard
                key={book.id}
                book={book}
                profiles={profiles.data ?? []}
              />
            ))}
          </div>
        </>
      )}
    </Card>
  );
}

/**
 * Settings → KDP imports tab (plan decision 10): the operational surface only —
 * the import button plus the import log. The analytics (trends, sales mix,
 * fulfillment, per-sale browser) live on the /kdp-history page.
 */
function KdpImportsCard() {
  const imports = useKdpRoyaltyImports();
  const [kdpBatch, setKdpBatch] = useState<KdpRoyaltyImport | null>(null);
  return (
    <KdpDropZone onImported={setKdpBatch}>
      <Card>
        <CardHeader
          title="KDP imports"
          description="Drop a KDP Royalties Estimator .xlsx here. The last upload replaces matching sales, even if it reports fewer copies."
          action={<KdpImportButton onImported={setKdpBatch} />}
        />
        {kdpBatch ? (
          <KdpImportReview batch={kdpBatch} onClose={() => setKdpBatch(null)} />
        ) : null}
        {imports.isPending ? (
          <Loading label="Loading import log…" />
        ) : imports.error ? (
          <ErrorState error={imports.error} />
        ) : imports.data.length === 0 ? (
          <EmptyState>
            No KDP reports imported yet. Import a Royalties Estimator workbook
            to recalibrate royalty per sale from actuals.
          </EmptyState>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Period</Th>
                <Th>File</Th>
                <Th>Rows</Th>
                <Th>Suggestions</Th>
                <Th>Status</Th>
                <Th>Imported</Th>
              </tr>
            </thead>
            <tbody>
              {imports.data.map((batch) => (
                <tr key={batch.id}>
                  <Td className="whitespace-nowrap text-sm">
                    {formatDate(batch.periodStart)} –{" "}
                    {formatDate(batch.periodEnd)}
                  </Td>
                  <Td className="max-w-64">
                    <span className="block truncate font-mono text-xs text-zinc-400">
                      {batch.fileName}
                    </span>
                  </Td>
                  <Td className="whitespace-nowrap text-sm tabular-nums">
                    {batch.rowCount}
                  </Td>
                  <Td className="whitespace-nowrap text-sm tabular-nums">
                    {batch.suggestionCount}
                  </Td>
                  <Td className="whitespace-nowrap">
                    {batch.appliedAt !== null ? (
                      <Badge tone="success">
                        Applied {formatDate(batch.appliedAt)}
                      </Badge>
                    ) : (
                      <Badge tone="neutral">Not applied</Badge>
                    )}
                  </Td>
                  <Td className="whitespace-nowrap text-xs text-zinc-500">
                    {formatDate(batch.createdAt)}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </KdpDropZone>
  );
}

function NewAsinsCard() {
  const unmappedProducts = useUnmappedAdvertisedProducts();
  const advertisedBookGroups = groupAdvertisedBooks(
    unmappedProducts.data ?? [],
  );
  return (
    <Card>
      <CardHeader title="New advertised ASINs to identify" />
      {unmappedProducts.isPending ? (
        <Loading label="Looking for new advertised ASINs…" />
      ) : unmappedProducts.error ? (
        <ErrorState error={unmappedProducts.error} />
      ) : advertisedBookGroups.length === 0 ? (
        <EmptyState>All advertised ASINs have been identified.</EmptyState>
      ) : (
        <>
          <div className="border-b border-zinc-800 bg-sky-950/20 px-4 py-3">
            <p className="text-xs leading-5 text-zinc-400">
              Amazon Ads supplied these ASINs without a KDP title or format.
              Identify each one to add it to Your books.
            </p>
          </div>
          <div className="divide-y divide-zinc-800">
            {advertisedBookGroups.map((group) => (
              <AdvertisedBookMappingForm key={group.asin} {...group} />
            ))}
          </div>
        </>
      )}
    </Card>
  );
}

function AuditCard() {
  const audit = useAuditEvents();
  return (
    <Card>
      <CardHeader title="Audit events" />
      {audit.isPending ? (
        <Loading />
      ) : audit.error ? (
        <ErrorState error={audit.error} />
      ) : audit.data.length === 0 ? (
        <EmptyState>No audit events recorded yet.</EmptyState>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Time</Th>
              <Th>Actor</Th>
              <Th>Event</Th>
              <Th>Entity</Th>
            </tr>
          </thead>
          <tbody>
            {audit.data.map((e) => (
              <tr key={e.id}>
                <Td className="whitespace-nowrap text-xs text-zinc-500">
                  {formatDateTime(e.createdAt)}
                </Td>
                <Td className="text-xs">{e.actor}</Td>
                <Td className="text-xs">{e.event}</Td>
                <Td className="font-mono text-xs text-zinc-500">
                  {e.entityType}
                  {e.entityId ? `:${e.entityId}` : ""}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

export function SettingsPage() {
  const search = useSearch({ strict: false }) as { tab?: SettingsTab };
  const navigate = useNavigate();
  const books = useBooks();
  const unmappedProducts = useUnmappedAdvertisedProducts();
  const tab = search.tab ?? "profiles";

  // Tab badges surface setup work without opening the section.
  const economicsTotals = (books.data ?? []).reduce(
    (totals, book) => ({
      configured:
        totals.configured +
        book.economics.filter((economics) =>
          book.profileIds.includes(economics.profileId),
        ).length,
      linked: totals.linked + book.profileIds.length,
    }),
    { configured: 0, linked: 0 },
  );
  const newAsinCount = groupAdvertisedBooks(unmappedProducts.data ?? []).length;

  function selectTab(next: SettingsTab) {
    void navigate({
      to: "/settings",
      search: { ...search, tab: next },
      replace: true,
    });
  }

  return (
    <div className="flex w-full min-w-0 max-w-5xl flex-col gap-4">
      <h1 className="text-xl font-bold tracking-tight text-zinc-100">
        Settings & health
      </h1>

      <div className="border-b border-zinc-800">
        <nav className="-mb-px flex gap-6" aria-label="Settings sections">
          {SETTINGS_TABS.map((settingsTab) => (
            <button
              key={settingsTab}
              type="button"
              aria-current={settingsTab === tab ? "page" : undefined}
              onClick={() => selectTab(settingsTab)}
              className={`border-b-2 px-1 pb-3 text-sm font-medium transition-colors ${
                settingsTab === tab
                  ? "border-sky-500 text-sky-400"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {TAB_LABELS[settingsTab]}{" "}
              {settingsTab === "books" && economicsTotals.linked > 0 ? (
                <span
                  className={`ml-2 rounded-full px-2 py-0.5 text-xs font-medium ${
                    economicsTotals.configured === economicsTotals.linked
                      ? "bg-emerald-500/15 text-emerald-300"
                      : "bg-amber-500/15 text-amber-300"
                  }`}
                >
                  {economicsTotals.configured} of {economicsTotals.linked}
                </span>
              ) : null}
              {settingsTab === "asins" && newAsinCount > 0 ? (
                <span className="ml-2 rounded-full bg-sky-500/15 px-2 py-0.5 text-xs font-medium text-sky-300">
                  {newAsinCount}
                </span>
              ) : null}
            </button>
          ))}
        </nav>
      </div>

      {tab === "profiles" ? (
        <>
          <WorkspaceCard />
          <ProfilesCard />
          <ExclusionsCard />
        </>
      ) : null}
      {tab === "books" ? <BooksCard /> : null}
      {tab === "kdp" ? <KdpImportsCard /> : null}
      {tab === "asins" ? <NewAsinsCard /> : null}
      {tab === "audit" ? <AuditCard /> : null}
    </div>
  );
}

function ProfileSettingsRow({
  profile,
  lastSuccessAt,
  latestRun,
}: {
  profile: AmazonProfile;
  lastSuccessAt: string | null;
  latestRun?: SyncRunSummary;
}) {
  const update = useUpdateProfile(profile.profileId);
  const sync = useEnqueueSync(profile.profileId);
  const toast = useToast();
  return (
    <tr>
      <Td className="font-mono text-xs whitespace-nowrap">
        {profile.profileId}
      </Td>
      <Td className="whitespace-nowrap">
        <span className="inline-flex items-center gap-2 font-medium text-zinc-200">
          <Flag countryCode={profile.countryCode} />
          <span>{countryNameForCode(profile.countryCode)}</span>
        </span>
      </Td>
      <Td className="whitespace-nowrap">{profile.region}</Td>
      <Td className="whitespace-nowrap">{profile.currencyCode}</Td>
      <Td className="whitespace-nowrap">
        <label className="inline-flex items-center gap-2 whitespace-nowrap text-sm">
          <input
            type="checkbox"
            className="h-4 w-4 accent-sky-500"
            checked={profile.enabled}
            disabled={update.isPending}
            onChange={(e) =>
              update.mutate(
                { enabled: e.target.checked },
                {
                  onError: (err) =>
                    toast(`Update failed: ${err.message}`, "error"),
                },
              )
            }
          />
          {profile.enabled ? "On" : "Off"}
        </label>
      </Td>
      <Td className="whitespace-nowrap text-xs text-zinc-400">
        {latestRun?.status === "running" ? (
          <Badge tone="info">syncing…</Badge>
        ) : latestRun?.status === "failed" ? (
          <Badge tone="danger" title={latestRun.error ?? undefined}>
            failed
          </Badge>
        ) : lastSuccessAt ? (
          formatDateTime(lastSuccessAt)
        ) : latestRun?.finishedAt ? (
          formatDateTime(latestRun.finishedAt)
        ) : (
          <span className="text-zinc-500">Never</span>
        )}
      </Td>
      <Td className="whitespace-nowrap">
        <WriteToggle profile={profile} />
      </Td>
      <Td className="whitespace-nowrap">
        <Button
          size="sm"
          disabled={sync.isPending || !profile.enabled}
          onClick={() =>
            sync.mutate(undefined, {
              onSuccess: (run) =>
                toast(`Sync queued (${run.kind}, ${run.status})`),
              onError: (err) => toast(`Sync failed: ${err.message}`, "error"),
            })
          }
        >
          {sync.isPending ? "Queuing…" : "Sync now"}
        </Button>
      </Td>
    </tr>
  );
}

/**
 * Per-profile write toggle allowing human approval of changes to be sent to Amazon.
 */
function WriteToggle({ profile }: { profile: AmazonProfile }) {
  const update = useUpdateProfile(profile.profileId);
  const toast = useToast();
  // The server gates applies on write_enabled alone, so the toggle must
  // reflect it directly — even when sync is off, writes stay on until revoked.
  const canWrite = profile.writeEnabled;
  // Only the enable direction is guarded: disabling writes is always allowed.
  const enableBlocked = !profile.enabled && !profile.writeEnabled;
  return (
    <label
      className={`inline-flex items-center gap-2 whitespace-nowrap text-sm ${
        enableBlocked ? "cursor-not-allowed opacity-40" : ""
      }`}
      title={
        enableBlocked
          ? "Enable Read (sync) first before enabling writes"
          : undefined
      }
    >
      <input
        type="checkbox"
        className="h-4 w-4 accent-red-500 disabled:cursor-not-allowed"
        checked={canWrite}
        disabled={update.isPending || enableBlocked}
        onChange={(e) => {
          if (!profile.enabled && e.target.checked) return;
          update.mutate(
            { writeEnabled: e.target.checked },
            {
              onError: (err) => toast(`Update failed: ${err.message}`, "error"),
            },
          );
        }}
      />
      {canWrite ? (
        <Badge tone="danger">write-enabled</Badge>
      ) : (
        <Badge tone="neutral">read-only</Badge>
      )}
    </label>
  );
}
