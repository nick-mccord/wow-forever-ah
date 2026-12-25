// Candidate v3: weekly lockout per raid, the weekly reset source, the DPS / Healing default, and parsing the
// recentReports fights from a fixture shaped like the live forever.warcraftlogs.com response (probed 2026-12-22).
import { describe, expect, test } from "bun:test";
import { assumedUsReset, currentWeeklyReset, defaultMetric, lockoutStatus, parseZoneResponse, rateLimited, wclLookup } from "../lib/wcl";
import fixture from "./fixtures/candidate/wcl-zone.json";

const RESET = Date.UTC(2026, 11, 22, 15); // Tue 2026-12-22 15:00 UTC

describe("lockoutStatus", () => {
  const run = (kills: number[]) => ({ lastRun: "2026-12-20T02:00:00.000Z", killTimes: kills });
  test("a kill exactly at the reset counts as locked", () => expect(lockoutStatus(run([RESET]), RESET)).toBe("locked"));
  test("a kill just before the reset is last week's lockout", () => expect(lockoutStatus(run([RESET - 1]), RESET)).toBe("not-locked"));
  test("any kill after the reset locks, whatever came before", () => expect(lockoutStatus(run([RESET - 86_400_000, RESET + 3_600_000]), RESET)).toBe("locked"));
  test("a logged run with no kills is not locked", () => expect(lockoutStatus(run([]), RESET)).toBe("not-locked"));
  test("no logged run at all is none", () => {
    expect(lockoutStatus({ lastRun: null, killTimes: [] }, RESET)).toBe("none");
    expect(lockoutStatus(undefined, RESET)).toBe("none");
  });
});

describe("weekly reset", () => {
  test("assumed US reset is the latest Tuesday 15:00 UTC at or before now", () => {
    expect(assumedUsReset(Date.UTC(2026, 11, 22, 19, 46))).toBe(RESET); // Tuesday, after the reset
    expect(assumedUsReset(RESET)).toBe(RESET); // exactly at it
    expect(assumedUsReset(RESET - 60_000)).toBe(RESET - 7 * 86_400_000); // Tuesday, a minute before
    expect(assumedUsReset(Date.UTC(2026, 11, 21, 12))).toBe(RESET - 7 * 86_400_000); // Monday
    expect(assumedUsReset(Date.UTC(2026, 11, 26, 3))).toBe(RESET); // Saturday
  });
  test("a reset row from the events table wins when it is within the last week", () => {
    const now = Date.UTC(2026, 11, 22, 19);
    const evRow = Date.UTC(2026, 11, 22, 16); // maintenance ran late
    expect(currentWeeklyReset(now, [evRow - 7 * 86_400_000, evRow, evRow + 7 * 86_400_000])).toEqual({ at: evRow, source: "events" });
  });
  test("no usable row (none, future only, or stale): assumed", () => {
    const now = Date.UTC(2026, 11, 22, 19);
    expect(currentWeeklyReset(now, [])).toEqual({ at: RESET, source: "assumed" });
    expect(currentWeeklyReset(now, [now + 1000])).toEqual({ at: RESET, source: "assumed" });
    expect(currentWeeklyReset(now, [now - 8 * 86_400_000])).toEqual({ at: RESET, source: "assumed" });
  });
});

describe("defaultMetric", () => {
  const z = (metric: "dps" | "hps", bestAvg: number | null, spec: string | null, kills = 2) => ({ metric, bestAvg, encounters: [{ kills, spec }] });
  test("the active spec's role wins over better percentiles (Elemental opens on DPS)", () => {
    expect(defaultMetric([z("dps", 41.5, "Elemental"), z("hps", 58.9, "Elemental")], "Elemental")).toBe("dps");
    expect(defaultMetric([z("dps", 90, "Restoration"), z("hps", 20, "Restoration")], "Restoration")).toBe("hps");
    expect(defaultMetric([z("dps", 90, "Holy"), z("hps", 20, "Holy")], "Holy")).toBe("hps");
  });
  test("a metric with no ranked kills isn't chosen even if the spec says so", () => {
    expect(defaultMetric([z("dps", 50, "Elemental")], "Restoration")).toBe("dps");
    expect(defaultMetric([z("hps", 50, "Restoration")], "Elemental")).toBe("hps");
  });
  test("no active spec: the spec WCL ranked the most kills under", () => {
    expect(defaultMetric([z("dps", 10, "Restoration", 5), z("hps", 9, "Restoration", 5)], null)).toBe("hps");
    expect(defaultMetric([z("dps", 10, "Enhancement", 5), z("hps", 90, "Enhancement", 5)], null)).toBe("dps");
  });
  test("no spec anywhere: higher best average, then more kills, default dps", () => {
    expect(defaultMetric([z("dps", 40, null), z("hps", 60, null)], null)).toBe("hps");
    expect(defaultMetric([z("dps", 50, null, 1), z("hps", 50, null, 3)], null)).toBe("hps");
    expect(defaultMetric([z("dps", 50, null), z("hps", 50, null)], null)).toBe("dps");
    expect(defaultMetric([], null)).toBe("dps");
    expect(defaultMetric([], "Restoration")).toBe("hps");
  });
});

describe("recent reports from the live response shape", () => {
  const r = parseZoneResponse(fixture);
  test("runs per raid: last report start and kill times (report start + fight offset)", () => {
    expect(r.runs.map((x) => x.zoneId)).toEqual([3001, 3002, 3003]);
    expect(r.runs.some((x) => x.lastRun)).toBe(true); // the checks below must run on at least one raid
    for (const run of r.runs) {
      expect(run.killTimes).toEqual([...run.killTimes].sort((a, b) => a - b));
      if (run.lastRun) expect(run.killTimes.every((t) => t >= Date.parse(run.lastRun!) - 31 * 86_400_000)).toBe(true);
    }
    const reports = fixture.data.characterData.character.recentReports.data as { startTime: number; zone: { id: number } | null; fights: { encounterID: number; startTime: number }[] }[];
    for (const zoneId of [3001, 3002, 3003]) {
      const mine = reports.filter((x) => x.zone?.id === zoneId);
      const run = r.runs.find((x) => x.zoneId === zoneId)!;
      expect(run.lastRun).toBe(mine.length ? new Date(Math.max(...mine.map((x) => x.startTime))).toISOString() : null);
      expect(run.killTimes).toHaveLength(mine.reduce((a, x) => a + x.fights.filter((f) => f.encounterID > 0).length, 0));
    }
  });
  test("the appendix list keeps at most 10 reports, newest first as WCL sends them", () => {
    expect(r.recent.length).toBeLessThanOrEqual(10);
    expect(r.recent[0].url).toStartWith("https://forever.warcraftlogs.com/reports/");
  });
  test("synthetic: fight offsets are added to the report start; zero-id fights (trash) are ignored", () => {
    const body = { data: { characterData: { character: { id: 1, recentReports: { data: [
      { code: "aaaaBBBB1111", title: "Ony", startTime: RESET - 3_600_000, zone: { id: 3001, name: "Onyxia's Lair" }, fights: [{ encounterID: 1084, startTime: 3_600_000 }, { encounterID: 0, startTime: 10 }] },
      { code: "ccccDDDD2222", title: "Hyjal", startTime: RESET - 86_400_000, zone: { id: 3002, name: "Hyjal Summit" }, fights: [] },
    ] } } } } };
    const p = parseZoneResponse(body);
    expect(p.runs[0]).toEqual({ zoneId: 3001, zoneName: "Onyxia's Lair", lastRun: new Date(RESET - 3_600_000).toISOString(), killTimes: [RESET] });
    expect(lockoutStatus(p.runs[0], RESET)).toBe("locked");
    expect(lockoutStatus(p.runs[1], RESET)).toBe("not-locked");
    expect(lockoutStatus(p.runs[2], RESET)).toBe("none");
  });
});

describe("WCL point budget", () => {
  const limitedBody = { errors: [{ message: "no database points remaining", path: ["characterData", "character", "z3001_dps"] }],
    data: { characterData: { character: { id: 100000001, z3001_dps: null, z3001_hps: null, z3002_dps: null, z3002_hps: null, z3003_dps: null, z3003_hps: null, recentReports: null } } } };
  test("detected from the error message", () => {
    expect(rateLimited(limitedBody)).toBe(true);
    expect(rateLimited({ errors: [{ message: "Syntax Error" }] })).toBe(false);
  });
  test("every field refused: error, not an empty 'no logs' page", async () => {
    const f = (async (input: string | URL | Request) => String(input).endsWith("/oauth/token") ? Response.json({ access_token: "t9", expires_in: 3600 }) : Response.json(limitedBody)) as unknown as typeof fetch;
    const r = await wclLookup({ name: "Testy Testerson", serverSlug: "pvp", region: "us" }, { creds: async () => ({ id: "x", secret: "y" }), fetch: f });
    expect(r.status).toBe("error");
    expect(r.error).toContain("budget");
  });
});
