import { describe, expect, test } from "bun:test";
import { openDb } from "../lib/db";
import { detectAnomaly, valueBasis, THIN_LISTINGS } from "../lib/anomaly";
import { loadPricing, rank } from "../lib/rank";

const H = 113;
const iso = (h: number) => new Date(Date.UTC(2026, 11, 22) + h * 3_600_000).toISOString();

type Row = { p20: number; listings?: number };
/** One snapshot per row, `step` hours apart, newest at hour 0. */
function seed(series: Record<number, Row[]>, step = 1) {
  const db = openDb(":memory:");
  const len = Math.max(...Object.values(series).map((s) => s.length));
  const snap = db.prepare("INSERT INTO snapshots (house_id, kind, fetched_at, market_at, n_auctions) VALUES (?, 'commodities', ?, ?, 1) RETURNING id");
  const ip = db.prepare("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit, sold_est) VALUES (?, ?, ?, 50, ?, ?, ?, 1)");
  for (let i = 0; i < len; i++) {
    const t = iso(-(len - 1 - i) * step);
    const { id } = snap.get(H, t, t) as { id: number };
    for (const [item, rows] of Object.entries(series)) {
      const r = rows[i - (len - rows.length)];
      if (r) ip.run(id, Number(item), r.listings ?? 100, r.p20 - 1, r.p20, r.p20);
    }
  }
  for (const item of Object.keys(series)) db.prepare("INSERT INTO items (item_id, name, vendor_sell, quality, item_class, item_level) VALUES (?, ?, 10, 1, 'Trade Goods', 20)").run(Number(item), `Thing ${item}`);
  return db;
}
const flat = (n: number, p20: number, listings = 100): Row[] => Array.from({ length: n }, () => ({ p20, listings }));

describe("detectAnomaly", () => {
  const base = { latest: 1000, median7: 1000, listings: 50, prior: null };
  test("normal price: none; spike only above +30%", () => {
    expect(detectAnomaly(base)).toBeNull();
    expect(detectAnomaly({ ...base, latest: 1300 })).toBeNull();
    expect(detectAnomaly({ ...base, latest: 1301 })?.kind).toBe("spike");
  });
  test("dip only below -30%", () => {
    expect(detectAnomaly({ ...base, latest: 700 })).toBeNull();
    const d = detectAnomaly({ ...base, latest: 660 })!;
    expect(d.kind).toBe("dip");
    expect(d.note).toBe("Dip: −34% vs 7-day median");
  });
  test("thin under 10 listings is called out only when it holds the value", () => {
    expect(detectAnomaly({ ...base, latest: 1100, listings: THIN_LISTINGS })).toBeNull();
    expect(detectAnomaly({ ...base, latest: 1100, listings: 6 })?.note).toBe("Thin market: 6 listings — valued at the median");
    expect(detectAnomaly({ ...base, latest: 1000, listings: 6 })).toBeNull(); // at/below the median nothing is held
  });
  test("a few odd listings are not a spike or a dip", () => {
    expect(detectAnomaly({ ...base, latest: 2000, listings: 6 })?.kind).toBe("thin");
    expect(detectAnomaly({ ...base, latest: 500, listings: 6 })).toBeNull();
  });
  test("buyout needs both the listings drop and the price rise", () => {
    const prior = { listings: 132, p20: 1000, hours: 2 };
    expect(detectAnomaly({ ...base, latest: 1050, listings: 66, prior })?.kind).toBe("buyout");
    expect(detectAnomaly({ ...base, latest: 1049, listings: 66, prior })).toBeNull();
    expect(detectAnomaly({ ...base, latest: 1050, listings: 67, prior })).toBeNull();
  });
  test("no median yet: no spike or dip", () => {
    expect(detectAnomaly({ ...base, latest: 9000, median7: null })).toBeNull();
    expect(detectAnomaly({ ...base, median7: null, listings: 5 })).toBeNull();
  });
  test("only outliers are held at the median", () => {
    const spike = detectAnomaly({ ...base, latest: 1400 });
    expect(valueBasis(1400, 1000, spike)).toBe(1000);
    expect(valueBasis(1140, 1000, null)).toBe(1140);
    expect(valueBasis(600, 1000, detectAnomaly({ ...base, latest: 600 }))).toBe(600);
  });
});

describe("pricing with anomalies", () => {
  test("a +14% move follows the latest p20 (the Firewater case)", () => {
    const p = loadPricing(seed({ 12820: [...flat(20, 15000), { p20: 17052, listings: 100 }] }), H);
    expect(p.anomaly.get(12820)).toBeUndefined();
    expect(Math.round(p.value(12820).v)).toBe(16199);
  });
  test("a +40% spike is held at the 7-day median", () => {
    const p = loadPricing(seed({ 1: [...flat(20, 1000), { p20: 1400 }] }), H);
    expect(p.value(1).v).toBe(950);
    expect(p.anomaly.get(1)).toMatchObject({ kind: "spike", note: "Spike: +40% vs 7-day median — valued at the median" });
    expect(p.now.get(1)).toEqual({ p20: 1400, min: 1399, listings: 100, at: iso(0) });
  });
  test("buyout from three hourly snapshots", () => {
    const db = seed({ 1: [...flat(20, 15000, 130), { p20: 15353, listings: 132 }, { p20: 16050, listings: 82 }, { p20: 17052, listings: 38 }] });
    const p = loadPricing(db, H);
    // Flagged, not held: buyers are paying 17052 (the Winterfall Firewater case, 2026-12-22).
    expect(p.anomaly.get(1)).toMatchObject({ kind: "buyout", note: "Buyout in progress: listings 132→38 in 2h, price +11%" });
    expect(p.ah.get(1)!.price).toBe(17052);
    // As of the middle snapshot the drop is not yet 50%.
    expect(loadPricing(db, H, iso(-1)).anomaly.get(1)).toBeUndefined();
  });
  test("a base snapshot far older than 2h is not a buyout", () => {
    const p = loadPricing(seed({ 1: [...flat(20, 1000), { p20: 1100, listings: 30 }] }, 6), H);
    expect(p.anomaly.get(1)).toBeUndefined();
  });
  test("a dip is flagged and not capped", () => {
    const p = loadPricing(seed({ 1: [...flat(20, 1000), { p20: 600 }] }), H);
    expect(p.anomaly.get(1)?.kind).toBe("dip");
    expect(p.value(1).v).toBe(570);
  });
  test("thin market is flagged; under MIN_LISTINGS is vendor with no flag but still has AH now", () => {
    const p = loadPricing(seed({ 1: [...flat(20, 1000, 6), { p20: 1100, listings: 6 }], 2: [...flat(20, 1000), { p20: 1100, listings: 2 }] }), H);
    expect(p.anomaly.get(1)?.kind).toBe("thin");
    expect(p.ah.get(1)!.price).toBe(1000);
    expect(p.anomaly.get(2)).toBeUndefined();
    expect(p.value(2).how).toBe("vendor");
    expect(p.now.get(2)?.p20).toBe(1100);
  });
  test("ranking order follows the current price unless it is an outlier", () => {
    const db = seed({ 1: [...flat(20, 1000), { p20: 1200 }], 2: [...flat(20, 1100), { p20: 1100 }], 3: [...flat(20, 900), { p20: 5000 }] });
    for (const [mob, item] of [["Riser", 1], ["Steady", 2], ["Spiked", 3]] as const)
      db.prepare("INSERT INTO drops (source, source_kind, zone, item_id, drop_rate, sample_size, origin, observed) VALUES (?, 'mob', 'Z', ?, 0.5, 400, 'droptables', 200)").run(mob, item);
    const rows = rank(db, { houseId: H, minKills: 30, all: true }).rows;
    expect(rows.map((r) => r.source)).toEqual(["Riser", "Steady", "Spiked"]);
    expect(rows[2].best.itemId).toBe(3);
  });
});

describe("new price level (shift)", () => {
  const b = { latest: 1900, median7: 1000, listings: 30 };
  test("a high price that held for ~2h is a new level, valued at the current price", () => {
    const a = detectAnomaly({ ...b, prior: { listings: 28, p20: 1980, hours: 2 } });
    expect(a?.kind).toBe("shift");
    expect(valueBasis(1900, 1000, a)).toBe(1900);
  });
  test("a fresh jump (2h ago it was normal) is still a spike, held at the median", () => {
    const a = detectAnomaly({ ...b, prior: { listings: 28, p20: 1050, hours: 2 } });
    expect(a?.kind).toBe("spike");
    expect(valueBasis(1900, 1000, a)).toBe(1000);
  });
  test("still moving fast (outside the band) is a spike", () => {
    expect(detectAnomaly({ ...b, prior: { listings: 28, p20: 1400, hours: 2 } })?.kind).toBe("spike");
  });
});
