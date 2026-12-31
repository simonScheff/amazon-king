import { sponsoredProductReportFamilies } from "@amazon-king/contracts";
import type { Db } from "../db.js";

// These are the daily Sponsored Products imports. Placement has no sync job.
export const families = sponsoredProductReportFamilies;
export type Family = (typeof families)[number];
export const historyDays = 60;

export type Interval = { start: string; end: string };
export type ReportRange = Interval & { family: Family };
export interface ProfileCoverage {
  id: string;
  country: string;
  // null means verified no relevant campaigns. Unknown starts require coverage.
  from: string | null;
  reports: ReportRange[];
  revision: string;
}

export function shift(date: string, offset: number) {
  return new Date(Date.parse(date) + offset * 86400000)
    .toISOString()
    .slice(0, 10);
}

export function covered(
  profile: ProfileCoverage,
  family: Family,
  date: string,
) {
  return (
    profile.from === null ||
    date < profile.from ||
    profile.reports.some(
      (r) => r.family === family && r.start <= date && date <= r.end,
    )
  );
}

export function gaps(profile: ProfileCoverage, start: string, end: string) {
  const missing: ReportRange[] = [];
  for (const family of families) {
    let current: ReportRange | undefined;
    for (let date = start; date <= end; date = shift(date, 1)) {
      if (covered(profile, family, date)) current = undefined;
      else if (current) current.end = date;
      else {
        current = { family, start: date, end: date };
        missing.push(current);
      }
    }
  }
  return missing.sort((a, b) => a.start.localeCompare(b.start));
}

// Read report history independently of fact presence and parent run status.
// The revision includes completions outside the requested range, so an open
// historical month can detect repairs even if the newest metric date is unchanged.
export async function load(
  db: Db,
  workspaceId: string,
  profileIds: string[],
  start: string,
  end: string,
  bookIds: bigint[] | null = null,
): Promise<ProfileCoverage[]> {
  if (!profileIds.length) return [];
  const result = await db.query<ProfileCoverage>(
    `/* report coverage */
    with selected as (
      select p.id,p.country_code from amazon_profiles p
      join amazon_connections c on c.id=p.connection_id
      where c.workspace_id=$1 and p.id=any($2::bigint[])
    )
    select p.id::text as id,p.country_code as country,
      case when activity.conflict then $3::date::text
        when campaigns.n=0 and
        exists(select 1 from sync_runs s where s.profile_id=p.id and s.kind='structure' and s.status='complete')
        then null
        when campaigns.unknown_start or campaigns.n=0 then $3::date::text
        else campaigns.first_day::text end as "from",
      coalesce(complete.ranges,'[]'::jsonb) as reports, complete.revision
    from selected p
    cross join lateral (
      select count(*) n, min(fc.start_date) first_day, bool_or(fc.start_date is null) unknown_start
      from campaigns fc where fc.profile_id=p.id
      and ($5::bigint[] is null or exists(
        select 1 from ad_groups g join ads a on a.ad_group_id=g.id and a.profile_id=g.profile_id
        join book_profile_links b on b.profile_id=a.profile_id and b.marketplace_asin=a.asin and b.enabled
        where g.campaign_id=fc.id and g.profile_id=p.id and b.book_id=any($5)))
    ) campaigns
    cross join lateral (
      -- Conflicting history invalidates the start bound. Never infer it from
      -- the first imported row, which might itself follow a gap.
      select exists (
      select 1 from campaign_metrics_daily m
      where m.profile_id=p.id and m.metric_date between $3 and $4
      and (campaigns.first_day is null or m.metric_date<campaigns.first_day)
      and ($5::bigint[] is null or exists (
        select 1 from campaigns fc join ad_groups g on g.campaign_id=fc.id
        join ads a on a.ad_group_id=g.id and a.profile_id=g.profile_id
        join book_profile_links b on b.profile_id=a.profile_id and b.marketplace_asin=a.asin and b.enabled
        where fc.profile_id=p.id and fc.amazon_campaign_id=m.campaign_id and b.book_id=any($5)))
      ) or exists (
        select 1 from advertised_product_metrics_daily m
        where m.profile_id=p.id and m.metric_date between $3 and $4
        and (campaigns.first_day is null or m.metric_date<campaigns.first_day)
        and ($5::bigint[] is null or exists (
          select 1 from ads a join book_profile_links b
            on b.profile_id=a.profile_id and b.marketplace_asin=a.asin and b.enabled
          where a.profile_id=p.id and a.amazon_ad_id=m.ad_id and b.book_id=any($5)))
      ) as conflict
    ) activity
    cross join lateral (
      with completed as (
        select r.report_type, count(*) as n, extract(epoch from max(r.updated_at)) as latest,
          range_agg(daterange(r.date_start,r.date_end,'[]'))
            filter(where r.date_start<=$4 and r.date_end>=$3) as spans
        from report_jobs r where r.profile_id=p.id and r.status='complete' and r.report_type=any($6::text[])
        group by r.report_type
      )
      select (select jsonb_agg(jsonb_build_object('family',report_type,'start',lower(span),'end',upper(span)-1))
                from completed cross join lateral unnest(spans) as span) ranges,
        coalesce(string_agg(concat(report_type,'/',n,'/',latest),',' order by report_type),'') revision
      from completed
    ) complete order by p.id`,
    [
      workspaceId,
      profileIds,
      start,
      end,
      bookIds?.map(String) ?? null,
      families,
    ],
  );
  return result.rows;
}

export interface Reservation {
  id: string;
  profileId: string;
  type: "metrics_sync" | "recent_window_resync" | "metrics_backfill";
  status: "pending" | "running" | "dead";
  startDate: string | null;
  endDate: string | null;
  families: Family[] | null;
}

// Profile PKs have already been scoped by the caller. Terminal repairs remain
// barriers to automatic retries, even when the window moves or is split.
export async function reservations(db: Db, ids: string[], start: string) {
  if (!ids.length) return [];
  return (
    await db.query<Reservation>(
      `/* report reservations */
    select id::text, type, status, payload->>'profileId' as "profileId",
      payload->>'startDate' as "startDate",payload->>'endDate' as "endDate",payload->'families' as families
    from job_queue where payload->>'profileId'=any($1::text[])
    and type in ('metrics_sync','recent_window_resync','metrics_backfill')
    and (status in ('pending','running') or
      (status='dead' and type='metrics_backfill' and payload->>'endDate'>=$2))`,
      [ids, start],
    )
  ).rows;
}
