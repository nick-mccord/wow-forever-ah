import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Auction } from "../lib/api";
import { migrateLiveAuctions, openDb } from "../lib/db";
import { staleFeeds, storeSnapshot } from "../lib/store";

const dir = mkdtempSync(join(tmpdir(), "ah-store-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const HOUSE = 113;
const LM = "Sun, 20 Dec 2026 13:32:23 GMT";
const auc = (id: number, item: number, extra: Partial<Auction> = {}): Auction =>
  ({ id, item: { id: item }, buyout: 1000, quantity: 1, time_left: "VERY_LONG", ...extra });

const LEGACY_LIVE = `CREATE TABLE live_auctions (house_id INTEGER NOT NULL, kind TEXT NOT NULL, auction_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL, quantity INTEGER NOT NULL, time_left TEXT NOT NULL, PRIMARY KEY (house_id, auction_id))`;
const pkCols = (db: Database) => (db.query("PRAGMA table_info(live_auctions)").all() as { name: string; pk: number }[])
  .filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);

test("reproduces the lost-snapshot bug on the legacy key: one clash rolls back the whole store", () => {
  // The old key (house_id, auction_id) let a gear auction id clash with a leftover commodity row (or a
  // repeated id in one payload). The live_auctions insert is the last step of the store transaction, so
  // the clash threw after the snapshot row was written and the rollback took the snapshot with it.
  const db = new Database(":memory:");
  db.exec(LEGACY_LIVE);
  db.exec("CREATE TABLE snapshots (id INTEGER PRIMARY KEY, kind TEXT)");
  db.query("INSERT INTO live_auctions VALUES (?, 'commodities', 500, 2589, 20, 'LONG')").run(HOUSE);
  const legacyStore = db.transaction(() => {
    db.query("INSERT INTO snapshots (kind) VALUES ('items')").run();
    db.query("DELETE FROM live_auctions WHERE house_id = ? AND kind = 'items'").run(HOUSE);
    db.query("INSERT INTO live_auctions VALUES (?, 'items', 500, 12345, 1, 'LONG')").run(HOUSE);
  });
  expect(() => legacyStore()).toThrow(/UNIQUE constraint failed: live_auctions.house_id, live_auctions.auction_id/);
  expect((db.query("SELECT count(*) AS n FROM snapshots").get() as { n: number }).n).toBe(0);
  // A repeated id inside one payload trips the same constraint even with no commodity rows at all.
  db.exec("DELETE FROM live_auctions");
  const dupStore = db.transaction(() => { for (const id of [7, 7]) db.query("INSERT INTO live_auctions VALUES (?, 'items', ?, 1, 1, 'LONG')").run(HOUSE, id); });
  expect(() => dupStore()).toThrow(/UNIQUE constraint failed/);
});

test("migration rebuilds the legacy key with kind, keeps rows, and is idempotent", () => {
  const path = join(dir, "legacy.sqlite");
  const raw = new Database(path, { create: true });
  raw.exec(LEGACY_LIVE);
  raw.query("INSERT INTO live_auctions VALUES (?, 'commodities', 500, 2589, 20, 'LONG')").run(HOUSE);
  raw.query("INSERT INTO live_auctions VALUES (?, 'items', 501, 12345, 1, 'VERY_LONG')").run(HOUSE);
  raw.close();
  const db = openDb(path);
  expect(pkCols(db)).toEqual(["house_id", "kind", "auction_id"]);
  expect((db.query("SELECT count(*) AS n FROM live_auctions").get() as { n: number }).n).toBe(2);
  migrateLiveAuctions(db); // second run is a no-op
  db.close();
  const again = openDb(path); // and so is reopening
  expect(pkCols(again)).toEqual(["house_id", "kind", "auction_id"]);
  expect((again.query("SELECT count(*) AS n FROM live_auctions").get() as { n: number }).n).toBe(2);
  again.close();
});

test("regression: an item auction id that matches a live commodity row still stores the snapshot", () => {
  const db = openDb(join(dir, "clash.sqlite"));
  storeSnapshot(db, HOUSE, "commodities", [auc(500, 2589, { unit_price: 50, buyout: undefined, quantity: 20 })], LM);
  const r = storeSnapshot(db, HOUSE, "items", [auc(500, 12345), auc(501, 12345)], LM);
  expect(r.auctions).toBe(2);
  expect((db.query("SELECT count(*) AS n FROM snapshots WHERE kind = 'items'").get() as { n: number }).n).toBe(1);
  expect((db.query("SELECT count(*) AS n FROM live_auctions WHERE auction_id = 500").get() as { n: number }).n).toBe(2);
  db.close();
});

test("regression: duplicate and malformed auctions in one payload are dropped, not fatal", () => {
  const db = openDb(join(dir, "dup.sqlite"));
  const bad = { id: 9, item: { id: 1 }, quantity: 1 } as unknown as Auction; // no time_left
  const r = storeSnapshot(db, HOUSE, "items", [auc(7, 12345), auc(7, 12345), auc(8, 12345, { buyout: 3000 }), bad], LM);
  expect(r).toMatchObject({ auctions: 2, items: 1, duplicates: 1, malformed: 1 });
  const row = db.query("SELECT listings, quantity, min_unit FROM item_prices WHERE item_id = 12345").get();
  expect(row).toEqual({ listings: 2, quantity: 2, min_unit: 1000 }); // the duplicate didn't inflate the aggregate
  db.close();
});

test("sales estimate still diffs against the previous run of the same kind", () => {
  const db = openDb(join(dir, "sold.sqlite"));
  storeSnapshot(db, HOUSE, "items", [auc(1, 100), auc(2, 100)], LM);
  storeSnapshot(db, HOUSE, "items", [auc(2, 100)], "Sun, 20 Dec 2026 14:32:23 GMT");
  const rows = db.query("SELECT sold_est FROM item_prices ip JOIN snapshots s ON s.id = ip.snapshot_id ORDER BY s.id").all() as { sold_est: number }[];
  expect(rows.map((r) => r.sold_est)).toEqual([0, 1]);
  db.close();
});

test("staleFeeds flags a feed whose newest market time is over 3h old", () => {
  const db = openDb(join(dir, "stale.sqlite"));
  storeSnapshot(db, HOUSE, "items", [auc(1, 100)], "Sun, 20 Dec 2026 10:00:00 GMT");
  storeSnapshot(db, HOUSE, "commodities", [auc(2, 200, { unit_price: 5 })], "Sun, 20 Dec 2026 12:30:00 GMT");
  const now = Date.parse("2026-12-20T14:00:00Z");
  expect(staleFeeds(db, [HOUSE], ["items", "commodities"], now)).toEqual([{ houseId: HOUSE, kind: "items", marketAt: "2026-12-20T10:00:00.000Z", ageH: 4 }]);
  expect(staleFeeds(db, [HOUSE, 999], ["items"], now).map((f) => [f.houseId, f.marketAt])).toEqual([[HOUSE, "2026-12-20T10:00:00.000Z"], [999, null]]);
  db.close();
});
