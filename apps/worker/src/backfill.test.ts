import { describe, expect, it } from "vitest";
import { coverage } from "@amazon-king/database";
import { nextBackfill } from "./backfill.js";
import { createScheduleTickHandler } from "./jobs/schedule-tick.js";
import { FakeStore, makeDeps, runHandler } from "./test-utils.js";

const scan = { today: "2026-12-31", recentDays: 14 };
const base: coverage.ProfileCoverage = {
  id: "7",
  country: "US",
  from: "2026-01-01",
  reports: [],
  revision: "0",
};
const all = (start: string, end: string) =>
  coverage.families.map((family) => ({ start, end, family }));
const december = {
  ...base,
  reports: [
    ...all("2026-11-01", "2026-12-18"),
    ...all("2026-12-30", "2026-12-30"),
  ],
};
const recent: coverage.Reservation = {
  id: "5",
  type: "recent_window_resync",
  profileId: "7",
  status: "pending",
  startDate: null,
  endDate: null,
  families: null,
};
describe("historical repair", () => {
  it("bounds requests by UTC day, eligible dates and the 31-day limit", () => {
    expect(nextBackfill(base, [], scan)).toMatchObject({
      startDate: "2026-11-01",
      endDate: "2026-12-01",
    });
    expect(
      nextBackfill(
        { ...base, reports: all("2026-11-01", "2026-12-01") },
        [],
        scan,
      ),
    ).toMatchObject({ startDate: "2026-12-02", endDate: "2026-12-30" });
    const complete = { ...base, reports: all("2026-11-01", "2026-12-30") };
    expect(nextBackfill(complete, [], scan)).toBeNull();
    expect(
      nextBackfill(complete, [], { ...scan, today: "2027-01-01" }),
    ).toMatchObject({ startDate: "2026-12-31", endDate: "2026-12-31" });
    expect(nextBackfill({ ...base, from: null }, [], scan)).toBeNull();
    expect(
      nextBackfill({ ...base, from: "2026-12-30" }, [], scan)?.startDate,
    ).toBe("2026-12-30");
  });
  it("subtracts scheduled and overlapping manual jobs and rechecks the claim", () => {
    expect(nextBackfill(december, [recent], scan)).toBeNull();
    const repair = nextBackfill(december, [], scan)!;
    expect(repair).toEqual({
      profileId: "7",
      startDate: "2026-12-19",
      endDate: "2026-12-29",
      families: coverage.families,
    });
    const current = { ...recent, ...repair, type: "metrics_backfill" as const };
    expect(nextBackfill(december, [current], scan)).toBeNull();
    const manual = {
      ...recent,
      id: "10",
      type: "metrics_sync" as const,
      startDate: "2026-12-16",
      endDate: "2026-12-22",
    };
    const claim = { id: current.id, payload: repair };
    expect(
      nextBackfill(december, [current, manual], { ...scan, claim })?.startDate,
    ).toBe("2026-12-23");
    expect(
      nextBackfill(december, [current, { ...manual, endDate: "2026-12-30" }], {
        ...scan,
        claim,
      }),
    ).toBeNull();
  });
  it("does not recreate exhausted repairs or duplicate successful families", () => {
    const profile = {
      ...december,
      reports: [
        ...december.reports,
        ...all("2026-12-19", "2026-12-29").filter(
          (r) => r.family !== "spCampaigns",
        ),
      ],
    };
    const payload = nextBackfill(profile, [], scan)!;
    expect(payload.families).toEqual(["spCampaigns"]);
    const dead = {
      ...recent,
      ...payload,
      type: "metrics_backfill" as const,
      status: "dead" as const,
    };
    expect(nextBackfill(profile, [dead], scan)).toBeNull();
    expect(
      nextBackfill(profile, [dead], { ...scan, today: "2027-01-01" })
        ?.startDate,
    ).toBe("2026-12-31");
  });
  it("schedules once per eligible profile after regular work", async () => {
    const store = new FakeStore();
    for (const id of ["7", "8", "9", "10"]) {
      store.profiles.push({
        id,
        amazonProfileId: id,
        workspaceId: "1",
        region: "NA",
        currencyCode: "USD",
        connectionId: id,
        enabled: id !== "9",
      });
      store.coverage.set(id, { ...base, id });
    }
    store.connections.push({
      id: "10",
      workspaceId: "1",
      status: "disconnected",
    });
    const tick = createScheduleTickHandler(
      makeDeps({ store, now: () => new Date(scan.today + "T12:00:00Z") }),
    );
    await runHandler(tick, {});
    await runHandler(tick, {});
    const repairs = store.jobs.filter((j) => j.type === "metrics_backfill");
    expect(repairs.map((j) => j.payload)).toEqual(
      ["7", "8"].map((profileId) => ({
        profileId,
        startDate: "2026-11-01",
        endDate: "2026-12-01",
        families: coverage.families,
      })),
    );
    expect(store.jobs.indexOf(repairs[0]!)).toBeGreaterThan(
      store.jobs.findIndex((j) => j.type === "recent_window_resync"),
    );
  });
});
