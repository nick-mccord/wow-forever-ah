import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localTarget } from "../lib/archive";
import { openDb } from "../lib/db";
import { aggregateBucket, bucketOf, floorOf, itemHistory, RAW_FLOOR_KEY, rawFloor, BUCKET_FLOOR_KEY } from "../lib/history";
import { updateMarket } from "../lib/market";
import { READERS, bucketWindowDays, plan, rawWindowDays, runRetention, shortestSafeRawDays, verifyUpload, VerifyError, type Reader } from "../lib/retention";
import { rollup } from "../lib/rollup";
import { loadSamples } from "../lib/signals";
import { DAY, HOUR, localBucketStart, localDayStart, setZone } from "../lib/time";
import { blockOf, HISTORY_DAYS, weekProfile } from "../lib/timing";

// A DST zone, pinned so bucket boundaries don't depend on the local config.
setZone("America/New_York");
afterAll(() => setZone(null));

const HOUSE = 113;
const NOW = Date.parse("2027-02-10T12:00:00Z"); // no DST change inside the fixture's 63 days
const DAYS = 63;
const ITEMS = [2589, 14047, 2770];
const THU_EVE = 4 * 6 + 5;
const noise = (i: number) => { const x = Math.sin(i * 12.9898) * 43758.5453; return (x - Math.floor(x)) * 2 - 1; };

/** Hourly snapshots for both kinds over DAYS days up to NOW, plus the rollups snapshot.ts would have built. */
function fixture(path: string): Database {
  const db = openDb(path);
  db.exec("INSERT INTO items (item_id, name, vendor_sell, quality) VALUES (2589, 'Linen Cloth', 13, 1), (14047, 'Runecloth', 400, 1), (2770, 'Copper Ore', 5, 1)");
  const snap = db.prepare("INSERT INTO snapshots (house_id, kind, fetched_at, last_modified, market_at, n_auctions) VALUES (?, ?, ?, NULL, ?, 100) RETURNING id");
  const ip = db.prepare("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit, sold_est) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  db.transaction(() => {
    let i = 0;
    for (let t = NOW - DAYS * DAY; t <= NOW; t += HOUR) {
      for (const kind of ["commodities", "items"]) {
        const at = new Date(t + (kind === "items" ? 1000 : 0)).toISOString();
        const id = (snap.get(HOUSE, kind, at, at) as { id: number }).id;
        for (const item of kind === "commodities" ? ITEMS : [ITEMS[0] + 100000]) {
          i++;
          const base = item === 14047 ? 480 : 100 + item % 50;
          const p20 = Math.round(base * (blockOf(t) === THU_EVE ? 1.1 : 1) * (1 + 0.01 * noise(i)));
          if (item === 2770 && t > NOW - 40 * DAY) continue; // gone from the AH before the raw window: rollup-only item
          ip.run(id, item, 40 + (i % 7), 500 + (i % 13), p20 - 5, p20, p20 + 20, i % 4);
        }
      }
    }
  })();
  rollup(db, HOUSE);
  updateMarket(db, HOUSE);
  return db;
}

let dir: string, db: Database;
const archiveDir = () => join(dir, "archive");
const opts = (o: Partial<Parameters<typeof runRetention>[1]> = {}) => ({ houseId: HOUSE, rawDays: 30, now: NOW, target: localTarget(archiveDir()), ...o });
const rawCount = () => (db.query("SELECT COUNT(*) AS n FROM item_prices").get() as { n: number }).n;
const archived = (month: string, sql: string) => { const a = new Database(join(archiveDir(), `raw-${month}.sqlite`), { readonly: true }); try { return a.query(sql).get() as Record<string, number>; } finally { a.close(); } };

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ah-ret-")); db = fixture(join(dir, "ah.sqlite")); });
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

describe("window from the audit", () => {
  test("raw window is 30 days: the longest raw-only reader is ~8 days", () => {
    expect(shortestSafeRawDays()).toBe(12);
    expect(rawWindowDays()).toBe(30);
    expect(bucketWindowDays(30)).toBe(HISTORY_DAYS + 7);
    expect(bucketWindowDays(90)).toBe(90);
  });
  test("a longer raw-only reader widens the window; an unbounded one is refused", () => {
    const longer: Reader = { name: "x", where: "x", reads: "item_prices", lookbackDays: 45, resolution: "", source: "raw" };
    expect(rawWindowDays([...READERS, longer])).toBe(48);
    expect(() => rawWindowDays([...READERS, { ...longer, lookbackDays: "all" }])).toThrow(/unbounded/);
  });
  test("every unbounded reader goes through a rollup or a kept table", () => {
    for (const r of READERS.filter((r) => r.lookbackDays === "all")) expect(r.source).not.toBe("raw");
  });
});

describe("time buckets", () => {
  test("2-hour local buckets; local midnight is a bucket boundary, also across DST", () => {
    expect(new Date(localBucketStart(Date.parse("2026-12-11T03:30:00Z"), 2)).toISOString()).toBe("2026-12-11T03:00:00.000Z"); // 22:30 EST -> 22:00
    expect(new Date(localBucketStart(Date.parse("2026-07-11T03:30:00Z"), 2)).toISOString()).toBe("2026-07-11T02:00:00.000Z"); // 23:30 EDT -> 22:00
    for (const d of ["2026-07-11T12:00:00Z", "2026-12-11T12:00:00Z", "2027-03-14T12:00:00Z", "2026-11-01T12:00:00Z"]) {
      const mid = localDayStart(Date.parse(d));
      expect(bucketOf(mid)).toBe(mid);
    }
  });
});

describe("rollup", () => {
  test("aggregateBucket: geometric mean p20/median, lowest min, mean listings/quantity, summed sold", () => {
    const t = new Map([[1, 1000], [2, 3000]]);
    const [r] = aggregateBucket([
      { snapshot_id: 1, item_id: 7, listings: 10, quantity: 100, min_unit: 90, p20_unit: 100, median_unit: 400, sold_est: 3 },
      { snapshot_id: 2, item_id: 7, listings: 21, quantity: 200, min_unit: 80, p20_unit: 400, median_unit: 100, sold_est: 4 },
    ], t);
    expect(r).toEqual({ item_id: 7, t: 2000, samples: 2, listings: 16, quantity: 150, min_unit: 80, p20_unit: 200, median_unit: 200, sold_est: 7 });
  });

  test("item_2h matches raw on the fixture: one row per item per bucket, samples = raw rows", () => {
    const p = plan(db, opts());
    const raw = db.query(`SELECT ip.item_id, s.kind, COALESCE(s.market_at, s.fetched_at) AS t, ip.p20_unit AS p20, ip.sold_est AS sold FROM item_prices ip JOIN snapshots s ON s.id = ip.snapshot_id
      WHERE s.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(p.candidates.map((c) => c.id))) as { item_id: number; kind: string; t: string; p20: number; sold: number }[];
    runRetention(db, opts());
    const by = new Map<string, typeof raw>();
    for (const r of raw) { const k = `${r.kind}|${r.item_id}|${bucketOf(Date.parse(r.t))}`; by.set(k, [...(by.get(k) ?? []), r]); }
    const rows = db.query("SELECT kind, item_id, bucket, samples, p20_unit, sold_est FROM item_2h").all() as { kind: string; item_id: number; bucket: number; samples: number; p20_unit: number; sold_est: number }[];
    expect(rows.length).toBe(by.size);
    for (const r of rows) {
      const l = by.get(`${r.kind}|${r.item_id}|${r.bucket * HOUR}`)!;
      expect(r.samples).toBe(l.length);
      expect(r.sold_est).toBe(l.reduce((s, x) => s + x.sold, 0));
      expect(r.p20_unit).toBe(Math.round(Math.exp(l.reduce((s, x) => s + Math.log(x.p20), 0) / l.length)));
    }
  });
});

describe("retention run", () => {
  test("archives every leaving row before deleting it, then moves the floor", () => {
    const p = plan(db, opts());
    const before = rawCount();
    expect(p.candidates.length).toBeGreaterThan(0);
    expect(p.cutoff).toBe(new Date(localDayStart(NOW - 30 * DAY)).toISOString());
    const r = runRetention(db, opts());
    expect(r.deleted.raw).toBe(p.rawRows);
    expect(rawCount()).toBe(before - p.rawRows);
    expect((db.query("SELECT COUNT(*) AS n FROM item_prices ip JOIN snapshots s ON s.id = ip.snapshot_id WHERE COALESCE(s.market_at, s.fetched_at) < ?").get(p.cutoff) as { n: number }).n).toBe(0);
    expect(rawFloor(db)).toBe(p.cutoff);
    expect(floorOf(db, BUCKET_FLOOR_KEY)).toBe(p.bucketCutoff);
    // Archive: the months' files hold exactly the deleted rows; snapshots stay in the live DB too.
    expect(r.archived).toEqual(p.months.map((m) => `raw-${m}.sqlite`));
    const total = p.months.reduce((s, m) => s + archived(m, "SELECT COUNT(*) AS n FROM item_prices").n, 0);
    expect(total).toBe(p.rawRows);
    expect(readdirSync(archiveDir()).filter((f) => f.endsWith(".part"))).toEqual([]);
    expect((db.query("SELECT COUNT(*) AS n FROM snapshots").get() as { n: number }).n).toBe(2 * (DAYS * 24 + 1));
  });

  test("a failing verifier deletes nothing and promotes nothing", () => {
    const before = rawCount();
    const failing = () => { throw new VerifyError("injected"); };
    expect(() => runRetention(db, opts({ verify: failing }))).toThrow(/injected/);
    expect(rawCount()).toBe(before);
    expect(rawFloor(db)).toBe("");
    expect(readdirSync(archiveDir()).filter((f) => !f.endsWith(".part"))).toEqual([]);
    // A sha mismatch on the far side is caught by the default verifier too.
    const t = localTarget(archiveDir());
    const lying = { ...t, sha256: () => "0".repeat(64) };
    expect(() => runRetention(db, opts({ target: lying }))).toThrow(/sha256/);
    expect(rawCount()).toBe(before);
  });

  test("idempotent: after a failed run, a good run and a re-run archive each row exactly once", () => {
    expect(() => runRetention(db, opts({ verify: () => { throw new VerifyError("x"); } }))).toThrow();
    const p = plan(db, opts());
    runRetention(db, opts({ verify: verifyUpload }));
    const again = runRetention(db, opts());
    expect(again.candidates.length).toBe(0);
    expect(again.deleted.raw).toBe(0);
    const total = p.months.reduce((s, m) => s + archived(m, "SELECT COUNT(*) AS n FROM item_prices").n, 0);
    expect(total).toBe(p.rawRows);
    // The next day's run appends to the same month file.
    const next = runRetention(db, opts({ now: NOW + DAY }));
    expect(next.deleted.raw).toBeGreaterThan(0);
    const total2 = [...new Set([...p.months, ...next.months])].reduce((s, m) => s + archived(m, "SELECT COUNT(*) AS n FROM item_prices").n, 0);
    expect(total2).toBe(p.rawRows + next.rawRows);
  });

  test("dry run changes nothing", () => {
    const before = rawCount();
    const r = runRetention(db, opts({ dryRun: true }));
    expect(r.rawRows).toBeGreaterThan(0);
    expect(rawCount()).toBe(before);
    expect(existsSync(archiveDir()) ? readdirSync(archiveDir()) : []).toEqual([]);
  });

  test("rollup.ts and market.ts never recompute from archived snapshots", () => {
    runRetention(db, opts());
    const daily = (db.query("SELECT COUNT(*) AS n FROM item_daily").get() as { n: number }).n;
    const market = db.query("SELECT market_at, cap FROM market_hourly ORDER BY market_at LIMIT 3").all();
    db.exec("DELETE FROM rollup_done WHERE snapshot_id IN (SELECT id FROM snapshots ORDER BY id LIMIT 10)"); // as if never folded
    rollup(db, HOUSE);
    updateMarket(db, HOUSE, { full: true });
    expect((db.query("SELECT COUNT(*) AS n FROM item_daily").get() as { n: number }).n).toBe(daily);
    expect(db.query("SELECT market_at, cap FROM market_hourly ORDER BY market_at LIMIT 3").all()).toEqual(market);
  });
});

describe("readers across the floor", () => {
  test("identical inside the raw window", () => {
    const cutoff = plan(db, opts()).cutoff;
    const s1 = loadSamples(db, HOUSE, 14047, cutoff), h1 = itemHistory(db, HOUSE, 14047).filter((h) => h.t >= cutoff);
    runRetention(db, opts());
    expect(loadSamples(db, HOUSE, 14047, cutoff)).toEqual(s1);
    expect(itemHistory(db, HOUSE, 14047).filter((h) => h.t >= cutoff)).toEqual(h1);
    expect(loadSamples(db, HOUSE, 14047, new Date(NOW - 8 * DAY).toISOString()).length).toBe(8 * 24 + 1);
  });

  test("best time to sell beyond the raw window: same window from the 2-hour rollup", () => {
    const since = new Date(NOW - HISTORY_DAYS * DAY).toISOString();
    const raw = weekProfile(loadSamples(db, HOUSE, 14047, since));
    expect(raw.best?.block).toBe(THU_EVE);
    runRetention(db, opts());
    const tiered = loadSamples(db, HOUSE, 14047, since);
    expect(tiered[0].t < rawFloor(db)).toBe(true);
    const p = weekProfile(tiered);
    expect(p.ready).toBe(true);
    expect(p.weeks).toBe(raw.weeks);
    expect(p.best?.block).toBe(THU_EVE);
    expect(Math.abs(p.best!.pct - raw.best!.pct)).toBeLessThan(0.01);
  });

  test("chart history keeps rollup-only items and older periods, oldest first", () => {
    runRetention(db, opts({ rawDays: 20, bucketDays: 25 }));
    const h = itemHistory(db, HOUSE, 2770); // last listed 40 days ago: no raw rows left at all
    expect(h.length).toBeGreaterThan(0);
    expect(new Set(h.map((x) => x.res))).toEqual(new Set(["1d"]));
    const r = itemHistory(db, HOUSE, 14047);
    expect(r.map((x) => x.res ?? "raw").filter((v, i, a) => v !== a[i - 1])).toEqual(["1d", "2h", "raw"]);
    expect(r.every((x, i) => i === 0 || r[i - 1].t <= x.t)).toBe(true);
    expect(loadSamples(db, HOUSE, 2770, new Date(NOW - 45 * DAY).toISOString()).length).toBe(0); // older than item_2h: not a sample source
    expect(floorOf(db, RAW_FLOOR_KEY) > floorOf(db, BUCKET_FLOOR_KEY)).toBe(true);
  });
});
