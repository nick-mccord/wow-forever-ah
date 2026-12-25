import { describe, expect, test } from "bun:test";
import { openDb } from "../lib/db";
import { ahCut } from "../lib/signals";
import { buildBasket, loadBasket, loadMarket, marketPoint, marketSummary, selectBasket, snapshotMarketHook, updateMarket, type ItemInfo, type MarketRow } from "../lib/market";
import { clusterTimes } from "../lib/market";

const mem = () => openDb(":memory:");
const T0 = Date.parse("2026-12-08T00:00:00Z");
const iso = (h: number) => new Date(T0 + h * 3.6e6).toISOString();
const row = (o: Partial<MarketRow> & { item_id: number }): MarketRow => ({ kind: "commodities", listings: 10, quantity: 100, p20: 100, median: 100, sold: 0, fresh: true, ...o });
const info = (o: Partial<ItemInfo> = {}): ItemInfo => ({ quality: 1, item_class: "Trade Goods", subclass: "Herb", item_level: 20, vendor_sell: 10, ...o });

// [item, listings, quantity, price, sold]
function snap(db: ReturnType<typeof mem>, id: number, h: number, kind: string, rows: [number, number, number, number, number][]) {
  db.query("INSERT INTO snapshots (id, house_id, kind, fetched_at, market_at, n_auctions) VALUES (?, 1, ?, ?, ?, 0)").run(id, kind, iso(h), iso(h));
  for (const [item, listings, qty, p, sold] of rows)
    db.query("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit, sold_est) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, item, listings, qty, p, p, p, sold);
}
const item = (db: ReturnType<typeof mem>, id: number, o: Partial<ItemInfo> = {}) => {
  const i = info(o);
  db.query("INSERT INTO items (item_id, name, vendor_sell, quality, item_class, item_level, subclass) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, `item ${id}`, i.vendor_sell, i.quality, i.item_class, i.item_level, i.subclass ?? null);
};

describe("marketPoint", () => {
  test("cap = Σ quantity × min(p20, median); excludes grey, suspect and thin items; breadth counts everything", () => {
    const items = new Map<number, ItemInfo>([
      [1, info()],
      [2, info({ quality: 0 })], // grey
      [3, info({ item_class: "Armor", quality: 1, item_level: 9, vendor_sell: 28, subclass: null })], // suspect at 98g
      [4, info()],
    ]);
    const p = marketPoint(iso(0), [
      row({ item_id: 1, p20: 100, median: 150, quantity: 10 }),
      row({ item_id: 2, quantity: 50 }),
      row({ item_id: 3, kind: "items", p20: 980000, median: 980000, quantity: 1 }),
      row({ item_id: 4, listings: 2, quantity: 7 }), // under 3 listings
    ], items, new Map(), []);
    expect(p.cap).toBe(1000);
    expect(p.items).toBe(4);
    expect(p.listings).toBe(32);
    expect(p.units).toBe(68);
    expect(p.breakdown.categories["Trade Goods"].cap).toBe(1000);
    expect(p.breakdown.tradeGoods.Herb.cap).toBe(1000);
  });
  test("clips each price to 4x its trailing median", () => {
    const p = marketPoint(iso(0), [row({ item_id: 1, p20: 10000, median: 10000, quantity: 1 })], new Map([[1, info()]]), new Map([["commodities:1", 100]]), []);
    expect(p.cap).toBe(400);
  });
  test("volume uses sold_est × price, fresh snapshots only; AH cut = ahCut × volume", () => {
    const p = marketPoint(iso(0), [
      row({ item_id: 1, sold: 20, p20: 100, median: 100 }),
      row({ item_id: 2, sold: 999, fresh: false }), // carried-forward snapshot: its sales were counted already
    ], new Map(), new Map(), []);
    expect(p.volume).toBe(2000);
    expect(p.ahcut).toBe(Math.round(2000 * ahCut));
  });
  test("CPI is 100 at base and moves with prices; weights renormalise over priced items", () => {
    const basket = [{ item_id: 1, weight: 0.75, base_price: 100 }, { item_id: 2, weight: 0.25, base_price: 200 }];
    const at = (p1: number, p2: number | null) => marketPoint(iso(0), [row({ item_id: 1, p20: p1, median: p1 }), ...(p2 == null ? [] : [row({ item_id: 2, p20: p2, median: p2 })])], new Map(), new Map(), basket).cpi;
    expect(at(100, 200)).toBe(100);
    expect(at(110, 200)).toBe(107.5);
    expect(at(100, 300)).toBe(112.5);
    expect(at(120, null)).toBe(120);
  });
});

describe("selectBasket", () => {
  const h = (rows: [number, number, number, number][]) => new Map(rows.map(([id, listings, p, sold]) => [id, { listings, p20: p, median: p, sold }]));
  const history = [
    h([[1, 25, 100, 0], [2, 30, 50, 0], [3, 40, 10, 0], [4, 19, 1000, 0], [5, 25, 100, 0]]),
    h([[1, 25, 110, 10], [2, 30, 50, 40], [3, 40, 10, 0], [4, 50, 1000, 100], [5, 25, 100, 0]]),
    h([[1, 25, 120, 10], [2, 30, 50, 0], [3, 40, 10, 0], [4, 50, 1000, 100]]), // 5 missing here
  ];
  const items = new Map<number, ItemInfo>([[3, info({ quality: 0 })]]);
  test("needs 20+ listings in every snapshot, skips grey, ranks by volume, weights are volume shares, base = first price", () => {
    const b = selectBasket(history, items, 25);
    // 1: (0 + 1100 + 1200) / 3 = 766.7; 2: 2000 / 3 = 666.7; 3 grey; 4 had 19 listings once; 5 missing once
    expect(b.map((x) => x.item_id)).toEqual([1, 2]);
    expect(b[0].weight).toBeCloseTo(2300 / 4300, 6);
    expect(b.map((x) => x.base_price)).toEqual([100, 50]);
  });
  test("stable: same history gives the same basket, ties break on item id", () => {
    const tie = [h([[9, 25, 100, 0], [8, 25, 100, 0], [7, 25, 100, 0]])];
    expect(selectBasket(tie, new Map(), 2).map((x) => x.item_id)).toEqual([7, 8]);
    expect(selectBasket(tie, new Map(), 2)).toEqual(selectBasket(tie, new Map(), 2));
    expect(selectBasket(tie, new Map(), 2).map((x) => x.weight)).toEqual([0.5, 0.5]);
  });
});

describe("updateMarket (db)", () => {
  function seed() {
    const db = mem();
    for (const id of [1, 2, 3]) item(db, id);
    item(db, 4, { quality: 0 });
    for (let h = 0; h < 4; h++) {
      snap(db, 10 + h * 2, h, "commodities", [[1, 25, 10, 100 + h * 10, h ? 2 : 0], [2, 30, 5, 200, h ? 1 : 0], [4, 25, 100, 50, 5]]);
      if (h !== 2) snap(db, 11 + h * 2, h, "items", [[3, 4, 1, 5000, h ? 1 : 0]]); // items feed unchanged (304) at h=2
    }
    return db;
  }
  test("backfills every market time, carries the last items snapshot forward, builds the basket once", () => {
    const db = seed();
    const r = updateMarket(db, 1);
    expect(r).toEqual({ written: 4, basket: 2, built: true });
    const s = loadMarket(db, 1);
    expect(s.map((p) => p.at)).toEqual([iso(0), iso(1), iso(2), iso(3)]);
    // h=2: commodities 10×120 + 5×200, items carried: 1×5000; volume: only fresh commodities sales
    expect(s[2].cap).toBe(1200 + 1000 + 5000);
    expect(s[2].volume).toBe(2 * 120 + 200);
    expect(s[0].cpi).toBe(100);
    expect(s[3].cpi!).toBeGreaterThan(100);
    expect(s[3].breakdown.categories["Trade Goods"].cap).toBe(1300 + 1000 + 5000);
  });
  test("idempotent: a second run writes nothing and changes nothing; basket is not rebuilt", () => {
    const db = seed();
    updateMarket(db, 1);
    const before = JSON.stringify(loadMarket(db, 1)), basket = JSON.stringify(loadBasket(db, 1));
    expect(updateMarket(db, 1)).toEqual({ written: 0, basket: 2, built: false });
    expect(updateMarket(db, 1, { full: true }).written).toBe(4);
    expect(JSON.stringify(loadMarket(db, 1))).toBe(before);
    expect(JSON.stringify(loadBasket(db, 1))).toBe(basket);
    snap(db, 50, 4, "commodities", [[1, 25, 10, 999, 0], [2, 30, 5, 200, 0]]);
    expect(updateMarket(db, 1).written).toBe(1);
    expect(JSON.stringify(loadBasket(db, 1))).toBe(basket); // new history does not move the basket
    expect(buildBasket(db, 1).length).toBe(2);
  });
  test("summary: 24h volume, category shares", () => {
    const db = seed();
    updateMarket(db, 1);
    const sum = marketSummary(loadMarket(db, 1));
    expect(sum.latest!.volume24h).toBe(loadMarket(db, 1).reduce((a, p) => a + p.volume, 0));
    expect(sum.categories[0].name).toBe("Trade Goods");
    expect(sum.categories[0].capPct).toBe(100);
  });
});

describe("snapshot hook", () => {
  test("records a failure in problems instead of throwing", () => {
    const problems: string[] = [], lines: string[] = [];
    snapshotMarketHook(mem(), [1], problems, lines, () => { throw new Error("boom"); });
    expect(problems).toEqual(["house 1 market: Error: boom"]);
  });
  test("runs the incremental update and reports it", () => {
    const db = mem();
    item(db, 1);
    snap(db, 1, 0, "commodities", [[1, 25, 10, 100, 0]]);
    const problems: string[] = [], lines: string[] = [];
    snapshotMarketHook(db, [1], problems, lines);
    expect(problems).toEqual([]);
    expect(lines[0]).toContain("1 point(s)");
    expect(loadMarket(db, 1).length).toBe(1);
  });
});

test("clusterTimes merges a publish's gear/commodities times, keeps hours apart", () => {
  const c = clusterTimes(["2026-12-11T01:30:07Z", "2026-12-11T01:30:08Z", "2026-12-11T02:30:09Z", "2026-12-11T02:30:09Z"]);
  expect(c.get("2026-12-11T01:30:07Z")).toEqual({ key: "2026-12-11T01:30:08Z", first: "2026-12-11T01:30:07Z" });
  expect(c.get("2026-12-11T02:30:09Z")).toEqual({ key: "2026-12-11T02:30:09Z", first: "2026-12-11T02:30:09Z" });
});
