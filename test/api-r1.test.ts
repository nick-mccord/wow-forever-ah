import { describe, expect, test } from "bun:test";
import { openDb } from "../lib/db";
import { buildSpark, downsample, loadPoints, lowConfidence, soldPerDay, sparksFor, type Point } from "../lib/sparkline";
import { buildHeatmap, itemHeatmap, READY_SAMPLES_PER_BUCKET } from "../lib/heatmap";
import { ensureRecurSchema, expand, loadRules, seriesOf, setRecur, WEEK, type Ev } from "../lib/recurring";
import { DAY, HOUR } from "../lib/time";

const T0 = Date.parse("2026-12-08T00:23:00Z");
const pts = (n: number, f: (i: number) => Partial<Point> = () => ({})): Point[] =>
  Array.from({ length: n }, (_, i) => ({ t: T0 + i * HOUR, p20: 100 + i, listings: 10, quantity: 50, sold: 2, ...f(i) }));

describe("downsample", () => {
  test("keeps every point when n <= max", () => {
    const d = downsample(pts(10));
    expect(d.p20).toHaveLength(10);
    expect(d.p20[0]).toBe(100);
  });
  test("caps at 24 points and averages each chunk", () => {
    const d = downsample(pts(168)); // 7 per chunk
    expect(d.p20.length).toBeLessThanOrEqual(24);
    expect(d.p20).toHaveLength(24);
    expect(d.p20[0]).toBe(103); // mean of 100..106
    expect(d.listings.every((l) => l === 10)).toBe(true);
  });
  test("uneven split stays <= max", () => {
    for (const n of [25, 47, 49, 100, 1000]) expect(downsample(pts(n)).p20.length).toBeLessThanOrEqual(24);
  });
  test("chunk with no prices is null, empty input is empty", () => {
    expect(downsample(pts(3, (i) => ({ p20: i === 1 ? null : 5 }))).p20).toEqual([5, null, 5]);
    expect(downsample([])).toEqual({ p20: [], listings: [] });
  });
});

describe("lowConfidence", () => {
  test("enough listings and points is confident", () => expect(lowConfidence(pts(5))).toBe(false));
  test("under 5 current listings", () => expect(lowConfidence(pts(5, (i) => ({ listings: i === 4 ? 4 : 10 })))).toBe(true));
  test("under 3 priced points", () => {
    expect(lowConfidence(pts(2))).toBe(true);
    expect(lowConfidence(pts(5, (i) => ({ p20: i < 3 ? null : 100 })))).toBe(true);
  });
  test("no points", () => expect(lowConfidence([])).toBe(true));
});

describe("soldPerDay", () => {
  test("null under 24h of history", () => expect(soldPerDay(pts(24))).toBeNull()); // span 23h
  test("normalised per day over the span, first point excluded", () => {
    expect(soldPerDay(pts(25))).toBe(48); // 24 intervals x 2 sold over exactly 1 day
    expect(soldPerDay(pts(49))).toBe(48); // 96 sold over 2 days
  });
  test("zero sales is 0, not null", () => expect(soldPerDay(pts(30, () => ({ sold: 0 })))).toBe(0));
});

describe("buildSpark", () => {
  test("24h window takes only the tail; listings/quantity from the latest point", () => {
    const s = buildSpark(pts(72, (i) => ({ listings: i })), DAY);
    expect(s.spark.length).toBeLessThanOrEqual(24);
    expect(s.spark.at(-1)).toBe(171);
    expect(s.listings).toBe(71);
    expect(s.soldPerDay).not.toBeNull(); // uses all loaded history
  });
});

function seededDb() {
  const db = openDb(":memory:");
  const ins = db.prepare("INSERT INTO snapshots (id, house_id, kind, fetched_at, market_at, n_auctions) VALUES (?, 1, 'commodities', ?, ?, 0)");
  const ip = db.prepare("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit, sold_est) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  for (let i = 0; i < 30; i++) {
    const t = new Date(T0 + i * HOUR).toISOString();
    ins.run(i + 1, t, t);
    ip.run(i + 1, 10, 8, 40, 90, 100 + i, 110, 1);
    if (i % 10 === 0) ip.run(i + 1, 20, 2, 2, 500, 500, 500, 0);
  }
  return db;
}

describe("loadPoints / sparksFor (one query)", () => {
  test("groups by item and honours the id set", () => {
    const db = seededDb();
    const m = loadPoints(db, 1, [10, 20, 99], "2000-01-01");
    expect(m.get(10)).toHaveLength(30);
    expect(m.get(20)).toHaveLength(3);
    expect(m.has(99)).toBe(false);
  });
  test("sparks carry lowConfidence and soldPerDay", () => {
    const s = sparksFor(seededDb(), 1, [10, 20, 99]);
    expect(s.get(10)!.lowConfidence).toBe(false);
    expect(s.get(10)!.soldPerDay).toBe(24); // 29 sold over 29h
    expect(s.get(20)!.lowConfidence).toBe(true);
    expect(s.get(99)!.spark).toEqual([]);
  });
});

describe("heatmap", () => {
  test("not ready below ~2 samples per bucket", () => {
    const h = buildHeatmap(1, "items", [{ how: 5, samples: 3, sum_p20: 300, sum_quantity: 30 }]);
    expect(h.ready).toBe(false);
    expect(h.samples).toBe(3);
    expect(h.buckets).toHaveLength(168);
    expect(h.buckets[5]).toMatchObject({ dow: 0, hour: 5, avgP20: 100, samples: 3 });
    expect(h.buckets[6].avgP20).toBeNull();
  });
  test("ready once samples reach 168 x threshold", () => {
    const rows = Array.from({ length: 168 }, (_, how) => ({ how, samples: READY_SAMPLES_PER_BUCKET, sum_p20: 200 * (how < 84 ? 1 : 2), sum_quantity: 0 }));
    const h = buildHeatmap(1, "items", rows);
    expect(h.ready).toBe(true);
    expect(h.bucketsFilled).toBe(168);
    expect(h.mean).toBe(150);
    expect(h.buckets[0].vsMeanPct).toBeCloseTo(-33.3, 1);
  });
  test("itemHeatmap reads item_how", () => {
    const db = openDb(":memory:");
    db.query("INSERT INTO item_how (item_id, house_id, kind, how, samples, sum_p20, sum_quantity) VALUES (7, 1, 'items', 30, 2, 400, 10)").run();
    const h = itemHeatmap(db, 1, 7);
    expect(h.kind).toBe("items");
    expect(h.buckets[30]).toMatchObject({ dow: 1, hour: 6, avgP20: 200 });
    expect(itemHeatmap(db, 1, 8)).toMatchObject({ kind: null, samples: 0, ready: false });
  });
});

describe("recurring events", () => {
  const base = Date.parse("2026-12-15T15:00:00Z");
  const ev = (id: number, t: number, title = "Weekly reset", notes: string | null = null): Ev =>
    ({ id, starts_at: new Date(t).toISOString(), ends_at: null, kind: "maintenance", title, notes, approximate: 1 });

  test("explicit weekly rows collapse to one series and are not duplicated", () => {
    const rows = Array.from({ length: 12 }, (_, i) => ev(i + 2, base + i * WEEK));
    const s = seriesOf(rows, [], base - DAY);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ count: 12, source: "rows", next: rows[0].starts_at });
    expect(expand(rows, [], base - DAY, base + 20 * WEEK)).toHaveLength(12);
  });
  test("a rule expands one row into weekly occurrences, honouring until and skipping explicit duplicates", () => {
    const rows = [ev(1, base), ev(2, base + 2 * WEEK)];
    const until = new Date(base + 4 * WEEK).toISOString();
    const o = expand(rows, [{ eventId: 1, freq: "weekly", until }], base - DAY, base + 10 * WEEK);
    expect(o.map((x) => x.starts_at)).toEqual([0, 1, 2, 3, 4].map((i) => new Date(base + i * WEEK).toISOString()));
    expect(o.filter((x) => x.explicit)).toHaveLength(2);
    expect(seriesOf(rows, [{ eventId: 1, freq: "weekly", until }], base + WEEK + HOUR)[0]).toMatchObject({ count: 5, next: new Date(base + 2 * WEEK).toISOString() });
  });
  test("rules come from notes (recur=weekly) and the event_recur table", () => {
    const db = openDb(":memory:");
    ensureRecurSchema(db);
    setRecur(db, 3, "weekly", null);
    const rules = loadRules(db, [ev(1, base, "A", "recur=weekly until=2027-01-31"), ev(3, base, "B")]);
    expect(rules.map((r) => r.eventId).sort()).toEqual([1, 3]);
    expect(rules.find((r) => r.eventId === 1)!.until).toBe("2027-01-31T23:59:59.000Z");
    expect(() => setRecur(db, 4, "daily")).toThrow();
  });
});
