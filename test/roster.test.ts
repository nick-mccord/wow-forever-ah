// Character index (lib/roster.ts) and the roster crawl (lib/roster-crawl.ts), against an in-memory database and
// fixtures in the shape of 2026-12-22 responses (test/fixtures/roster/: a synthetic roster, a synthetic WCL characterRankings page,
// the Forever encounter list, the playable-class index). No network.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  ensureRosterSchema, fold, guildIsFresh, sameGuildName, guildSlugCandidates, refreshGuild, rosterMembers, searchCharacters, searchQuery, slugFromHref,
  staleGuilds, storeClassNames, upsertCharacters, upsertGuild, type CharRow,
} from "../lib/roster";
import { parseRankings, runCrawl, summaryLine, type CrawlDeps } from "../lib/roster-crawl";
import { encountersQuery, parseEncounters, RANKINGS_QUERY } from "../lib/wcl";

const FX = join(import.meta.dir, "fixtures", "roster");
const fx = (f: string) => Bun.file(join(FX, f)).json();
const roster = await fx("roster-test-guild.json");
const rankings = await fx("wcl-rankings-onyxia.json");
const encounters = await fx("wcl-encounters.json");
const classes = await fx("playable-class-index.json");

function mem() { const db = new Database(":memory:"); ensureRosterSchema(db); return db; }
const row = (slug: string, o: Partial<CharRow> = {}): CharRow => {
  const [n, s] = slug.split("-");
  const cap = (x: string) => x[0].toUpperCase() + x.slice(1);
  return { slug, name: cap(n), surname: cap(s), level: 60, classId: 8, raceId: 5, faction: "HORDE", guildSlug: "test-guild", guildName: "test guild", ...o };
};
const T0 = Date.parse("2026-12-22T12:00:00Z"), H = 3600_000;

describe("normalisation", () => {
  test("fold lowercases, strips accents, collapses spaces", () => {
    expect(fold("  Ålïcé   Ñoño ")).toBe("alice nono");
    expect(fold("Straße")).toBe("strasse");
    expect(fold("Bjørn")).toBe("bjorn");
  });
  test("searchQuery: 2-40 letters, hyphen = space, anything else refused", () => {
    expect(searchQuery("sh")).toBe("sh");
    expect(searchQuery("Testy-Testers")).toBe("testy testers");
    expect(searchQuery("  Zoë  ")).toBe("zoe");
    expect(searchQuery("O'Neil")).toBe("oneil");
    for (const bad of [null, undefined, 42, "", "s", " s ", "x".repeat(41), "' OR 1=1 --", "zz%", "zz*", "zz_", "a/b", "zz;drop", "<script>", "12"])
      expect(searchQuery(bad as unknown)).toBeNull();
  });
  test("slugFromHref takes the character slug out of a Blizzard key href", () => {
    expect(slugFromHref("https://us.api.blizzard.com/profile/wow/character/glacio-example?namespace=profile-forever-us")).toBe("glacio-example");
    expect(slugFromHref("https://us.api.blizzard.com/profile/wow/character/J%C3%B6rd-Mund?namespace=x")).toBe("jörd-mund");
    expect(slugFromHref("https://us.api.blizzard.com/data/wow/guild/test-guild")).toBeNull();
    expect(slugFromHref("https://us.api.blizzard.com/profile/wow/character/a-b-c")).toBeNull();
    expect(slugFromHref("https://us.api.blizzard.com/profile/wow/character/%E0%A4%A")).toBeNull();
    expect(slugFromHref(undefined)).toBeNull();
  });
  test("sameGuildName: case and apostrophes ignored, accents and prefixes not", () => {
    expect(sameGuildName("Snackers", "snackers")).toBe(true);
    expect(sameGuildName("O'Neils", "ONeils")).toBe(true);
    expect(sameGuildName("Exámple", "Example")).toBe(false);
    expect(sameGuildName("<wrong> Gold Team", "Gold Team")).toBe(false);
    expect(sameGuildName("x", null)).toBe(false);
  });
  test("guildSlugCandidates: verified rule first (lowercase, spaces -> hyphens), then apostrophe/accent variants", () => {
    expect(guildSlugCandidates("MiXeD cAsE")).toEqual(["mixed-case"]);
    expect(guildSlugCandidates("test guild")).toEqual(["test-guild"]);
    expect(guildSlugCandidates("Three  Word Guild")).toEqual(["three-word-guild"]);
    expect(guildSlugCandidates("Exámple")).toEqual(["exámple"]); // accents kept: "example" is another guild
    expect(guildSlugCandidates("O'Neil's Héros")).toEqual(["o'neil's-héros", "oneils-héros", "o-neil-s-héros"]);
    expect(guildSlugCandidates("")).toEqual([]);
    expect(guildSlugCandidates("a/b")).toEqual([]);
  });
});

describe("index upserts", () => {
  test("roster members map from the real roster shape (surname and slug present on Forever)", () => {
    const rows = rosterMembers(roster, { slug: "test-guild", name: "test guild" });
    expect(rows.length).toBe(5);
    const first = roster.members[0].character;
    expect(rows[0]).toEqual({ slug: "glacio-example", name: "Glacio", surname: "Example", level: first.level, classId: first.playable_class.id, raceId: first.playable_race.id, faction: "HORDE", guildSlug: "test-guild", guildName: "test guild" });
  });
  test("a member without a slug field falls back to the href; an invalid one is skipped", () => {
    const body = { members: [
      { character: { name: "Wren", surname: "Sampleton", key: { href: "https://x/profile/wow/character/wren-sampleton?n=1" } } },
      { character: { name: "Bad", key: { href: "https://x/profile/wow/character/not..valid" } } },
      { nope: 1 },
    ] };
    expect(rosterMembers(body, { slug: "g", name: null }).map((r) => r.slug)).toEqual(["wren-sampleton"]);
  });
  test("upsert counts new vs existing; a lookup overwrites the guild, nulls don't erase known fields", () => {
    const db = mem();
    expect(upsertCharacters(db, [row("testy-testerson"), row("glacio-example")], "roster", T0)).toEqual({ added: 2, updated: 0 });
    expect(upsertCharacters(db, [row("testy-testerson", { level: null, guildSlug: null, guildName: null })], "lookup", T0)).toEqual({ added: 0, updated: 1 });
    const r = db.query("SELECT level, guild_slug, source FROM characters WHERE slug = 'testy-testerson'").get() as any;
    expect(r).toEqual({ level: 60, guild_slug: null, source: "lookup" });
  });
  test("a WCL row only adds characters, never overwrites Blizzard's", () => {
    const db = mem();
    upsertCharacters(db, [row("momo-fakes", { level: 60 })], "roster", T0);
    expect(upsertCharacters(db, [row("momo-fakes", { level: null, guildName: "Mock Guild One" }), row("dummy-kin")], "wcl", T0)).toEqual({ added: 1, updated: 0 });
    expect((db.query("SELECT guild_name FROM characters WHERE slug = 'momo-fakes'").get() as any).guild_name).toBe("test guild");
  });
  test("rows with an invalid slug are ignored", () => {
    const db = mem();
    expect(upsertCharacters(db, [row("x-y"), { ...row("ab-cd"), slug: "../etc" }], "roster", T0)).toEqual({ added: 0, updated: 0 });
  });
});

describe("search", () => {
  const db = mem();
  storeClassNames(db, classes, T0);
  upsertCharacters(db, [
    row("testy-testerson", { classId: 8, level: 60 }), row("testa-quill", { classId: 4, level: 20 }), row("orla-testwood", { classId: 1, level: 60, guildName: null }),
    { ...row("jörd-mund"), name: "Jörd", surname: "Mund" }, row("glacio-example", { classId: 8, level: 39 }),
  ], "roster", T0);
  const slugs = (q: string, lim = 10) => searchCharacters(db, searchQuery(q)!, lim).map((h) => h.slug);
  test("prefix on name, on surname, and on 'name surname'", () => {
    expect(slugs("test")).toEqual(["testy-testerson", "testa-quill", "orla-testwood"]); // name matches before surname matches
    expect(slugs("testy testers")).toEqual(["testy-testerson"]);
    expect(slugs("Testy-Testerson")).toEqual(["testy-testerson"]);
    expect(slugs("testers")).toEqual(["testy-testerson"]);
    expect(slugs("esty")).toEqual([]); // prefix only, no infix
  });
  test("characters looked up on the candidate page rank above roster-only matches, and keep that across roster refreshes", () => {
    const d = mem();
    upsertCharacters(d, [row("test-aaa"), row("test-bbb"), row("testy-testerson")], "roster", T0);
    upsertCharacters(d, [row("testy-testerson")], "lookup", T0 + H);
    upsertCharacters(d, [row("testy-testerson")], "roster", T0 + 2 * H);
    expect(searchCharacters(d, "test", 10).map((h) => h.slug)).toEqual(["testy-testerson", "test-aaa", "test-bbb"]);
    expect(searchCharacters(d, "test bbb", 10).map((h) => h.slug)).toEqual(["test-bbb"]);
  });
    test("accent-folded both ways", () => {
    expect(slugs("jord")).toEqual(["jörd-mund"]);
    expect(slugs("jörd m")).toEqual(["jörd-mund"]);
  });
  test("returns class names from the cached class index, and respects the limit", () => {
    const [h] = searchCharacters(db, "testy", 5);
    expect(h).toEqual({ slug: "testy-testerson", name: "Testy", surname: "Testerson", level: 60, classId: 8, class: "Mage", guild: "test guild" });
    expect(slugs("test", 1)).toEqual(["testy-testerson"]);
    expect(searchCharacters(db, "test", 999).length).toBe(3);
  });
  test("a query that didn't come through searchQuery can't inject a GLOB or SQL", () => {
    expect(searchCharacters(db, "*", 10)).toEqual([]);
    expect(searchCharacters(db, "' or 1=1 --", 10)).toEqual([]);
  });
});

describe("guild freshness and rosters", () => {
  test("staleGuilds: never-fetched first, then oldest; fresh ones skipped", async () => {
    const db = mem();
    upsertGuild(db, { slug: "aaa", name: "aaa", faction: null, members: null }, "wcl");
    upsertGuild(db, { slug: "bbb", name: "bbb", faction: null, members: null }, "wcl");
    upsertGuild(db, { slug: "ccc", name: "ccc", faction: null, members: null }, "wcl");
    const ok = async () => ({ status: 200, body: { guild: { name: "x" }, members: [] } });
    await refreshGuild(db, "aaa", ok, T0 - 30 * H); // stale
    await refreshGuild(db, "bbb", ok, T0 - 2 * H); // fresh
    expect(staleGuilds(db, T0)).toEqual(["ccc", "aaa"]);
    expect(staleGuilds(db, T0, undefined, 1)).toEqual(["ccc"]);
    upsertGuild(db, { slug: "zzz", name: "zzz", faction: null, members: null }, "lookup"); // a scouted guild jumps the queue
    expect(staleGuilds(db, T0)).toEqual(["zzz", "ccc", "aaa"]);
    expect(guildIsFresh(db, "bbb", T0)).toBe(true);
    expect(guildIsFresh(db, "aaa", T0)).toBe(false);
    expect(guildIsFresh(db, "zzz", T0)).toBe(false);
  });
  test("refreshGuild upserts members; a failed fetch is recorded and not retried within 24 h", async () => {
    const db = mem();
    const paths: string[] = [];
    const r = await refreshGuild(db, "test-guild", async (p) => { paths.push(p); return { status: 200, body: roster }; }, T0);
    expect(r).toEqual({ status: 200, added: 5, updated: 0, members: 5 });
    expect(paths).toEqual(["/data/wow/guild/test-guild/roster"]);
    expect(db.query("SELECT name, faction, members, last_status FROM guilds").get()).toEqual({ name: "test guild", faction: "HORDE", members: 5, last_status: 200 });
    const f = await refreshGuild(db, "gone-guild", async () => ({ status: 404, body: null }), T0);
    expect(f.status).toBe(404);
    expect(staleGuilds(db, T0 + H)).toEqual([]);
    expect(staleGuilds(db, T0 + 25 * H)).toEqual(["gone-guild", "test-guild"].sort());
  });
});

describe("WCL seeding", () => {
  test("query builders: variables only, US region, rateLimitData on every query", () => {
    expect(encountersQuery()).toContain("z3001: zone(id: 3001)");
    expect(encountersQuery()).toContain("rateLimitData");
    expect(RANKINGS_QUERY).toContain('serverRegion: "US"');
    expect(RANKINGS_QUERY).toContain("$id: Int!");
  });
  test("parseEncounters reads the 23 Forever raid bosses", () => {
    const e = parseEncounters(encounters);
    expect(e.ids.length).toBe(23);
    expect(e.ids[0]).toBe(251084);
    expect(e.spent).toBe(260.92);
  });
  test("parseRankings: US guild names and characters, EU dropped, name split into name + surname", () => {
    const body = structuredClone(rankings);
    body.data.worldData.encounter.characterRankings.rankings.push({ name: "Euro Person", class: "Mage", guild: { name: "EU Guild", faction: 0 }, server: { region: "EU" }, faction: 0 });
    const p = parseRankings(body, new Map([["druid", 11], ["mage", 8]]));
    expect([...p.guilds.keys()]).toEqual(["Mock Guild One", "Mock Guild Two", "Mock Guild Three", "Mock Guild Four"]);
    expect(p.guilds.get("Mock Guild Four")).toBe("ALLIANCE");
    expect(p.chars.length).toBe(6);
    expect(p.chars[0]).toMatchObject({ slug: "momo-fakes", name: "Momo", surname: "Fakes", classId: 11, guildName: "Mock Guild One", faction: "HORDE" });
    expect(p.spent).toBe(262.93);
    expect(p.more).toBe(true);
    expect(p.limited).toBe(false);
    expect(parseRankings({ errors: [{ message: "No database points remaining" }] }, new Map()).limited).toBe(true);
  });
});

describe("runCrawl with injected fetchers", () => {
  // Fake Blizzard: two of the four WCL guilds resolve (one only via the second slug variant), every roster returns
  // the test-guild fixture with its guild renamed.
  function fakes(spentStep = 2) {
    const calls: string[] = [];
    let spent = 100;
    const guildsByslug: Record<string, string> = { "mock-guild-one": "Mock Guild One", "mock-guild-two": "Mock Guild Two", "test-guild": "test guild" };
    const deps: CrawlDeps = {
      get: async (path) => {
        calls.push(path);
        const m = /^\/data\/wow\/guild\/([^/]+)(\/roster)?$/.exec(path);
        const slug = m && decodeURIComponent(m[1]);
        if (!slug || !(slug in guildsByslug)) return { status: 404, body: null };
        return m![2] ? { status: 200, body: { ...roster, guild: { ...roster.guild, name: guildsByslug[slug] } } } : { status: 200, body: { name: guildsByslug[slug], member_count: 5, faction: { type: "HORDE" } } };
      },
      classIndex: async () => { calls.push("classes"); return { status: 200, body: classes }; },
      encounters: async () => ({ ids: [1, 2], spent }),
      rankings: async (id, page) => { calls.push(`wcl ${id}/${page}`); spent += spentStep; const b = structuredClone(rankings); b.data.rateLimitData.pointsSpentThisHour = spent; if (page === 2) b.data.worldData.encounter.characterRankings.hasMorePages = false; return b; },
    };
    return { deps, calls };
  }
  test("first run: seeds, resolves, fetches every roster; second run within 24 h fetches nothing new", async () => {
    const db = mem();
    upsertGuild(db, { slug: "test-guild", name: "test guild", faction: "HORDE", members: 57 }, "lookup");
    const { deps, calls } = fakes();
    const s = await runCrawl(db, deps, { now: T0, pages: 2 });
    expect(s.wcl).toBe("ok");
    expect(s.wclQueries).toBe(5); // encounters + 2 encounters x 2 pages
    expect(s.wclPoints).toBe(8);
    expect(s.seedNames).toBe(4);
    expect(s.guildsNew).toBe(2);
    expect(s.namesUnresolved).toBe(2);
    expect(s.rostersPlanned).toBe(3);
    expect(s.rostersOk).toBe(3);
    expect(s.guildsKnown).toBe(3);
    expect(s.charactersTotal).toBe(6 + 5); // WCL characters + roster members (same 5 members in every fake roster)
    expect(calls.filter((c) => c.endsWith("/roster")).sort()).toEqual(["/data/wow/guild/mock-guild-one/roster", "/data/wow/guild/mock-guild-two/roster", "/data/wow/guild/test-guild/roster"]);
    expect(summaryLine(s)).toMatch(/^roster-crawl: guilds 3 known \(\+2 new, 2 names unresolved\), rosters 3\/3 ok, characters 11 \(\+\d+ new, \d+ updated\), WCL 8 pts over 5 queries \(4 guild names\), \d+s$/);

    const again = fakes();
    const s2 = await runCrawl(db, again.deps, { now: T0 + 2 * H, pages: 2 });
    expect(s2.rostersPlanned).toBe(0);
    expect(again.calls.filter((c) => c.startsWith("/data/wow/guild/"))).toEqual([]); // names cached: no re-probe, no roster
    expect(s2.namesUnresolved).toBe(2);
  });
  test("stops at the WCL point budget and caps rosters at maxGuilds", async () => {
    const db = mem();
    const { deps, calls } = fakes(200);
    const s = await runCrawl(db, deps, { now: T0, pages: 2, wclBudget: 350, maxGuilds: 1 });
    expect(s.wcl).toBe("budget");
    expect(calls.filter((c) => c.startsWith("wcl")).length).toBe(2);
    expect(s.wclPoints).toBe(400);
    expect(s.rostersPlanned).toBe(1);
  });
  test("an hourly window reset mid-run still counts points correctly", async () => {
    const db = mem();
    const { deps } = fakes();
    let n = 0;
    deps.encounters = async () => ({ ids: [1], spent: 990 });
    deps.rankings = async () => { n++; const b = structuredClone(rankings); b.data.rateLimitData.pointsSpentThisHour = n === 1 ? 995 : 3; return b; };
    const s = await runCrawl(db, deps, { now: T0, pages: 2 });
    expect(s.wclPoints).toBe(8);
  });
  test("WCL refusing for budget ends seeding but the roster pass still runs", async () => {
    const db = mem();
    upsertGuild(db, { slug: "test-guild", name: "test guild", faction: null, members: null }, "lookup");
    const { deps } = fakes();
    deps.rankings = async () => ({ errors: [{ message: "No database points remaining" }] });
    const s = await runCrawl(db, deps, { now: T0 });
    expect(s.wcl).toBe("rate-limited");
    expect(s.rostersOk).toBe(1);
  });
  test("WCL not configured: rosters only; dry run touches no network and writes nothing", async () => {
    const db = mem();
    upsertGuild(db, { slug: "test-guild", name: "test guild", faction: null, members: null }, "lookup");
    const { deps, calls } = fakes();
    const dry = await runCrawl(db, { ...deps, encounters: null }, { now: T0, dryRun: true });
    expect(calls).toEqual([]);
    expect(dry.rostersPlanned).toBe(1);
    expect(dry.charactersTotal).toBe(0);
    const s = await runCrawl(db, { ...deps, encounters: null }, { now: T0 });
    expect(s.wcl).toBe("not-configured");
    expect(s.rostersOk).toBe(1);
    expect(s.charactersTotal).toBe(5);
  });
});

test("guild slug candidates never include dot segments", async () => {
  const { guildSlugCandidates } = await import("../lib/roster");
  expect(guildSlugCandidates("..")).toEqual([]);
  expect(guildSlugCandidates(".")).toEqual([]);
});
