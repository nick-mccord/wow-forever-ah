// The nightly guild-roster crawl (roster-crawl.ts), as a pure function over injected fetchers so it can be tested
// without Blizzard or Warcraft Logs:
//   1. seed guild names (and the ranked characters themselves) from Warcraft Logs characterRankings, US only;
//   2. resolve each new guild name to a Blizzard guild slug (guildSlugCandidates, verified by /data/wow/guild/{slug});
//   3. fetch the roster of every known guild not attempted in the last 24 h, oldest first, up to maxGuilds.
// Re-running inside 24 h re-fetches no guild slugs or rosters it already has; the WCL seeding step runs again each time,
// within its point budget. Bounded by that budget and a deadline.
import type { Database } from "bun:sqlite";
import { normalizeSlug } from "./character";
import { classNamesNeeded, guildSlugCandidates, sameGuildName, refreshGuild, staleGuilds, storeClassNames, upsertCharacters, upsertGuild, type CharRow, type Get } from "./roster";

type J = Record<string, any>;
export const NAME_RECHECK_MS = 7 * 24 * 3600_000;

export type CrawlDeps = {
  /** Blizzard GET in namespace profile-forever-us (guild summary and roster). */
  get: Get;
  /** Blizzard GET of /data/wow/playable-class/index in the static namespace. */
  classIndex: () => Promise<{ status: number; body: unknown }>;
  /** WCL: Forever raid encounter ids, plus pointsSpentThisHour at that moment. null = WCL not configured. */
  encounters: (() => Promise<{ ids: number[]; spent: number | null }>) | null;
  /** WCL: one characterRankings page for one encounter. Body is the raw GraphQL response, with rateLimitData. */
  rankings: (encounterId: number, page: number) => Promise<unknown>;
};
export type CrawlOpts = { dryRun?: boolean; /** --no-wcl: seeding switched off on purpose (reported as skipped). */ wclOff?: boolean; maxGuilds?: number; pages?: number; wclBudget?: number; deadlineMs?: number; now?: number; concurrency?: number; log?: (s: string) => void };
export type CrawlSummary = {
  wcl: "ok" | "not-configured" | "budget" | "rate-limited" | "error" | "skipped"; wclPoints: number | null; wclQueries: number; seedNames: number; seedCharacters: number;
  guildsKnown: number; guildsNew: number; namesUnresolved: number; rostersPlanned: number; rostersOk: number; rostersFailed: number;
  charactersAdded: number; charactersUpdated: number; charactersTotal: number; timedOut: boolean; ms: number;
};

const WCL_FACTION: Record<number, string> = { 0: "ALLIANCE", 1: "HORDE" };

/** characterRankings JSON -> US guild names and ranked characters. "Testy Testerson" -> name "Testy", surname "Testerson". */
export function parseRankings(body: unknown, classIds: Map<string, number>): { guilds: Map<string, string | null>; chars: CharRow[]; spent: number | null; more: boolean; limited: boolean; error: string | null } {
  const b = body as J;
  const r = b?.data?.worldData?.encounter?.characterRankings as J | undefined;
  const spent = typeof b?.data?.rateLimitData?.pointsSpentThisHour === "number" ? b.data.rateLimitData.pointsSpentThisHour : null;
  const errs = ((b?.errors ?? []) as J[]).map((e) => String(e?.message ?? "")).filter(Boolean);
  const limited = errs.some((m) => /points|rate limit/i.test(m));
  const guilds = new Map<string, string | null>();
  const chars: CharRow[] = [];
  for (const x of (r?.rankings ?? []) as J[]) {
    if (String(x?.server?.region ?? "").toUpperCase() !== "US") continue;
    const faction = WCL_FACTION[x?.faction as number] ?? null;
    const gname = typeof x?.guild?.name === "string" && x.guild.name.trim() ? x.guild.name.trim() : null;
    if (gname && !guilds.has(gname)) guilds.set(gname, WCL_FACTION[x.guild.faction as number] ?? faction);
    const full = typeof x?.name === "string" ? x.name.trim() : "";
    const slug = normalizeSlug(full);
    if (!slug) continue;
    const [name, ...rest] = full.split(/\s+/);
    chars.push({ slug, name, surname: rest.join(" ") || null, level: null, classId: classIds.get(String(x.class ?? "").toLowerCase()) ?? null, raceId: null, faction, guildSlug: null, guildName: gname });
  }
  return { guilds, chars, spent, more: !!r?.hasMorePages, limited, error: errs[0]?.slice(0, 100) ?? null };
}

export async function runCrawl(db: Database, deps: CrawlDeps, opts: CrawlOpts = {}): Promise<CrawlSummary> {
  const t0 = Date.now();
  const now = opts.now ?? t0;
  const deadline = t0 + (opts.deadlineMs ?? 9 * 60_000);
  const maxGuilds = opts.maxGuilds ?? 500, pages = opts.pages ?? 1, budget = opts.wclBudget ?? 350;
  const log = opts.log ?? (() => {});
  const s: CrawlSummary = { wcl: "skipped", wclPoints: null, wclQueries: 0, seedNames: 0, seedCharacters: 0, guildsKnown: 0, guildsNew: 0, namesUnresolved: 0,
    rostersPlanned: 0, rostersOk: 0, rostersFailed: 0, charactersAdded: 0, charactersUpdated: 0, charactersTotal: 0, timedOut: false, ms: 0 };
  const count = (sql: string) => (db.query<{ n: number }, []>(sql).get()?.n ?? 0);

  // Class names (id -> name) for the API and for mapping WCL's class names to ids.
  if (!opts.dryRun && classNamesNeeded(db, now)) {
    const c = await deps.classIndex();
    if (c.status === 200) storeClassNames(db, c.body, now);
  }
  const classIds = new Map((db.query<{ id: number; name: string }, []>("SELECT id, name FROM class_names").all()).map((r) => [r.name.toLowerCase(), r.id]));

  // 1. Seed from Warcraft Logs.
  const names = new Map<string, string | null>();
  if (opts.dryRun) s.wcl = "skipped";
  else if (!deps.encounters) s.wcl = opts.wclOff ? "skipped" : "not-configured";
  else {
    try {
      const e = await deps.encounters();
      s.wclQueries++;
      // Points this run spent: the sum of increases in pointsSpentThisHour (a drop means the hourly window reset).
      let last = e.spent, total = e.spent == null ? null : 0;
      const spentSoFar = () => total;
      s.wcl = "ok";
      outer: for (const id of e.ids) for (let page = 1; page <= pages; page++) {
        if (Date.now() > deadline) { s.timedOut = true; break outer; }
        if ((spentSoFar() ?? 0) >= budget) { s.wcl = "budget"; break outer; }
        const p = parseRankings(await deps.rankings(id, page), classIds);
        s.wclQueries++;
        if (p.spent != null && last != null && total != null) { total += p.spent >= last ? p.spent - last : p.spent; last = p.spent; }
        if (p.limited) { s.wcl = "rate-limited"; log(`wcl: refused at encounter ${id} page ${page}: ${p.error ?? "points"}`); break outer; }
        for (const [n, f] of p.guilds) if (!names.has(n)) names.set(n, f);
        const r = upsertCharacters(db, p.chars, "wcl", now);
        s.seedCharacters += r.added;
        s.charactersAdded += r.added;
        if (!p.more) break;
      }
      s.wclPoints = spentSoFar() == null ? null : Math.round(spentSoFar()! * 100) / 100;
    } catch (err) {
      s.wcl = "error";
      log(`wcl: ${String((err as Error).message ?? err).slice(0, 120)}`);
    }
  }
  s.seedNames = names.size;

  // 2. Guild names -> Blizzard slugs (a known name is never re-probed; a miss is re-probed after a week).
  const cached = db.query<{ slug: string | null; checked_at: string }, [string]>("SELECT slug, checked_at FROM guild_names WHERE name = ?");
  const remember = db.query("INSERT INTO guild_names (name, slug, checked_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET slug = excluded.slug, checked_at = excluded.checked_at");
  for (const [name, faction] of names) {
    if (Date.now() > deadline) { s.timedOut = true; break; }
    const c = cached.get(name);
    if (c && (c.slug || Date.parse(c.checked_at) > now - NAME_RECHECK_MS)) {
      if (!c.slug) s.namesUnresolved++;
      continue;
    }
    let found: string | null = null;
    for (const v of guildSlugCandidates(name)) {
      const r = await deps.get(`/data/wow/guild/${encodeURIComponent(v)}`);
      const b = r.body as J | null;
      if (r.status === 200 && b && sameGuildName(name, b.name)) {
        found = v;
        if (upsertGuild(db, { slug: v, name: typeof b.name === "string" ? b.name : name, faction: b.faction?.type ?? faction, members: Number.isInteger(b.member_count) ? b.member_count : null }, "wcl")) s.guildsNew++;
        break;
      }
    }
    remember.run(name, found, new Date(now).toISOString());
    if (!found) s.namesUnresolved++;
  }

  // 3. Rosters for every guild not attempted in the last 24 h, oldest first.
  const plan = staleGuilds(db, now, undefined, maxGuilds);
  s.rostersPlanned = plan.length;
  if (!opts.dryRun) {
    let i = 0;
    const worker = async () => {
      while (i < plan.length) {
        if (Date.now() > deadline) { s.timedOut = true; return; }
        const slug = plan[i++];
        try {
          const r = await refreshGuild(db, slug, deps.get, now);
          if (r.status === 200) { s.rostersOk++; s.charactersAdded += r.added; s.charactersUpdated += r.updated; }
          else { s.rostersFailed++; log(`roster ${slug}: HTTP ${r.status}`); }
        } catch (err) { s.rostersFailed++; log(`roster ${slug}: ${String((err as Error).message ?? err).slice(0, 80)}`); }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 4) }, worker));
  }
  s.guildsKnown = count("SELECT COUNT(*) AS n FROM guilds");
  s.charactersTotal = count("SELECT COUNT(*) AS n FROM characters");
  s.ms = Date.now() - t0;
  return s;
}

export function summaryLine(s: CrawlSummary, dryRun = false): string {
  const pts = s.wclPoints != null ? `${s.wclPoints} pts` : "? pts";
  const wcl = s.wcl === "ok" ? pts : s.wcl === "budget" ? `${pts} (budget reached)` : s.wcl === "rate-limited" ? `${pts} (refused for points, seeding cut short)` : s.wcl;
  return `roster-crawl${dryRun ? " (dry run)" : ""}: guilds ${s.guildsKnown} known (+${s.guildsNew} new, ${s.namesUnresolved} names unresolved), rosters ${s.rostersOk}/${s.rostersPlanned} ok`
    + `${s.rostersFailed ? ` (${s.rostersFailed} failed)` : ""}, characters ${s.charactersTotal} (+${s.charactersAdded} new, ${s.charactersUpdated} updated), `
    + `WCL ${wcl} over ${s.wclQueries} queries (${s.seedNames} guild names), ${Math.round(s.ms / 1000)}s${s.timedOut ? ", stopped at deadline" : ""}`;
}
