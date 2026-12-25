// "24h ago" must pick the snapshot a day back even though Blizzard's publish time wanders by seconds from
// hour to hour (live: 2026-12-22T02:32:30 vs 2026-12-21T02:32:31, 1 s *after* anchor - 24h), and a sold-out item gets "Not listed", not a
// verdict on its stale last price.
import { describe, expect, test } from "bun:test";
import { openDb } from "../lib/db";
import { goneItems } from "../lib/gone";
import { marketSummary, type MarketHourly } from "../lib/market";
import { listedNow, loadSamples, sellReport, WINDOW_SLACK_MS } from "../lib/signals";

const T0 = Date.parse("2026-12-20T02:32:30Z");
const DRIFT = -1500; // ms per hour: each publish a little earlier, so the one a day back sits just after anchor - 24h
const at = (h: number) => new Date(T0 + h * 3.6e6 + h * DRIFT).toISOString();

function snap(db: ReturnType<typeof openDb>, id: number, h: number, kind: string, rows: [number, number, number][]) {
  db.query("INSERT INTO snapshots (id, house_id, kind, fetched_at, market_at, n_auctions) VALUES (?, 1, ?, ?, ?, 0)").run(id, kind, at(h), at(h));
  for (const [item, listings, p20] of rows)
    db.query("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, item, listings, listings, p20, p20, p20);
}

describe("24h window slack", () => {
  test("slack covers drift but not a whole extra hour", () => {
    expect(WINDOW_SLACK_MS).toBeGreaterThan(24 * Math.abs(DRIFT));
    expect(WINDOW_SLACK_MS).toBeLessThan(30 * 60_000);
  });

  test("gone: base is the snapshot 24h back, not 25h", () => {
    const db = openDb(":memory:");
    for (let h = 0; h <= 25; h++) snap(db, h + 1, h, "commodities", h === 25 ? [] : [[10, 5, 100]]);
    const rows = goneItems(db, 1, { hours: 24, minListings: 3, describe: (id) => ({ name: `item ${id}`, quality: 1 }) });
    expect(rows.map((r) => r.lastSeenAt)).toEqual([at(1)]); // 25 - 24 = hour 1; without slack it was hour 0
  });

  test("market 'ago' is the point 24h back", () => {
    const pt = (h: number, cap: number): MarketHourly => ({ at: at(h), cap, volume: 0, ahcut: 0, items: 0, listings: 0, units: 0, cpi: null, breakdown: { categories: {}, tradeGoods: {}, basketPrices: {} } as never });
    const s = [pt(0, 50), pt(1, 100), pt(25, 200)];
    expect(marketSummary(s).change24h.cap).toBe(100); // vs hour 1 (100), not hour 0 (50 -> +300%)
  });
});

describe("sold-out sell verdict", () => {
  test("absent from the latest snapshot of its kind -> Not listed", () => {
    const db = openDb(":memory:");
    for (let h = 0; h < 6; h++) snap(db, h + 1, h, "items", [[7, 2, 1000 + h], [8, 1, 500]]);
    snap(db, 7, 6, "items", [[8, 1, 500]]); // 7 sold out
    expect(listedNow(db, 1, 7)).toBe(false);
    expect(listedNow(db, 1, 8)).toBe(true);
    expect(listedNow(db, 1, 999)).toBe(false);
    const s7 = loadSamples(db, 1, 7, at(0));
    const r = sellReport(s7, 1, [], T0, listedNow(db, 1, 7));
    expect(r.verdict.verdict).toBe("Not listed — none on the AH now");
    expect(r.verdict.netEach).toBeNull();
    expect(r.verdict.reason).toContain("last seen");
    expect(sellReport(loadSamples(db, 1, 8, at(0)), 1, [], T0, true).verdict.verdict).not.toBe("Not listed — none on the AH now");
  });
});
