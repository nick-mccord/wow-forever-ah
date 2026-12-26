import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { parseGearNames } from "../lib/foreverdb";
import { fillItemNames } from "../lib/item-names";

const LUA = `local _, ns = ...\nns.gfItemText = [==[\n1o|Layered Tunic|q|s|a|11851||q^6^x^2^a^s\n5zo9|Test Raid Blade|u|sn||||\n]==]\n`;

test("parseGearNames reads base-36 ids and names", () => {
  const n = parseGearNames(LUA);
  expect(n.get(parseInt("1o", 36))).toBe("Layered Tunic");
  expect(n.get(279513)).toBe("Test Raid Blade");
  expect(parseGearNames("no table here").size).toBe(0);
});

test("fillItemNames adds missing names and never overwrites one", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE items (item_id INTEGER PRIMARY KEY, name TEXT, vendor_sell INTEGER, quality INTEGER)");
  db.exec("INSERT INTO items VALUES (1, 'Kept', 5, 2), (2, NULL, 7, 3)");
  const n = fillItemNames(db, new Map([[1, "Other"], [2, "Filled"], [3, "New"]]));
  expect(n).toBe(2);
  const rows = db.query("SELECT item_id, name, vendor_sell FROM items ORDER BY item_id").all();
  expect(rows).toEqual([{ item_id: 1, name: "Kept", vendor_sell: 5 }, { item_id: 2, name: "Filled", vendor_sell: 7 }, { item_id: 3, name: "New", vendor_sell: 0 }]);
});
