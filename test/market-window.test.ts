// The market page's cards follow its 1d/7d/30d filter: marketSummary(series, windowMs) gives totals over the window and
// changes vs the window before (cap and CPI vs the point one window back), null until a full baseline exists.
import { describe, expect, test } from "bun:test";
import { marketSummary, type MarketHourly } from "../lib/market";
import { DAY } from "../lib/time";

const T0 = Date.parse("2026-12-01T00:00:00Z");
const pt = (h: number, cap: number, volume: number, cpi: number): MarketHourly => ({
  at: new Date(T0 + h * 3.6e6).toISOString(), cap, volume, ahcut: volume * 0.05, items: 0, listings: 0, units: 0, cpi,
  breakdown: { categories: {}, tradeGoods: {}, basketPrices: {} } as never,
});
// 14 days hourly: cap 100 in week 1 and 150 in week 2, volume 10/h then 20/h, CPI 100 then 110.
const series = Array.from({ length: 14 * 24 + 1 }, (_, h) => (h <= 7 * 24 ? pt(h, 100, 10, 100) : pt(h, 150, 20, 110)));

describe("market summary window", () => {
  test("7d window compares with the week before", () => {
    const w = marketSummary(series, 7 * DAY).window!;
    expect(w.days).toBe(7);
    expect(w.volume).toBe(7 * 24 * 20);
    expect(w.change.cap).toBe(50);
    expect(w.change.cpi).toBe(10);
    expect(w.change.volume).toBe(100);
    expect(w.change.ahcut).toBe(100);
  });

  test("default window is 24h and matches change24h", () => {
    const s = marketSummary(series);
    expect(s.window!.days).toBe(1);
    expect(s.window!.change.cap).toBe(s.change24h.cap);
    expect(s.window!.volume).toBe(s.latest!.volume24h);
  });

  test("30d window without a full baseline reports null, not a fake change", () => {
    const w = marketSummary(series, 30 * DAY).window!;
    expect(w.change).toEqual({ cap: null, volume: null, ahcut: null, cpi: null });
    expect(w.hours).toBeLessThan(30 * 24);
  });
});
