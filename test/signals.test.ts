import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { addEvent } from "../lib/events";
import { naiveForecaster } from "../lib/forecast";
import { rollup } from "../lib/rollup";
import { loadEvents, loadSamples, marketDepth, recentEvents, sellReport, sellVerdict, supplyShock, vsNormal } from "../lib/signals";
import { hourOfWeek, localToUtc, parseLastModified, parseWhen, setZone, zone, zoneName } from "../lib/time";
import { cadence } from "../lib/cadence";

const HOUSE = 113, ITEM = 12803;
const T0 = Date.parse("2026-12-01T00:00:00Z");
const H = 3.6e6;

type Row = { p20: number | null; qty?: number; listings?: number; sold?: number };

/** In-memory DB with one commodity snapshot every `stepH` hours carrying ITEM at the given rows. */
function fixture(rows: Row[], stepH = 2): Database {
  const db = openDb(":memory:");
  db.exec("DELETE FROM events");
  rows.forEach((r, i) => {
    const t = new Date(T0 + i * stepH * H);
    const s = db.query("INSERT INTO snapshots (house_id, kind, fetched_at, last_modified, market_at, n_auctions) VALUES (?, 'commodities', ?, ?, ?, 1) RETURNING id")
      .get(HOUSE, new Date(t.getTime() + 20 * 60000).toISOString(), t.toUTCString(), t.toISOString()) as { id: number };
    db.query("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit, sold_est) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(s.id, ITEM, r.listings ?? 10, r.qty ?? 100, r.p20, r.p20, r.p20, r.sold ?? 0);
  });
  return db;
}
const samplesOf = (db: Database) => loadSamples(db, HOUSE, ITEM, "2000-01-01");
const flat = (n: number, p20 = 10000, extra: Partial<Row> = {}): Row[] => Array.from({ length: n }, () => ({ p20, ...extra }));

const NY = "America/New_York";

describe("time", () => {
  test("parses Blizzard Last-Modified to ISO UTC", () => {
    expect(parseLastModified("Tue, 8 Dec 2026 23:23:16 GMT")).toBe("2026-12-08T23:23:16.000Z");
    expect(parseLastModified(null)).toBeNull();
    expect(parseLastModified("garbage")).toBeNull();
  });
  test("local midnight converts to UTC, in and out of DST", () => {
    expect(localToUtc("2026-12-09", NY)).toBe("2026-12-09T05:00:00.000Z");
    expect(localToUtc("2026-07-04T12:00", NY)).toBe("2026-07-04T16:00:00.000Z");
  });
  test("hour of week uses local time, Sunday = 0", () => {
    // 2026-12-09T05:00Z = Wed 00:00 EST -> 3*24 + 0
    expect(hourOfWeek("2026-12-09T05:00:00Z", NY)).toBe(72);
    expect(hourOfWeek("2026-12-06T04:59:00Z", NY)).toBe(167); // Sat 23:59 EST
  });
  test("the zone is a parameter or set once; zone names follow DST", () => {
    expect(localToUtc("2026-12-09", "UTC")).toBe("2026-12-09T00:00:00.000Z");
    expect(zoneName(Date.parse("2026-12-09T12:00:00Z"), NY)).toBe("EST");
    expect(zoneName(Date.parse("2026-07-09T12:00:00Z"), NY)).toBe("EDT");
    setZone(NY);
    try {
      expect(zone()).toBe(NY);
      expect(parseWhen("2026-12-09T19:00")).toBe("2026-12-10T00:00:00.000Z");
      expect(parseWhen("2026-12-09T19:00:00Z")).toBe("2026-12-09T19:00:00.000Z");
    } finally { setZone(null); }
  });
});

describe("migration", () => {
  beforeAll(() => setZone(NY));
  afterAll(() => setZone(null));
  test("upgrades a pre-existing DB: backfills market_at, seeds the approximate raid event once", () => {
    const dir = mkdtempSync(join(tmpdir(), "ahmig-"));
    try {
    const path = join(dir, "old.sqlite");
    const old = new Database(path, { create: true });
    old.exec("CREATE TABLE snapshots (id INTEGER PRIMARY KEY, house_id INTEGER NOT NULL, kind TEXT NOT NULL, fetched_at TEXT NOT NULL, last_modified TEXT, n_auctions INTEGER NOT NULL)");
    old.query("INSERT INTO snapshots (house_id, kind, fetched_at, last_modified, n_auctions) VALUES (113, 'items', 'x', 'Tue, 8 Dec 2026 23:23:16 GMT', 1)").run();
    old.close();
    const db = openDb(path);
    expect(db.query("SELECT market_at FROM snapshots").get()).toEqual({ market_at: "2026-12-08T23:23:16.000Z" });
    const ev = loadEvents(db);
    expect(ev.length).toBe(1);
    expect(ev[0]).toMatchObject({ kind: "raid", approximate: 1, starts_at: "2026-12-09T05:00:00.000Z" });
    db.close();
    const again = openDb(path);
    expect(loadEvents(again).length).toBe(1); // seed does not repeat
    again.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("vs normal", () => {
  test("not enough history with fewer than 3 earlier snapshots", () => {
    const v = vsNormal(samplesOf(fixture(flat(3))));
    expect(v.label).toBeNull();
    expect(v.note).toContain("not enough history");
    expect(v.w24.samples).toBe(2);
  });
  test("empty history", () => {
    const v = vsNormal([]);
    expect(v.label).toBeNull();
  });
  test("normal within +/-15%", () => {
    const v = vsNormal(samplesOf(fixture([...flat(6), { p20: 11000 }])));
    expect(v.label).toBe("normal");
    expect(v.deltaPct).toBeCloseTo(0.1);
    expect(v.basis).toBe("24h");
  });
  test("high at +15% or more", () => {
    expect(vsNormal(samplesOf(fixture([...flat(6), { p20: 12000 }]))).label).toBe("high");
  });
  test("cheap at -15% or less", () => {
    expect(vsNormal(samplesOf(fixture([...flat(6), { p20: 8000 }]))).label).toBe("cheap");
  });
  test("24h window excludes samples older than 24h; 7d basis once it reaches further back", () => {
    // 30 snapshots 2h apart = 58h. Old ones at 20000, last 24h at 10000.
    const rows = [...flat(17, 20000), ...flat(12, 10000), { p20: 10000 }];
    const v = vsNormal(samplesOf(fixture(rows)));
    expect(v.w24.median).toBe(10000);
    expect(v.w24.samples).toBe(12);
    expect(v.w7d.samples).toBe(29);
    expect(v.basis).toBe("7d");
    expect(v.label).toBe("cheap"); // 7d median is 20000
  });
  test("item not listed now", () => {
    const v = vsNormal(samplesOf(fixture([...flat(5), { p20: null }])));
    expect(v.label).toBeNull();
    expect(v.note).toContain("not listed");
  });
});

describe("supply shock", () => {
  test("not enough history", () => {
    expect(supplyShock(samplesOf(fixture(flat(2)))).status).toBe("insufficient");
  });
  test("undercut risk: quantity +50% and price not yet down 10%", () => {
    const s = supplyShock(samplesOf(fixture([...flat(5), { p20: 9500, qty: 160 }])));
    expect(s.status).toBe("undercut-risk");
    expect(s.qtyDeltaPct).toBeCloseTo(0.6);
  });
  test("adjusting: quantity +50% but price already down 10%+", () => {
    expect(supplyShock(samplesOf(fixture([...flat(5), { p20: 8500, qty: 200 }]))).status).toBe("adjusting");
  });
  test("thin: quantity -40% or less", () => {
    const s = supplyShock(samplesOf(fixture([...flat(5), { p20: 10000, qty: 55 }])));
    expect(s.status).toBe("thin");
    expect(s.note).toContain("price may rise");
  });
  test("normal", () => {
    expect(supplyShock(samplesOf(fixture([...flat(5), { p20: 10000, qty: 120 }]))).status).toBe("normal");
  });
});

describe("market depth", () => {
  test("under one day of sales history says so", () => {
    const d = marketDepth(samplesOf(fixture(flat(6, 10000, { sold: 5 }))), 20);
    expect(d.enough).toBe(false);
    expect(d.note).toContain("under 1 day");
  });
  test("days of demand and post-per-day", () => {
    // 13 samples 2h apart = 24h; 12 intervals x 2 sold = 24/day. 100 units = 4.2 days -> 5 days, 20/day.
    const d = marketDepth(samplesOf(fixture(flat(13, 10000, { sold: 2 }))), 100);
    expect(d.enough).toBe(true);
    expect(d.soldPerDay).toBeCloseTo(24);
    expect(d.splitDays).toBe(5);
    expect(d.postPerDay).toBe(20);
  });
  test("no estimated sales", () => {
    const d = marketDepth(samplesOf(fixture(flat(13))), 20);
    expect(d.soldPerDay).toBe(0);
    expect(d.splitDays).toBeNull();
  });
});

describe("sell verdict", () => {
  const now = T0 + 30 * H;
  test("not enough history", () => {
    const r = sellReport(samplesOf(fixture(flat(2))), 20, [], now);
    expect(r.verdict.verdict).toBe("Not enough history");
    expect(r.verdict.reason).toContain("not enough history");
  });
  test("hold when price below normal", () => {
    const r = sellReport(samplesOf(fixture([...flat(13, 10000, { sold: 50 }), { p20: 7000, sold: 50 }])), 20, [], now);
    expect(r.verdict.verdict).toBe("Hold — price below normal");
  });
  test("sell now when high and the market absorbs the quantity in a day", () => {
    const r = sellReport(samplesOf(fixture([...flat(13, 10000, { sold: 50 }), { p20: 13000, sold: 50 }])), 20, [], now);
    expect(r.verdict.verdict).toBe("Sell now");
    expect(r.verdict.netEach).toBe(Math.floor(13000 * 0.95));
    expect(r.verdict.netTotal).toBe(Math.floor(13000 * 0.95) * 20);
    expect(r.verdict.reason).toContain("above normal");
  });
  test("split over N days when depth is shallow", () => {
    const r = sellReport(samplesOf(fixture([...flat(13, 10000, { sold: 1 }), { p20: 10500, sold: 1 }])), 60, [], now);
    expect(r.verdict.verdict).toMatch(/^Sell, but split over \d+ days$/);
    expect(r.verdict.reason).toContain("post ~");
  });
  test("depth unknown + normal price is neutral, not Sell now (row 8)", () => {
    const r = sellReport(samplesOf(fixture([...flat(4), { p20: 10000 }])), 20, [], now);
    expect(r.verdict.verdict).toBe("No strong signal — price is normal");
    expect(r.verdict.reason).toContain("depth unknown");
    expect(r.verdict.confidence).toBe("low");
  });
  test("row 8 also when depth is known but there are no sales", () => {
    const r = sellReport(samplesOf(fixture(flat(14))), 20, [], now);
    expect(r.verdict.verdict).toBe("No strong signal — price is normal");
  });
  test("row 7: normal price, market absorbs quantity -> Sell now", () => {
    const r = sellReport(samplesOf(fixture([...flat(13, 10000, { sold: 50 }), { p20: 10200, sold: 50 }])), 20, [], now);
    expect(r.verdict.verdict).toBe("Sell now");
  });
  test("row 3: thin supply + normal price -> Hold, never Sell now", () => {
    const r = sellReport(samplesOf(fixture([...flat(13, 10000, { sold: 50 }), { p20: 10000, qty: 55, sold: 50 }])), 20, [], now);
    expect(r.shock.status).toBe("thin");
    expect(r.verdict.verdict).toBe("Hold — supply thin, price may rise");
    expect(r.verdict.reason).not.toContain("Sell now");
  });
  test("row 3: thin supply + low-ish normal price (-10%) still Hold", () => {
    const r = sellReport(samplesOf(fixture([...flat(13, 10000, { sold: 50 }), { p20: 9000, qty: 55, sold: 50 }])), 20, [], now);
    expect(r.verdict.verdict).toBe("Hold — supply thin, price may rise");
  });
  test("row 4: high price + undercut risk -> Sell now, before the undercut", () => {
    const r = sellReport(samplesOf(fixture([...flat(13, 10000, { sold: 50 }), { p20: 13000, qty: 200, sold: 50 }])), 20, [], now);
    expect(r.shock.status).toBe("undercut-risk");
    expect(r.verdict.verdict).toBe("Sell now, before the undercut");
  });
  test("row 5: high price + thin depth -> split", () => {
    const r = sellReport(samplesOf(fixture([...flat(13, 10000, { sold: 1 }), { p20: 13000, sold: 1 }])), 60, [], now);
    expect(r.verdict.verdict).toMatch(/^Sell, but split over \d+ days$/);
  });
  test("row 1/2 carry confidence and evidence", () => {
    const a = sellReport(samplesOf(fixture(flat(2))), 20, [], now).verdict;
    expect(a.confidence).toBe("low");
    const b = sellReport(samplesOf(fixture([...flat(13, 10000, { sold: 50 }), { p20: 7000, sold: 50 }])), 20, [], now).verdict;
    expect(b.verdict).toBe("Hold — price below normal");
    expect(b.evidence.length).toBeGreaterThan(0);
    expect(b.evidence.length).toBeLessThanOrEqual(4);
  });
  test("confidence: high needs 24h + 7d + sold/day; event lowers one step", () => {
    // 2 days of 2h samples: 24h baseline has 12, 7d window reaches further back with more samples.
    const rows = [...flat(24, 10000, { sold: 5 }), { p20: 13000, sold: 5 }];
    const s = samplesOf(fixture(rows));
    const vs = vsNormal(s), sh = supplyShock(s), dp = marketDepth(s, 20);
    expect(sellVerdict(vs, sh, dp).confidence).toBe("high");
    expect(sellVerdict(vs, sh, dp, [{ text: "raid started", started: true }]).confidence).toBe("medium");
    expect(sellVerdict(vs, sh, dp, [{ text: "raid soon", started: false }]).confidence).toBe("high");
  });
  test("Living Essence audit: -3% vs normal, depth unknown, raid in last 72h -> not Sell now", () => {
    const db = fixture([...flat(8, 10000), { p20: 9700 }]);
    const nowLE = T0 + 16 * H;
    addEvent(db, { kind: "raid", title: "Molten Core", at: new Date(nowLE - 10 * H).toISOString() });
    const r = sellReport(samplesOf(db), 20, loadEvents(db), nowLE);
    expect(r.vs.label).toBe("normal");
    expect(r.depth.enough).toBe(false);
    expect(r.verdict.verdict).toBe("No strong signal — price is normal");
    expect(r.verdict.confidence).toBe("low");
    expect(r.verdict.evidence.some((e) => e.includes("Molten Core"))).toBe(true);
  });
  test("event within 72h is mentioned; older is not", () => {
    const db = fixture(flat(5));
    addEvent(db, { kind: "raid", title: "Molten Core", at: new Date(now - 10 * H).toISOString() });
    addEvent(db, { kind: "patch", title: "Old patch", at: new Date(now - 100 * H).toISOString() });
    const ev = recentEvents(loadEvents(db), now);
    expect(ev.map((e) => e.ev.title)).toEqual(["Molten Core"]);
    const v = sellVerdict(vsNormal(samplesOf(db)), supplyShock(samplesOf(db)), marketDepth(samplesOf(db), 20), ev);
    expect(v.reason).toContain("prices may still be moving");
  });
  test("upcoming event within 24h is flagged", () => {
    const db = fixture(flat(5));
    addEvent(db, { kind: "raid", title: "Soon", at: new Date(now + 5 * H).toISOString(), approximate: true });
    expect(recentEvents(loadEvents(db), now)[0].text).toContain("expect movement");
  });
  test("bad event kind is rejected", () => {
    expect(() => addEvent(fixture([]), { kind: "party", title: "x", at: "2026-12-09" })).toThrow();
  });
});

describe("rollups, forecast, cadence", () => {
  test("item_daily and item_how are built once and are idempotent", () => {
    const db = fixture(flat(13, 10000, { sold: 2 }));
    const r1 = rollup(db, HOUSE);
    expect(r1.snapshots).toBe(13);
    const d = db.query("SELECT day, samples, median_p20, sold_est FROM item_daily ORDER BY day").all() as any[];
    expect(d.map((x) => x.day)).toEqual(["2026-12-01", "2026-12-02"]);
    expect(d[0].samples).toBe(12);
    expect(d[0].median_p20).toBe(10000);
    expect(rollup(db, HOUSE).snapshots).toBe(0);
    expect((db.query("SELECT SUM(samples) AS n FROM item_how").get() as any).n).toBe(13);
  });
  test("naive forecast is null below the sample floor, then a median with a band", () => {
    expect(naiveForecaster(fixture(flat(5)), HOUSE, new Date(T0 + 10 * H).toISOString())(ITEM, 24)).toBeNull();
    const db = fixture([...flat(10, 10000), { p20: 8000 }, { p20: 15000 }]);
    const f = naiveForecaster(db, HOUSE, new Date(T0 + 30 * H).toISOString())(ITEM, 24)!;
    expect(f.expected).toBe(10000);
    expect(f.low).toBe(8000);
    expect(f.high).toBe(15000);
    expect(f.confidence).toBe("unvalidated");
  });
  test("cadence measures intervals between distinct publishes", () => {
    const db = fixture(flat(3), 1);
    const c = cadence(db, HOUSE)[0];
    expect(c.publishes.length).toBe(3);
    expect(c.intervalsMin).toEqual([60, 60]);
  });
});
