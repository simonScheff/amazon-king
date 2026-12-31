import { coverage } from "@amazon-king/database";
import type { ReportFamily } from "./report-specs.js";

export interface Backfill {
  profileId: string;
  startDate: string;
  endDate: string;
  families: ReportFamily[];
}
export interface Scan {
  today: string;
  recentDays: number;
  claim?: { id: string; payload: Backfill };
}

// Pick one contiguous chunk. When claimed, constrain it to the original
// request. A manual import may already have closed part or all of the gap.
export function nextBackfill(
  profile: coverage.ProfileCoverage,
  queue: coverage.Reservation[],
  { today, recentDays, claim }: Scan,
): Backfill | null {
  const reserved = queue.filter(
    (job) => job.profileId === profile.id && job.id !== claim?.id,
  );
  if (
    reserved.some(
      (job) => job.type === "metrics_backfill" && job.status !== "dead",
    )
  )
    return null;
  const requested = claim?.payload;
  const start = coverage.shift(today, -coverage.historyDays);
  const end = coverage.shift(today, -1);
  let result: Backfill | null = null;
  for (let date = start; date <= end; date = coverage.shift(date, 1)) {
    if (requested && (date < requested.startDate || date > requested.endDate))
      continue;
    const missing = (requested?.families ?? coverage.families).filter(
      (family) =>
        !coverage.covered(profile, family, date) &&
        !reserved.some((job) => {
          if (job.type === "recent_window_resync")
            return date >= coverage.shift(today, -recentDays);
          // Legacy jobs without an explicit range import 31 complete days.
          return (
            (job.startDate ?? coverage.shift(today, -31)) <= date &&
            date <= (job.endDate ?? end) &&
            (!job.families || job.families.includes(family))
          );
        }),
    );
    if (!result) {
      if (missing.length)
        result = {
          profileId: profile.id,
          startDate: date,
          endDate: date,
          families: missing,
        };
    } else if (
      date > coverage.shift(result.startDate, 30) ||
      missing.join() !== result.families.join()
    )
      break;
    else result.endDate = date;
  }
  return result;
}
