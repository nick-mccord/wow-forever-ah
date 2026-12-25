// AH economy ("Market" dashboard). Per market time (Blizzard publish), one row in market_hourly:
//   cap     = Σ quantity × price           over priced items (see below), latest snapshot of each kind at or before T
//   volume  = Σ sold_est × price           same item set, only snapshots published exactly at T (sold_est counts since the previous one)
//   ahcut   = volume × ahCut (lib/signals) gold the AH cut removed from the economy, assumed 5%
//   items / listings / units               breadth of the whole house (every listed item, no exclusions)
//   cpi     = Σ w × price_t / base × 100   fixed staples basket (market_basket), weights renormalised over the items priced at T
// Priced items: 3+ listings, not grey, not suspect (lib/suspect.ts, same rule as loadPricing), price = min(p20, median)
// clipped to 4× the item's own trailing 24h median price (outlier guard, as web/ui/spark.js).
// sold_est is units from VERY_LONG listings that vanished: sold OR cancelled. One house only.
import type { Database } from "bun:sqlite";
import { MIN_LISTINGS } from "./rank";
import { median } from "./stats";
import { ahCut, WINDOW_SLACK_MS } from "./signals";
import { suspectReason } from "./suspect";
import { rawFloor } from "./history";
import { DAY } from "./time";
import { hasTable } from "./db";

export const OUTLIER_MULT = 4;
export const TRAIL_MS = DAY;
export const BASKET_SIZE = 25;
export const BASKET_MIN_LISTINGS = 20;
export const CATEGORIES = ["Trade Goods", "Consumable", "Armor", "Weapon", "Recipe", "Other"] as const;

export type ItemInfo = { quality: number | null; item_class: string | null; subclass?: string | null; item_level: number | null; vendor_sell: number };
export type MarketRow = { item_id: number; kind: string; listings: number; quantity: number; p20: number | null; median: number | null; sold: number; fresh: boolean };
export type BasketItem = { item_id: number; weight: number; base_price: number };
export type Split = Record<string, { cap: number; volume: number }>;
export type MarketPoint = { at: string; cap: number; volume: number; ahcut: number; items: number; listings: number; units: number; cpi: number | null; breakdown: { categories: Split; tradeGoods: Split; basketPrices: Record<number, number> } };

const key = (kind: string, id: number) => `${kind}:${id}`;
export const rawPrice = (r: { p20: number | null; median: number | null }): number | null =>
  r.p20 == null ? r.median : r.median == null ? r.p20 : Math.min(r.p20, r.median);
export const categoryOf = (cls: string | null | undefined): string => (cls && (CATEGORIES as readonly string[]).includes(cls) ? cls : "Other");

/** Grey or suspect (at this price): left out of cap, volume and the basket. */
export function excluded(it: ItemInfo | undefined, price: number): boolean {
  if (!it) return false;
  return it.quality === 0 || suspectReason(it, price) != null;
}

/** Clip a price to OUTLIER_MULT × the trailing median (when there is one). */
export const clip = (price: number, trailMedian: number | null | undefined): number =>
  trailMedian != null && trailMedian > 0 ? Math.min(price, trailMedian * OUTLIER_MULT) : price;

/**
 * One market point from the current rows (latest snapshot of each kind at or before `at`). `trail` maps
 * `${kind}:${id}` to the item's trailing median price. Pure.
 */
export function marketPoint(at: string, rows: MarketRow[], items: Map<number, ItemInfo>, trail: Map<string, number>, basket: BasketItem[]): MarketPoint {
  let cap = 0, volume = 0, listings = 0, units = 0;
  const ids = new Set<number>();
  const categories: Split = {}, tradeGoods: Split = {};
  const priced = new Map<number, number>(); // item_id -> clipped price (commodities first, for the basket)
  const add = (s: Split, k: string, c: number, v: number) => { const e = (s[k] ??= { cap: 0, volume: 0 }); e.cap += c; e.volume += v; };
  for (const r of rows) {
    ids.add(r.item_id); listings += r.listings; units += r.quantity;
    const raw = rawPrice(r);
    if (raw == null || r.listings < MIN_LISTINGS) continue;
    const it = items.get(r.item_id);
    if (excluded(it, raw)) continue;
    const price = clip(raw, trail.get(key(r.kind, r.item_id)));
    if (r.kind === "commodities" || !priced.has(r.item_id)) priced.set(r.item_id, price);
    const c = r.quantity * price, v = r.fresh ? r.sold * price : 0;
    cap += c; volume += v;
    const cat = categoryOf(it?.item_class);
    add(categories, cat, c, v);
    if (cat === "Trade Goods") add(tradeGoods, it?.subclass ?? "Unknown", c, v);
  }
  let cpi: number | null = null;
  const basketPrices: Record<number, number> = {};
  if (basket.length) {
    let num = 0, w = 0;
    for (const b of basket) {
      const p = priced.get(b.item_id);
      if (p == null || b.base_price <= 0) continue;
      basketPrices[b.item_id] = p;
      num += b.weight * (p / b.base_price); w += b.weight;
    }
    cpi = w > 0 ? +(num / w * 100).toFixed(3) : null;
  }
  const round = (s: Split) => { for (const k in s) { s[k].cap = Math.round(s[k].cap); s[k].volume = Math.round(s[k].volume); } return s; };
  return { at, cap: Math.round(cap), volume: Math.round(volume), ahcut: Math.round(volume * ahCut), items: ids.size, listings, units, cpi, breakdown: { categories: round(categories), tradeGoods: round(tradeGoods), basketPrices } };
}

/**
 * Staples basket. `history` is every commodities snapshot in order, each a map item_id -> row. Keeps items
 * that are not grey/suspect and have BASKET_MIN_LISTINGS+ listings in every snapshot, ranks them by
 * average sold × price, takes the top `size`; weight = share of that volume (equal weights if none sold);
 * base price = price in the first snapshot. Ties break on item_id, so the same history gives the same basket.
 */
export function selectBasket(history: Map<number, { listings: number; p20: number | null; median: number | null; sold: number }>[], items: Map<number, ItemInfo>, size = BASKET_SIZE): BasketItem[] {
  if (!history.length) return [];
  const cands: { id: number; score: number; base: number }[] = [];
  for (const [id, first] of history[0]) {
    const base = rawPrice(first);
    if (base == null || base <= 0) continue;
    let ok = true, sum = 0;
    for (const snap of history) {
      const r = snap.get(id), p = r ? rawPrice(r) : null;
      if (!r || p == null || r.listings < BASKET_MIN_LISTINGS || excluded(items.get(id), p)) { ok = false; break; }
      sum += r.sold * p;
    }
    if (ok) cands.push({ id, score: sum / history.length, base });
  }
  cands.sort((a, b) => b.score - a.score || a.id - b.id);
  const top = cands.slice(0, size);
  const total = top.reduce((s, c) => s + c.score, 0);
  return top.map((c) => ({ item_id: c.id, weight: total > 0 ? c.score / total : 1 / top.length, base_price: c.base }));
}

// ---------- DB ----------

export function ensureMarketSchema(db: Database) {
  db.exec(`
    -- One row per house and market time. Copper. breakdown = JSON { categories, tradeGoods, basketPrices }.
    CREATE TABLE IF NOT EXISTS market_hourly (
      house_id INTEGER NOT NULL,
      market_at TEXT NOT NULL,
      cap INTEGER NOT NULL, volume INTEGER NOT NULL, ahcut INTEGER NOT NULL,
      items INTEGER NOT NULL, listings INTEGER NOT NULL, units INTEGER NOT NULL,
      cpi REAL,
      breakdown TEXT NOT NULL,
      PRIMARY KEY (house_id, market_at)
    );
    -- Fixed CPI basket, chosen once (bun market.ts --rebuild-basket to choose again). base_at = market time of base_price.
    CREATE TABLE IF NOT EXISTS market_basket (
      house_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      weight REAL NOT NULL,
      base_price INTEGER NOT NULL,
      base_at TEXT NOT NULL,
      added_at TEXT NOT NULL,
      PRIMARY KEY (house_id, item_id)
    );
  `);
}

const T = "COALESCE(market_at, fetched_at)";
export const CLUSTER_MS = 10 * 60_000;

/** Each market time -> its cluster (times within CLUSTER_MS of the cluster's first), keyed by the cluster's last time. */
export function clusterTimes(times: string[]): Map<string, { key: string; first: string }> {
  const sorted = [...new Set(times)].sort((a, b) => Date.parse(a) - Date.parse(b));
  const out = new Map<string, { key: string; first: string }>();
  let group: string[] = [];
  const flush = () => { for (const t of group) out.set(t, { key: group.at(-1)!, first: group[0] }); group = []; };
  for (const t of sorted) {
    if (group.length && Date.parse(t) - Date.parse(group[0]) > CLUSTER_MS) flush();
    group.push(t);
  }
  flush();
  return out;
}
type Snap = { id: number; kind: string; at: string };

function loadItems(db: Database): Map<number, ItemInfo> {
  const hasSub = (db.query("PRAGMA table_info(items)").all() as { name: string }[]).some((c) => c.name === "subclass");
  return new Map((db.query(`SELECT item_id, quality, item_class, ${hasSub ? "subclass" : "NULL AS subclass"}, item_level, vendor_sell FROM items`).all() as (ItemInfo & { item_id: number })[])
    .map((r) => [r.item_id, { ...r, vendor_sell: r.vendor_sell ?? 0 }]));
}

const snapRows = (db: Database, id: number) =>
  db.query("SELECT item_id, listings, quantity, p20_unit AS p20, median_unit AS median, sold_est AS sold FROM item_prices WHERE snapshot_id = ?").all(id) as Omit<MarketRow, "kind" | "fresh">[];

export function loadBasket(db: Database, houseId: number): (BasketItem & { base_at: string; added_at: string })[] {
  ensureMarketSchema(db);
  return db.query("SELECT item_id, weight, base_price, base_at, added_at FROM market_basket WHERE house_id = ? ORDER BY weight DESC, item_id").all(houseId) as (BasketItem & { base_at: string; added_at: string })[];
}

/** Choose the basket from all commodities history and store it, replacing any previous one. */
export function buildBasket(db: Database, houseId: number, items = loadItems(db)): BasketItem[] {
  ensureMarketSchema(db);
  // Only snapshots whose raw rows are still here (retention.ts archives older ones).
  const snaps = db.query(`SELECT id, ${T} AS at FROM snapshots WHERE house_id = ? AND kind = 'commodities' AND ${T} >= ? ORDER BY ${T}, id`).all(houseId, rawFloor(db)) as { id: number; at: string }[];
  const history = snaps.map((s) => new Map(snapRows(db, s.id).map((r) => [r.item_id, r])));
  const basket = selectBasket(history, items);
  const now = new Date().toISOString();
  db.transaction(() => {
    db.query("DELETE FROM market_basket WHERE house_id = ?").run(houseId);
    const ins = db.prepare("INSERT INTO market_basket (house_id, item_id, weight, base_price, base_at, added_at) VALUES (?, ?, ?, ?, ?, ?)");
    for (const b of basket) ins.run(houseId, b.item_id, b.weight, b.base_price, snaps[0].at, now);
  })();
  return basket;
}

/**
 * Fill market_hourly for every market time not yet in it (or all of them with `full`). Builds the basket
 * first if there is none (never rebuilds it; use buildBasket). Idempotent. Returns the rows written.
 */
export function updateMarket(db: Database, houseId: number, opts: { full?: boolean } = {}): { written: number; basket: number; built: boolean } {
  ensureMarketSchema(db);
  // Snapshots older than the raw floor have no item_prices rows left (retention.ts): recomputing them, even
  // with --full, would overwrite good market_hourly rows with empty ones, so they are never targets.
  const raw = db.query(`SELECT id, kind, ${T} AS at FROM snapshots WHERE house_id = ? AND ${T} >= ? ORDER BY ${T}, id`).all(houseId, rawFloor(db)) as Snap[];
  // Gear and commodities can carry market times a second or so apart for the same publish. Merge
  // times within CLUSTER_MS into one market point keyed by the latest of them, so a publish is one
  // row (not a hybrid row plus a full one with its volume split across both).
  const span = clusterTimes(raw.map((s) => s.at));
  const all = raw.map((s) => ({ ...s, at: span.get(s.at)!.key }));
  const done = new Set(opts.full ? [] : (db.query("SELECT market_at FROM market_hourly WHERE house_id = ?").all(houseId) as { market_at: string }[]).map((r) => r.market_at));
  const targets = [...new Set(all.map((s) => s.at))].filter((t) => !done.has(t));
  const items = loadItems(db);
  let basket: BasketItem[] = loadBasket(db, houseId);
  let built = false;
  if (!basket.length && all.some((s) => s.kind === "commodities")) { basket = buildBasket(db, houseId, items); built = true; }
  if (!targets.length) return { written: 0, basket: basket.length, built };

  // Walk snapshots from 24h before the first target (for trailing medians), carrying the latest snapshot of each kind.
  const startMs = Date.parse(targets[0]) - TRAIL_MS;
  const current = new Map<string, { at: string; rows: Omit<MarketRow, "kind" | "fresh">[] }>();
  for (const kind of new Set(all.map((s) => s.kind))) {
    const before = all.filter((s) => s.kind === kind && Date.parse(s.at) <= startMs).at(-1);
    if (before) current.set(kind, { at: before.at, rows: snapRows(db, before.id) });
  }
  const trailPts = new Map<string, { t: number; p: number }[]>();
  const targetSet = new Set(targets);
  const ins = db.prepare(`INSERT INTO market_hourly (house_id, market_at, cap, volume, ahcut, items, listings, units, cpi, breakdown) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (house_id, market_at) DO UPDATE SET cap = excluded.cap, volume = excluded.volume, ahcut = excluded.ahcut, items = excluded.items,
      listings = excluded.listings, units = excluded.units, cpi = excluded.cpi, breakdown = excluded.breakdown`);
  const dropMerged = db.prepare("DELETE FROM market_hourly WHERE house_id = ? AND market_at >= ? AND market_at <= ? AND market_at != ?");
  const groups = new Map<string, Snap[]>(); // market time -> its snapshots (one per kind), in time order
  for (const s of all) if (Date.parse(s.at) > startMs) { const g = groups.get(s.at) ?? []; g.push(s); groups.set(s.at, g); }
  let written = 0;
  db.transaction(() => {
    for (const [at, snaps] of groups) {
      const tMs = Date.parse(at);
      for (const s of snaps) {
        const rows = snapRows(db, s.id);
        current.set(s.kind, { at, rows });
        for (const r of rows) {
          const p = rawPrice(r);
          if (p == null) continue;
          const k = key(s.kind, r.item_id), l = trailPts.get(k) ?? [];
          l.push({ t: tMs, p });
          trailPts.set(k, l);
        }
      }
      if (!targetSet.has(at)) continue;
      const rows: MarketRow[] = [];
      const trail = new Map<string, number>();
      for (const [kind, c] of current) for (const r of c.rows) {
        rows.push({ ...r, kind, fresh: c.at === at });
        const k = key(kind, r.item_id), l = trailPts.get(k);
        if (!l) continue;
        while (l.length && l[0].t <= tMs - TRAIL_MS) l.shift();
        if (l.length) trail.set(k, median(l.map((x) => x.p))!);
      }
      const pt = marketPoint(at, rows, items, trail, basket);
      const first = [...span.values()].find((c) => c.key === at)?.first ?? at;
      if (first !== at) dropMerged.run(houseId, first, at, at);
      ins.run(houseId, at, pt.cap, pt.volume, pt.ahcut, pt.items, pt.listings, pt.units, pt.cpi, JSON.stringify(pt.breakdown));
      written++;
    }
  })();
  return { written, basket: basket.length, built };
}

/** snapshot.ts hook: update every house, never throw; failures go to `problems` like the rollup's. */
export function snapshotMarketHook(db: Database, houseIds: number[], problems: string[], lines: string[], update = updateMarket): void {
  for (const houseId of houseIds) {
    try {
      const r = update(db, houseId);
      if (r.written) lines.push(`house ${houseId} market: ${r.written} point(s)${r.built ? `, basket built (${r.basket} items)` : ""}`);
    } catch (e) { problems.push(`house ${houseId} market: ${String(e).slice(0, 200)}`); }
  }
}

// ---------- API shaping ----------

export type MarketHourly = { at: string; cap: number; volume: number; ahcut: number; items: number; listings: number; units: number; cpi: number | null; breakdown: MarketPoint["breakdown"] };

export function loadMarket(db: Database, houseId: number, sinceIso?: string): MarketHourly[] {
  const has = hasTable(db, "market_hourly");
  if (!has) return [];
  return (db.query("SELECT market_at AS at, cap, volume, ahcut, items, listings, units, cpi, breakdown FROM market_hourly WHERE house_id = ? AND market_at >= ? ORDER BY market_at")
    .all(houseId, sinceIso ?? "") as (Omit<MarketHourly, "breakdown"> & { breakdown: string })[]).map((r) => ({ ...r, breakdown: JSON.parse(r.breakdown) }));
}

const pctChange = (a: number | null | undefined, b: number | null | undefined) => (a == null || b == null || b === 0 ? null : +(((a - b) / b) * 100).toFixed(2));

/** Sum of a field over points in (endMs - span, endMs]. */
const sumWindow = (s: MarketHourly[], f: (p: MarketHourly) => number, endMs: number, span = DAY) =>
  s.filter((p) => { const t = Date.parse(p.at); return t > endMs - span && t <= endMs; }).reduce((a, p) => a + f(p), 0);

/** Summary for /api/market: 24h totals and changes, category shares (cap now, volume over 24h). */
export function marketSummary(series: MarketHourly[], windowMs = DAY) {
  const last = series.at(-1);
  if (!last) return { latest: null, change24h: { cap: null, volume: null, cpi: null }, window: null, categories: [] as { name: string; cap: number; volume: number; capPct: number; volPct: number }[], tradeGoods: [] as { name: string; cap: number; volume: number; capPct: number; volPct: number }[] };
  const end = Date.parse(last.at);
  const first = series[0], span = end - Date.parse(first.at);
  const ago = [...series].reverse().find((p) => Date.parse(p.at) <= end - DAY + WINDOW_SLACK_MS) ?? null;
  const vol24 = sumWindow(series, (p) => p.volume, end), cut24 = sumWindow(series, (p) => p.ahcut, end);
  const volPrev = span >= 2 * DAY ? sumWindow(series, (p) => p.volume, end - DAY) : null;
  const shares = (sel: (p: MarketHourly) => Split) => {
    const vol: Record<string, number> = {};
    for (const p of series) if (Date.parse(p.at) > end - DAY) for (const [k, v] of Object.entries(sel(p))) vol[k] = (vol[k] ?? 0) + v.volume;
    const cap = sel(last);
    const names = new Set([...Object.keys(cap), ...Object.keys(vol)]);
    const tc = Object.values(cap).reduce((s, v) => s + v.cap, 0), tv = Object.values(vol).reduce((s, v) => s + v, 0);
    return [...names].map((name) => {
      const c = cap[name]?.cap ?? 0, v = vol[name] ?? 0;
      return { name, cap: c, volume: v, capPct: tc ? +((c / tc) * 100).toFixed(1) : 0, volPct: tv ? +((v / tv) * 100).toFixed(1) : 0 };
    }).sort((a, b) => b.cap - a.cap);
  };
  // The same totals and changes over the page's selected window (windowMs, default 24h): cap and CPI vs the last
  // point at least windowMs old, volume and AH cut vs the window before. null when there's no full baseline yet.
  const agoW = [...series].reverse().find((p) => Date.parse(p.at) <= end - windowMs + WINDOW_SLACK_MS) ?? null;
  const volW = sumWindow(series, (p) => p.volume, end, windowMs), cutW = sumWindow(series, (p) => p.ahcut, end, windowMs);
  const fullPrev = span >= 2 * windowMs - WINDOW_SLACK_MS;
  const volPrevW = fullPrev ? sumWindow(series, (p) => p.volume, end - windowMs, windowMs) : null;
  const cutPrevW = fullPrev ? sumWindow(series, (p) => p.ahcut, end - windowMs, windowMs) : null;
  return {
    latest: { at: last.at, cap: last.cap, volume: last.volume, ahcut: last.ahcut, items: last.items, listings: last.listings, units: last.units, cpi: last.cpi, volume24h: vol24, ahcut24h: cut24, hours: +(Math.min(span, DAY) / 3.6e6).toFixed(1) },
    change24h: { cap: pctChange(last.cap, ago?.cap), volume: pctChange(vol24, volPrev), cpi: pctChange(last.cpi, ago?.cpi) },
    window: { days: +(windowMs / DAY).toFixed(2), volume: volW, ahcut: cutW, hours: +(Math.min(span, windowMs) / 3.6e6).toFixed(1),
      change: { cap: pctChange(last.cap, agoW?.cap), volume: pctChange(volW, volPrevW), ahcut: pctChange(cutW, cutPrevW), cpi: pctChange(last.cpi, agoW?.cpi) } },
    categories: shares((p) => p.breakdown.categories),
    tradeGoods: shares((p) => p.breakdown.tradeGoods),
  };
}
