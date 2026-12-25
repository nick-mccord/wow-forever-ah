// Farm-source scoring shared by the rank.ts CLI and the web API (serve.ts).
//   per kill = sum over drops (expected qty per kill x value), gold/hour = per kill x kills per hour
// Value of an item = max(vendor sell price, AH price x liquidity x (1 - AH cut)). AH price (only with 3+
// listings) is the lower of p20 and median in the latest snapshot, held at the 7-day median p20 only when that
// price is an anomaly (lib/anomaly.ts: spike, buyout, thin market); liquidity halves an item with no estimated sales in 7 days. Coin (item 0) is face value.
// Market saturation (farmValue): units farmed per hour beyond ~one day of the item's sell-through are valued at vendor.
// Grey (Poor) items and suspected gold-selling listings (lib/suspect.ts) are valued at vendor only, unless
// loadPricing is told to include them (opts.includeGrey / opts.includeSuspect).
// Your own logged runs (origin own-log) override database rates and the pace estimate. Pace from the pace table
// with origin 'est' is a flat assumption (paceAssumed on each row) until a run is logged.
// An item seen on fewer than MIN_SEEN corpses counts as luck (upside), not as reliable value.
// Level 55-60 dungeons rank as whole clears (lib/dungeons.ts: gold per clear, gold/hour from your clear time), as rows
// of kind "dungeon". Their trash and boss mobs are left out of the per-mob rows by default (opts.dungeonMobs to keep
// them), so a dungeon's value is not counted twice.
import type { Database } from "bun:sqlite";
import { suspectReason } from "./suspect";
import { dropRange, paceRange } from "./stats";
import { NAIVE_MIN_SAMPLES } from "./forecast";
import { ahCut as AH_CUT, WINDOW_SLACK_MS } from "./signals";
import { DUNGEONS, dungeonClears, isDungeonMob, type DungeonResult, type Group } from "./dungeons";
import { BUYOUT_MAX_AGE_H, BUYOUT_SPAN_H, detectAnomaly, valueBasis, type Anomaly, type Prior } from "./anomaly";
import { hasTable } from "./db";

export const MIN_SEEN = 3;
export const MIN_LISTINGS = 3; // a p20 over fewer listings is not a market price (also used by lib/timing.ts)
/** Kills/hour used when a source has no pace row (saturation maths only; perHour stays null). */
export const DEFAULT_PACE = 60;
/** Price window: the median p20 over this many days is what anomalies are judged against and held at. */
export const PRICE_WINDOW_DAYS = 7;

export type ItemRow = { item_id: number; name: string; vendor_sell: number; quality: number | null; item_class: string | null; item_level: number | null };
export type PricingOpts = { includeGrey?: boolean; includeSuspect?: boolean };

export type AhPrice = {
  price: number;          // value basis: latest, or min(latest, median7) when the latest is an anomaly
  liquid: boolean;
  latest: number;         // min(p20, median) in the latest snapshot
  median7: number | null; // naive 7-day median p20 (lib/forecast.ts rule), null under NAIVE_MIN_SAMPLES samples
};

/** What the AH asks right now (gross, before the cut), for every item in the latest snapshots. */
export type AhNow = { p20: number; min: number | null; listings: number; at: string };

export type Pricing = {
  houseId: number;
  snaps: number;
  asOf: string | null; // market time of the newest snapshot used (null = no snapshots)
  ah: Map<number, AhPrice>;
  now: Map<number, AhNow>;
  anomaly: Map<number, Anomaly>; // only items valued at the AH (excluded grey/suspect items carry none)
  items: Map<number, ItemRow>;
  sold7: Map<number, number>; // estimated units sold in the 7 days up to asOf, per item in the latest snapshots
  suspect: Map<number, string>; // AH-priced items that look like gold-selling listings (whether or not they are excluded)
  opts: PricingOpts;
  /** Per-unit value. AH values are net of the AH cut (same 5% crafting deducts), floored at vendor sell. */
  value: (itemId: number) => { v: number; how: "ah" | "vendor" | "illiquid" };
};

const T = "COALESCE(market_at, fetched_at)";
const ST = "COALESCE(s.market_at, s.fetched_at)";
const DAY_MS = 86_400_000;

/** Per item, the listings and price about BUYOUT_SPAN_H before the latest snapshot of its kind (none if the
 *  nearest older snapshot is over BUYOUT_MAX_AGE_H back). */
function loadPrior(db: Database, houseId: number, cut: string): Map<number, Prior> {
  const out = new Map<number, Prior>();
  const latest = db.query(`SELECT kind, ${T} AS t FROM snapshots WHERE id IN (SELECT MAX(id) FROM snapshots WHERE house_id = ? AND ${T} <= ? GROUP BY kind)`).all(houseId, cut) as { kind: string; t: string }[];
  for (const l of latest) {
    const end = Date.parse(l.t);
    const base = db.query(`SELECT id, ${T} AS t FROM snapshots WHERE house_id = ? AND kind = ? AND ${T} <= ? AND ${T} >= ? ORDER BY ${T} DESC LIMIT 1`)
      .get(houseId, l.kind, new Date(end - BUYOUT_SPAN_H * 3_600_000 + WINDOW_SLACK_MS).toISOString(), new Date(end - BUYOUT_MAX_AGE_H * 3_600_000).toISOString()) as { id: number; t: string } | null;
    if (!base) continue;
    const hours = (end - Date.parse(base.t)) / 3_600_000;
    for (const [id, listings, p20] of db.query("SELECT item_id, listings, MIN(p20_unit, median_unit) FROM item_prices WHERE snapshot_id = ? AND p20_unit IS NOT NULL").values(base.id) as [number, number, number][]) {
      out.set(id, { listings, p20, hours });
    }
  }
  return out;
}

/** AH price per item for this house from the latest snapshot of each kind, plus vendor fallback.
 *  With `asOf` (ISO UTC), uses the latest snapshot of each kind at or before that market time.
 *  The 7-day window (sales and median p20) is anchored on the newest snapshot used, not on the wall clock. */
export function loadPricing(db: Database, houseId: number, asOf?: string, opts: PricingOpts = {}): Pricing {
  const cut = asOf ?? "9999";
  const snaps = (db.query(`SELECT COUNT(*) AS n FROM snapshots WHERE house_id = ? AND ${T} <= ?`).get(houseId, cut) as { n: number }).n;
  const used = (db.query(`SELECT MAX(${T}) AS t FROM snapshots WHERE house_id = ? AND ${T} <= ?`).get(houseId, cut) as { t: string | null }).t;
  // Market times are ISO 'YYYY-MM-DDTHH:MM:SS.sssZ'; compare against an ISO bound so the window is exactly 7 days.
  const since = new Date((used ? Date.parse(used) : Date.now()) - PRICE_WINDOW_DAYS * DAY_MS).toISOString();
  const ah = new Map<number, AhPrice>();
  const sold7 = new Map<number, number>();
  // One pass over the 7-day window's rows gives units sold and the median p20 per item (median = middle value, or
  // the rounded mean of the two middle values, as naiveForecaster computes it). Grouped in JS: ~6x faster than a
  // SQL window function over ~1.2M rows.
  const win = new Map<number, { sold: number; p20: number[] }>();
  for (const [id, p20, sold] of db.query(`SELECT ip.item_id, ip.p20_unit, ip.sold_est FROM item_prices ip
    JOIN snapshots s ON s.id = ip.snapshot_id WHERE s.house_id = ? AND ${ST} >= ? AND ${ST} <= ?`)
    .values(houseId, since, cut) as [number, number | null, number | null][]) {
    let e = win.get(id);
    if (!e) win.set(id, (e = { sold: 0, p20: [] }));
    e.sold += sold ?? 0;
    if (p20 != null) e.p20.push(p20);
  }
  const median7Of = (id: number): number | null => {
    const xs = win.get(id)?.p20;
    if (!xs || xs.length < NAIVE_MIN_SAMPLES) return null;
    xs.sort((x, y) => x - y);
    const m = xs.length >> 1;
    return xs.length % 2 ? xs[m] : Math.round((xs[m - 1] + xs[m]) / 2);
  };
  const now = new Map<number, AhNow>();
  const anomaly = new Map<number, Anomaly>();
  const prior = loadPrior(db, houseId, cut);
  for (const r of db.query(`
    WITH latest AS (SELECT kind, MAX(id) AS id FROM snapshots WHERE house_id = ? AND ${T} <= ? GROUP BY kind)
    SELECT ip.item_id, ip.listings, ip.min_unit AS min, ip.p20_unit AS p20, MIN(ip.p20_unit, ip.median_unit) AS price, ${ST} AS at
    FROM item_prices ip JOIN latest l ON l.id = ip.snapshot_id JOIN snapshots s ON s.id = l.id
    WHERE ip.p20_unit IS NOT NULL`).all(houseId, cut) as { item_id: number; listings: number; min: number | null; p20: number; price: number; at: string }[]) {
    const sold = win.get(r.item_id)?.sold ?? 0;
    sold7.set(r.item_id, sold);
    now.set(r.item_id, { p20: r.p20, min: r.min, listings: r.listings, at: r.at });
    // Fewer than MIN_LISTINGS listings is an asking price, not a market: fall back to vendor.
    if (r.listings < MIN_LISTINGS) continue;
    const median7 = median7Of(r.item_id);
    const why = detectAnomaly({ latest: r.price, median7, listings: r.listings, prior: prior.get(r.item_id) ?? null });
    if (why) anomaly.set(r.item_id, why);
    ah.set(r.item_id, { price: valueBasis(r.price, median7, why), liquid: snaps < 8 || sold > 0, latest: r.price, median7 }); // 8 = 4 runs x 2 kinds
  }
  const items = new Map((db.query("SELECT item_id, name, vendor_sell, quality, item_class, item_level FROM items").all() as ItemRow[]).map((i) => [i.item_id, i]));
  // Excluded items drop out of the AH map, so they fall back to vendor value everywhere (rank, crafting products).
  // Suspect is judged on the latest listing price (what the listings ask now), as serve.ts does.
  const suspect = new Map<number, string>();
  for (const [id, a] of ah) {
    const it = items.get(id);
    const why = it ? suspectReason(it, a.latest, sold7.get(id)) : null;
    if (why) suspect.set(id, why);
    if ((!opts.includeSuspect && why) || (!opts.includeGrey && it?.quality === 0)) { ah.delete(id); anomaly.delete(id); }
  }
  const value = (itemId: number): { v: number; how: "ah" | "vendor" | "illiquid" } => {
    if (itemId === 0) return { v: 1, how: "vendor" };
    const vendor = items.get(itemId)?.vendor_sell ?? 0;
    const a = ah.get(itemId);
    const ahv = a ? a.price * (a.liquid ? 1 : 0.5) * (1 - AH_CUT) : 0;
    return ahv > vendor ? { v: ahv, how: a!.liquid ? "ah" : "illiquid" } : { v: vendor, how: "vendor" };
  };
  return { houseId, snaps, asOf: used, ah, now, anomaly, items, sold7, suspect, opts, value };
}

export type FarmValue = { v: number; how: "ah" | "vendor" | "illiquid"; soldPerDay: number | null; unitsPerHour: number; hoursToSaturate: number | null; capped: boolean };

/**
 * Per-unit value of an item farmed at `unitsPerHour`, with market saturation: the AH absorbs about
 * one day of its sell-through (sold7 / 7) per hour farmed; units beyond that are valued at vendor.
 * hoursToSaturate = farming hours that produce one day of sales (under 1 = capped).
 * Only applies to AH-valued items with measured sales; illiquid items keep their 50% haircut.
 */
export function farmValue(pricing: Pricing, itemId: number, unitsPerHour: number): FarmValue {
  const base = pricing.value(itemId);
  const sold = pricing.sold7.get(itemId) ?? 0;
  if (base.how !== "ah" || !(sold > 0) || !(unitsPerHour > 0)) return { ...base, soldPerDay: base.how === "ah" && sold > 0 ? sold / 7 : null, unitsPerHour, hoursToSaturate: null, capped: false };
  const soldPerDay = sold / 7, hoursToSaturate = soldPerDay / unitsPerHour;
  if (hoursToSaturate >= 1) return { ...base, soldPerDay, unitsPerHour, hoursToSaturate, capped: false };
  const vendor = pricing.items.get(itemId)?.vendor_sell ?? 0;
  const v = (soldPerDay * base.v + (unitsPerHour - soldPerDay) * vendor) / unitsPerHour;
  return { v, how: base.how, soldPerDay, unitsPerHour, hoursToSaturate, capped: true };
}

export type DropRow = { source: string; source_kind: string; zone: string | null; item_id: number; drop_rate: number; sample_size: number | null; origin: string; observed: number | null };

const DROP_COLS = "source, source_kind, zone, item_id, drop_rate, sample_size, origin, observed";
const ORIGIN_ORDER = "ORDER BY source, source_kind, item_id, CASE origin WHEN 'own-log' THEN 0 ELSE 1 END";

/** Corpses the item was seen on. Own-log rows store no count, so it is estimated from rate x kills (capped at kills). */
export function seenCount(d: Pick<DropRow, "origin" | "observed" | "drop_rate" | "sample_size">): number | null {
  if (d.observed != null) return d.observed;
  if (d.origin !== "own-log" || !(d.sample_size && d.sample_size > 0)) return null;
  return Math.min(d.sample_size, Math.round(d.drop_rate * d.sample_size));
}

/** A drop counts toward reliable value when seen on MIN_SEEN+ corpses (own-log included, via its estimated count). */
export const isReliable = (d: Pick<DropRow, "origin" | "observed" | "drop_rate" | "sample_size">): boolean => (seenCount(d) ?? 0) >= MIN_SEEN;

/** 90% range on a drop's rate; own-log uses its estimated seen count so it gets a real Wilson range, not [p, p]. */
export const dropRangeOf = (d: DropRow): [number, number] => dropRange(d.drop_rate, seenCount(d), d.sample_size);

export type RankOpts = {
  houseId: number; minKills: number; skin?: boolean; all?: boolean; zone?: string | null;
  /** Dungeon clear rows (default on) and their group: 5-man (default) shares item drops five ways. */
  dungeons?: boolean; group?: Group;
  /** Keep 55-60 dungeon trash and bosses as per-mob rows too (default off: they are inside the clear rows). */
  dungeonMobs?: boolean;
};
export type RankRow = {
  source: string; zone: string | null; kills: number; perKill: number; luck: number; ownLog: boolean;
  best: { name: string; v: number; itemId: number | null }; perHour: number | null; perHourLow: number | null; perHourHigh: number | null; perKillLow: number; perKillHigh: number; pace: string;
  /** Pace is not measured: a flat estimate (or the DEFAULT_PACE stand-in) until a run is logged for this source. */
  paceAssumed: boolean;
  /** Most saturating reliable AH drop: farming hours that produce one day of its sales (under 1 = value capped). */
  hoursToSaturate: number | null; saturatedItem: string | null; saturated: boolean;
  /** "dungeon" = a whole clear (perKill is gold per clear, kills the estimated runs behind the samples); absent = a mob/node. */
  kind?: "dungeon";
  dungeon?: Omit<DungeonResult, "best" | "hoursToSaturate" | "saturatedItem" | "saturated">;
};

/** A dungeon clear as a ranking row: per kill = per clear, pace = clears per hour. */
export function dungeonRow(d: DungeonResult): RankRow {
  const { best, hoursToSaturate, saturatedItem, saturated, ...dungeon } = d;
  return {
    source: d.name, zone: d.name, kills: d.runsEstimate ?? 0, perKill: d.perClear, luck: d.luck, ownLog: d.clearSource === "logged",
    best, perHour: d.perHour, perHourLow: d.perHourLow, perHourHigh: d.perHourHigh, perKillLow: d.perClearLow, perKillHigh: d.perClearHigh,
    pace: `${d.minutes} min/clear ${d.clearSource}`, paceAssumed: d.clearSource === "assumed",
    hoursToSaturate, saturatedItem, saturated, kind: "dungeon", dungeon,
  };
}

export function rank(db: Database, opts: RankOpts, pricing: Pricing = loadPricing(db, opts.houseId)): { pricing: Pricing; rows: RankRow[]; dropCount: number } {
  const kinds = opts.skin ? ["mob", "dungeon", "node", "skin"] : ["mob", "dungeon", "node"];
  const zone = opts.zone ?? null;
  const drops = db.query(`SELECT ${DROP_COLS} FROM drops
    WHERE source_kind IN (${kinds.map(() => "?").join(",")}) AND (? IS NULL OR zone = ?) ${ORIGIN_ORDER}`).all(...kinds, zone, zone) as DropRow[];

  const pace = new Map((db.query("SELECT source, per_hour, origin FROM pace").all() as { source: string; per_hour: number; origin: string }[]).map((p) => [p.source, p]));
  type Agg = { source: string; zone: string | null; kills: number; perKill: number; perKillLow: number; perKillHigh: number; luck: number; seen: Set<string>; best: { name: string; v: number; itemId: number | null }; ownLog: boolean; hoursToSaturate: number | null; saturatedItem: string | null; saturated: boolean };
  const agg = new Map<string, Agg>();
  for (const d of drops) {
    const s = agg.get(d.source) ?? { source: d.source, zone: d.zone, kills: 0, perKill: 0, perKillLow: 0, perKillHigh: 0, luck: 0, seen: new Set(), best: { name: "", v: 0, itemId: null }, ownLog: false, hoursToSaturate: null, saturatedItem: null, saturated: false };
    const key = `${d.source_kind}:${d.item_id}`;
    if (s.seen.has(key)) continue; // lower-priority origin for an item already counted
    if (!opts.dungeonMobs && d.source_kind === "mob" && isDungeonMob(d.source, d.zone)) continue; // inside a dungeon clear row
    s.seen.add(key);
    if (d.source_kind !== "skin") s.kills = Math.max(s.kills, d.sample_size ?? 0);
    if (d.origin === "own-log") s.ownLog = true;
    const fv = farmValue(pricing, d.item_id, d.drop_rate * (pace.get(d.source)?.per_hour ?? DEFAULT_PACE));
    const v = d.drop_rate * fv.v;
    if (!isReliable(d)) { s.luck += v; agg.set(d.source, s); continue; }
    s.perKill += v;
    if (fv.hoursToSaturate != null && (s.hoursToSaturate == null || fv.hoursToSaturate < s.hoursToSaturate)) {
      s.hoursToSaturate = fv.hoursToSaturate;
      s.saturatedItem = pricing.items.get(d.item_id)?.name ?? `item ${d.item_id}`;
    }
    if (fv.capped) s.saturated = true;
    const [lo, hi] = dropRangeOf(d);
    s.perKillLow += lo * (v / (d.drop_rate || 1));
    s.perKillHigh += hi * (v / (d.drop_rate || 1));
    if (v > s.best.v) s.best = { name: pricing.items.get(d.item_id)?.name ?? `item ${d.item_id}`, v, itemId: d.item_id };
    agg.set(d.source, s);
  }

  const dungeonRows = opts.dungeons === false ? [] : dungeonClears(db, pricing, { group: opts.group })
    .filter((d) => zone == null || d.name === zone || DUNGEONS.some((x) => x.key === d.key && x.zones.includes(zone)))
    .map(dungeonRow);
  const rows = [...agg.values()]
    .filter((s) => s.ownLog || s.kills >= opts.minKills)
    .map(({ seen: _seen, ...s }): RankRow => {
      const p = pace.get(s.source);
      return { ...s, perHour: p ? s.perKill * p.per_hour : null, perHourLow: p ? s.perKillLow * p.per_hour : null, perHourHigh: p ? s.perKillHigh * p.per_hour : null, pace: p ? `${p.per_hour}/h ${p.origin}` : "no pace", paceAssumed: !p || p.origin !== "own-log" };
    })
    .concat(dungeonRows)
    .filter((r) => opts.all || r.perHour != null)
    // Ranked on the conservative (low) end of the 90% range, so a thin sample can't top the list on one lucky streak.
    .sort((a, b) => opts.all ? b.perKillLow - a.perKillLow || b.perKill - a.perKill : (b.perHourLow ?? -1) - (a.perHourLow ?? -1) || b.perKill - a.perKill);
  return { pricing, rows, dropCount: drops.length };
}

export type SourceDrop = DropRow & { name: string; value: number; how: string; perKill: number; rateLow: number; rateHigh: number; reliable: boolean; soldPerDay: number | null; hoursToSaturate: number | null; capped: boolean };

/** Every drop of one source (all kinds, own-log first, duplicates by lower-priority origin removed), valued. */
export function sourceDetail(db: Database, source: string, pricing: Pricing) {
  const all = db.query(`SELECT ${DROP_COLS} FROM drops WHERE source = ? ${ORIGIN_ORDER}`).all(source) as DropRow[];
  const p = db.query("SELECT per_hour, origin FROM pace WHERE source = ?").get(source) as { per_hour: number; origin: string } | null;
  const seen = new Set<string>();
  const drops: SourceDrop[] = [];
  for (const d of all) {
    const key = `${d.source_kind}:${d.item_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const val = farmValue(pricing, d.item_id, d.drop_rate * (p?.per_hour ?? DEFAULT_PACE));
    const [lo, hi] = dropRangeOf(d);
    drops.push({ ...d, name: pricing.items.get(d.item_id)?.name ?? `item ${d.item_id}`, value: val.v, how: val.how, perKill: d.drop_rate * val.v, rateLow: lo, rateHigh: hi, reliable: isReliable(d), soldPerDay: val.soldPerDay, hoursToSaturate: val.hoursToSaturate, capped: val.capped });
  }
  drops.sort((a, b) => b.perKill - a.perKill);
  const sum = (f: (d: SourceDrop) => boolean) => drops.filter(f).reduce((s, d) => s + d.perKill, 0);
  // Measured pace from your logged runs, with a 90% range: a 10-minute sample is only ~15 kills.
  const hasRuns = hasTable(db, "runs");
  const runTot = hasRuns ? db.query("SELECT COALESCE(SUM(minutes), 0) AS minutes, COALESCE(SUM(kills), 0) AS kills, COUNT(*) AS runs FROM runs WHERE source = ?").get(source) as { minutes: number; kills: number; runs: number } : { minutes: 0, kills: 0, runs: 0 };
  const measured = runTot.runs ? { ...runTot, perHour: (runTot.kills * 60) / runTot.minutes, range: paceRange(runTot.kills, runTot.minutes) } : null;
  const reliable = sum((d) => d.source_kind !== "skin" && d.reliable);
  return {
    source, zone: drops[0]?.zone ?? null,
    kills: Math.max(0, ...drops.filter((d) => d.source_kind !== "skin").map((d) => d.sample_size ?? 0)),
    pace: p, paceAssumed: !p || p.origin !== "own-log", measured, drops,
    totals: {
      reliable, luck: sum((d) => d.source_kind !== "skin" && !d.reliable),
      skinReliable: sum((d) => d.source_kind === "skin" && d.reliable), skinLuck: sum((d) => d.source_kind === "skin" && !d.reliable),
      perHour: p ? reliable * p.per_hour : null,
    },
  };
}
