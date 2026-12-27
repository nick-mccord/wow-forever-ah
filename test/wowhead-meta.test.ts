import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applyWowheadMeta, blizzardLookup, dueForRecheck, ensureWowheadSchema, fillWowheadMeta, metaCoverage, parseBlizzardMeta, parseWowheadMeta, wowheadCandidates, wowheadLookup } from "../lib/wowhead-meta";

const TIP = { name: "Test Blade", quality: 4, tooltip: "<b>Test Blade</b><br>Binds when equipped<br><!--ilvl-->66 One-Hand" };
const BLIZ = { name: "Test Blade", quality: { type: "EPIC" }, level: 68, preview_item: { binding: { type: "ON_EQUIP" } } };

function mkDb() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE items (item_id INTEGER PRIMARY KEY, name TEXT, vendor_sell INTEGER, quality INTEGER, item_class TEXT, item_level INTEGER, subclass TEXT);
    CREATE TABLE item_binding (item_id INTEGER PRIMARY KEY, binding TEXT, origin TEXT NOT NULL, fetched_at TEXT NOT NULL);
    CREATE TABLE item_prices (item_id INTEGER); CREATE TABLE item_how (item_id INTEGER); CREATE TABLE drops (item_id INTEGER);`);
  return db;
}

test("parsers read name, quality, item level and binding", () => {
  expect(parseWowheadMeta(TIP)).toEqual({ name: "Test Blade", quality: 4, itemLevel: 66, binding: "ON_EQUIP" });
  expect(parseWowheadMeta({ error: "x" })).toEqual({ name: null, quality: null, itemLevel: null, binding: null });
  expect(parseBlizzardMeta(BLIZ)).toEqual({ name: "Test Blade", quality: 4, itemLevel: 68, binding: "ON_EQUIP" });
});

test("applyWowheadMeta writes the newest answer and keeps vendor price", () => {
  const db = mkDb();
  db.exec("INSERT INTO items (item_id, name, vendor_sell, quality, item_level) VALUES (1, 'Old Name', 9, 3, 60)");
  applyWowheadMeta(db, 1, { name: "Rebalanced", quality: 4, itemLevel: null, binding: null });
  expect(db.query("SELECT name, vendor_sell, quality, item_level FROM items WHERE item_id = 1").get()).toEqual({ name: "Rebalanced", vendor_sell: 9, quality: 4, item_level: 60 });
});

test("Blizzard answers first; Wowhead is the fallback; misses and errors are counted", async () => {
  const db = mkDb();
  const bliz = blizzardLookup(async (p) => p.endsWith("/1") ? { kind: "ok", status: 200, body: BLIZ } : p.endsWith("/4") ? { kind: "error", status: 503 } : { kind: "error", status: 404 });
  const wh = wowheadLookup(async (u) => u.includes("/item/2?") ? Response.json(TIP) : new Response("", { status: 404 }));
  expect(await fillWowheadMeta(db, [1, 2, 3, 4], { blizzard: bliz, wowhead: wh }, 0)).toEqual({ blizzard: 1, wowhead: 1, miss: 1, err: 1 });
  expect(db.query("SELECT item_id, status, source FROM item_meta_ext ORDER BY item_id").all()).toEqual([
    { item_id: 1, status: "hit", source: "blizzard" }, { item_id: 2, status: "hit", source: "wowhead" }, { item_id: 3, status: "miss", source: "miss" }]);
  expect(db.query("SELECT item_id, origin FROM item_binding ORDER BY item_id").all()).toEqual([{ item_id: 1, origin: "api" }, { item_id: 2, origin: "wowhead" }]);
  expect(metaCoverage(db)).toMatchObject({ blizzard: 1, wowhead: 1, miss: 1 });
});

test("standing check: new items, then Wowhead/miss after 7 days and Blizzard after 30", () => {
  const db = mkDb();
  ensureWowheadSchema(db);
  db.exec("INSERT INTO item_prices VALUES (10), (11), (12), (99)");
  const day = (d: number) => new Date(Date.UTC(2026, 11, 26) - d * 86_400_000).toISOString();
  const ins = db.prepare("INSERT INTO item_meta_ext (item_id, status, fetched_at, source) VALUES (?, ?, ?, ?)");
  ins.run(11, "hit", day(8), "wowhead"); ins.run(12, "hit", day(8), "blizzard"); ins.run(13, "miss", day(10), "miss"); ins.run(14, "hit", day(31), "blizzard"); ins.run(15, "hit", day(2), "wowhead");
  expect(wowheadCandidates(db, new Set([99]))).toEqual([10]);
  expect(dueForRecheck(db, new Set(), new Date(Date.UTC(2026, 11, 26)))).toEqual([14, 13, 11]);
});

test("first-version rows migrate to a source", () => {
  const db = mkDb();
  db.exec("CREATE TABLE item_meta_ext (item_id INTEGER PRIMARY KEY, status TEXT NOT NULL, fetched_at TEXT NOT NULL); INSERT INTO item_meta_ext VALUES (1, 'hit', 'x'), (2, 'miss', 'x')");
  expect(metaCoverage(db)).toMatchObject({ blizzard: 0, wowhead: 0, miss: 0 });
  ensureWowheadSchema(db);
  expect(metaCoverage(db)).toMatchObject({ wowhead: 1, miss: 1 });
});
