import { coverage, type Db } from "@amazon-king/database";
import { dayList } from "./date-ranges.js";

export function missingOn(profiles: coverage.ProfileCoverage[], date: string) {
  const markets = (family: coverage.Family) =>
    [
      ...new Set(
        profiles
          .filter((p) => !coverage.covered(p, family, date))
          .map((p) => p.country),
      ),
    ].sort();
  return {
    date,
    missingSpendMarkets: markets("spCampaigns"),
    missingRoyaltyMarkets: markets("spAdvertisedProduct"),
  };
}

export async function missingDays(
  db: Db,
  workspace: string,
  profileIds: string[],
  start: string,
  end: string,
  today: string,
  books: bigint[] | null,
) {
  const profiles = await coverage.load(
    db,
    workspace,
    profileIds,
    start,
    end,
    books,
  );
  return dayList(start, end)
    .filter((date) => date < today)
    .map((date) => missingOn(profiles, date))
    .filter(
      (d) => d.missingSpendMarkets.length || d.missingRoyaltyMarkets.length,
    );
}

export async function freshness(
  db: Db,
  workspace: string,
  profileIds: string[],
  today: string,
) {
  const start = coverage.shift(today, -coverage.historyDays);
  const end = coverage.shift(today, -1);
  const [profiles, queue] = await Promise.all([
    coverage.load(db, workspace, profileIds, start, end),
    coverage.reservations(db, profileIds, start),
  ]);
  return new Map(
    profiles.map((p) => {
      const missing = coverage.gaps(p, start, end);
      const jobs = queue.filter((j) => j.profileId === p.id);
      const active = jobs.some((j) => j.status !== "dead");
      const repairs = jobs.filter((j) => j.type === "metrics_backfill");
      const failed = repairs.some(
        (j) =>
          j.status === "dead" &&
          missing.some(
            (m) =>
              j.families?.includes(m.family) &&
              j.startDate !== null &&
              j.endDate !== null &&
              j.startDate <= m.end &&
              j.endDate >= m.start,
          ),
      );
      const repair = repairs.some((j) => j.status === "running")
        ? "running"
        : repairs.some((j) => j.status === "pending")
          ? "pending"
          : failed
            ? "failed"
            : null;
      const first = missing[0]?.start;
      const completeThrough =
        p.from === null || p.from > end || first === start || first === p.from
          ? null
          : first
            ? coverage.shift(first, -1)
            : end;
      return [
        p.id,
        {
          completeThrough,
          details: {
            start,
            end,
            missing,
            revision: p.revision,
            active,
            repair,
          } as const,
        },
      ] as const;
    }),
  );
}
