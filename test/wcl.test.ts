// Warcraft Logs v2 client: response parsing (fixtures shaped per the v2 GraphQL schema: zoneRankings and
// encounterRankings are JSON scalars), the no-key path, links, and that the token never goes in a URL.
import { describe, expect, test } from "bun:test";
import { encounterQuery, FOREVER_ZONES, parseEncounterResponse, parseZoneResponse, reportUrl, wclLinks, wclLookup, zoneQuery } from "../lib/wcl";

const zoneBody = {
  data: { characterData: { character: {
    id: 77, name: "Testy", classID: 8,
    z3001_dps: { bestPerformanceAverage: 80, medianPerformanceAverage: 50, difficulty: 3, metric: "dps", partition: 1, zone: 3001,
      rankings: [
        { encounter: { id: 1084, name: "Onyxia" }, rankPercent: 80, medianPercent: 50, lockedIn: true, totalKills: 3, fastestKill: 150000, bestAmount: 800, spec: "Elemental", bestSpec: "Elemental" },
      ] },
    z3001_hps: { bestPerformanceAverage: null, medianPerformanceAverage: null, metric: "hps", zone: 3001,
      rankings: [{ encounter: { id: 1084, name: "Onyxia" }, rankPercent: null, medianPercent: null, totalKills: 0, fastestKill: 0, bestAmount: 0, spec: null }] },
    z3002_dps: { bestPerformanceAverage: null, metric: "dps", zone: 3002, rankings: [] },
    z3002_hps: null, z3003_dps: null, z3003_hps: null,
    recentReports: { data: [{ code: "aBcD1234eFgH5678", title: "Ony Tuesday", startTime: 1797900000000, zone: { id: 3001, name: "Onyxia's Lair" } }, { code: "../evil", title: "x", startTime: 0, zone: null }] },
  } } },
};

describe("parsing", () => {
  test("zone rankings keep only zones and metrics with kills", () => {
    const r = parseZoneResponse(zoneBody);
    expect(r.found).toBe(true);
    expect(r.zones).toHaveLength(1);
    expect(r.zones[0]).toMatchObject({ zoneId: 3001, zoneName: "Onyxia's Lair", metric: "dps", bestAvg: 80, medianAvg: 50 });
    expect(r.zones[0].encounters[0]).toMatchObject({ id: 1084, name: "Onyxia", rankPercent: 80, kills: 3, fastestMs: 150000, bestAmount: 800, spec: "Elemental" });
  });
  test("returns WCL's numeric character id (used for the /character/id/{n} link)", () => {
    expect(parseZoneResponse(zoneBody).id).toBe(77);
    expect(parseZoneResponse({ data: { characterData: { character: { id: "77" } } } }).id).toBeNull();
  });
  test("recent reports link to the official report and drop malformed codes", () => {
    const r = parseZoneResponse(zoneBody);
    expect(r.recent).toEqual([{ code: "aBcD1234eFgH5678", title: "Ony Tuesday", zone: "Onyxia's Lair", startTime: new Date(1797900000000).toISOString(), url: "https://forever.warcraftlogs.com/reports/aBcD1234eFgH5678" }]);
  });
  test("character null (or GraphQL errors) is not-found", () => {
    expect(parseZoneResponse({ data: { characterData: { character: null } } }).found).toBe(false);
    expect(parseZoneResponse({ errors: [{ message: "nope" }], data: null }).found).toBe(false);
  });
  test("encounter rankings give the best report link per encounter and metric", () => {
    const body = { data: { characterData: { character: {
      e1084_dps: { totalKills: 3, ranks: [
        { rankPercent: 70.1, amount: 700, spec: "Elemental", report: { code: "AAAAbbbb1111", fightID: 3, startTime: 1 } },
        { rankPercent: 80, amount: 800, spec: "Elemental", report: { code: "aBcD1234eFgH5678", fightID: 12, startTime: 2 } },
      ] },
      e1085_dps: { totalKills: 0, ranks: [] },
    } } } };
    const m = parseEncounterResponse(body);
    expect(m.get("1084_dps")).toEqual({ rankPercent: 80, amount: 800, url: "https://forever.warcraftlogs.com/reports/aBcD1234eFgH5678#fight=12" });
    expect(m.has("1085_dps")).toBe(false);
  });
});

describe("queries and links", () => {
  test("character fields come from variables, never string interpolation", () => {
    const q = zoneQuery(FOREVER_ZONES);
    expect(q).toContain("character(name: $name, serverSlug: $server, serverRegion: $region)");
    for (const z of FOREVER_ZONES) expect(q).toContain(`z${z.id}_dps: zoneRankings(zoneID: ${z.id}, metric: dps)`);
    expect(encounterQuery([{ id: 1084, metric: "hps" }, { id: 7, metric: "bogus" as "dps" }])).toContain("e1084_hps: encounterRankings(encounterID: 1084, metric: hps)");
    expect(encounterQuery([{ id: 7, metric: "bogus" as "dps" }])).not.toContain("bogus");
  });
  test("links are encoded and report codes validated", () => {
    const l = wclLinks("Testy", "pvp", "us");
    expect(l.character).toBe("https://forever.warcraftlogs.com/character/us/pvp/testy");
    expect(l.search).toBe("https://forever.warcraftlogs.com/search/?term=Testy");
    expect(wclLinks("Ãrwen", "p/../x", "us").character).toBe("https://forever.warcraftlogs.com/character/us/p%2F..%2Fx/%C3%A3rwen");
    expect(reportUrl("../x")).toBeNull();
    expect(reportUrl("aBcD1234eFgH5678", 4)).toBe("https://forever.warcraftlogs.com/reports/aBcD1234eFgH5678#fight=4");
  });
});

describe("wclLookup", () => {
  const who = { name: "Testy", serverSlug: "pvp", region: "us" };
  test("no credentials: not-configured, still with outbound links, and no network", async () => {
    let calls = 0;
    const r = await wclLookup(who, { creds: async () => null, fetch: (async () => { calls++; return new Response("{}"); }) as unknown as typeof fetch });
    expect(r.status).toBe("not-configured");
    expect(r.links.search).toContain("term=Testy");
    expect(r.zones).toEqual([]);
    expect(calls).toBe(0);
  });
  test("with credentials: bearer header, token never in a URL, two queries", async () => {
    const urls: string[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/oauth/token")) {
        expect((init?.headers as Record<string, string>).Authorization).toStartWith("Basic ");
        return Response.json({ access_token: "secret-token", expires_in: 3600 });
      }
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer secret-token");
      const body = JSON.parse(String(init?.body));
      expect(body.variables).toEqual({ name: "Testy", server: "pvp", region: "us" });
      if (body.query.includes("zoneRankings")) return Response.json(zoneBody);
      return Response.json({ data: { characterData: { character: { e1084_dps: { ranks: [{ rankPercent: 80, amount: 800, report: { code: "aBcD1234eFgH5678", fightID: 12 } }] } } } } });
    }) as unknown as typeof fetch;
    const r = await wclLookup(who, { creds: async () => ({ id: "i", secret: "s" }), fetch: f });
    expect(r.status).toBe("ok");
    expect(r.zones[0].encounters[0].report).toBe("https://forever.warcraftlogs.com/reports/aBcD1234eFgH5678#fight=12");
    expect(urls.some((u) => u.includes("secret-token"))).toBe(false);
    expect(urls.filter((u) => u.endsWith("/api/v2/client"))).toHaveLength(2);
  });
  test("character unknown to WCL: not-found; upstream failure: error without the body", async () => {
    const mk = (api: () => Response) => (async (input: string | URL | Request) =>
      String(input).endsWith("/oauth/token") ? Response.json({ access_token: "t2", expires_in: 3600 }) : api()) as unknown as typeof fetch;
    const nf = await wclLookup(who, { creds: async () => ({ id: "a", secret: "b" }), fetch: mk(() => Response.json({ data: { characterData: { character: null } } })) });
    expect(nf.status).toBe("not-found");
    const er = await wclLookup(who, { creds: async () => ({ id: "a", secret: "c" }), fetch: mk(() => new Response("upstream secret detail", { status: 500 })) });
    expect(er.status).toBe("error");
    expect(JSON.stringify(er)).not.toContain("upstream secret detail");
  });
});
