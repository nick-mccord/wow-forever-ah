#!/usr/bin/env bun
// Nightly guild-roster crawl for the candidate page's character autocomplete (docs/candidate.md "Character index").
//   bun roster-crawl.ts [--db path] [--dry-run] [--max-guilds N] [--pages N] [--wcl-budget P] [--no-wcl] [--guild slug ...] [--verbose]
// Seeds guild names from Warcraft Logs characterRankings (every encounter in zones 3001-3003, US, first --pages
// pages, default 1: the hidden WCL database-point budget refused the 32nd query of the 2-page baseline; stops at --wcl-budget points, default 350 of the hourly 1,000), resolves them to Blizzard guild slugs,
// then fetches the roster of every known guild not attempted in the last 24 h (oldest first, at most
// --max-guilds, default 500) and upserts the members into the characters table. Stops starting new work after
// 9 minutes. Prints one summary line. Exit 1 only on a real failure (no Blizzard token, database error).
// --dry-run: no network and no writes; prints how many rosters a real run would fetch.
// --guild: add a guild by Blizzard slug (e.g. test-guild), verified with /data/wow/guild/{slug}; repeatable.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { apiGet } from "./lib/api";
import { NS_PROFILE } from "./lib/character";
import { DATA_DIR, openDb } from "./lib/db";
import { makeThrottle } from "./lib/throttle";
import { ensureRosterSchema, guildSlugCandidates, upsertGuild } from "./lib/roster";
import { runCrawl, summaryLine, type CrawlDeps } from "./lib/roster-crawl";
import { encountersQuery, parseEncounters, RANKINGS_QUERY, wclCredentials, wclGraphql } from "./lib/wcl";

const { values } = parseArgs({ options: {
  db: { type: "string" }, "dry-run": { type: "boolean" }, "max-guilds": { type: "string" }, pages: { type: "string" },
  "wcl-budget": { type: "string" }, "no-wcl": { type: "boolean" }, verbose: { type: "boolean" }, guild: { type: "string", multiple: true },
} });
const int = (v: string | undefined, d: number, max: number) => { const n = Number(v); return v != null && Number.isInteger(n) && n >= 0 ? Math.min(n, max) : d; };
const dryRun = !!values["dry-run"];
const dbPath = values.db ?? join(DATA_DIR, "ah.sqlite");
if (dryRun && !existsSync(dbPath)) { console.log(`roster-crawl (dry run): no database at ${dbPath}`); process.exit(0); }

const db = openDb(dbPath);
ensureRosterSchema(db);

// Blizzard: 100 req/s and 36,000 req/h per client, shared with the hourly snapshot. 20 req/s here keeps a
// 500-guild run around a minute and far under both limits.
const throttle = makeThrottle(50);
const blizzard = async (path: string, ns: string) => {
  await throttle();
  const r = await apiGet<unknown>(path, ns);
  return r.kind === "ok" ? { status: 200, body: r.body } : { status: r.status, body: null };
};

// Fail fast on credentials: without a Blizzard token nothing below can work.
if (!dryRun) {
  try { await blizzard("/data/wow/playable-class/index", "static-forever-us"); }
  catch (e) { console.log(`roster-crawl: FAILED, no Blizzard token (${String((e as Error).message ?? e).slice(0, 100)})`); process.exit(1); }
}

for (const g of dryRun ? [] : values.guild ?? []) {
  const slug = guildSlugCandidates(g)[0];
  const r = slug ? await blizzard(`/data/wow/guild/${encodeURIComponent(slug)}`, NS_PROFILE) : { status: 400, body: null };
  const b = r.body as { name?: string; faction?: { type?: string }; member_count?: number } | null;
  if (r.status === 200 && b) upsertGuild(db, { slug: slug!, name: b.name ?? g, faction: b.faction?.type ?? null, members: b.member_count ?? null }, "lookup");
  else if (values.verbose) console.error(`--guild ${g}: HTTP ${r.status}`);
}

const wclOn = !values["no-wcl"] && !dryRun && !!(await wclCredentials());
const deps: CrawlDeps = {
  get: (path) => blizzard(path, NS_PROFILE),
  classIndex: () => blizzard("/data/wow/playable-class/index", "static-forever-us"),
  encounters: wclOn ? async () => parseEncounters(await wclGraphql(encountersQuery())) : null,
  rankings: (id, page) => wclGraphql(RANKINGS_QUERY, { id, page }),
};

try {
  const s = await runCrawl(db, deps, {
    dryRun, wclOff: !!values["no-wcl"], maxGuilds: int(values["max-guilds"], 500, 5000), pages: int(values.pages, 1, 10), wclBudget: int(values["wcl-budget"], 350, 900),
    log: values.verbose ? (l) => console.error(l) : undefined,
  });
  console.log(summaryLine(s, dryRun));
  process.exit(0);
} catch (e) {
  console.log(`roster-crawl: FAILED (${String((e as Error).message ?? e).slice(0, 160)})`);
  process.exit(1);
}
