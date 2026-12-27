#!/usr/bin/env bun
// Local web UI: JSON API + static files from web/. Read-only on data/ah.sqlite (its own readonly
// connection; WAL lets the snapshot job keep writing). Item icons are looked up lazily via the
// Battle.net media endpoint and cached in data/icons/ (images) and data/icons/media.sqlite (lookup
// results, misses included), so no item id is ever looked up twice. Writes go through a separate connection: the
// UI's own writes (events, watchlist, runs, dungeon clear times, feedback) and what lookups learn (the character
// index and guild rosters, per-boss parse observations for the candidate page).
//   bun serve.ts [--port 31350] [--db path/to/other.sqlite] [--no-prewarm] [--public]   (--db is for testing against a copy)
import { metaCoverage } from "./lib/wowhead-meta";
import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { clientIp, makeGate } from "./lib/guest-gate";
import { isLiveDb } from "./lib/test-secrets";
import { canonicalQuery, QUERY_PARAMS, type Param } from "./lib/canonical-query";
import { fileCache, sendCached } from "./lib/addon-serve";
const ADDON_PATHS = new Set(["/addon/ForeverAH.zip", "/addon/Data.lua", "/addon/version.json", "/addon/ForeverAH-Updater.exe"]);
import { DATA_DIR, openDb } from "./lib/db";
import { wowheadZone } from "./lib/maps";
import { ensureDungeonSchema, setClearTime } from "./lib/dungeons";
import { ensureFeedbackSchema, makeLimiter, parseFeedback, saveFeedback } from "./lib/feedback";
import { npcIdOfKey } from "./lib/source-keys";
import { loadPricing, rank, sourceDetail, type Pricing, type PricingOpts } from "./lib/rank";
import { suspectReason } from "./lib/suspect";
import { apiGet, NS_STATIC } from "./lib/api";
import { makeThrottle } from "./lib/throttle";
import { getTooltip, putTooltip, type Tooltip } from "./lib/tooltip";
import { fetchTooltip, openTooltipDb } from "./tooltips";
import { ahCut, defaultQty, listedNow, loadEvents, loadSamples, loadSamplesBulk, marketDepth, sellReport, supplyShock, vsNormal, WINDOW_SLACK_MS, type Sample } from "./lib/signals";
import { addEvent, removeEvent } from "./lib/events";
import { cadence } from "./lib/cadence";
import { craftAll, craftRank, loadRecipes, loadSoldPerDay, vendorBuyMap, type CraftRow, type RecipeIn } from "./lib/crafting";
import { DAY, HOUR, parseWhen, zone } from "./lib/time";
import { loadPoints, sparksFor, type Spark, type SparkWindow } from "./lib/sparkline";
import { itemHeatmap } from "./lib/heatmap";
import { HISTORY_DAYS, timingAdvice, weekProfile } from "./lib/timing";
import { itemHistory, type HistoryRow } from "./lib/history";
import { ensureRunsSchema, listRuns, logRun, type RunInput } from "./lib/runs";
import { addWatch, ensureWatchSchema, isAlert, loadWatch, pctChange, removeWatch, watchOf, type WatchInput } from "./lib/watch";
import { goneItems } from "./lib/gone";
import { ensureMarketSchema, loadBasket, loadMarket, marketSummary } from "./lib/market";
import { clearRecur, ensureRecurSchema, expand, loadRules, seriesOf, setRecur, type Ev } from "./lib/recurring";
import { loadConfig } from "./lib/config";
import { applyItemLevels, fetchCandidate, isIconUrl, isRenderUrl, mapCandidate, normalizeSlug, NS_PROFILE, type Candidate, type TalentGroupLayout } from "./lib/character";
import { getExtLevel, initLevelDb, putExtLevel, resolveItemLevels, wowheadItemLevel, type Level } from "./lib/item-level";
import { classSpecs, layoutGroup, treeIdForSpec } from "./lib/talents";
import { describeSource, loadItemSources } from "./lib/item-source";
import { currentWeeklyReset, defaultMetric, lockoutStatus, wclLookup, type WclResult } from "./lib/wcl";
import { ensureBossMedianSchema, loadMedians, medianBand, saveObservations } from "./lib/boss-median";
import { classNamesNeeded, ensureRosterSchema, guildIsFresh, refreshGuild, searchCharacters, searchQuery, storeClassNames, upsertCharacters } from "./lib/roster";

const { values } = parseArgs({ options: { port: { type: "string", default: "31350" }, db: { type: "string" }, "no-prewarm": { type: "boolean" }, public: { type: "boolean" } } });
// --public: the guild copy (exposed through a Cloudflare Tunnel, see deploy/tunnel.sh). Shared-passphrase gate, read-only
// (every write refused except POST /api/feedback), private lists hidden (watchlist, logged runs), no Blizzard lookups
// for unknown item ids, budgets on uncached recomputes and Warcraft Logs lookups, and hardening headers.
// Passphrase + cookie secret come from the macOS Keychain, never from disk
// (item names: config keychain.guildPassphrase / keychain.cookieSecret).
const PUBLIC = !!values.public;
const keychain = (service: string) => {
  const r = Bun.spawnSync(["security", "find-generic-password", "-s", service, "-w"], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`Keychain item "${service}" missing (security add-generic-password -s ${service} -a wow-forever-ah -w)`);
  return r.stdout.toString().trim();
};
const DB_PATH = values.db ?? join(DATA_DIR, "ah.sqlite");
// Server-written files (icons, access log, runs.jsonl) live beside the database, so a --db copy (tests) never
// touches the live data/ directory. With the default --db this is data/ itself.
const DATA = dirname(DB_PATH);
// Tests only: WFA_TEST_PASSPHRASE + WFA_TEST_COOKIE_SECRET replace the Keychain, and are honoured ONLY together
// with an explicit --db that is not the live database (an explicit --db data/ah.sqlite refuses to start), so a stray
// env var can't change the real guild gate.
const testSecrets = values.db && process.env.WFA_TEST_PASSPHRASE && process.env.WFA_TEST_COOKIE_SECRET
  ? { password: process.env.WFA_TEST_PASSPHRASE, secret: process.env.WFA_TEST_COOKIE_SECRET } : null;
if (PUBLIC && testSecrets && isLiveDb(values.db!, join(DATA_DIR, "ah.sqlite"))) {
  console.error("serve: WFA_TEST_* secrets refused: --db is the live database. Unset them (the Keychain is used) or test against a copy.");
  process.exit(1);
}
if (PUBLIC && testSecrets) console.warn("serve: --public gate using WFA_TEST_* secrets (test mode, --db given)");
const KEYCHAIN = loadConfig().keychain ?? {};
const gate = PUBLIC ? makeGate(testSecrets ?? { password: keychain(KEYCHAIN.guildPassphrase ?? "wow-forever-ah-guild-passphrase"), secret: keychain(KEYCHAIN.cookieSecret ?? "wow-forever-ah-cookie-secret") }) : null;
// Access log for the public copy (abuse-watch.ts reads it daily and prunes it to 14 days).
// Client IP and country come from Cloudflare's headers; nothing from the request body is logged.
const ACCESS_LOG = join(DATA, "access-public.jsonl");
function logAccess(req: Request, path: string, status: number, authed: boolean, ms: number) {
  const u = new URL(req.url);
  const line = JSON.stringify({ ts: new Date().toISOString(), ip: clientIp(req), cc: req.headers.get("cf-ipcountry") ?? null,
    m: req.method, p: path.slice(0, 200), q: u.search.length, s: status, a: authed ? 1 : 0, ms: Math.round(ms), ua: (req.headers.get("user-agent") ?? "").slice(0, 120) });
  appendFile(ACCESS_LOG, line + "\n").catch((e) => {
    // Never fail a request over the log, but say so once: a silent gap would blind abuse-watch.ts.
    if (accessLogWarned) return;
    accessLogWarned = true;
    console.error(`serve: access log write to ${ACCESS_LOG} failed (further failures not logged): ${String(e)}`);
  });
}
let accessLogWarned = false;
// characters: the ~112k-name autocomplete index stays on the owner's copy (owner's call, 2026-12-24); the guild copy's search
// box then just offers no suggestions, and Enter still looks the typed name up.
const PRIVATE_API = /^\/api\/(watch|runs|dungeon-time|characters)(\/|$)/;
const cfg = loadConfig();
const HOUSE = cfg.houseIds[0];
const WEB = join(import.meta.dir, "web");
const ICONS = join(DATA, "icons");
mkdirSync(ICONS, { recursive: true });

// Writer: applies the (idempotent) schema migrations at startup and carries every write (see the header comment).
const writer = openDb(DB_PATH);
ensureRecurSchema(writer);
ensureRunsSchema(writer);
ensureWatchSchema(writer);
ensureMarketSchema(writer);
ensureBossMedianSchema(writer); // per-boss parse observations for the candidate colours (lib/boss-median.ts)
ensureDungeonSchema(writer); // dungeon_clear_times + item_binding (lib/dungeons.ts)
ensureFeedbackSchema(writer); // header Feedback button (lib/feedback.ts, forwarded by feedback-notify.ts)
const feedbackLimit = makeLimiter();
// Shared copy budgets (per client = CF-Connecting-IP, plus a global cap), sliding one hour, in memory:
// - fresh Warcraft Logs lookups: a lookup costs ~52 of WCL's 1,000 points/hour, so guests get at most a share of it
//   and roster-crawl.ts keeps the rest;
// - uncached heavy recomputes (/api/rank, /api/movers, /api/movers/gone, /api/market): a cache miss costs up to ~1-2 s of
//   CPU. Default views are prewarmed and cached, so normal browsing barely touches this;
// - uncached per-item views (/api/item/{id}[/heatmap], /api/sell/{id}, /api/mob/{source}, /api/events?from=&to=):
//   tens of ms each and ordinary browsing, so a far larger allowance that only stops a script walking every item id;
// - fresh candidate lookups (~14 Blizzard calls plus item levels, roster and talent trees each): per client too, so
//   one guest can't spend the whole guild's hourly allowance.
const WCL_FRESH_PER_CLIENT_HOUR = 4, WCL_FRESH_PER_HOUR = 10, RECOMPUTE_PER_CLIENT_HOUR = 60, RECOMPUTE_PER_HOUR = 300;
const LOOKUP_PER_CLIENT_HOUR = 600, LOOKUP_PER_HOUR = 3000, CANDIDATE_PER_CLIENT_HOUR = 15, CANDIDATE_PER_HOUR = 60;
const wclLimit = PUBLIC ? makeLimiter(WCL_FRESH_PER_CLIENT_HOUR, WCL_FRESH_PER_HOUR) : () => true;
const recomputeLimit = PUBLIC ? makeLimiter(RECOMPUTE_PER_CLIENT_HOUR, RECOMPUTE_PER_HOUR) : () => true;
const lookupLimit = PUBLIC ? makeLimiter(LOOKUP_PER_CLIENT_HOUR, LOOKUP_PER_HOUR) : () => true;
const candidateLimit = PUBLIC ? makeLimiter(CANDIDATE_PER_CLIENT_HOUR, CANDIDATE_PER_HOUR) : () => true;
/** False when a guest (not a local probe) has used up `limit` this hour. */
const withinBudget = (limit: (key: string) => boolean, req: Request) => clientIp(req) === "local" || limit(clientIp(req));
// The guild copy's public hostname (Cloudflare tunnel): an accepted Host and the allowed Origin for its one write,
// POST /api/feedback. Env WOW_AH_PUBLIC_HOST, else config publicHost, else the host of config publicUrl.
const PUBLIC_HOST = process.env.WOW_AH_PUBLIC_HOST ?? cfg.publicHost ?? (cfg.publicUrl ? new URL(cfg.publicUrl).host : null);
// Host allowlist (DNS-rebinding guard): a page that rebinds its own name to 127.0.0.1 sends its own name as Host, so
// anything but these is refused with 421 before routing. Both copies: 127.0.0.1:<port> and localhost:<port> (local
// health probes, tests, prewarm) plus config allowedHosts; the shared copy also its public host (cloudflared passes the
// visitor's Host through unless the tunnel rewrites it, and a rewrite to 127.0.0.1:<port> is accepted too).
// Built on first use: the port is only known once Bun.serve has bound it (--port 0 in tests).
let hostSet: Set<string> | null = null;
function allowedHosts(): Set<string> {
  hostSet ??= new Set([`127.0.0.1:${server.port}`, `localhost:${server.port}`, ...(PUBLIC && PUBLIC_HOST ? [PUBLIC_HOST] : []), ...(cfg.allowedHosts ?? [])]
    .map((h) => h.trim().toLowerCase()).filter(Boolean));
  return hostSet;
}
const hostAllowed = (req: Request) => allowedHosts().has((req.headers.get("host") ?? "").trim().toLowerCase());
ensureRosterSchema(writer); // character index for /api/characters (lib/roster.ts, fed by lookups and roster-crawl.ts)
const db = new Database(DB_PATH, { readonly: true });

// Item metadata (quality, class, wowhead link) from the forever-kb dump, if present.
type Meta = { quality: number; item_class: string | null; subclass: string | null; item_level: number | null; required_level: number | null; wowhead: string | null };
const meta = new Map<number, Meta>();
let vendorBuy = new Map<number, number>(); // vendor buy price, only for items a vendor sells (crafting reagents)
const KB = join(DATA_DIR, "sources", "forever-kb", "items.json");
if (existsSync(KB)) {
  const kb = (await Bun.file(KB).json()) as (Meta & { id: number; buy_price_copper?: number; source_types?: string })[];
  for (const it of kb)
    meta.set(it.id, { quality: it.quality, item_class: it.item_class, subclass: it.subclass, item_level: it.item_level, required_level: it.required_level, wowhead: it.wowhead });
  vendorBuy = vendorBuyMap(kb);
}

// Grey items and suspected gold-selling listings are excluded from pricing unless the request opts in
// (?grey=1, ?suspect=1). Caches are keyed by that flag combination.
const flagsOf = (u: URL): PricingOpts => ({ includeGrey: u.searchParams.get("grey") === "1", includeSuspect: u.searchParams.get("suspect") === "1" });
const flagKey = (o: PricingOpts) => `${o.includeGrey ? "g" : ""}${o.includeSuspect ? "s" : ""}`;
/** CTE `latest(kind, id)`: the newest snapshot of each kind for one house (binds house_id). */
const LATEST_PER_KIND = "WITH latest AS (SELECT kind, MAX(id) AS id FROM snapshots WHERE house_id = ? GROUP BY kind)";
const maxSnapId = () => (db.query("SELECT COALESCE(MAX(id), 0) AS m FROM snapshots").get() as { m: number }).m;
/** PRAGMA data_version: moves whenever another connection or process commits (snapshot, imports, recipe watch, log-run, event writes). */
const dataVersion = () => (db.query("PRAGMA data_version").get() as { data_version: number }).data_version;

// Response cache for the heavy comparisons (/api/rank, /api/movers, /api/crafting, ...): keyed by the endpoint
// plus its canonical query (canonicalQuery: only the params the endpoint reads, normalised and clamped, so junk
// params can't mint new keys), and dropped wholesale when the database changes (a new snapshot, or
// any other process's commit: drop imports, recipe hotfixes, runs logged from the CLI).
// Entries hold the serialized JSON (and its gzip, made on first gzip request), so a hit costs no
// re-stringify or re-compress.
const LRU_MAX = 64;
type Body = { text: string; gz?: Uint8Array };
const lru = new Map<string, Body>();
let lruStamp = "";
const dbStamp = () => `${dataVersion()}|${maxSnapId()}`;
/** Thrown by cached() when a guest has used up the recompute budget; route() answers 429. */
class Busy extends Error {}
/** `budget`: the guest's request, when a miss must be paid for from the shared copy's recompute budget. */
function cached(name: string, u: URL, fn: () => unknown, budget?: Request): Body {
  const stamp = dbStamp();
  if (stamp !== lruStamp) { lru.clear(); lruStamp = stamp; }
  const k = `${name}${u.search}`;
  const hit = lru.get(k);
  if (hit) { lru.delete(k); lru.set(k, hit); return hit; }
  if (budget && !withinBudget(recomputeLimit, budget)) throw new Busy();
  const v: Body = { text: JSON.stringify(fn()) };
  lru.set(k, v);
  if (lru.size > LRU_MAX) lru.delete(lru.keys().next().value!);
  return v;
}

// gzip for text responses over 1 KB when the client accepts it (JSON payloads run to 1.2 MB; ~4-5x smaller).
const GZ_MIN = 1024;
const acceptsGzip = (req: Request) => /\bgzip\b/.test(req.headers.get("accept-encoding") ?? "");
function sendBody(req: Request, b: Body, headers: Record<string, string> = { "Content-Type": "application/json", "Cache-Control": "no-store" }): Response {
  if (b.text.length < GZ_MIN) return new Response(b.text, { headers });
  if (!acceptsGzip(req)) return new Response(b.text, { headers: { ...headers, Vary: "Accept-Encoding" } });
  b.gz ??= Bun.gzipSync(b.text);
  return new Response(b.gz, { headers: { ...headers, "Content-Encoding": "gzip", Vary: "Accept-Encoding" } });
}
const COMPRESSIBLE = /^(application\/json|text\/|application\/javascript|image\/svg\+xml)/;
/** Compress an uncached response on the way out (no-op for small, binary or already-encoded bodies). */
async function gzipOut(req: Request, res: Response): Promise<Response> {
  if (res.status !== 200 || !acceptsGzip(req) || res.headers.has("content-encoding") || !COMPRESSIBLE.test(res.headers.get("content-type") ?? "")) return res;
  const text = await res.text();
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { if (k !== "content-length") headers[k] = v; });
  return sendBody(req, { text }, headers);
}

// Sparklines: ?spark=7d switches the window (default 24h); ?spark=0 leaves them out.
const sparkWin = (u: URL): SparkWindow | null => { const v = u.searchParams.get("spark"); return v === "0" ? null : v === "7d" ? "7d" : "24h"; };
const sparkFields = (s: Spark | undefined) => s
  ? { spark: s.spark, sparkListings: s.sparkListings, lowConfidence: s.lowConfidence }
  : { spark: [] as (number | null)[], sparkListings: [] as number[], lowConfidence: true };

// Pricing is rebuilt when a new snapshot lands (cheap check on MAX(id)).
const pricingCache = new Map<string, { maxId: number; pricing: Pricing }>();
function pricing(opts: PricingOpts = {}): Pricing {
  const maxId = maxSnapId(), key = flagKey(opts), c = pricingCache.get(key);
  if (c && c.maxId === maxId) return c.pricing;
  const p = loadPricing(db, HOUSE, undefined, opts);
  pricingCache.set(key, { maxId, pricing: p });
  return p;
}
// Pricing as of an earlier market time (the ~24h-ago baseline rank and crafting compare against), shared
// by both and by every filter variant, rebuilt when a new snapshot lands, like pricing().
const prevPricingCache = new Map<string, Pricing>();
let prevPricingSnap = -1;
function pricingAt(asOf: string, opts: PricingOpts = {}): Pricing {
  const maxId = maxSnapId();
  if (maxId !== prevPricingSnap) { prevPricingCache.clear(); prevPricingSnap = maxId; }
  const key = `${flagKey(opts)}@${asOf}`;
  let p = prevPricingCache.get(key);
  if (!p) { p = loadPricing(db, HOUSE, asOf, opts); prevPricingCache.set(key, p); }
  return p;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const num = (v: string | null, d: number) => (v == null || v === "" || Number.isNaN(Number(v)) ? d : Number(v));

// ---------- API ----------
function apiMeta() {
  const s = db.query("SELECT COUNT(*) AS n, MIN(fetched_at) AS first, MAX(fetched_at) AS last, MAX(market_at) AS market FROM snapshots WHERE house_id = ?").get(HOUSE) as { n: number; first: string | null; last: string | null; market: string | null };
  const p = pricing();
  return { house: HOUSE, itemMeta: metaCoverage(db), ruleset: cfg.rulesetName ?? null, faction: cfg.faction ?? null, timeZone: zone(), snapshots: s.n, firstSnapshot: s.first, lastSnapshot: s.last, marketAt: s.market, ahPriced: p.ah.size, public: PUBLIC, ...status(s.market, s.last) };
}

// Blizzard publishes about hourly (~:29-:32 UTC, drifting a few seconds later each hour). POLL_MINUTES are the minutes
// past each hour your scheduler runs snapshot.ts (config pollMinutes; the default [35, 55] suits a cron line
// `35,55 * * * *`, where the second run catches a late publish). They only drive the "next update" estimate, so keep
// them in step with your schedule. Stale = market over 3h old.
const POLL_MINUTES = validPollMinutes(cfg.pollMinutes) ?? [35, 55], STALE_H = 3;
function validPollMinutes(v: unknown): number[] | null {
  if (!Array.isArray(v) || !v.length || !v.every((m) => Number.isInteger(m) && m >= 0 && m <= 59)) return null;
  return [...new Set(v as number[])].sort((a, b) => a - b);
}
/** First scheduled poll at or after `t` (ms). */
function nextPollAt(t: number, minutes = POLL_MINUTES): number {
  const h = new Date(t); h.setUTCMinutes(0, 0, 0);
  for (const base of [h.getTime(), h.getTime() + HOUR]) for (const m of minutes) if (base + m * 60000 >= t) return base + m * 60000;
  return h.getTime() + HOUR + minutes[0] * 60000;
}
/** Freshness and cadence for the header / a Status page: last fetch, next expected update, poll outcomes. */
function status(marketAt: string | null, lastSnapshot: string | null, now = Date.now()) {
  const lastFetch = db.query("SELECT requested_at, status, error FROM fetch_log WHERE house_id = ? ORDER BY requested_at DESC LIMIT 1").get(HOUSE) as { requested_at: string; status: number; error: string | null } | null;
  const day = db.query(`SELECT status, COUNT(*) AS n FROM fetch_log WHERE house_id = ? AND requested_at >= ? GROUP BY status`).all(HOUSE, new Date(now - DAY).toISOString()) as { status: number; n: number }[];
  const cad = cadence(db, HOUSE);
  const medians = cad.map((c) => c.medianMin).filter((x): x is number => x != null);
  const intervalMin = medians.length ? Math.min(...medians) : 60;
  // Next publish = last market time + cadence; the first scheduled poll at or after it is when we should have it.
  let nextPublish = marketAt ? Date.parse(marketAt) + intervalMin * 60000 : null;
  if (nextPublish != null) while (nextPublish < now - 5 * 60000) nextPublish += intervalMin * 60000; // overdue: roll to the next expected slot
  const nextPoll = nextPublish == null ? null : nextPollAt(nextPublish);
  const ageMin = marketAt ? (now - Date.parse(marketAt)) / 60000 : null;
  return {
    // The raw fetch error (upstream URLs, messages) stays on the private copy.
    fetchedAt: lastFetch?.requested_at ?? lastSnapshot, lastFetchStatus: lastFetch?.status ?? null, ...(PUBLIC ? {} : { lastFetchError: lastFetch?.error ?? null }),
    marketAgeMin: ageMin == null ? null : Math.round(ageMin), stale: ageMin == null || ageMin > STALE_H * 60,
    nextPublishAt: nextPublish == null ? null : new Date(nextPublish).toISOString(), nextExpectedAt: nextPoll == null ? null : new Date(nextPoll).toISOString(),
    cadence: {
      intervalMin, pollMinute: POLL_MINUTES[0], pollMinutes: POLL_MINUTES,
      last24h: Object.fromEntries(day.map((r) => [String(r.status), r.n])),
      byKind: cad.map((c) => ({ kind: c.kind, publishes: c.publishes.length, lastPublish: c.publishes.at(-1) ?? null, medianMin: c.medianMin, minMin: c.minMin, maxMin: c.maxMin, lagMin: c.lagMin, polls: c.polls, byStatus: c.byStatus })),
    },
  };
}

// The search index (~500 KB, ~100 ms to build) is rebuilt only when the database changed: PRAGMA
// data_version moves on any commit by another connection (snapshot, imports, recipe watch, event writes),
// plus the snapshot id because names come from the per-snapshot pricing() cache.
// /api/zones (~10 ms, a GROUP BY over drops) is cached the same way.
const dbCache = new Map<string, { key: string; body: Body }>();
function dbCached(name: string, fn: () => unknown): Body {
  const key = dbStamp();
  let c = dbCache.get(name);
  if (c?.key !== key) { c = { key, body: { text: JSON.stringify(fn()) } }; dbCache.set(name, c); }
  return c.body;
}
function apiIndex() {
  // Searchable items: anything priced at this house or present in a drop table.
  // item_how is all-time (never pruned), so items last seen before the raw retention window stay searchable.
  const ids = db.query(`SELECT DISTINCT item_id FROM item_prices ip JOIN snapshots s ON s.id = ip.snapshot_id WHERE s.house_id = ?1
    UNION SELECT DISTINCT item_id FROM item_how WHERE house_id = ?1 UNION SELECT DISTINCT item_id FROM drops`).all(HOUSE) as { item_id: number }[];
  const p = pricing();
  const items = ids.filter((r) => r.item_id !== 0).map((r) => [r.item_id, p.items.get(r.item_id)?.name ?? `item ${r.item_id}`, qualityOf(r.item_id)]);
  const mobs = (db.query("SELECT source, MAX(zone) AS zone FROM drops GROUP BY source").all() as { source: string; zone: string | null }[]).map((m) => [m.source, m.zone]);
  const recipes = (db.query("SELECT recipe_id, name, item_id, profession FROM recipes").all() as { recipe_id: number; name: string; item_id: number; profession: string }[])
    .map((r) => [r.recipe_id, r.name, r.item_id, r.profession, qualityOf(r.item_id)]);
  return { items, mobs, recipes };
}

function apiRank(u: URL) {
  const opts = {
    houseId: HOUSE, minKills: num(u.searchParams.get("minKills"), 30), skin: u.searchParams.get("skin") === "1",
    all: u.searchParams.get("all") === "1", zone: u.searchParams.get("zone") || null,
    group: u.searchParams.get("group") === "solo" ? "solo" as const : "5man" as const, dungeonMobs: u.searchParams.get("dungeonMobs") === "1",
  };
  const po = flagsOf(u);
  // Show filter: "dungeon" = dungeon clears only, "world" = everything else, absent = both. Applied before ranks are
  // numbered (here and in the previous ranking), so #1 and the movement arrows are within the filtered list.
  const show = u.searchParams.get("show");
  const keep = (r: { kind?: string }) => (show === "dungeon" ? r.kind === "dungeon" : show === "world" ? r.kind !== "dungeon" : true);
  const ranked = rank(db, opts, pricing(po));
  const p = ranked.pricing, rows = ranked.rows.filter(keep);
  const top = num(u.searchParams.get("top"), 100);

  // Previous ranking: the same scoring against prices from ~24h earlier (or the oldest snapshot if
  // history is shorter). Same drop data and pace, so movement here is price-driven only.
  let prev: { asOf: string; hours: number; byRank: Map<string, { rank: number; perHour: number | null; perKill: number }> } | null = null;
  if (p.asOf) {
    const base = prevBase(p.asOf);
    if (base) {
      const prevRows = rank(db, opts, pricingAt(base, po)).rows.filter(keep);
      prev = { asOf: base, hours: (Date.parse(p.asOf) - Date.parse(base)) / 3.6e6, byRank: new Map(prevRows.map((r, i) => [r.source, { rank: i + 1, perHour: r.perHour, perKill: r.perKill }])) };
    }
  }
  const shown = rows.slice(0, top);
  // Sparkline for each row's top drop (best.itemId), all rows in one query.
  const sw = sparkWin(u);
  const sp = sw ? sparksFor(db, HOUSE, shown.map((r) => r.best.itemId).filter((x): x is number => x != null), sw) : null;
  return {
    opts: { ...opts, ...po, show: show === "dungeon" || show === "world" ? show : null }, public: PUBLIC, snaps: p.snaps, ahPriced: p.ah.size, total: rows.length, asOf: p.asOf,
    prev: prev ? { asOf: prev.asOf, hours: +prev.hours.toFixed(1) } : null, sparkWindow: sw,
    rows: shown.map((r, i) => {
      const was = prev?.byRank.get(r.source);
      const s = r.best.itemId != null ? sp?.get(r.best.itemId) : undefined;
      return {
        ...r, ...(r.kind === "dungeon" ? { npcId: null, mapId: null, zoneAreaId: null } : linkIds(r.source)), bestQuality: r.best.itemId != null ? qualityOf(r.best.itemId) : null,
        ...(r.best.itemId != null ? { bestAhNow: p.now.get(r.best.itemId) ?? null, bestAnomaly: p.anomaly.get(r.best.itemId) ?? null } : { bestAhNow: null, bestAnomaly: null }),
        rank: i + 1, prevRank: was?.rank ?? null, prevPerHour: was?.perHour ?? null, prevPerKill: was?.perKill ?? null,
        ...(sp ? { bestSpark: { ...sparkFields(s), soldPerDay: s?.soldPerDay ?? null, listings: s?.listings ?? null } } : {}),
      };
    }),
  };
}

/** Link ids for a mob source: npc id, uiMap id and the Wowhead zone (AreaTable) id, any of which may be null. */
function linkIds(source: string) {
  const r = db.query("SELECT MAX(npc_id) AS npc_id, MAX(map_id) AS map_id FROM drops WHERE source = ?").get(source) as { npc_id: number | null; map_id: number | null } | null;
  const mapId = r?.map_id ?? null;
  return { npcId: r?.npc_id ?? npcIdOfKey(source), mapId, zoneAreaId: mapId == null ? null : wowheadZone(mapId) };
}

/** Market time ~24h before `asOf` (or the oldest snapshot if history is shorter); null with one snapshot. */
function prevBase(asOf: string): string | null {
  const target = new Date(Date.parse(asOf) - DAY + WINDOW_SLACK_MS).toISOString(); // slack: publish time drifts later each hour
  const T = "COALESCE(market_at, fetched_at)";
  return (db.query(`SELECT MAX(${T}) AS t FROM snapshots WHERE house_id = ? AND ${T} <= ?`).get(HOUSE, target) as { t: string | null }).t
    ?? (db.query(`SELECT MIN(${T}) AS t FROM snapshots WHERE house_id = ? AND ${T} < ?`).get(HOUSE, asOf) as { t: string | null }).t;
}

// ---------- crafting ----------
// Recipes are reloaded when their content changes (import-recipes.ts, recipe-watch hotfixes); evaluations when a
// snapshot lands. A row count missed a reagent hotfix (same rows, new count), so the check is a checksum over
// every column loadRecipes reads, recomputed only when data_version says something was committed.
let recipeCache: { dv: number; sum: string; recipes: RecipeIn[] } | null = null;
function recipeChecksum(): string {
  const r = db.query(`SELECT COUNT(*) AS n, TOTAL(recipe_id * 7 + item_id * 13 + qty_min * 17 + qty_max * 19 + COALESCE(skill, 0) * 23 + LENGTH(name) + LENGTH(profession) * 29
    + LENGTH(COALESCE(category, '')) * 31 + LENGTH(COALESCE(learned, '')) * 37) AS s FROM recipes`).get() as { n: number; s: number };
  const g = db.query("SELECT COUNT(*) AS n, TOTAL(recipe_id * 41 + item_id * 43 + count * ((recipe_id + item_id * 3) % 997 + 1)) AS s FROM recipe_reagents").get() as { n: number; s: number };
  return `${r.n}:${r.s}:${g.n}:${g.s}`;
}
function recipes(): RecipeIn[] {
  const dv = dataVersion();
  if (recipeCache?.dv === dv) return recipeCache.recipes;
  const sum = recipeChecksum();
  if (!recipeCache || recipeCache.sum !== sum) { recipeCache = { dv, sum, recipes: loadRecipes(db) }; craftCache.clear(); }
  else recipeCache.dv = dv;
  return recipeCache.recipes;
}
type CraftCache = { maxId: number; rows: CraftRow[]; asOf: string | null; prev: { asOf: string; hours: number; profit: Map<number, number | null> } | null };
const craftCache = new Map<string, CraftCache>();
function crafting(po: PricingOpts = {}): CraftCache {
  const rs = recipes();
  const maxId = maxSnapId(), key = flagKey(po), hit = craftCache.get(key);
  if (hit && hit.maxId === maxId) return hit;
  const now = Date.now();
  const sold = loadSoldPerDay(db, HOUSE, now, samplesSince(new Date(now - 8 * DAY).toISOString()));
  const cur = craftAll(db, HOUSE, rs, vendorBuy, sold, undefined, pricing(po));
  let prev = null;
  const base = cur.pricing.asOf ? prevBase(cur.pricing.asOf) : null;
  if (base) {
    const p = craftAll(db, HOUSE, rs, vendorBuy, sold, base, pricingAt(base, po));
    prev = { asOf: base, hours: +((Date.parse(cur.pricing.asOf!) - Date.parse(base)) / 3.6e6).toFixed(1), profit: new Map(p.rows.map((r) => [r.recipeId, r.profit])) };
  }
  const out = { maxId, rows: cur.rows, asOf: cur.pricing.asOf, prev };
  craftCache.set(key, out);
  return out;
}
const nameOf = (id: number) => pricing().items.get(id)?.name ?? `item ${id}`;
const qualityOf = (id: number) => meta.get(id)?.quality ?? pricing().items.get(id)?.quality ?? 1;
const ahFields = (p: Pricing, id: number) => ({ ahNow: p.now.get(id) ?? null, anomaly: p.anomaly.get(id) ?? null });
function craftOut(r: CraftRow, prev: Map<number, number | null> | undefined, p: Pricing) {
  return {
    ...r, itemName: nameOf(r.itemId), quality: qualityOf(r.itemId), prevProfit: prev?.get(r.recipeId) ?? null, ...ahFields(p, r.itemId),
    reagents: r.reagents.map((g) => ({ ...g, name: nameOf(g.itemId), quality: qualityOf(g.itemId), ...ahFields(p, g.itemId) })),
  };
}

// Recipe changes found by recipe-watch.ts in the last 30 days (table absent until its first run).
type RecipeChange = { item_id: number | null; name: string; profession: string; summary: string; detected_at: string; event_id: number | null };
function recentRecipeChanges(): RecipeChange[] {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'recipe_changes'").get()) return [];
  return db.query("SELECT item_id, name, profession, summary, detected_at, event_id FROM recipe_changes WHERE detected_at >= ? ORDER BY profession, name")
    .all(new Date(Date.now() - 30 * DAY).toISOString()) as RecipeChange[];
}

function apiCrafting(u: URL) {
  const rc = new Map(recentRecipeChanges().filter((x) => x.item_id != null).map((x) => [x.item_id!, { summary: x.summary, detected_at: x.detected_at }]));
  const c = crafting(flagsOf(u));
  const g = (k: string) => { const v = u.searchParams.get(k); return v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v); };
  const minMarginPct = g("minMargin");
  const f = {
    profession: u.searchParams.get("profession") || null, minProfit: g("minProfit"), minMargin: minMarginPct == null ? null : minMarginPct / 100,
    minSold: g("minSold"), includeIncomplete: u.searchParams.get("incomplete") === "1", q: u.searchParams.get("q") || null,
  };
  const rows = craftRank(c.rows, f);
  const top = num(u.searchParams.get("top"), 200);
  const shown = rows.slice(0, top);
  const sw = sparkWin(u);
  const sp = sw ? sparksFor(db, HOUSE, shown.map((r) => r.itemId), sw) : null;
  const profs = new Map<string, { n: number; priced: number }>();
  for (const r of c.rows) { const x = profs.get(r.profession) ?? { n: 0, priced: 0 }; x.n++; if (!r.incomplete) x.priced++; profs.set(r.profession, x); }
  return {
    filter: { ...f, minMargin: minMarginPct, ...flagsOf(u) }, asOf: c.asOf, ahCut, total: rows.length, recipes: c.rows.length,
    incomplete: c.rows.filter((r) => r.incomplete).length,
    prev: c.prev ? { asOf: c.prev.asOf, hours: c.prev.hours } : null,
    professions: [...profs].map(([name, x]) => ({ name, ...x })).sort((a, b) => a.name.localeCompare(b.name)),
    sparkWindow: sw,
    rows: shown.map((r) => {
      const s = sp?.get(r.itemId);
      return { ...craftOut(r, c.prev?.profit, pricing(flagsOf(u))), quantity: s?.quantity ?? null, recipeChange: rc.get(r.itemId) ?? null, ...(sp ? sparkFields(s) : {}) };
    }),
  };
}

/** Recipes that make this item, and recipes that consume it. */
function craftingFor(id: number, po: PricingOpts) {
  const c = crafting(po), p = pricing(po);
  return {
    craftedFrom: c.rows.filter((r) => r.itemId === id).map((r) => craftOut(r, c.prev?.profit, p)),
    usedIn: c.rows.filter((r) => r.reagents.some((g) => g.itemId === id)).sort((a, b) => (b.profit ?? -Infinity) - (a.profit ?? -Infinity)).map((r) => craftOut(r, c.prev?.profit, p)),
  };
}

function apiZones() {
  return (db.query("SELECT zone, COUNT(DISTINCT source) AS n FROM drops WHERE zone IS NOT NULL GROUP BY zone ORDER BY zone").all() as { zone: string; n: number }[]);
}

function apiItem(id: number, po: PricingOpts = {}) {
  const p = pricing(po);
  const it = p.items.get(id);
  const m = meta.get(id);
  if (!it && !m) return null;
  // Charts and signals use market time (Blizzard's Last-Modified), not when we fetched.
  // Raw per-snapshot rows inside the retention window, rollups (res "2h" / "1d") before it (lib/history.ts).
  const history = itemHistory(db, HOUSE, id);
  // Current = this item's row in the latest snapshot of its kind; absent there means no listings now.
  const current = db.query(`${LATEST_PER_KIND}
    SELECT COALESCE(s.market_at, s.fetched_at) AS t, s.kind, ip.listings, ip.quantity, ip.min_unit AS min, ip.p20_unit AS p20, ip.median_unit AS median
    FROM item_prices ip JOIN latest l ON l.id = ip.snapshot_id JOIN snapshots s ON s.id = l.id WHERE ip.item_id = ?`).get(HOUSE, id) ?? null;
  const all = db.query(`SELECT source, source_kind, zone, drop_rate, sample_size, observed, origin, npc_id, map_id FROM drops WHERE item_id = ?
    ORDER BY source, source_kind, CASE origin WHEN 'own-log' THEN 0 ELSE 1 END`).all(id) as { source: string; source_kind: string; origin: string; drop_rate: number }[];
  const seen = new Set<string>();
  const val = p.value(id);
  const suspect = suspectNow(id, (current as { p20: number | null } | null)?.p20 ?? null);
  const droppedBy = all.filter((d) => { const k = `${d.source}|${d.source_kind}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map((d) => { const { npc_id, map_id, ...rest } = d as typeof d & { npc_id: number | null; map_id: number | null }; return { ...rest, npcId: npc_id ?? npcIdOfKey(d.source), mapId: map_id, zoneAreaId: map_id == null ? null : wowheadZone(map_id), valuePerKill: d.drop_rate * val.v }; }).sort((a, b) => b.drop_rate - a.drop_rate);
  const kind = history.at(-1)?.kind ?? null;
  const qty = defaultQty(kind);
  const w = watchOf(db, id);
  return { id, name: it?.name ?? `item ${id}`, watched: PUBLIC ? false : !!w, watchTarget: PUBLIC ? null : w?.target ?? null, vendor: it?.vendor_sell ?? 0, meta: m ?? (it?.quality != null ? { quality: it.quality, item_class: it.item_class ?? null, subclass: null, item_level: it.item_level ?? null, required_level: null, wowhead: null } : null), value: val, ...ahFields(p, id), suspect, current, history, droppedBy,
    sell: apiSell(id, qty), defaultQty: qty, kind, events: loadEvents(db), eventOccurrences: itemOccurrences(history), coverage: coverage(id, history), ...craftingFor(id, po) };
}

/** Event occurrences (recurring ones expanded) from the item's first sample to 7 days ahead. */
function itemOccurrences(history: { t: string }[]) {
  const events = loadEvents(db) as Ev[];
  const from = history.length ? Date.parse(history[0].t) : Date.now() - 7 * DAY;
  return expand(events, loadRules(db, events), from, Date.now() + 7 * DAY);
}

/** Suspect reason for an item at its current p20 (copper), independent of the include flags; null when not listed. */
function suspectNow(id: number, p20: number | null): string | null {
  const it = pricing().items.get(id);
  return it && p20 != null ? suspectReason(it, p20, pricing().sold7.get(id)) : null;
}

/** "Should I sell?" for one item and quantity: signals over the last 8 days of market time, plus the best weekly
 *  window and sell-now / hold-until timing (lib/timing.ts) over the last 8 weeks. */
function apiSell(id: number, qty: number) {
  const now = Date.now(), since = new Date(now - 8 * DAY).toISOString();
  const q = Math.max(1, Math.min(1_000_000, Math.round(qty) || 1));
  const history = loadSamples(db, HOUSE, id, new Date(now - HISTORY_DAYS * DAY).toISOString());
  const samples = history.filter((s) => s.t >= since);
  const listed = listedNow(db, HOUSE, id);
  const window = weekProfile(history);
  const r = { ...sellReport(samples, q, loadEvents(db), now, listed), window, timing: null };
  if (!listed) return { ...r, suspect: null }; // no current listing: nothing to call suspect either
  const suspect = suspectNow(id, samples.at(-1)?.p20 ?? null);
  if (!suspect) return { ...r, timing: timingAdvice(window, r.vs.current, q, now, r.verdict.verdict), suspect: null };
  // The price is real but not a market: the verdict line says so instead of recommending a sale.
  return { ...r, suspect, verdict: { ...r.verdict, verdict: "Suspected gold-selling listing" as typeof r.verdict.verdict, reason: `${suspect}. Generic read: ${r.verdict.reason}` } };
}

/**
 * Rows for one item in a rollup table keyed (house_id, kind, item_id, ...). item_id is the third key column,
 * so a plain WHERE house_id AND item_id scans the house (~27 ms on item_how's 1.1M rows). Walking the distinct
 * kinds with index seeks (a manual skip-scan) and counting per kind gives the same count in well under 1 ms.
 */
function countForItem(table: "item_daily" | "item_how", id: number): number {
  return (db.query(`WITH RECURSIVE k(kind) AS (
      SELECT MIN(kind) FROM ${table} WHERE house_id = ?1
      UNION ALL SELECT (SELECT MIN(kind) FROM ${table} WHERE house_id = ?1 AND kind > k.kind) FROM k WHERE k.kind IS NOT NULL)
    SELECT COALESCE(SUM((SELECT COUNT(*) FROM ${table} t WHERE t.house_id = ?1 AND t.kind = k.kind AND t.item_id = ?2)), 0) AS n FROM k WHERE k.kind IS NOT NULL`).get(HOUSE, id) as { n: number }).n;
}

/** How much history backs this item, for the "unlocks after" note. */
function coverage(id: number, history: HistoryRow[]) {
  const r = { samples: history.reduce((s, h) => s + (h.n ?? 1), 0), first: history[0]?.t ?? null, last: history.at(-1)?.t ?? null };
  const days = countForItem("item_daily", id);
  const how = countForItem("item_how", id);
  const spanDays = r.first && r.last ? (Date.parse(r.last) - Date.parse(r.first)) / DAY : 0;
  return { samples: r.samples, spanDays, dailyRows: days, hourOfWeekBuckets: how, needDaysForHow: 14, needDaysForForecast: 21 };
}

// Flags for every item at once (movers filters), rebuilt when a new snapshot lands.
// The same 8-day sample load (~0.7s) also feeds crafting's sold/day, so it is loaded once per snapshot.
let flagCache: { maxId: number; since: string; samples: Map<number, Sample[]> } | null = null;
function loadBulk(since: string) {
  const maxId = maxSnapId();
  if (!flagCache || flagCache.maxId !== maxId || flagCache.since > since) flagCache = { maxId, since, samples: loadSamplesBulk(db, HOUSE, since) };
  return flagCache;
}
function bulkSamples(): Map<number, Sample[]> {
  return loadBulk(new Date(Date.now() - 8 * DAY).toISOString()).samples;
}
/** Exactly what loadSamplesBulk(since) returns: the shared load trimmed of samples older than `since` (lists are time-ordered). */
function samplesSince(since: string): Map<number, Sample[]> {
  const c = loadBulk(since);
  if (c.since === since) return c.samples;
  const out = new Map<number, Sample[]>();
  for (const [id, l] of c.samples) {
    let i = 0;
    while (i < l.length && l[i].t < since) i++;
    if (i < l.length) out.set(id, i ? l.slice(i) : l);
  }
  return out;
}
function flagsFor(itemId: number, kind: string) {
  const s = bulkSamples().get(itemId) ?? [];
  const vs = vsNormal(s), shock = supplyShock(s), depth = marketDepth(s, defaultQty(kind));
  const sellNow = vs.label === "high" && depth.enough && depth.daysOfDemand != null && depth.daysOfDemand <= 1;
  return { vsLabel: vs.label, vsPct: vs.deltaPct, vsBasis: vs.basis, shock: shock.status, qtyPct: shock.qtyDeltaPct, depthDays: depth.daysOfDemand, depthKnown: depth.enough, sellNow };
}
const FLAGS = ["all", "high", "cheap", "undercut", "thin", "sellnow"] as const;
function flagMatch(f: ReturnType<typeof flagsFor>, flag: string): boolean {
  if (flag === "high" || flag === "cheap") return f.vsLabel === flag;
  if (flag === "undercut") return f.shock === "undercut-risk";
  if (flag === "thin") return f.shock === "thin";
  if (flag === "sellnow") return f.sellNow;
  return true;
}

/**
 * Events: `events` is the stored rows, unchanged. `series` collapses weekly repeats (rules or
 * same-titled rows a week apart); `occurrences` expands rules into [from, to] (default now-30d to
 * now+90d, capped at 400 days) for charts; `next` is the first upcoming occurrence.
 */
function apiEvents(u?: URL) {
  const events = loadEvents(db) as Ev[];
  const rules = loadRules(db, events);
  const now = Date.now();
  const p = (k: string) => { const v = u?.searchParams.get(k); const t = v ? Date.parse(v) : NaN; return Number.isNaN(t) ? null : t; };
  const from = p("from") ?? now - 30 * DAY;
  const to = Math.min(p("to") ?? now + 90 * DAY, from + 400 * DAY);
  const occurrences = expand(events, rules, from, to);
  const next = expand(events, rules, now, now + 400 * DAY)[0] ?? null;
  const recipeChanges: Record<number, RecipeChange[]> = {};
  for (const x of recentRecipeChanges()) if (x.event_id != null) (recipeChanges[x.event_id] ??= []).push(x);
  return { events, recipeChanges, recur: rules, series: seriesOf(events, rules, now), occurrences, next, window: { from: new Date(from).toISOString(), to: new Date(to).toISOString() } };
}

function apiMob(source: string) {
  const d = sourceDetail(db, source, pricing());
  if (!d.drops.length) return null;
  const sp = sparksFor(db, HOUSE, d.drops.map((x) => x.item_id), "24h");
  const ids = linkIds(source);
  return { ...d, ...ids, drops: d.drops.map((x) => ({ ...x, ...ids, quality: qualityOf(x.item_id), ...sparkFields(sp.get(x.item_id)) })) };
}

/**
 * Ranking score for a move: log price ratio (symmetric: x2 and /2 score the same size, and a 10x jump is
 * not 100x a 10% one) weighted by liquidity, log2(2 + sales/day over 7 days), so a move in something that
 * trades outranks the same move in an item nobody buys (weight 1 at no sales, ~4.6 at 22/day).
 */
const moverScore = (p0: number, p1: number, sold7: number) => Math.log(p1 / p0) * Math.log2(2 + sold7 / 7);

/** Price change per item: latest snapshot of each kind vs ~24h earlier and vs the previous snapshot. */
function apiMovers(u: URL) {
  const minListings = num(u.searchParams.get("minListings"), 5);
  const vs = u.searchParams.get("vs") === "prev" ? "prev" : "24h";
  const limit = num(u.searchParams.get("limit"), 50);
  const minPrice = num(u.searchParams.get("minPrice"), 100); // copper, both ends; keeps 1c -> 50s noise out of the % list
  const po = flagsOf(u);
  const P = pricing(po);
  const flagParam = u.searchParams.get("flag") ?? "all";
  const flag = (FLAGS as readonly string[]).includes(flagParam) ? flagParam : "all";
  const out: { kind: string; from: string; to: string; hours: number }[] = [];
  const rows: any[] = [];
  for (const kind of ["items", "commodities"]) {
    // fetched_at here is market time (Last-Modified) when known, so windows follow Blizzard's clock.
    const T = "COALESCE(market_at, fetched_at)";
    const latest = db.query(`SELECT id, ${T} AS fetched_at FROM snapshots WHERE house_id = ? AND kind = ? ORDER BY id DESC LIMIT 1`).get(HOUSE, kind) as { id: number; fetched_at: string } | null;
    if (!latest) continue;
    const base = (vs === "prev"
      ? db.query(`SELECT id, ${T} AS fetched_at FROM snapshots WHERE house_id = ? AND kind = ? AND id < ? ORDER BY id DESC LIMIT 1`).get(HOUSE, kind, latest.id)
      : db.query(`SELECT id, ${T} AS fetched_at FROM snapshots WHERE house_id = ? AND kind = ? AND id < ? AND ${T} <= ? ORDER BY id DESC LIMIT 1`).get(HOUSE, kind, latest.id, new Date(Date.parse(latest.fetched_at) - DAY + WINDOW_SLACK_MS).toISOString())
        ?? db.query(`SELECT id, ${T} AS fetched_at FROM snapshots WHERE house_id = ? AND kind = ? AND id < ? ORDER BY id ASC LIMIT 1`).get(HOUSE, kind, latest.id)) as { id: number; fetched_at: string } | null;
    if (!base) continue;
    out.push({ kind, from: base.fetched_at, to: latest.fetched_at, hours: (Date.parse(latest.fetched_at) - Date.parse(base.fetched_at)) / 3.6e6 });
    for (const r of db.query(`SELECT a.item_id, a.listings AS l1, b.listings AS l0, a.quantity AS q1, b.quantity AS q0,
        MIN(a.p20_unit, a.median_unit) AS p1, MIN(b.p20_unit, b.median_unit) AS p0, a.min_unit AS m1, b.min_unit AS m0
      FROM item_prices a JOIN item_prices b ON b.item_id = a.item_id AND b.snapshot_id = ?
      WHERE a.snapshot_id = ? AND a.listings >= ? AND b.listings >= ? AND a.p20_unit IS NOT NULL AND b.p20_unit IS NOT NULL`).all(base.id, latest.id, minListings, minListings) as any[]) {
      // Both ends must clear the floor: one 1c listing at either end (Bone Dust 1c -> 50s = +499,900%) is not a move.
      if (!r.p0 || Math.min(r.p0, r.p1) < minPrice) continue;
      // Grey (Poor, quality 0) items are vendor trash: a few junk relists swing their % wildly, so they are false movers.
      const it = P.items.get(r.item_id);
      if (!po.includeGrey && (it?.quality ?? meta.get(r.item_id)?.quality) === 0) continue;
      // Suspected gold-selling listings (judged at the higher of the two prices) are not real moves either.
      if (!po.includeSuspect && it && suspectReason(it, Math.max(r.p0, r.p1), P.sold7.get(r.item_id))) continue;
      const f = flagsFor(r.item_id, kind);
      if (!flagMatch(f, flag)) continue;
      rows.push({ ...r, ...f, kind, name: pricing().items.get(r.item_id)?.name ?? `item ${r.item_id}`, quality: qualityOf(r.item_id), pct: (r.p1 - r.p0) / r.p0 * 100, delta: r.p1 - r.p0,
        score: moverScore(r.p0, r.p1, P.sold7.get(r.item_id) ?? 0) });
    }
  }
  let up = rows.filter((r) => r.pct > 0).sort((a, b) => b.score - a.score || b.pct - a.pct).slice(0, limit);
  let down = rows.filter((r) => r.pct < 0).sort((a, b) => a.score - b.score || a.pct - b.pct).slice(0, limit);
  // Sparkline + liquidity for the rows actually returned, one query for both lists.
  const sw = sparkWin(u);
  const sp = sparksFor(db, HOUSE, [...up, ...down].map((r) => r.item_id), sw ?? "24h");
  const enrich = (r: any) => {
    const s = sp.get(r.item_id);
    return { ...r, listings: r.l1, quantity: r.q1, soldPerDay: s?.soldPerDay ?? null, ...(sw ? sparkFields(s) : {}) };
  };
  up = up.map(enrich); down = down.map(enrich);
  return { vs, flag, minListings, minPrice, ...po, windows: out, compared: rows.length, sparkWindow: sw, up, down };
}

/** Items that had listings ~hours ago and have none in the latest snapshot. */
function apiGone(u: URL) {
  const hours = Math.max(1, num(u.searchParams.get("hours"), 24)), minListings = num(u.searchParams.get("minListings"), 3);
  const po = flagsOf(u), P = pricing(po);
  const rows = goneItems(db, HOUSE, {
    hours, minListings, limit: 100,
    describe: (id) => ({ name: nameOf(id), quality: qualityOf(id) }),
    exclude: (id, price) => {
      const it = P.items.get(id);
      if (!po.includeGrey && (it?.quality ?? meta.get(id)?.quality) === 0) return true;
      return !po.includeSuspect && !!it && !!suspectReason(it, price, P.sold7.get(id));
    },
  });
  return { hours, rows };
}

/** Watchlist with current price, 24h change and sparkline per item. */
function apiWatch() {
  const watched = loadWatch(db);
  if (!watched.length) return { rows: [] };
  const ids = watched.map((w) => w.item_id);
  const cur = new Map((db.query(`${LATEST_PER_KIND}
    SELECT ip.item_id AS id, ip.listings, ip.min_unit AS min, ip.p20_unit AS p20, COALESCE(s.market_at, s.fetched_at) AS t
    FROM item_prices ip JOIN latest l ON l.id = ip.snapshot_id JOIN snapshots s ON s.id = l.id
    WHERE ip.item_id IN (SELECT value FROM json_each(?))`).all(HOUSE, JSON.stringify(ids)) as { id: number; listings: number; min: number | null; p20: number | null; t: string }[]).map((r) => [r.id, r]));
  const sp = sparksFor(db, HOUSE, ids, "24h");
  const P = pricing();
  const end = (db.query("SELECT MAX(COALESCE(market_at, fetched_at)) AS t FROM snapshots WHERE house_id = ?").get(HOUSE) as { t: string | null }).t;
  const pts = end ? loadPoints(db, HOUSE, ids, new Date(Date.parse(end) - 2 * DAY).toISOString()) : new Map();
  return { rows: watched.map((w) => {
    const c = cur.get(w.item_id), p20 = c?.p20 ?? null;
    // ~24h ago: newest sample at or before the latest market time minus 24h (matches the movers base rule).
    const base = end ? ((pts.get(w.item_id) ?? []) as { t: number; p20: number | null }[]).filter((p) => p.t <= Date.parse(end) - DAY + WINDOW_SLACK_MS && p.p20 != null).at(-1) : undefined;
    return { item_id: w.item_id, name: nameOf(w.item_id), quality: qualityOf(w.item_id), added_at: w.added_at, note: w.note, target: w.target,
      p20, ...ahFields(P, w.item_id), min: c?.min ?? null, listings: c?.listings ?? 0, pct24: pctChange(p20, base?.p20 ?? null), ...sparkFields(sp.get(w.item_id)), alert: isAlert(w.target, p20) };
  }) };
}

// ---------- Icons ----------
// Lookup results live in their own small DB so the UI never writes to ah.sqlite.
const iconDb = new Database(join(ICONS, "media.sqlite"), { create: true });
iconDb.exec("PRAGMA busy_timeout = 5000"); // the private and public servers share this file and may start together
iconDb.exec(`PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS icon_media (item_id INTEGER PRIMARY KEY, status TEXT NOT NULL, namespace TEXT, url TEXT, file_data_id INTEGER, looked_up_at TEXT NOT NULL)`);
const NAMESPACES = ["static-forever-us", "static-classic1x-us", "static-classic-us"];
const MIN_GAP_MS = 200; // <= 5 upstream requests per second, all icon traffic combined
const throttle = makeThrottle(MIN_GAP_MS);
const inflight = new Map<string, Promise<string | null>>();
const iconStats = { hits: 0, misses: 0, lookups: 0, downloads: 0, errors: 0 };

// Item icons (icon_media, files {id}.jpg) and talent spell icons (spell_media, files spell-{id}.jpg) share one
// lookup path. Every image URL must pass isIconUrl (https render.worldofwarcraft.com/.../icons/...jpg, default port,
// no credentials) and redirects are refused, so a bad media record can never make this an open proxy.
iconDb.exec(`CREATE TABLE IF NOT EXISTS spell_media (spell_id INTEGER PRIMARY KEY, status TEXT NOT NULL, namespace TEXT, url TEXT, file_data_id INTEGER, looked_up_at TEXT NOT NULL)`);
type MediaKind = "item" | "spell";
const MEDIA: Record<MediaKind, { table: string; col: string; file: (id: number) => string; path: (id: number) => string; namespaces: string[] }> = {
  item: { table: "icon_media", col: "item_id", file: (id) => `${id}.jpg`, path: (id) => `/data/wow/media/item/${id}`, namespaces: NAMESPACES },
  spell: { table: "spell_media", col: "spell_id", file: (id) => `spell-${id}.jpg`, path: (id) => `/data/wow/media/spell/${id}`, namespaces: ["static-forever-us", "static-classic1x-us"] },
};
const validMediaId = (id: number) => Number.isSafeInteger(id) && id > 0 && id < 1e9;

/** Returns the local icon path, or null for a (cached) miss. Throws on transient errors (not cached). */
async function ensureIcon(kind: MediaKind, id: number): Promise<string | null> {
  if (!validMediaId(id)) return null;
  const m = MEDIA[kind];
  const file = join(ICONS, m.file(id));
  if (existsSync(file)) return file;
  let row = iconDb.query(`SELECT status, url FROM ${m.table} WHERE ${m.col} = ?`).get(id) as { status: string; url: string | null } | null;
  if (row?.status === "miss") return null;
  if (!row) {
    let found: { ns: string; url: string; fid: number | null } | null = null;
    for (const ns of m.namespaces) {
      await throttle();
      iconStats.lookups++;
      const r = await apiGet<{ assets?: { key: string; value: string; file_data_id?: number }[] }>(m.path(id), ns);
      if (r.status === 404) continue;
      if (r.kind !== "ok") throw new Error(`media ${kind} ${id} ${ns}: HTTP ${r.status}`);
      const icon = r.body.assets?.find((a) => a.key === "icon" && isIconUrl(a.value));
      if (icon) { found = { ns, url: icon.value, fid: icon.file_data_id ?? null }; break; }
    }
    iconDb.query(`INSERT OR REPLACE INTO ${m.table} (${m.col}, status, namespace, url, file_data_id, looked_up_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, found ? "hit" : "miss", found?.ns ?? null, found?.url ?? null, found?.fid ?? null, new Date().toISOString());
    if (!found) return null;
    row = { status: "hit", url: found.url };
  }
  if (!row.url || !isIconUrl(row.url)) return null; // a cached record from before the allowlist is never fetched
  await throttle();
  const img = await fetch(row.url, { redirect: "error", signal: AbortSignal.timeout(20_000) });
  if (!img.ok || !(img.headers.get("content-type") ?? "").startsWith("image/")) throw new Error(`icon ${kind} ${id}: HTTP ${img.status}`);
  const buf = await img.arrayBuffer();
  if (buf.byteLength > 1024 * 1024) throw new Error(`icon ${kind} ${id}: too large`);
  await Bun.write(file, buf);
  iconStats.downloads++;
  return file;
}

async function serveIcon(id: number): Promise<Response> {
  const placeholder = (store: boolean) => new Response(Bun.file(join(WEB, "placeholder.svg")), { headers: { "Content-Type": "image/svg+xml", "Cache-Control": store ? "private, max-age=86400" : "no-store" } });
  if (!validMediaId(id)) return placeholder(true);
  // Guests may only trigger a lookup for items the app knows (throttled to 5/s, cached forever); never for arbitrary ids.
  // Items equipped by a candidate someone looked up are known too (the set only grows from Blizzard's own profile data).
  if (PUBLIC && !existsSync(join(ICONS, `${id}.jpg`)) && !pricing().items.has(id) && !candidateItemIds.has(id)) return placeholder(true);
  return sendIcon("item", id, placeholder);
}

/** Talent icons: same cache and throttle; guests only for spell ids in a talent tree this server has shown. */
async function serveSpellIcon(id: number): Promise<Response> {
  const placeholder = (store: boolean) => new Response(Bun.file(join(WEB, "placeholder.svg")), { headers: { "Content-Type": "image/svg+xml", "Cache-Control": store ? "private, max-age=86400" : "no-store" } });
  if (!validMediaId(id)) return placeholder(true);
  if (PUBLIC && !existsSync(join(ICONS, MEDIA.spell.file(id))) && !candidateSpellIds.has(id)) return placeholder(true);
  return sendIcon("spell", id, placeholder);
}

async function sendIcon(kind: MediaKind, id: number, placeholder: (store: boolean) => Response): Promise<Response> {
  const key = `${kind}:${id}`;
  let p = inflight.get(key);
  if (!p) { p = ensureIcon(kind, id).finally(() => inflight.delete(key)); inflight.set(key, p); }
  try {
    const file = await p;
    if (!file) { iconStats.misses++; return placeholder(true); }
    iconStats.hits++;
    // An icon id's image never changes, so a reload sends nothing for it (no revalidation either). `public` +
    // s-maxage lets Cloudflare's edge keep it (30 days) so guild-copy icon requests stop coming down the tunnel.
    // Deliberate: an edge HIT skips the guild gate, which is fine for Blizzard's public item/spell art only;
    // character renders (/candidate-media/) stay private. Purge by URL if an icon is ever re-fetched wrong.
    return new Response(Bun.file(file), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=604800, s-maxage=2592000, immutable" } });
  } catch (e) {
    iconStats.errors++;
    console.error(String(e));
    return placeholder(false);
  }
}

function apiIconStats() {
  const c = iconDb.query("SELECT status, namespace, COUNT(*) AS n FROM icon_media GROUP BY status, namespace").all();
  return { session: iconStats, cached: c };
}

// ---------- Tooltips ----------
// Blizzard display strings cached in data/tooltips.sqlite by tooltips.ts (prefetch + per-snapshot top-up).
// A rare uncached id is fetched once on hover, through the same throttle as icons, then cached.
const tipDb = openTooltipDb(join(dirname(DB_PATH), "tooltips.sqlite")); // sibling of the --db file, so test copies stay isolated
const tipInflight = new Map<number, Promise<Tooltip | null>>();
/** Hover card for an item with no public item record (Forever-only, e.g. 273930): name from the items
 *  table (filled from recipes), how it's crafted and what it's used in. null when we know nothing. */
function recipeCard(id: number): Tooltip | null {
  const it = db.query("SELECT name, quality, vendor_sell FROM items WHERE item_id = ?").get(id) as { name: string | null; quality: number | null; vendor_sell: number | null } | null;
  if (!it?.name) return null;
  const lines: Tooltip["lines"] = [];
  const made = db.query("SELECT recipe_id, profession, skill FROM recipes WHERE item_id = ? LIMIT 1").get(id) as { recipe_id: number; profession: string; skill: number | null } | null;
  if (made) {
    lines.push({ t: `Crafted with ${made.profession}${made.skill ? ` (${made.skill})` : ""}` });
    const rs = db.query("SELECT rr.count, i.name FROM recipe_reagents rr LEFT JOIN items i USING (item_id) WHERE rr.recipe_id = ? ORDER BY rr.count DESC").all(made.recipe_id) as { count: number; name: string | null }[];
    for (const r of rs) lines.push({ t: `${r.count} × ${r.name ?? "unknown item"}`, c: "grey" });
  }
  const usedIn = (db.query("SELECT COUNT(DISTINCT recipe_id) AS n FROM recipe_reagents WHERE item_id = ?").get(id) as { n: number }).n;
  if (usedIn) lines.push({ t: `Reagent in ${usedIn} recipe${usedIn > 1 ? "s" : ""}`, c: "grey" });
  lines.push({ t: "Forever item: Blizzard hasn't published its stats yet", c: "yellow" });
  return { id, name: it.name, quality: it.quality ?? 1, lines, sell: it.vendor_sell || null };
}

async function apiTooltip(id: number): Promise<Response> {
  if (!Number.isInteger(id) || id <= 0) return json({ error: "bad id" }, 400);
  let tip: Tooltip | null;
  const row = getTooltip(tipDb, id);
  if (PUBLIC && !row) return json({ error: "not cached" }, 404); // guests never trigger a Blizzard lookup
  if (row) tip = row.tip;
  else {
    let p = tipInflight.get(id);
    if (!p) {
      p = (async () => { await throttle(); const t = await fetchTooltip(id); putTooltip(tipDb, id, t); return t; })().finally(() => tipInflight.delete(id));
      tipInflight.set(id, p);
    }
    try { tip = await p; } catch (e) { console.error(String(e)); return json({ error: "upstream" }, 502); }
  }
  // Forever-only items Blizzard hasn't published: our recipe card, flagged so the browser fetches Wowhead's
  // tooltip text for these items only (web/ui/tooltip.js). Sunset: once Blizzard publishes an item,
  // its real card is cached by item-watch and this fallback stops applying to it.
  const fallback = !tip;
  tip ??= recipeCard(id);
  if (!tip) return json({ error: "not in Forever" }, 404);
  const price = db.query(`${LATEST_PER_KIND}
    SELECT ip.min_unit AS min, ip.p20_unit AS p20, ip.listings FROM item_prices ip JOIN latest l ON l.id = ip.snapshot_id WHERE ip.item_id = ?`).get(HOUSE, id) ?? null;
  return new Response(JSON.stringify({ ...tip, ah: price, wowhead: fallback ? `item=${id}&domain=forever` : null }), { headers: { "Content-Type": "application/json", "Cache-Control": "private, max-age=300" } });
}

// ---------- Candidates (guild scouting) ----------
// One character from the Blizzard Profile API (lib/character.ts), cached in memory for 15 min (not-found for
// 5) so repeat views cost nothing; ~14 upstream calls per fresh lookup. Warcraft Logs is a separate endpoint
// (slow, optional) cached for an hour. Available on the shared copy too (GET only, like everything there);
// there a fresh lookup is capped per hour so a guest can't spend the Blizzard quota the snapshot job needs.
// Render images are proxied (the shared copy's CSP is img-src 'self') and cached on disk for a day; the
// proxy only ever fetches a URL Blizzard returned for a cached candidate, and only from render.worldofwarcraft.com.
const CANDIDATE_TTL = 15 * 60_000, CANDIDATE_MISS_TTL = 5 * 60_000, WCL_TTL = HOUR, MEDIA_TTL = DAY, CANDIDATE_MAX = 300;
type CandidateEntry = { at: number; c: Candidate | null };
const candidates = new Map<string, CandidateEntry>();
const candidateInflight = new Map<string, Promise<CandidateEntry>>();
const wclCache = new Map<string, { at: number; r: WclResult }>();
const candidateItemIds = new Set<number>();
const CANDIDATE_MEDIA = join(DATA, "candidate-media");
const putBounded = <V>(m: Map<string, V>, k: string, v: V) => { m.delete(k); m.set(k, v); while (m.size > CANDIDATE_MAX) m.delete(m.keys().next().value!); };
const itemInfo = (id: number) => {
  const m = meta.get(id);
  const known = !!m || pricing().items.has(id);
  return m || known ? { itemLevel: m?.item_level ?? null, known } : null;
};

// Enrichment after the profile fan-out: item levels for every equipped item (lib/item-level.ts; Blizzard answers
// cached in tooltips.sqlite like hover tooltips, Wowhead answers in item_levels_ext) and the static talent trees
// (lib/talents.ts; cached on disk for a week, they only change with a patch). Neither can fail a lookup.
initLevelDb(tipDb);
const candidateSpellIds = new Set<number>();
const TALENT_DIR = join(DATA, "talent-trees"), STATIC_TTL = 7 * DAY;
const WOWHEAD_TIP = (id: number) => `https://nether.wowhead.com/tooltip/item/${id}?dataEnv=16&locale=0`;
const classicTip = (t: Tooltip) => t.lines.some((l) => /Classic Era data/.test(l.t));
const levelDeps = {
  app: (id: number) => meta.get(id)?.item_level ?? null,
  cached: (id: number): Level | undefined => {
    const row = getTooltip(tipDb, id);
    if (row?.tip?.level) return { level: row.tip.level, source: classicTip(row.tip) ? "classic-era" : "blizzard" };
    return getExtLevel(tipDb, id);
  },
  blizzard: async (id: number): Promise<Level> => {
    if (getTooltip(tipDb, id)?.status === "miss") return null; // already 404 in both namespaces
    await throttle();
    const tip = await fetchTooltip(id);
    putTooltip(tipDb, id, tip);
    return tip?.level ? { level: tip.level, source: classicTip(tip) ? "classic-era" : "blizzard" } : null;
  },
  wowhead: async (id: number): Promise<number | null> => {
    await throttle();
    const r = await fetch(WOWHEAD_TIP(id), { redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`wowhead ${id}: HTTP ${r.status}`);
    return wowheadItemLevel(await r.json());
  },
  store: (id: number, l: Level) => { if (l?.source !== "blizzard" && l?.source !== "classic-era") putExtLevel(tipDb, id, l); },
};

async function staticJson(path: string, file: string): Promise<any | null> {
  const f = join(TALENT_DIR, file);
  if (existsSync(f) && Date.now() - statSync(f).mtimeMs < STATIC_TTL) return Bun.file(f).json();
  await throttle();
  const r = await apiGet<unknown>(path, NS_STATIC);
  if (r.kind === "ok") { mkdirSync(TALENT_DIR, { recursive: true }); await Bun.write(f, JSON.stringify(r.body)); return r.body; }
  if (existsSync(f)) return Bun.file(f).json(); // stale beats nothing
  if (r.status !== 404) throw new Error(`${path}: HTTP ${r.status}`);
  return null;
}

async function talentLayout(c: Candidate): Promise<TalentGroupLayout[] | null> {
  const specIds = [...new Set(c.talents.flatMap((g) => g.trees.map((t) => t.specId)).filter((x): x is number => x != null))];
  if (!specIds.length) return null;
  const index = await staticJson("/data/wow/talent-tree/index", "index.json");
  const specs = index ? classSpecs(index, specIds[0]) : [];
  const trees = new Map<number, any>();
  for (const specId of specs.length ? specs.map((s) => s.specId) : specIds) {
    const treeId = index ? treeIdForSpec(index, specId) : null;
    if (treeId == null) continue;
    const body = await staticJson(`/data/wow/talent-tree/${treeId}/playable-specialization/${specId}`, `${treeId}-${specId}.json`);
    if (body) trees.set(specId, body);
  }
  if (!trees.size) return null;
  return c.talents.map((g) => ({ active: g.active, split: g.split, trees: layoutGroup(g, specs, trees) }));
}

async function enrichCandidate(c: Candidate): Promise<Candidate> {
  try { applyItemLevels(c, await resolveItemLevels(c.equipment.filter((e) => e.itemLevel == null).map((e) => e.id), levelDeps)); }
  catch (e) { console.error("candidate item levels:", String(e)); }
  try {
    c.talentTrees = await talentLayout(c);
    for (const g of c.talentTrees ?? []) for (const t of g.trees) for (const n of t.nodes) if (n.spellId) candidateSpellIds.add(n.spellId);
  } catch (e) { console.error("candidate talents:", String(e)); }
  return c;
}

/** `client`: the CF-Connecting-IP a fresh lookup is charged to (candidateLimit; every client counts, local included). */
async function loadCandidate(slug: string, client: string): Promise<CandidateEntry | "busy"> {
  const hit = candidates.get(slug);
  if (hit && Date.now() - hit.at < (hit.c ? CANDIDATE_TTL : CANDIDATE_MISS_TTL)) return hit;
  let p = candidateInflight.get(slug);
  if (!p) {
    if (!candidateLimit(client)) return hit ?? "busy";
    p = (async () => {
      const r = await fetchCandidate(slug, async (path) => {
        const res = await apiGet<unknown>(path, NS_PROFILE);
        return res.kind === "ok" ? { status: 200, body: res.body } : { status: res.status, body: null };
      });
      const e: CandidateEntry = { at: Date.now(), c: r.kind === "ok" ? await enrichCandidate(mapCandidate(slug, r.raw, itemInfo)) : null };
      for (const it of e.c?.equipment ?? []) if (it.id > 0) candidateItemIds.add(it.id);
      putBounded(candidates, slug, e);
      if (e.c) indexCandidate(e.c);
      return e;
    })().finally(() => candidateInflight.delete(slug));
    candidateInflight.set(slug, p);
  }
  return p;
}

// ---------- Character index (autocomplete) ----------
// Every successful lookup lands in the characters table, and the character's guild roster is fetched in the
// background when it wasn't in the last 24 h (one Blizzard call, never awaited by the page). /api/characters reads
// the table only: no upstream call per keystroke. roster-crawl.ts fills the rest nightly.
const rosterInflight = new Set<string>();
const profileGet = async (path: string) => {
  await throttle();
  const r = await apiGet<unknown>(path, NS_PROFILE);
  return r.kind === "ok" ? { status: 200, body: r.body } : { status: r.status, body: null };
};
function indexCandidate(c: Candidate) {
  const p = c.profile;
  try {
    upsertCharacters(writer, [{ slug: c.slug, name: p.name, surname: p.surname, level: p.level, classId: p.classId, raceId: p.raceId,
      faction: p.faction ? p.faction.toUpperCase() : null, guildSlug: p.guild?.slug ?? null, guildName: p.guild?.name ?? null }], "lookup");
  } catch (e) { console.error("character index:", String(e)); return; }
  if (classNamesNeeded(writer)) {
    (async () => { await throttle(); const r = await apiGet<unknown>("/data/wow/playable-class/index", NS_STATIC); if (r.kind === "ok") storeClassNames(writer, r.body); })()
      .catch((e) => console.error("class names:", String(e)));
  }
  const g = p.guild?.slug;
  if (!g || !/^[\p{L}\p{N}'-]{1,48}$/u.test(g) || rosterInflight.has(g) || guildIsFresh(writer, g, Date.now())) return;
  rosterInflight.add(g);
  refreshGuild(writer, g, profileGet).then(() => charCache.clear())
    .catch((e) => console.error(`roster ${g}:`, String(e))).finally(() => rosterInflight.delete(g));
}

// Short-lived cache of suggestion lists, separate from the heavy-endpoint LRU so typing can't evict those.
const charCache = new Map<string, { at: number; text: string }>();
const CHAR_TTL = 60_000;
function apiCharacters(u: URL): Response {
  const q = searchQuery(u.searchParams.get("q"));
  if (!q) return json({ error: "q: 2-40 letters (spaces, hyphens and apostrophes allowed)" }, 400);
  const lim = Math.max(1, Math.min(20, Math.floor(Number(u.searchParams.get("limit") ?? 10)) || 10));
  const key = `${q}|${lim}`;
  const hit = charCache.get(key);
  if (hit && Date.now() - hit.at < CHAR_TTL) return new Response(hit.text, { headers: { "Content-Type": "application/json" } });
  const text = JSON.stringify(searchCharacters(db, q, lim));
  charCache.set(key, { at: Date.now(), text });
  while (charCache.size > 500) charCache.delete(charCache.keys().next().value!);
  return new Response(text, { headers: { "Content-Type": "application/json" } });
}

async function apiCandidate(raw: string, req: Request): Promise<Response> {
  const slug = normalizeSlug(raw);
  if (!slug) return json({ error: "Enter a character as \"Name Surname\" (letters only)." }, 400);
  let e: CandidateEntry | "busy";
  try { e = await loadCandidate(slug, clientIp(req)); } catch (err) { console.error("candidate:", String(err)); return json({ error: "Blizzard's profile API didn't answer; try again shortly." }, 502); }
  if (e === "busy") return json({ error: "Too many new lookups this hour; try again later." }, 429);
  if (!e.c) return json({ error: "not found", slug }, 404);
  const { media, ...rest } = e.c;
  // Added per response, not cached with the profile, so a fresh import-sources.ts run shows up at once.
  const sources = loadItemSources(db, rest.equipment.map((x) => x.id));
  const equipment = rest.equipment.map((x) => ({ ...x, source: describeSource(x.id, sources.get(x.id) ?? []) }));
  return json({ ...rest, equipment, fetchedAt: new Date(e.at).toISOString(), media: media.map((m) => m.key) });
}

async function apiCandidateWcl(raw: string, req: Request): Promise<Response> {
  const slug = normalizeSlug(raw);
  if (!slug) return json({ error: "bad character" }, 400);
  const e = candidates.get(slug); // only for a character this server has already looked up
  if (!e?.c) return json({ error: "look the character up first" }, 404);
  const region = cfg.wcl?.region ?? "us";
  const serverSlug = cfg.wcl?.serverSlug ?? (e.c.profile.ruleset ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  // WCL names Forever characters "Name Surname" (e.g. "Testy Testerson" on pvp/us).
  const fullName = [e.c.profile.name, e.c.profile.surname].filter(Boolean).join(" ");
  const who = { name: fullName, serverSlug: serverSlug || "unknown", region };
  const key = `${who.name}|${who.serverSlug}|${region}`;
  const hit = wclCache.get(key);
  let r: WclResult;
  if (hit && Date.now() - hit.at < (hit.r.status === "error" ? 5 * 60_000 : WCL_TTL)) r = hit.r;
  else {
    // A fresh lookup spends Warcraft Logs points: on the shared copy, per client and overall (wclLimit).
    if (!wclLimit(clientIp(req))) return json({ error: "Too many Warcraft Logs lookups this hour; try again later." }, 429);
    r = await wclLookup(who);
    if (r.observations?.length) {
      try { saveObservations(writer, r.observations); } catch (err) { console.error("boss-median obs:", String(err)); }
    }
    if (r.status !== "not-configured") putBounded(wclCache, key, { at: Date.now(), r });
  }
  return json(withRaidWeek(r, e.c.talents));
}

/** Weekly reset times the events table knows ("Weekly reset" rows and recurring rules) over the last 8 days. */
function knownResets(now: number): number[] {
  const events = loadEvents(db) as Ev[];
  return expand(events, loadRules(db, events), now - 8 * DAY, now)
    .filter((o) => /weekly reset/i.test(o.title)).map((o) => Date.parse(o.starts_at));
}

/** Adds what depends on "now" (computed per request, not cached): lockout per raid against the current weekly reset,
 *  and the metric the page opens on (from the active talent spec). */
function withRaidWeek(r: WclResult, talents: { active: boolean; trees: { name: string; points: number }[] }[]) {
  const now = Date.now();
  const reset = currentWeeklyReset(now, knownResets(now));
  const active = talents.find((g) => g.active)?.trees.slice().sort((a, b) => b.points - a.points)[0];
  const activeSpec = active && active.points > 0 ? active.name : null;
  // Per-boss medians from the parses every lookup has seen (lib/boss-median.ts); read per response so they sharpen
  // as guildies scout. DPS/HPS against the same spec, kill time against all seen kills.
  const med = loadMedians(db);
  const zones = r.zones.map((z) => ({ ...z, encounters: z.encounters.map((e) => {
    const a = med.amount(e.id, z.metric, e.spec), k = med.kill(e.id);
    return { ...e, amountMedian: a?.median ?? null, amountBand: medianBand(e.bestAmount, a?.median, false), amountRows: a?.points ?? null,
      killMedianMs: k?.median ?? null, killBand: medianBand(e.fastestMs, k?.median, true), killRows: k?.kills ?? null };
  }) }));
  const { observations: _obs, ...rest } = r;
  return {
    ...rest,
    zones,
    reset: { at: new Date(reset.at).toISOString(), source: reset.source },
    raids: r.runs.map((x) => ({ zoneId: x.zoneId, zoneName: x.zoneName, lastRun: x.lastRun, lockout: lockoutStatus(x, reset.at) })),
    defaultMetric: defaultMetric(r.zones, activeSpec),
    activeSpec,
  };
}

const MEDIA_KEYS: Record<string, string> = { avatar: "avatar", main: "main-raw" };
async function serveCandidateMedia(rawSlug: string, which: string): Promise<Response> {
  const notFound = () => new Response(Bun.file(join(WEB, "placeholder.svg")), { status: 404, headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" } });
  const slug = normalizeSlug(rawSlug), key = MEDIA_KEYS[which];
  if (!slug || !key) return notFound();
  const c = candidates.get(slug)?.c;
  const asset = c?.media.find((m) => m.key === key);
  if (!c || !asset || !isRenderUrl(asset.url) || !Number.isInteger(c.profile.id)) return notFound();
  const ext = asset.url.endsWith(".png") ? "png" : "jpg";
  const file = join(CANDIDATE_MEDIA, `${c.profile.id}-${key}.${ext}`);
  const headers = { "Content-Type": ext === "png" ? "image/png" : "image/jpeg", "Cache-Control": "private, max-age=3600" };
  if (existsSync(file) && Date.now() - statSync(file).mtimeMs < MEDIA_TTL) return new Response(Bun.file(file), { headers });
  try {
    await throttle();
    const img = await fetch(asset.url, { redirect: "error", signal: AbortSignal.timeout(20_000) });
    const type = img.headers.get("content-type") ?? "";
    if (!img.ok || !type.startsWith("image/")) throw new Error(`render ${key}: HTTP ${img.status} ${type}`);
    const buf = await img.arrayBuffer();
    if (buf.byteLength > 8 * 1024 * 1024) throw new Error(`render ${key}: too large`);
    mkdirSync(CANDIDATE_MEDIA, { recursive: true });
    await Bun.write(file, buf);
    return new Response(Bun.file(file), { headers });
  } catch (e) {
    console.error(String(e));
    return existsSync(file) ? new Response(Bun.file(file), { headers }) : notFound(); // stale beats nothing
  }
}

// Writes must be JSON from an allowed origin: a cross-site form can't send a Content-Type of exactly application/json
// without a preflight (text/plain;x=application/json is CORS-safelisted, so the MIME type is parsed, not substring-
// matched), and a foreign or unparsable Origin is refused outright. The Origin must be one of the same fixed hosts the
// Host allowlist accepts (allowedHosts()), never a request header such as X-Forwarded-Host, which a DNS-rebinding page
// (same-origin from the browser's view) could set freely. The server is bound to 127.0.0.1 regardless.
function guardWrite(req: Request): Response | null {
  const origin = req.headers.get("origin");
  if (origin) {
    let host: string | null = null;
    try { host = new URL(origin).host.toLowerCase(); } catch { /* "null" (sandboxed frame) or garbage */ }
    if (!host || !allowedHosts().has(host)) return json({ error: "cross-origin write refused" }, 403);
  }
  const mime = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (mime !== "application/json") return json({ error: "expected application/json" }, 415);
  return null;
}

/**
 * Market dashboard: market_hourly over the last `days` (default 7, max 90), 24h totals and changes, category
 * shares, the CPI basket priced at the latest point, and event occurrences in range. Grey and suspect excluded.
 */
const marketMax = () => (db.query("SELECT MAX(market_at) AS t FROM market_hourly").get() as { t: string | null }).t ?? "";
function apiMarket(u: URL) {
  const days = Math.min(90, Math.max(1, num(u.searchParams.get("days"), 7)));
  const lastAt = (db.query("SELECT MAX(market_at) AS t FROM market_hourly WHERE house_id = ?").get(HOUSE) as { t: string | null }).t;
  const end = lastAt ? Date.parse(lastAt) : Date.now();
  const since = new Date(end - 2 * days * DAY - HOUR).toISOString(); // 2 windows loaded so the window's changes have a baseline
  const all = loadMarket(db, HOUSE, since);
  const from = end - days * DAY;
  const series = all.filter((p) => Date.parse(p.at) >= from).map(({ breakdown: _b, ...p }) => p);
  const sum = marketSummary(all, days * DAY);
  const last = all.at(-1);
  const prices = last?.breakdown.basketPrices ?? {};
  const name = db.prepare("SELECT name, quality FROM items WHERE item_id = ?");
  const basket = loadBasket(db, HOUSE).map((b) => {
    const it = name.get(b.item_id) as { name: string; quality: number | null } | null;
    const price = prices[b.item_id] ?? null;
    return { item_id: b.item_id, name: it?.name ?? `item ${b.item_id}`, quality: it?.quality ?? 1, weight: +b.weight.toFixed(4), base: b.base_price, baseAt: b.base_at,
      price, pct: price == null ? null : +(((price - b.base_price) / b.base_price) * 100).toFixed(1) };
  });
  const events = loadEvents(db) as Ev[];
  const t0 = series.length ? Date.parse(series[0].at) : from;
  return { days, series, latest: sum.latest, change24h: sum.change24h, window: sum.window, categories: sum.categories, tradeGoods: sum.tradeGoods, basket,
    events: expand(events, loadRules(db, events), t0, end + DAY) };
}

// ---------- Static files ----------
// The front end is bundled in memory: web/main.js and its imports become one minified
// /assets/app-<hash>.js, and the stylesheets index.html links become one /assets/app-<hash>.css (in link
// order). Hashed names never change content, so they are cached immutable: a reload sends index.html and
// the API calls, nothing else (it used to revalidate ~35 module/CSS files). index.html stays no-cache and
// the bundle is rebuilt whenever a file under web/ changes, so an edit shows on the next load with no
// build step to forget. If the build fails, index.html falls back to the unbundled modules (with a
// <link rel="modulepreload"> per web/**/*.js) so the UI keeps working while the error is in the log.
// Other files keep no-cache + a content ETag (a bodiless 304 on revalidation). Bodies (and their gzip)
// are held in memory, keyed by mtime + size so an edit on disk is picked up at once.
type StaticEntry = { stamp: string; etag: string; type: string; body: Body | Uint8Array };
const staticCache = new Map<string, StaticEntry>();
const webFiles = () => (readdirSync(WEB, { recursive: true }) as string[]).map((f) => f.split(sep).join("/"));
function modulePreloads(): string {
  const files = webFiles().filter((f) => f.endsWith(".js")).map((f) => "/" + f).sort();
  return files.filter((f) => f !== "/main.js").map((f) => `<link rel="modulepreload" href="${f}">`).join("\n");
}
const hashed = new Map<string, StaticEntry>(); // "assets/app-<hash>.js" -> body; the last few builds stay servable
let bundle: { stamp: string; index: Promise<string | null> } | null = null;
const webStamp = () => webFiles().filter((f) => /\.(js|css|html)$/.test(f)).sort()
  .map((f) => { const s = statSync(join(WEB, f)); return `${f}:${s.size}:${s.mtimeMs}`; }).join("|");
async function buildBundle(): Promise<string | null> {
  try {
    const r = await Bun.build({ entrypoints: [join(WEB, "main.js")], target: "browser", minify: true });
    if (!r.success || r.outputs.length !== 1) throw new AggregateError(r.logs, "bun build failed");
    const js = await r.outputs[0].text();
    const html = await Bun.file(join(WEB, "index.html")).text();
    const LINK = /[ \t]*<link rel="stylesheet" href="\/([^"]+)">\n?/g;
    const css = (await Promise.all([...html.matchAll(LINK)].map((m) => Bun.file(join(WEB, m[1])).text()))).join("\n");
    const put = (ext: string, text: string, type: string) => {
      const etag = Bun.hash(text).toString(36), name = `assets/app-${etag}.${ext}`;
      hashed.delete(name); // re-insert: Map order is the eviction order
      hashed.set(name, { stamp: etag, etag: `"${etag}"`, type, body: { text } });
      return "/" + name;
    };
    const jsName = put("js", js, "text/javascript;charset=utf-8"), cssName = put("css", css, "text/css;charset=utf-8");
    while (hashed.size > 12) hashed.delete(hashed.keys().next().value!);
    const index = html.replace(LINK, "").replace("</head>", `<link rel="stylesheet" href="${cssName}">\n</head>`)
      .replace(`<script type="module" src="/main.js">`, `<script type="module" src="${jsName}">`);
    console.log(`bundled web/: ${jsName} (${(js.length / 1024).toFixed(0)} KB), ${cssName} (${(css.length / 1024).toFixed(0)} KB)`);
    return index;
  } catch (e) {
    console.error("bundle failed; serving unbundled modules:", e);
    return null;
  }
}
function bundledIndex(): Promise<string | null> {
  const stamp = webStamp();
  if (bundle?.stamp !== stamp) bundle = { stamp, index: buildBundle() };
  return bundle.index;
}
async function serveStatic(req: Request, rel: string): Promise<Response | null> {
  if (rel.startsWith("assets/")) {
    const e = hashed.get(rel);
    if (!e) return new Response("not found", { status: 404, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
    return sendBody(req, e.body as Body, { "Content-Type": e.type, "Cache-Control": "public, max-age=31536000, immutable", ETag: e.etag });
  }
  const f = Bun.file(join(WEB, rel));
  if (!(await f.exists())) return null;
  const isIndex = rel === "index.html";
  const built = isIndex ? await bundledIndex() : null;
  const preloads = isIndex && built == null ? modulePreloads() : "";
  const exeSha = isIndex ? updaterExe()?.sha ?? "" : "";
  const stamp = `${f.size}:${f.lastModified}:${preloads.length}:${exeSha}:${built ?? ""}`;
  let e = staticCache.get(rel);
  if (!e || e.stamp !== stamp) {
    const type = f.type || "application/octet-stream";
    let bytes = new Uint8Array(await f.arrayBuffer());
    if (isIndex) bytes = new TextEncoder().encode((built ?? new TextDecoder().decode(bytes).replace(`<script type="module" src="/main.js">`, `${preloads}\n<script type="module" src="/main.js">`))
      .replace(/<html(\s|>)/, PUBLIC ? `<html class="readonly"$1` : "<html$1") // read-only copy: CSS hides every write control
      // The updater exe's sha256, computed here from the file being served, so players can check the download.
      .replace("<!--updater-sha256-->", /^[0-9a-f]{64}$/.test(exeSha) ? ` <span class="sha" title="sha256 of ForeverAH-Updater.exe">sha256 <code>${exeSha}</code></span>` : ""));
    const etag = `"${Bun.hash(bytes).toString(36)}"`;
    e = { stamp, etag, type, body: COMPRESSIBLE.test(type) ? { text: new TextDecoder().decode(bytes) } : bytes };
    staticCache.set(rel, e);
  }
  const headers = { "Content-Type": e.type, "Cache-Control": "no-cache", ETag: e.etag };
  const inm = req.headers.get("if-none-match");
  if (inm && inm.split(",").some((t) => t.trim().replace(/^W\//, "") === e.etag)) return new Response(null, { status: 304, headers });
  return e.body instanceof Uint8Array ? new Response(e.body, { headers }) : sendBody(req, e.body, headers);
}

// ---------- Server ----------
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(values.port),
  idleTimeout: 60, // icon lookups queue at 5/s
  development: false, // never Bun's HTML error page (it shows source and the home path)
  error(e) { console.error(e); return new Response(JSON.stringify({ error: "internal error" }), { status: 500, headers: { "Content-Type": "application/json" } }); },
  async fetch(req) {
    const t0 = performance.now();
    // Decode ONCE and authorize on exactly what route() will match (a raw-path check let /api/%77atch
    // through). A malformed escape is a 400 here, never a thrown URIError.
    const raw = new URL(req.url).pathname;
    let path: string;
    try { path = decodeURIComponent(raw); } catch { path = ""; }
    let res: Response;
    let authed = false;
    if (!hostAllowed(req)) res = json({ error: "unknown host" }, 421); // DNS-rebinding guard (allowedHosts())
    else if (!PUBLIC) res = await route(req);
    else if (!path) res = json({ error: "bad path" }, 400);
    else if (path === "/login") res = await gate!.login(req);
    else if (path === "/logout") res = gate!.logout(req);
    else res = gate!.check(req)
      ?? ((authed = true), req.method !== "GET" && req.method !== "HEAD" && !(req.method === "POST" && path === "/api/feedback") ? json({ error: "read-only copy" }, 403)
        : PRIVATE_API.test(path.toLowerCase().replace(/\/{2,}/g, "/")) ? json({ error: "not available on the shared copy" }, 404)
        : await route(req));
    res = await gzipOut(req, res);
    // Hardening headers on both copies (the private one has the write controls, so it needs them as much).
    const h = new Headers(res.headers);
    h.set("X-Frame-Options", "DENY"); h.set("X-Content-Type-Options", "nosniff"); h.set("Referrer-Policy", "same-origin");
    h.set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://nether.wowhead.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    if (PUBLIC) {
      h.set("X-Robots-Tag", "noindex, nofollow"); h.set("Strict-Transport-Security", "max-age=31536000");
      logAccess(req, raw, res.status, authed, performance.now() - t0);
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  },
});
console.log(`wow-forever-ah UI: http://${server.hostname}:${server.port}/`);

async function route(req: Request): Promise<Response> {
  const u = new URL(req.url);
  let path: string;
  try { path = decodeURIComponent(u.pathname); } catch { return json({ error: "bad path" }, 400); }
  try {
    if (path === "/api/meta" || path === "/api/status") return json(apiMeta());
    if (path === "/api/index") return sendBody(req, dbCached("index", apiIndex));
    // Heavy endpoints: computed from (and cached under) the canonical query; guest misses spend the recompute budget.
    const heavy = (name: string, spec: Record<string, Param>, fn: (c: URL) => unknown, budget = true) => {
      const c = canonicalQuery(u, spec);
      return sendBody(req, cached(name, c, () => fn(c), budget ? req : undefined));
    };
    if (path === "/api/rank") return heavy("rank", QUERY_PARAMS.rank, apiRank);
    if (path === "/api/zones") return sendBody(req, dbCached("zones", apiZones));
    if (path === "/api/movers") return heavy("movers", QUERY_PARAMS.movers, apiMovers);
    // Crafting's expensive part (crafting()) is cached per flag combination, so a filtered miss is cheap: no budget.
    if (path === "/api/crafting") return heavy("crafting", QUERY_PARAMS.crafting, apiCrafting, false);
    if (path === "/api/market") return heavy(`market@${marketMax()}`, QUERY_PARAMS.market, apiMarket); // keyed by the newest point too: market_hourly lands after the snapshot
    if (path === "/api/icons") return json(apiIconStats());
    if (path === "/api/cadence") return json(cadence(db, HOUSE));
    const BUSY = () => json({ error: "Too many lookups this hour; try again later." }, 429);
    if (path === "/api/events") {
      if (req.method === "GET") return u.searchParams.has("from") || u.searchParams.has("to") ? (withinBudget(lookupLimit, req) ? json(apiEvents(u)) : BUSY()) : json(apiEvents(u));
      if (req.method === "POST") {
        const bad = guardWrite(req); if (bad) return bad;
        try {
          const body = await req.json() as Parameters<typeof addEvent>[1] & { recur?: string | null; until?: string | null };
          if (body.recur && body.recur !== "weekly") throw new Error("recur must be weekly");
          const until = body.recur && body.until ? parseWhen(String(body.until)) : null;
          const id = writer.transaction(() => { const id = addEvent(writer, body); if (body.recur) setRecur(writer, id, body.recur, until); return id; })();
          return json({ id, recur: body.recur ?? null, until }, 201);
        } catch (e) { return json({ error: String((e as Error).message ?? e) }, 400); }
      }
      return json({ error: "method not allowed" }, 405);
    }
    if (path === "/api/movers/gone") return heavy("gone", QUERY_PARAMS.gone, apiGone);
    if (path === "/api/watch") {
      if (req.method === "GET") return json(apiWatch());
      if (req.method === "POST") {
        const bad = guardWrite(req); if (bad) return bad;
        try { addWatch(writer, (await req.json()) as WatchInput); return json({ ok: true }); } // addWatch validates
        catch (e) { return json({ error: String((e as Error).message ?? e) }, 400); }
      }
      return json({ error: "method not allowed" }, 405);
    }
    const wm = path.match(/^\/api\/watch\/(\d+)$/);
    if (wm) {
      if (req.method !== "DELETE") return json({ error: "method not allowed" }, 405);
      const bad = guardWrite(req); if (bad) return bad;
      return json({ ok: true, removed: removeWatch(writer, Number(wm[1])) });
    }
    if (path === "/api/runs") {
      if (req.method === "GET") return json({ rows: listRuns(db, u.searchParams.get("source") || null, 50) });
      if (req.method === "POST") {
        const bad = guardWrite(req); if (bad) return bad;
        try {
          const r = logRun(writer, (await req.json()) as RunInput, { jsonl: join(DATA, "runs.jsonl") });
          lru.clear(); // own-log pace changes the ranking
          return json(r);
        } catch (e) { return json({ error: String((e as Error).message ?? e) }, 400); }
      }
      return json({ error: "method not allowed" }, 405);
    }
    if (path === "/api/feedback") {
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
      const bad = guardWrite(req); if (bad) return bad;
      if (!feedbackLimit(clientIp(req))) return json({ error: "That's a lot of feedback this hour; try again later." }, 429);
      let body: unknown;
      try { body = await req.json(); } catch { return json({ error: "bad request" }, 400); }
      const f = parseFeedback(body);
      if ("error" in f) return json(f, 400);
      try { saveFeedback(writer, f, PUBLIC ? "guild" : "private"); } catch (e) { console.error("feedback:", String(e)); return json({ error: "Couldn't save it; try again shortly." }, 500); }
      return json({ ok: true });
    }
    if (path === "/api/dungeon-time") {
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
      const bad = guardWrite(req); if (bad) return bad;
      try {
        const body = (await req.json()) as { dungeon?: unknown; minutes?: unknown };
        const r = setClearTime(writer, body?.dungeon, body?.minutes);
        lru.clear(); // clear time changes the ranking
        return json(r);
      } catch (e) { return json({ error: String((e as Error).message ?? e) }, 400); }
    }
    let ev = path.match(/^\/api\/events\/(\d+)$/);
    if (ev) {
      if (req.method !== "DELETE") return json({ error: "method not allowed" }, 405);
      const bad = guardWrite(req); if (bad) return bad;
      const gone = removeEvent(writer, Number(ev[1]));
      if (gone) clearRecur(writer, Number(ev[1]));
      return gone ? json({ ok: true }) : json({ error: "unknown event" }, 404);
    }
    ev = path.match(/^\/api\/sell\/(\d+)$/);
    if (ev) return withinBudget(lookupLimit, req) ? json(apiSell(Number(ev[1]), num(u.searchParams.get("qty"), 1))) : BUSY();
    let m = path.match(/^\/api\/item\/(\d+)\/heatmap$/);
    if (m) return withinBudget(lookupLimit, req) ? json(itemHeatmap(db, HOUSE, Number(m[1]))) : BUSY();
    m = path.match(/^\/api\/item\/(\d+)$/);
    if (m) { if (!withinBudget(lookupLimit, req)) return BUSY(); const r = apiItem(Number(m[1]), flagsOf(u)); return r ? json(r) : json({ error: "unknown item" }, 404); }
    if (path.startsWith("/api/mob/")) { if (!withinBudget(lookupLimit, req)) return BUSY(); const r = apiMob(path.slice("/api/mob/".length)); return r ? json(r) : json({ error: "unknown source" }, 404); }
    m = path.match(/^\/api\/tooltip\/(\d+)$/);
    if (m) return apiTooltip(Number(m[1]));
    m = path.match(/^\/icons\/(\d{1,9})\.jpg$/);
    if (m) return serveIcon(Number(m[1]));
    m = path.match(/^\/icons\/spell\/(\d{1,9})\.jpg$/);
    if (m) return serveSpellIcon(Number(m[1]));
    if (path.startsWith("/icons/")) return new Response(Bun.file(join(WEB, "placeholder.svg")), { status: 404, headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" } });
    if (path === "/api/characters") {
      if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "method not allowed" }, 405);
      return apiCharacters(u);
    }
    // Candidate scouting: read-only, GET only (the shared copy refuses every other method before route()).
    m = path.match(/^\/api\/candidate\/([^/]*)(\/wcl)?$/);
    if (m || path.startsWith("/api/candidate/")) {
      if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "method not allowed" }, 405);
      if (!m) return json({ error: "Enter a character as \"Name Surname\" (letters only)." }, 400);
      return m[2] ? apiCandidateWcl(m[1], req) : apiCandidate(m[1], req);
    }
    if (path.startsWith("/candidate-media/")) {
      m = path.match(/^\/candidate-media\/([^/]+)\/(avatar|main)$/);
      return serveCandidateMedia(m?.[1] ?? "", m?.[2] ?? ""); // anything else under the prefix is a 404 image
    }
    if (ADDON_PATHS.has(path)) {
      if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "method not allowed" }, 405);
      return serveAddon(req, path);
    }
    if (path.startsWith("/api/")) return json({ error: "not found" }, 404);
    // Static files; anything unknown falls back to the SPA shell.
    const rel = path === "/" ? "index.html" : path.slice(1);
    if (!rel.includes("..")) {
      const r = await serveStatic(req, rel);
      if (r) return r;
    }
    return (await serveStatic(req, "index.html"))!;
  } catch (e) {
    if (e instanceof Busy) return json({ error: "Too many uncommon views this hour; the usual views still work. Try again later." }, 429);
    console.error(e);
    // Guests get no exception text (it can carry SQL, paths or upstream URLs); the log has the real one.
    return json({ error: PUBLIC ? "internal error" : String(e) }, 500);
  }
}

// ---------- Addon download ----------
// /addon/ForeverAH.zip: the ForeverAH addon with prices fresh from the database (docs/addon.md), on both copies (a GET,
// so the guild copy serves it behind the gate). Cached beside the database and rebuilt on request, by a
// subprocess (addon-package.ts, ~1s) whenever a newer auction-house snapshot exists, so a build never blocks this server. A stale build waits up to ADDON_WAIT_MS for
// the rebuild, then is served as-is while the rebuild finishes in the background.
// The same build writes /addon/Data.lua (just the prices) and /addon/version.json (hashes of both), the desktop
// updater's lean path: it checks version.json hourly and downloads Data.lua (or the zip, when the code changed) only
// when its hash differs. Every file carries a strong ETag (its sha256) and answers If-None-Match with a 304.
// /addon/ForeverAH-Updater.exe is the updater itself: built by `bun run build:updater` into dist/ (it changes with the
// code, not the prices, so it is not rebuilt per request or per hour) and served from there.
const ADDON_OUT = join(DATA, "addon");
const ADDON_ZIP = join(ADDON_OUT, "ForeverAH.zip");
const ADDON_VERSION = join(ADDON_OUT, "version.json");
const ADDON_MAX_AGE_MS = 60 * 60_000;
const ADDON_WAIT_MS = 5_000;
const addonZip = fileCache(ADDON_ZIP), addonData = fileCache(join(ADDON_OUT, "Data.lua")), addonVersionFile = fileCache(ADDON_VERSION);
const updaterExe = fileCache(join(import.meta.dir, "dist", "ForeverAH-Updater.exe"), { stream: true });
let addonBuild: Promise<boolean> | null = null;
function rebuildAddon(): Promise<boolean> {
  addonBuild ??= (async () => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "addon-package.ts"), "--db", DB_PATH, "--out", ADDON_ZIP, "--no-tree"], { stdout: "ignore", stderr: "pipe" });
    const code = await proc.exited;
    if (code !== 0) console.error(`addon build failed (exit ${code}): ${(await new Response(proc.stderr).text()).slice(0, 500)}`);
    return code === 0;
  })().finally(() => { addonBuild = null; });
  return addonBuild;
}
// Freshness is keyed on version.json, written last by the build (a data/addon/ from before it existed counts as missing).
// Stale = an auction-house snapshot landed after the last build, so prices reach players on the first updater check
// after each snapshot instead of up to an hour later (players saw "prices 2h old": the old rule rebuilt only when the
// build itself was over an hour old). ADDON_MAX_AGE_MS stays as a backstop for code-only changes.
const addonBuiltAt = () => { try { return statSync(ADDON_VERSION).mtimeMs; } catch { return null; } };
const latestSnapshotAt = () => {
  const r = db.query("SELECT MAX(fetched_at) AS t FROM snapshots WHERE house_id = ?").get(HOUSE) as { t: string | null };
  return r.t ? Date.parse(r.t) : 0;
};
async function freshAddon(): Promise<boolean> {
  const built = addonBuiltAt();
  if (built == null) await rebuildAddon();
  else if (latestSnapshotAt() > built || Date.now() - built > ADDON_MAX_AGE_MS) await Promise.race([rebuildAddon(), Bun.sleep(ADDON_WAIT_MS)]);
  return addonBuiltAt() != null;
}
const addonMissing = () => json({ error: "The addon download isn't available right now; try again shortly." }, 503);
async function serveAddon(req: Request, path: string): Promise<Response> {
  if (path === "/addon/ForeverAH-Updater.exe") {
    const f = updaterExe();
    if (!f) return json({ error: "The updater isn't built on this server yet." }, 404);
    return sendCached(req, f, { "Content-Type": "application/vnd.microsoft.portable-executable", "Content-Disposition": 'attachment; filename="ForeverAH-Updater.exe"' });
  }
  if (!(await freshAddon())) return addonMissing();
  const f = path === "/addon/ForeverAH.zip" ? addonZip() : path === "/addon/Data.lua" ? addonData() : addonVersionFile();
  if (!f) return addonMissing();
  if (path === "/addon/ForeverAH.zip") return sendCached(req, f, { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="ForeverAH.zip"' });
  if (path === "/addon/Data.lua") return sendCached(req, f, { "Content-Type": "text/plain; charset=utf-8" }, { gzip: true });
  return sendCached(req, f, { "Content-Type": "application/json" });
}

// ---------- Prewarm ----------
// Each new snapshot (hourly) invalidates every cache, and the rebuild costs ~1s. Rather than charge that to
// the first visitor, rebuild the default view of each page as soon as the snapshot is seen (and at startup),
// through the normal request path, so the cached bodies are exactly what the pages fetch.
const PREWARM = [
  "/api/status", "/api/watch", "/api/rank?minKills=30&top=100", "/api/crafting?top=200",
  "/api/movers?vs=24h&minListings=5&minPrice=5000&flag=all&limit=200", "/api/movers?vs=24h&minListings=1&minPrice=5000&flag=all&limit=1000",
  "/api/movers/gone?hours=24&minListings=3", "/api/market?days=7", "/api/events", "/api/index",
];
let warmedStamp = "", warming = false;
async function prewarm() {
  const stamp = dbStamp(); // same key the response caches use, so any change that empties them is rewarmed
  if (warming || stamp === warmedStamp) return;
  warming = true;
  try {
    // Straight into route(), not over HTTP: in --public mode a fetch would be stopped at the login gate (401)
    // and nothing would be warmed.
    for (const p of PREWARM) await (await route(new Request(`http://127.0.0.1:${server.port}${p}`))).arrayBuffer();
    warmedStamp = stamp;
  } catch (e) { console.error("prewarm:", String(e)); }
  finally { warming = false; }
}
if (!values["no-prewarm"]) {
  setTimeout(prewarm, 250);
  setInterval(prewarm, 30_000);
}
