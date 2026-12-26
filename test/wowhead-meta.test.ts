import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applyWowheadMeta, fillWowheadMeta, parseWowheadMeta } from "../lib/wowhead-meta";

const TIP = { name: "Test Blade", quality: 4, tooltip: "<b>Test Blade</b><br>Binds when equipped<br><!--ilvl-->66 One-Hand" };

function mkDb() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE items (item_id INTEGER PRIMARY KEY, name TEXT, vendor_sell INTEGER, quality INTEGER, item_class TEXT, item_level INTEGER, subclass TEXT);
    CREATE TABLE item_binding (item_id INTEGER PRIMARY KEY, binding TEXT, origin TEXT NOT NULL, fetched_at TEXT NOT NULL);`);
  return db;
}

test("parseWowheadMeta reads name, quality, item level and binding", () => {
  expect(parseWowheadMeta(TIP)).toEqual({ name: "Test Blade", quality: 4, itemLevel: 66, binding: "ON_EQUIP" });
  expect(parseWowheadMeta({ error: "x" })).toEqual({ name: null, quality: null, itemLevel: null, binding: null });
});

test("applyWowheadMeta fills gaps without overwriting", () => {
  const db = mkDb();
  db.exec("INSERT INTO items (item_id, name, vendor_sell, quality) VALUES (1, 'Kept', 9, NULL)");
  applyWowheadMeta(db, 1, parseWowheadMeta(TIP));
  applyWowheadMeta(db, 2, parseWowheadMeta(TIP));
  expect(db.query("SELECT item_id, name, vendor_sell, quality, item_level FROM items ORDER BY item_id").all()).toEqual([
    { item_id: 1, name: "Kept", vendor_sell: 9, quality: 4, item_level: 66 },
    { item_id: 2, name: "Test Blade", vendor_sell: 0, quality: 4, item_level: 66 },
  ]);
  expect((db.query("SELECT binding, origin FROM item_binding WHERE item_id = 2").get())).toEqual({ binding: "ON_EQUIP", origin: "wowhead" });
});

test("fillWowheadMeta caches misses and counts errors", async () => {
  const db = mkDb();
  const get = async (u: string) => u.includes("/item/1?") ? Response.json(TIP) : u.includes("/item/2?") ? new Response("", { status: 404 }) : new Response("", { status: 503 });
  expect(await fillWowheadMeta(db, [1, 2, 3], get, 0)).toEqual({ hit: 1, miss: 1, err: 1 });
  expect(db.query("SELECT item_id, status FROM item_meta_ext ORDER BY item_id").all()).toEqual([{ item_id: 1, status: "hit" }, { item_id: 2, status: "miss" }]);
});
