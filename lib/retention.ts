// Rolling-window retention for raw price history (retention.ts is the CLI). Order of operations, each step
// verified before the next, and nothing deleted unless every step passed:
//   1. catch up and check the existing rollups (item_how / item_daily via rollup_done, market_hourly)
//   2. build the 2-hour rollup (item_2h) for the snapshots leaving the window, check it against raw
//   3. append raw rows to monthly archive files, verify locally, upload as .part, verify the far side
//      (sha256, quick_check, row counts read by sqlite there), promote
//   4. only then move the raw floor and delete; prune item_2h / item_daily past their own windows
// The audit below (READERS) is the source of the window sizes; docs/data-model.md renders it.
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database as Sqlite } from "bun:sqlite";
import { sha256File, type ArchiveTarget } from "./archive";
import { BUCKET_FLOOR_KEY, BUCKET_H, bucketKey, bucketOf, DAILY_FLOOR_KEY, floorOf, RAW_FLOOR_KEY, rawFloor, rollupBuckets, setFloor } from "./history";
import { rollup } from "./rollup";
import { HISTORY_DAYS } from "./timing";
import { localDayStart, DAY } from "./time";
import { hasTable } from "./db";

// ---------- audit ----------
/** raw: reads item_prices only, so its lookback must fit the raw window. tiered: raw inside the window, rollups
 *  before it (lib/history.ts). rollup: reads a rollup that is never pruned. kept: tables retention never touches. */
export type Source = "raw" | "tiered" | "rollup" | "kept";
export type Reader = { name: string; where: string; reads: string; lookbackDays: number | "all"; resolution: string; source: Source };

const D8 = 8 + 2 / 24; // 7-day window ending at an as-of up to ~24h (+ publish slack) back, or an 8-day sample load

export const READERS: Reader[] = [
  { name: "Item page chart", where: "serve.ts apiItem -> history.itemHistory", reads: "item_prices, item_2h, item_daily", lookbackDays: "all", resolution: "per snapshot; 2h then 1d before the raw floor", source: "tiered" },
  { name: "Item coverage note", where: "serve.ts coverage", reads: "chart history", lookbackDays: "all", resolution: "counts only", source: "tiered" },
  { name: "Best time to sell (weekProfile, timingAdvice)", where: "serve.ts apiSell -> signals.loadSamples", reads: "item_prices, item_2h", lookbackDays: HISTORY_DAYS, resolution: ">= 2 samples per 4h block per week: 2h buckets suffice", source: "tiered" },
  { name: "Forecast baseline (Phase 3)", where: "lib/forecast.ts naiveForecaster -> loadSamples", reads: "item_prices, item_2h", lookbackDays: 7, resolution: "per snapshot (2h before the floor)", source: "tiered" },
  { name: "backtest.ts", where: "backtest.ts", reads: "snapshots, loadSamples", lookbackDays: "all", resolution: "nearest sample within 1h of the horizon", source: "tiered" },
  { name: "Sell card (vsNormal, supplyShock, marketDepth)", where: "serve.ts apiSell", reads: "loadSamples", lookbackDays: 8, resolution: "per snapshot", source: "raw" },
  { name: "Movers flags, crafting sold/day (loadSamplesBulk)", where: "serve.ts loadBulk, lib/crafting.ts", reads: "item_prices", lookbackDays: 8, resolution: "per snapshot", source: "raw" },
  { name: "Farm rank pricing, 24h-ago comparison", where: "lib/rank.ts loadPricing, serve.ts prevBase", reads: "item_prices", lookbackDays: D8, resolution: "per snapshot", source: "raw" },
  { name: "Sparklines", where: "lib/sparkline.ts", reads: "item_prices", lookbackDays: D8, resolution: "per snapshot", source: "raw" },
  { name: "Movers (vs 24h / prev)", where: "serve.ts apiMovers", reads: "item_prices", lookbackDays: 1 + 2 / 24, resolution: "two snapshots", source: "raw" },
  { name: "Watchlist 24h base", where: "serve.ts apiWatch", reads: "item_prices", lookbackDays: 2, resolution: "per snapshot", source: "raw" },
  { name: "Gone from the AH", where: "lib/gone.ts", reads: "item_prices", lookbackDays: 1 + 2 / 24, resolution: "two snapshots", source: "raw" },
  { name: "Crafting prices, identify.ts, latest price", where: "lib/crafting.ts, identify.ts, serve.ts", reads: "item_prices", lookbackDays: 1 + 2 / 24, resolution: "latest snapshot as of", source: "raw" },
  { name: "Market rollup (incl. --full), basket", where: "lib/market.ts updateMarket, buildBasket", reads: "item_prices >= raw floor", lookbackDays: 1, resolution: "new snapshots + 24h trail; never older than the floor", source: "raw" },
  { name: "Daily / hour-of-week rollup", where: "lib/rollup.ts", reads: "item_prices of new snapshots", lookbackDays: 1, resolution: "new snapshots only; never older than the floor", source: "raw" },
  { name: "Sales estimate", where: "lib/store.ts", reads: "live_auctions (previous run, replaced every run)", lookbackDays: 0, resolution: "one run", source: "kept" },
  { name: "Hour-of-week heatmap", where: "lib/heatmap.ts", reads: "item_how (all-time sums)", lookbackDays: "all", resolution: "hour of week", source: "rollup" },
  { name: "Market dashboard", where: "serve.ts apiMarket -> market.loadMarket", reads: "market_hourly", lookbackDays: 90, resolution: "per market time", source: "rollup" },
  { name: "Search index, tooltip fill", where: "serve.ts apiIndex, tooltips.ts", reads: "item_prices, item_how", lookbackDays: "all", resolution: "distinct item ids", source: "tiered" },
  { name: "Cadence, staleness, If-Modified-Since, patch-watch", where: "lib/cadence.ts, lib/store.ts, snapshot.ts, patch-watch.ts", reads: "snapshots, fetch_log", lookbackDays: "all", resolution: "per fetch", source: "kept" },
];

export const MIN_RAW_DAYS = 30;
export const MARGIN_DAYS = 3;
export const DEFAULT_DAILY_DAYS = 180;

/** Longest lookback that must be served from raw rows, plus margin: the hard floor for --days. */
export function shortestSafeRawDays(readers: Reader[] = READERS): number {
  const bad = readers.filter((r) => r.source === "raw" && r.lookbackDays === "all");
  if (bad.length) throw new Error(`raw-only readers with unbounded lookback (move them to a rollup): ${bad.map((r) => r.name).join(", ")}`);
  const longest = Math.max(0, ...readers.filter((r) => r.source === "raw").map((r) => r.lookbackDays as number));
  return Math.ceil(longest + MARGIN_DAYS);
}

/** Raw retention window: max(30 days, longest raw lookback + margin). */
export const rawWindowDays = (readers: Reader[] = READERS) => Math.max(MIN_RAW_DAYS, shortestSafeRawDays(readers));

/** item_2h window: the longest tiered reader that needs intra-day resolution (best time to sell), plus a week. */
export const bucketWindowDays = (rawDays: number) => Math.max(rawDays, HISTORY_DAYS + 7);

// ---------- run ----------
export type Verifier = (target: ArchiveTarget, name: string, expect: Expect) => void;
export type Expect = { sha256: string; runIds: number[]; runRows: number; totals: { snapshots: number; itemPrices: number; itemDaily: number } };

export class VerifyError extends Error {}

const ARCHIVED_TABLES = ["snapshots", "item_prices", "item_daily"] as const;
const T = "COALESCE(market_at, fetched_at)";

/** Default far-side check on the uploaded .part: same bytes, intact, and the rows this run archived are there. */
export const verifyUpload: Verifier = (target, name, e) => {
  const part = `${name}.part`;
  const sha = target.sha256(part);
  if (sha !== e.sha256) throw new VerifyError(`${part}: sha256 ${sha.slice(0, 12)} != local ${e.sha256.slice(0, 12)}`);
  const qc = target.query(part, "PRAGMA quick_check");
  if (qc !== "ok") throw new VerifyError(`${part}: quick_check said ${qc.slice(0, 100)}`);
  const tot = target.query(part, "SELECT (SELECT COUNT(*) FROM snapshots), (SELECT COUNT(*) FROM item_prices), (SELECT COUNT(*) FROM item_daily)");
  const want = `${e.totals.snapshots}|${e.totals.itemPrices}|${e.totals.itemDaily}`;
  if (tot !== want) throw new VerifyError(`${part}: totals ${tot} != ${want}`);
  if (e.runIds.length) {
    const got = target.query(part, `SELECT COUNT(*) FROM item_prices WHERE snapshot_id IN (${e.runIds.join(",")})`);
    if (got !== String(e.runRows)) throw new VerifyError(`${part}: ${got} rows for this run's snapshots, expected ${e.runRows}`);
  }
};

export type RetentionOpts = {
  houseId: number;
  rawDays: number;
  bucketDays?: number;
  dailyDays?: number;
  target: ArchiveTarget;
  now?: number;
  dryRun?: boolean;
  verify?: Verifier;
  log?: (line: string) => void;
};

export type Candidate = { id: number; kind: string; t: string; marketAt: string | null; rows: number };
export type Plan = {
  cutoff: string; bucketCutoff: string; dailyCutoff: string; floorBefore: string;
  candidates: Candidate[]; rawRows: number; months: string[];
  dailyRows: number; bucketRowsToPrune: number;
};
export type RetentionResult = Plan & { bucketRows: number; deleted: { raw: number; daily: number; buckets: number }; archived: string[] };

const monthOf = (iso: string) => iso.slice(0, 7);
const fileOf = (month: string) => `raw-${month}.sqlite`;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function plan(db: Database, o: RetentionOpts): Plan {
  const now = o.now ?? Date.now();
  const bucketDays = Math.max(o.bucketDays ?? bucketWindowDays(o.rawDays), o.rawDays);
  const floorBefore = rawFloor(db);
  // Local midnight is a 2-hour bucket boundary, so no item_2h bucket straddles the floor.
  const cutoff = new Date(localDayStart(now - o.rawDays * DAY)).toISOString();
  const bucketCutoff = new Date(localDayStart(now - bucketDays * DAY)).toISOString();
  const dailyCutoff = isoDay(now - (o.dailyDays ?? DEFAULT_DAILY_DAYS) * DAY);
  const count = db.prepare("SELECT COUNT(*) AS n FROM item_prices WHERE snapshot_id = ?");
  const candidates = (db.query(`SELECT id, kind, ${T} AS t, market_at AS marketAt FROM snapshots WHERE house_id = ? AND ${T} < ? ORDER BY id`).all(o.houseId, cutoff) as Omit<Candidate, "rows">[])
    .map((s) => ({ ...s, rows: (count.get(s.id) as { n: number }).n })).filter((s) => s.rows > 0);
  const dailyRows = (db.query("SELECT COUNT(*) AS n FROM item_daily WHERE house_id = ? AND day < ?").get(o.houseId, dailyCutoff) as { n: number }).n;
  const bucketRowsToPrune = (db.query("SELECT COUNT(*) AS n FROM item_2h WHERE house_id = ? AND bucket < ?").get(o.houseId, bucketKey(Date.parse(bucketCutoff))) as { n: number }).n;
  const dailyMonths = (db.query("SELECT DISTINCT substr(day, 1, 7) AS m FROM item_daily WHERE house_id = ? AND day < ?").all(o.houseId, dailyCutoff) as { m: string }[]).map((r) => r.m);
  const months = [...new Set([...candidates.map((c) => monthOf(c.t)), ...dailyMonths])].sort();
  return { cutoff, bucketCutoff, dailyCutoff, floorBefore, candidates, rawRows: candidates.reduce((s, c) => s + c.rows, 0), months, dailyRows, bucketRowsToPrune };
}

/** Step 1: the existing rollups already cover every snapshot about to lose its raw rows. */
function checkRollups(db: Database, houseId: number, cands: Candidate[]) {
  rollup(db, houseId); // idempotent catch-up; snapshot.ts runs it every time anyway
  const done = db.prepare("SELECT 1 FROM rollup_done WHERE snapshot_id = ?");
  const missing = cands.filter((c) => c.marketAt && !done.get(c.id));
  if (missing.length) throw new VerifyError(`${missing.length} snapshot(s) not folded into item_how/item_daily (first id ${missing[0].id})`);
  const days = new Set(cands.filter((c) => c.marketAt).map((c) => `${c.kind}|${c.marketAt!.slice(0, 10)}`));
  const daily = db.prepare("SELECT 1 FROM item_daily WHERE house_id = ? AND kind = ? AND day = ? LIMIT 1");
  for (const d of days) { const [kind, day] = d.split("|"); if (!daily.get(houseId, kind, day)) throw new VerifyError(`item_daily has no rows for ${kind} ${day}`); }
  const hasMarket = hasTable(db, "market_hourly");
  const lastPoint = hasMarket ? (db.query("SELECT MAX(market_at) AS t FROM market_hourly WHERE house_id = ?").get(houseId) as { t: string | null }).t : null;
  const lastCand = cands.at(-1);
  if (lastCand && (!lastPoint || lastPoint < lastCand.t)) throw new VerifyError(`market_hourly ends at ${lastPoint ?? "nothing"}, before ${lastCand.t}: run bun market.ts first`);
}

/** Step 2: item_2h for the leaving snapshots, checked row-for-row against raw (items per bucket, samples). */
function buildBuckets(db: Database, houseId: number, cands: Candidate[]): number {
  const r = rollupBuckets(db, houseId, cands.map((c) => c.id));
  // Every member snapshot of a touched bucket is a candidate (the cutoff is a bucket boundary), so the
  // expected totals come from raw: one item_2h row per distinct (kind, bucket, item), samples = raw rows.
  const byKind = new Map<string, Map<number, number[]>>();
  for (const c of cands) {
    const b = bucketOf(Date.parse(c.t)), m = byKind.get(c.kind) ?? new Map<number, number[]>();
    m.set(b, [...(m.get(b) ?? []), c.id]); byKind.set(c.kind, m);
  }
  for (const [kind, buckets] of byKind) {
    const ids = [...buckets.values()].flat();
    let rows = 0, samples = 0;
    const distinct = db.prepare("SELECT COUNT(DISTINCT item_id) AS n, COUNT(*) AS s FROM item_prices WHERE snapshot_id IN (SELECT value FROM json_each(?))");
    for (const members of buckets.values()) { const d = distinct.get(JSON.stringify(members)) as { n: number; s: number }; rows += d.n; samples += d.s; }
    const got = db.query("SELECT COUNT(*) AS n, COALESCE(SUM(samples), 0) AS s FROM item_2h WHERE house_id = ? AND kind = ? AND bucket IN (SELECT value FROM json_each(?))")
      .get(houseId, kind, JSON.stringify([...buckets.keys()].map(bucketKey))) as { n: number; s: number };
    if (got.n !== rows || got.s !== samples) throw new VerifyError(`item_2h ${kind}: ${got.n} rows / ${got.s} samples, raw says ${rows} / ${samples} (${ids.length} snapshots)`);
  }
  return r.rows;
}

function cols(db: Database, table: string): string[] {
  return (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}

/** Step 3: append this month's rows to its archive file, verify here and on the target, promote. */
function archiveMonth(db: Database, o: RetentionOpts, p: Plan, month: string, work: string, verify: Verifier): void {
  const name = fileOf(month), local = join(work, name);
  const existed = o.target.fetch(name, local);
  const a = new Sqlite(local, { create: true });
  try {
    a.exec("PRAGMA journal_mode = DELETE");
    for (const t of ARCHIVED_TABLES) {
      const ddl = (db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) as { sql: string }).sql;
      a.exec(ddl.replace(/^CREATE TABLE /i, "CREATE TABLE IF NOT EXISTS "));
    }
  } finally { a.close(); }
  const ids = p.candidates.filter((c) => monthOf(c.t) === month).map((c) => c.id);
  const allSnapIds = (db.query(`SELECT id FROM snapshots WHERE house_id = ? AND ${T} < ? AND substr(${T}, 1, 7) = ?`).all(o.houseId, p.cutoff, month) as { id: number }[]).map((r) => r.id);
  const idJson = JSON.stringify(ids);
  db.query("ATTACH DATABASE ? AS arc").run(local);
  try {
    const sc = cols(db, "snapshots").join(", ");
    const ic = cols(db, "item_prices").join(", "), dc = cols(db, "item_daily").join(", ");
    db.transaction(() => {
      db.query(`INSERT OR IGNORE INTO arc.snapshots (${sc}) SELECT ${sc} FROM main.snapshots WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(allSnapIds));
      db.query(`INSERT OR IGNORE INTO arc.item_prices (${ic}) SELECT ${ic} FROM main.item_prices WHERE snapshot_id IN (SELECT value FROM json_each(?))`).run(idJson);
      db.query(`INSERT OR IGNORE INTO arc.item_daily (${dc}) SELECT ${dc} FROM main.item_daily WHERE house_id = ? AND day < ? AND substr(day, 1, 7) = ?`).run(o.houseId, p.dailyCutoff, month);
    })();
    // Local check: every leaving row is in the file (per snapshot), and so is every leaving daily row.
    const live = new Map((db.query("SELECT snapshot_id AS id, COUNT(*) AS n FROM main.item_prices WHERE snapshot_id IN (SELECT value FROM json_each(?)) GROUP BY snapshot_id").all(idJson) as { id: number; n: number }[]).map((r) => [r.id, r.n]));
    const arc = new Map((db.query("SELECT snapshot_id AS id, COUNT(*) AS n FROM arc.item_prices WHERE snapshot_id IN (SELECT value FROM json_each(?)) GROUP BY snapshot_id").all(idJson) as { id: number; n: number }[]).map((r) => [r.id, r.n]));
    for (const id of ids) if (arc.get(id) !== live.get(id)) throw new VerifyError(`${name}: snapshot ${id} has ${arc.get(id) ?? 0} archived rows, live has ${live.get(id)}`);
    const q = "SELECT COUNT(*) AS n FROM %s.item_daily WHERE house_id = ? AND day < ? AND substr(day, 1, 7) = ?";
    const dl = (db.query(q.replace("%s", "main")).get(o.houseId, p.dailyCutoff, month) as { n: number }).n;
    const da = (db.query(q.replace("%s", "arc")).get(o.houseId, p.dailyCutoff, month) as { n: number }).n;
    if (dl !== da) throw new VerifyError(`${name}: ${da} archived daily rows, live has ${dl}`);
  } finally { db.query("DETACH DATABASE arc").run(); }
  const c = new Sqlite(local, { readonly: true });
  const totals = c.query("SELECT (SELECT COUNT(*) FROM snapshots) AS snapshots, (SELECT COUNT(*) FROM item_prices) AS itemPrices, (SELECT COUNT(*) FROM item_daily) AS itemDaily").get() as Expect["totals"];
  c.close();
  const runRows = ids.reduce((s, id) => s + p.candidates.find((x) => x.id === id)!.rows, 0);
  o.target.upload(name, local);
  verify(o.target, name, { sha256: sha256File(local), runIds: ids, runRows, totals });
  o.target.promote(name);
  o.log?.(`archived ${name}${existed ? " (appended)" : ""}: ${ids.length} snapshots, ${runRows} rows; file ${totals.itemPrices} item_prices, ${totals.itemDaily} item_daily, ${(statSync(local).size / 1e6).toFixed(1)} MB`);
}

export function runRetention(db: Database, o: RetentionOpts): RetentionResult {
  const p = plan(db, o);
  const res: RetentionResult = { ...p, bucketRows: 0, deleted: { raw: 0, daily: 0, buckets: 0 }, archived: [] };
  if (o.dryRun) return res;
  const verify = o.verify ?? verifyUpload;
  let t = Date.now();
  const lap = (what: string) => { o.log?.(`${what} (${((Date.now() - t) / 1000).toFixed(1)} s)`); t = Date.now(); };
  if (p.candidates.length) {
    checkRollups(db, o.houseId, p.candidates);
    lap(`rollups checked: ${p.candidates.length} snapshots folded into item_how/item_daily, market_hourly caught up`);
    res.bucketRows = buildBuckets(db, o.houseId, p.candidates);
    lap(`item_2h built and checked against raw: ${res.bucketRows} rows`);
  }
  const work = mkdtempSync(join(tmpdir(), "ah-retention-"));
  try {
    for (const m of p.months) { archiveMonth(db, o, p, m, work, verify); res.archived.push(fileOf(m)); lap(`${fileOf(m)} uploaded, verified on ${o.target.label}, promoted`); }
  } finally { rmSync(work, { recursive: true, force: true }); }

  // Step 4. Everything leaving is archived and verified. Floor first: readers then take t < floor from item_2h
  // (already complete), so deleting in small transactions never shows them a gap, and a crash mid-way is
  // finished by the next run (its rows are already archived; INSERT OR IGNORE makes the re-archive a no-op).
  if (p.candidates.length && p.cutoff > p.floorBefore) setFloor(db, RAW_FLOOR_KEY, p.cutoff);
  const del = db.prepare("DELETE FROM item_prices WHERE snapshot_id = ?");
  for (const c of p.candidates) res.deleted.raw += db.transaction(() => del.run(c.id).changes)();
  if (p.dailyRows) {
    res.deleted.daily = db.transaction(() => db.query("DELETE FROM item_daily WHERE house_id = ? AND day < ?").run(o.houseId, p.dailyCutoff).changes)();
    if (p.dailyCutoff > floorOf(db, DAILY_FLOOR_KEY)) setFloor(db, DAILY_FLOOR_KEY, p.dailyCutoff);
  }
  // item_2h older than its window is derived data (the raw rows are in the archive): no copy needed.
  if (p.bucketRowsToPrune || (rawFloor(db) && p.bucketCutoff > floorOf(db, BUCKET_FLOOR_KEY))) {
    res.deleted.buckets = db.transaction(() => db.query("DELETE FROM item_2h WHERE house_id = ? AND bucket < ?").run(o.houseId, bucketKey(Date.parse(p.bucketCutoff))).changes)();
    if (p.bucketCutoff > floorOf(db, BUCKET_FLOOR_KEY)) setFloor(db, BUCKET_FLOOR_KEY, p.bucketCutoff);
  }
  if (p.candidates.length || p.dailyRows || res.deleted.buckets) lap(`deleted ${res.deleted.raw} raw, ${res.deleted.daily} daily, ${res.deleted.buckets} item_2h rows`);
  return res;
}

// ---------- sizes and compaction ----------
export type Sizes = { file: number; free: number; tables: Map<string, number> };

export function sizes(db: Database): Sizes {
  const pg = (db.query("PRAGMA page_size").get() as { page_size: number }).page_size;
  const count = (db.query("PRAGMA page_count").get() as { page_count: number }).page_count;
  const free = (db.query("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count;
  const tables = new Map<string, number>();
  try {
    for (const r of db.query("SELECT tbl_name AS t, SUM(pgsize) AS b FROM dbstat JOIN sqlite_master m ON m.name = dbstat.name GROUP BY tbl_name").all() as { t: string; b: number }[]) tables.set(r.t, r.b);
  } catch { /* dbstat not compiled in: per-table sizes unavailable */ }
  return { file: count * pg, free: free * pg, tables };
}

/** Bytes the leaving rows take now, and what their 2-hour rollup will add (estimated from raw/2 rows). */
export function projection(db: Database, p: Plan, s: Sizes, o: { rawDays: number; bucketDays: number; dailyDays: number }) {
  const n = (sql: string) => (db.query(sql).get() as { n: number }).n;
  const rawRows = n("SELECT COUNT(*) AS n FROM item_prices") || 1, dailyRows = n("SELECT COUNT(*) AS n FROM item_daily") || 1, twoRows = n("SELECT COUNT(*) AS n FROM item_2h");
  const rawB = s.tables.get("item_prices") ?? 0, dailyB = s.tables.get("item_daily") ?? 0;
  const perRaw = rawB / rawRows, perDaily = dailyB / dailyRows, perTwo = twoRows > 1000 ? (s.tables.get("item_2h") ?? 0) / twoRows : perRaw * 0.45;
  const freed = p.rawRows * perRaw + p.dailyRows * perDaily + p.bucketRowsToPrune * perTwo;
  const added = (p.rawRows / BUCKET_H) * perTwo;
  // Steady state: today's per-day growth of each tier times its window, plus everything else as it is now.
  const span = (sql: string) => { const r = db.query(sql).get() as { a: string | null; b: string | null }; return r.a && r.b ? Math.max(1, (Date.parse(r.b) - Date.parse(r.a)) / DAY) : 1; };
  const rawSpan = span(`SELECT MIN(${T}) AS a, MAX(${T}) AS b FROM snapshots WHERE id IN (SELECT DISTINCT snapshot_id FROM item_prices)`);
  const rawPerDay = rawB / rawSpan, dailyPerDay = dailyB / span("SELECT MIN(day) AS a, MAX(day) AS b FROM item_daily");
  const other = s.file - s.free - rawB - dailyB - (s.tables.get("item_2h") ?? 0);
  const steady = other + rawPerDay * o.rawDays + rawPerDay * (perTwo / perRaw / BUCKET_H) * (o.bucketDays - o.rawDays) + dailyPerDay * o.dailyDays;
  return { freed, added, compacted: s.file - s.free - freed + added, steady, rawPerDay, dailyPerDay };
}

/**
 * In-place VACUUM, not VACUUM INTO + swap: serve.ts holds ah.sqlite open (read-only), and a renamed-over
 * file would leave it reading the old, unlinked inode until restarted. VACUUM rewrites the same file through
 * the WAL, so open readers stay consistent. Writers: the snapshot kill switch stops new snapshot.ts runs, and
 * BEGIN IMMEDIATE with a long busy timeout waits out one that is mid-store before the VACUUM starts.
 * Needs ~2x the database in free disk (temp copy + WAL) while it runs.
 */
export function compact(db: Database, killSwitch: string, log?: (s: string) => void): { ms: number; before: number; after: number } {
  // Created exclusively ("wx"): if an operator or snapshot.ts made it first, it isn't ours to delete afterwards.
  let created = false;
  try { writeFileSync(killSwitch, `retention.ts --compact ${new Date().toISOString()}\n`, { flag: "wx" }); created = true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  const t0 = Date.now(), before = sizes(db).file;
  try {
    db.exec("PRAGMA busy_timeout = 120000");
    db.exec("BEGIN IMMEDIATE");
    db.exec("COMMIT");
    db.exec("VACUUM");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    if (created) rmSync(killSwitch, { force: true });
  }
  const after = sizes(db).file;
  log?.(`compacted ${(before / 1e6).toFixed(1)} -> ${(after / 1e6).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  return { ms: Date.now() - t0, before, after };
}
