import { Database } from "bun:sqlite";
import { join } from "node:path";
import { localToUtc, parseLastModified } from "./time";

/** True when the database has a table named `t` (optional tables: older databases, test fixtures). */
export const hasTable = (db: Database, t: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);

export const DATA_DIR = join(import.meta.dir, "..", "data");

export function openDb(path = join(DATA_DIR, "ah.sqlite")): Database {
  const db = new Database(path, { create: true });
  db.exec(`
    PRAGMA busy_timeout = 10000; -- first, so even the WAL switch below waits out a concurrent opener/writer
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY,
      house_id INTEGER NOT NULL,
      kind TEXT NOT NULL,                -- 'items' (gear, buyout per auction) or 'commodities' (stackables, unit_price)
      fetched_at TEXT NOT NULL,
      last_modified TEXT,
      n_auctions INTEGER NOT NULL
    );
    -- Per-item aggregate for one snapshot. Prices are per unit, in copper, buyout only.
    CREATE TABLE IF NOT EXISTS item_prices (
      snapshot_id INTEGER NOT NULL REFERENCES snapshots(id),
      item_id INTEGER NOT NULL,
      listings INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      min_unit INTEGER,
      p20_unit INTEGER,
      median_unit INTEGER,
      sold_est INTEGER NOT NULL DEFAULT 0, -- units that vanished before they could expire
      PRIMARY KEY (snapshot_id, item_id)
    );
    -- The previous snapshot's live auctions per house, replaced every run; used to estimate sales.
    CREATE TABLE IF NOT EXISTS live_auctions (
      house_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      auction_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      time_left TEXT NOT NULL,
      PRIMARY KEY (house_id, kind, auction_id)
    );
    CREATE TABLE IF NOT EXISTS items (item_id INTEGER PRIMARY KEY, name TEXT, vendor_sell INTEGER);
    -- Drop tables: one row per (source, item). source_kind = mob | dungeon | node.
    CREATE TABLE IF NOT EXISTS drops (
      source TEXT NOT NULL,
      source_kind TEXT NOT NULL DEFAULT 'mob',
      zone TEXT,
      item_id INTEGER NOT NULL,
      drop_rate REAL NOT NULL,           -- 0..1 per kill (or per clear for a dungeon)
      sample_size INTEGER,               -- kills the rate is based on, if known
      observed INTEGER,                  -- corpses the item was actually seen on (small = noisy rate)
      origin TEXT NOT NULL,              -- e.g. whatitdrops, wowhead, own-log
      PRIMARY KEY (source, item_id, origin)
    );
    -- Kills (or clears) per hour per source; your own logged runs override estimates.
    CREATE TABLE IF NOT EXISTS pace (source TEXT PRIMARY KEY, per_hour REAL NOT NULL, origin TEXT NOT NULL);
  `);
  const cols = db.query("PRAGMA table_info(drops)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "observed")) db.exec("ALTER TABLE drops ADD COLUMN observed INTEGER");
  if (!cols.some((c) => c.name === "npc_id")) db.exec("ALTER TABLE drops ADD COLUMN npc_id INTEGER");
  if (!cols.some((c) => c.name === "map_id")) db.exec("ALTER TABLE drops ADD COLUMN map_id INTEGER");
  const itemCols = db.query("PRAGMA table_info(items)").all() as { name: string }[];
  if (!itemCols.some((c) => c.name === "quality")) db.exec("ALTER TABLE items ADD COLUMN quality INTEGER"); // 0 = Poor (grey)
  if (!itemCols.some((c) => c.name === "item_class")) db.exec("ALTER TABLE items ADD COLUMN item_class TEXT");
  if (!itemCols.some((c) => c.name === "item_level")) db.exec("ALTER TABLE items ADD COLUMN item_level INTEGER");
  if (!itemCols.some((c) => c.name === "subclass")) db.exec("ALTER TABLE items ADD COLUMN subclass TEXT"); // e.g. Herb, Cloth (Trade Goods), for the Market page
  migrateMarket(db);
  migrateRecipes(db);
  migrateLiveAuctions(db);
  return db;
}

/**
 * live_auctions' key was (house_id, auction_id) without kind, so a clash between the gear and commodity
 * feeds aborted the whole store transaction and lost that hour's snapshot. SQLite can't alter a primary
 * key, so rebuild the table once. Idempotent (checks the key first, and again under the write lock, so
 * two processes opening the DB at once don't both rebuild). The table holds one run's auctions
 * (~0.5M rows), so the copy is a second or two even on the full DB.
 */
export function migrateLiveAuctions(db: Database) {
  const needs = () => {
    const cols = db.query("PRAGMA table_info(live_auctions)").all() as { name: string; pk: number }[];
    return cols.length > 0 && !cols.some((c) => c.name === "kind" && c.pk > 0);
  };
  if (!needs()) return;
  db.transaction(() => {
    if (!needs()) return;
    db.exec(`
      CREATE TABLE live_auctions_new (
        house_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        auction_id INTEGER NOT NULL,
        item_id INTEGER NOT NULL,
        quantity INTEGER NOT NULL,
        time_left TEXT NOT NULL,
        PRIMARY KEY (house_id, kind, auction_id)
      );
      INSERT OR IGNORE INTO live_auctions_new (house_id, kind, auction_id, item_id, quantity, time_left)
        SELECT house_id, kind, auction_id, item_id, quantity, time_left FROM live_auctions;
      DROP TABLE live_auctions;
      ALTER TABLE live_auctions_new RENAME TO live_auctions;
    `);
  }).immediate();
}

/** Crafting recipes (import-recipes.ts). One row per recipe that creates an item; reagents in recipe_reagents. */
function migrateRecipes(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recipes (
      recipe_id INTEGER PRIMARY KEY,     -- Battle.net recipe id (not the spell id)
      name TEXT NOT NULL,
      profession TEXT NOT NULL,
      profession_id INTEGER NOT NULL,
      category TEXT,                     -- skill-tier category, e.g. "Elixirs"
      skill INTEGER,                     -- required skill, from wow-forever-kb (null if unknown)
      item_id INTEGER NOT NULL,          -- crafted item
      qty_min REAL NOT NULL DEFAULT 1,
      qty_max REAL NOT NULL DEFAULT 1,
      learned TEXT,                      -- 'recipe-item' (a Recipe:/Pattern:/... item exists) | 'trainer' (presumed)
      origin TEXT NOT NULL               -- e.g. bnet-static-forever-us
    );
    CREATE INDEX IF NOT EXISTS idx_recipes_item ON recipes(item_id);
    CREATE TABLE IF NOT EXISTS recipe_reagents (
      recipe_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (recipe_id, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_recipe_reagents_item ON recipe_reagents(item_id);
  `);
}

const hasCol = (db: Database, table: string, col: string) =>
  (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);

/** Market-signal schema (fetch_log, market_at, events, rollups). Idempotent; safe to run on every open. */
function migrateMarket(db: Database) {
  db.exec(`
    -- One row per auction-house request snapshot.ts makes, on 200, 304 and errors alike.
    -- Measures Blizzard's publish cadence (distinct last_modified values over time).
    CREATE TABLE IF NOT EXISTS fetch_log (
      id INTEGER PRIMARY KEY,
      house_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      requested_at TEXT NOT NULL,        -- ISO UTC, when we sent the request
      status INTEGER NOT NULL,           -- HTTP status; 0 = network error / exception
      if_modified_since TEXT,            -- what we sent
      last_modified TEXT,                -- what Blizzard returned (RFC 1123), null on error
      market_at TEXT,                    -- last_modified as ISO UTC
      bytes INTEGER,
      n_auctions INTEGER,
      duration_ms INTEGER,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_fetch_log_house ON fetch_log(house_id, kind, requested_at);
    CREATE INDEX IF NOT EXISTS idx_item_prices_item ON item_prices(item_id, snapshot_id);
    -- Things that move prices. starts_at/ends_at are ISO UTC. approximate=1: the time is a guess.
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY,
      starts_at TEXT NOT NULL,
      ends_at TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('raid','patch','maintenance','holiday','other')),
      title TEXT NOT NULL,
      notes TEXT,
      approximate INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    -- Per-item daily rollup by market day (UTC). Stats are over the day's per-snapshot p20_unit values.
    CREATE TABLE IF NOT EXISTS item_daily (
      item_id INTEGER NOT NULL,
      house_id INTEGER NOT NULL,
      day TEXT NOT NULL,                 -- YYYY-MM-DD, UTC, from market_at
      kind TEXT NOT NULL,
      samples INTEGER NOT NULL,
      min_p20 INTEGER, p20_p20 INTEGER, median_p20 INTEGER,
      avg_quantity REAL, avg_listings REAL,
      sold_est INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (house_id, kind, item_id, day)
    );
    -- Hour-of-week buckets (how = dow*24 + hour, local time, dow 0 = Sunday); feed the hour-of-week heatmap (lib/heatmap.ts).
    -- Accumulated per snapshot; avg p20 = sum_p20 / samples.
    CREATE TABLE IF NOT EXISTS item_how (
      item_id INTEGER NOT NULL,
      house_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      how INTEGER NOT NULL,
      samples INTEGER NOT NULL,
      sum_p20 INTEGER NOT NULL DEFAULT 0,
      sum_quantity INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (house_id, kind, item_id, how)
    );
    -- Rollup bookkeeping: snapshots already folded into item_how (item_daily is recomputed per day).
    CREATE TABLE IF NOT EXISTS rollup_done (snapshot_id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
    -- Retention tier (lib/history.ts, retention.ts): per item per local 2-hour bucket, built from
    -- item_prices just before those raw rows are moved to the archive target and deleted. Small integer times keep rows short.
    CREATE TABLE IF NOT EXISTS item_2h (
      house_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      item_id INTEGER NOT NULL,
      bucket INTEGER NOT NULL,           -- bucket start, epoch hours
      t INTEGER NOT NULL,                -- mean market time of the bucket's samples for this item, epoch seconds
      samples INTEGER NOT NULL,
      listings INTEGER NOT NULL,         -- averages, rounded
      quantity INTEGER NOT NULL,
      min_unit INTEGER,                  -- lowest min_unit
      p20_unit INTEGER,                  -- geometric mean of the samples' p20 (timing.ts averages log prices)
      median_unit INTEGER,               -- geometric mean of the samples' median
      sold_est INTEGER NOT NULL,         -- summed
      PRIMARY KEY (house_id, kind, item_id, bucket)
    ) WITHOUT ROWID;
  `);
  // Store failures are written to fetch_log.error so the evidence outlives the next success; older DBs may lack it.
  if (!hasCol(db, "fetch_log", "error")) db.exec("ALTER TABLE fetch_log ADD COLUMN error TEXT");
  // events.impact: market impact for chart marker colours ('none'|'low'|'medium'|'high'; NULL = not judged).
  if (!hasCol(db, "events", "impact")) db.exec("ALTER TABLE events ADD COLUMN impact TEXT");
  if (!hasCol(db, "snapshots", "market_at")) {
    db.exec("ALTER TABLE snapshots ADD COLUMN market_at TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_snapshots_market ON snapshots(house_id, kind, market_at)");
  // Backfill market_at from last_modified (RFC 1123 -> ISO UTC).
  const missing = db.query("SELECT id, last_modified FROM snapshots WHERE market_at IS NULL AND last_modified IS NOT NULL").all() as { id: number; last_modified: string }[];
  if (missing.length) {
    const up = db.prepare("UPDATE snapshots SET market_at = ? WHERE id = ?");
    db.transaction(() => { for (const r of missing) up.run(parseLastModified(r.last_modified), r.id); })();
  }
  // One-time seed. The exact launch hour is unknown, so it is stored at local 00:00 and flagged approximate.
  if (!db.query("SELECT 1 FROM kv WHERE k = 'seed_events_v1'").get()) {
    db.transaction(() => {
      db.query("INSERT INTO events (starts_at, ends_at, kind, title, notes, approximate, created_at) VALUES (?, NULL, 'raid', ?, ?, 1, ?)")
        .run(localToUtc("2026-12-09"), "First raid launches", "exact time unverified, set it (bun event.ts list / remove / add)", new Date().toISOString());
      db.query("INSERT INTO kv (k, v) VALUES ('seed_events_v1', ?)").run(new Date().toISOString());
    })();
  }
}
