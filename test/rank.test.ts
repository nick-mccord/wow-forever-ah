import { describe, expect, test } from "bun:test";
import { openDb } from "../lib/db";
import { farmValue, isReliable, dropRangeOf, loadPricing, rank, sourceDetail, type DropRow } from "../lib/rank";
import { NAIVE_MIN_SAMPLES } from "../lib/forecast";

const H = 113;
const iso = (h: number) => new Date(Date.UTC(2026, 11, 20) + h * 3_600_000).toISOString();

/** One 'items' snapshot every 2h for `n` snapshots ending at hour `end`; prices[i] / sold[i] per snapshot. */
function seed(item: number, prices: number[], sold: number[] = [], opts: { vendor?: number; listings?: number; end?: number } = {}) {
  const db = openDb(":memory:");
  const end = opts.end ?? 0;
  const snap = db.prepare("INSERT INTO snapshots (house_id, kind, fetched_at, market_at, n_auctions) VALUES (?, 'items', ?, ?, 1) RETURNING id");
  const ip = db.prepare("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit, sold_est) VALUES (?, ?, ?, 50, ?, ?, ?, ?)");
  prices.forEach((p, i) => {
    const t = iso(end - (prices.length - 1 - i) * 2);
    const { id } = snap.get(H, t, t) as { id: number };
    ip.run(id, item, opts.listings ?? 10, p, p, p, sold[i] ?? 0);
  });
  db.prepare("INSERT INTO items (item_id, name, vendor_sell, quality, item_class, item_level) VALUES (?, 'Thing', ?, 1, 'Trade Goods', 20)").run(item, opts.vendor ?? 10);
  return db;
}

describe("price basis", () => {
  test("a spike in the latest snapshot is capped by the 7-day median p20", () => {
    const db = seed(1, [...Array(20).fill(1500), 5860], Array(21).fill(1));
    const a = loadPricing(db, H).ah.get(1)!;
    expect(a.latest).toBe(5860);
    expect(a.median7).toBe(1500);
    expect(a.price).toBe(1500);
  });
  test("a drop below the median is used as-is (min of the two)", () => {
    const a = loadPricing(seed(1, [...Array(20).fill(1500), 900], Array(21).fill(1)), H).ah.get(1)!;
    expect(a.price).toBe(900);
  });
  test("under NAIVE_MIN_SAMPLES snapshots there is no baseline: latest price", () => {
    const a = loadPricing(seed(1, [...Array(NAIVE_MIN_SAMPLES - 2).fill(1500), 5860]), H).ah.get(1)!;
    expect(a.median7).toBeNull();
    expect(a.price).toBe(5860);
  });
  test("AH value is net of the 5% cut and floored at vendor", () => {
    const p = loadPricing(seed(1, Array(13).fill(1000), Array(13).fill(1), { vendor: 10 }), H);
    expect(p.value(1)).toEqual({ v: 950, how: "ah" });
    const v = loadPricing(seed(1, Array(13).fill(1000), Array(13).fill(1), { vendor: 990 }), H);
    expect(v.value(1)).toEqual({ v: 990, how: "vendor" });
  });
});

describe("7-day sales window", () => {
  test("anchored on the as-of snapshot, exactly 7 days, ISO comparison", () => {
    // 10 days of 2h snapshots, 1 sale each; the window ending at the last one holds 7 days = 84 snapshots (+1 at the boundary).
    const db = seed(1, Array(121).fill(1000), Array(121).fill(1), { end: 0 });
    expect(loadPricing(db, H).sold7.get(1)).toBe(85);
    // asOf 2 days earlier: still a 7-day window, anchored there, not on the wall clock.
    expect(loadPricing(db, H, iso(-48)).sold7.get(1)).toBe(85);
  });
});

describe("market saturation", () => {
  test("units beyond one day of sales per farmed hour are valued at vendor", () => {
    // 4.6 sold/day (32.2/week), 26 farmed/hour, AH 950 net, vendor 10
    const db = seed(1, Array(13).fill(1000), [...Array(12).fill(2), 8.2], { vendor: 10 });
    const p = loadPricing(db, H);
    const f = farmValue(p, 1, 26);
    expect(f.capped).toBe(true);
    expect(f.soldPerDay).toBeCloseTo(32.2 / 7, 6);
    expect(f.hoursToSaturate).toBeCloseTo(32.2 / 7 / 26, 6);
    expect(f.v).toBeCloseTo((4.6 * 950 + 21.4 * 10) / 26, 6);
    const slow = farmValue(p, 1, 2);
    expect(slow.capped).toBe(false);
    expect(slow.v).toBe(950);
  });
  test("rank rows expose the saturation signal", () => {
    const db = seed(1, Array(13).fill(1000), [...Array(12).fill(2), 8.2], { vendor: 10 });
    db.exec(`INSERT INTO drops (source, source_kind, zone, item_id, drop_rate, sample_size, origin, observed) VALUES ('Golem', 'mob', 'Z', 1, 0.5, 400, 'droptables', 200)`);
    db.exec(`INSERT INTO pace (source, per_hour, origin) VALUES ('Golem', 60, 'est')`);
    const r = rank(db, { houseId: H, minKills: 30 }).rows[0];
    expect(r.saturated).toBe(true);
    expect(r.saturatedItem).toBe("Thing");
    expect(r.hoursToSaturate!).toBeLessThan(1);
    expect(r.perKill).toBeLessThan(0.5 * 950);
    expect(r.paceAssumed).toBe(true);
    expect(sourceDetail(db, "Golem", loadPricing(db, H)).drops[0].capped).toBe(true);
  });
});

describe("own-log drops", () => {
  const d = (o: Partial<DropRow>): DropRow => ({ source: "X", source_kind: "mob", zone: null, item_id: 1, drop_rate: 0.1, sample_size: 10, origin: "own-log", observed: null, ...o });
  test("respect the sample minimum via rate x kills", () => {
    expect(isReliable(d({ drop_rate: 0.1, sample_size: 10 }))).toBe(false); // ~1 corpse
    expect(isReliable(d({ drop_rate: 0.1, sample_size: 50 }))).toBe(true); // ~5 corpses
  });
  test("get a real Wilson range, not [p, p]", () => {
    const [lo, hi] = dropRangeOf(d({ drop_rate: 0.1, sample_size: 50 }));
    expect(lo).toBeLessThan(0.1);
    expect(hi).toBeGreaterThan(0.1);
  });
  test("own-log pace is not assumed", () => {
    const db = seed(1, Array(13).fill(1000), Array(13).fill(100));
    db.exec(`INSERT INTO drops (source, source_kind, zone, item_id, drop_rate, sample_size, origin, observed) VALUES ('Boar', 'mob', 'Z', 1, 0.2, 100, 'own-log', NULL)`);
    db.exec(`INSERT INTO pace (source, per_hour, origin) VALUES ('Boar', 75, 'own-log')`);
    expect(rank(db, { houseId: H, minKills: 30 }).rows[0].paceAssumed).toBe(false);
  });
});
