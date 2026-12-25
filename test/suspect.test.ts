import { describe, expect, test } from "bun:test";
import { openDb } from "../lib/db";
import { loadPricing } from "../lib/rank";
import { craftAll, loadRecipes } from "../lib/crafting";
import { suspectReason, type SuspectItem } from "../lib/suspect";

const gear = (o: Partial<SuspectItem> = {}): SuspectItem => ({ quality: 1, item_class: "Armor", item_level: 9, vendor_sell: 28, ...o });

describe("suspectReason", () => {
  test("the Handstitched Leather Bracers case", () => {
    expect(suspectReason(gear(), 980000)).toBe("35,000× vendor for an ilvl 9 white item — likely gold-selling listing");
  });
  test("white thresholds: price >= 50s, >= 100x vendor, ilvl <= 30", () => {
    expect(suspectReason(gear({ vendor_sell: 10 }), 5000)).not.toBeNull(); // 50s exactly, 500x
    expect(suspectReason(gear({ vendor_sell: 10 }), 4999)).toBeNull();
    expect(suspectReason(gear({ vendor_sell: 100 }), 10000)).not.toBeNull(); // exactly 100x
    expect(suspectReason(gear({ vendor_sell: 100 }), 9999)).toBeNull();
    expect(suspectReason(gear({ item_level: 30, vendor_sell: 1 }), 5000)).not.toBeNull();
    expect(suspectReason(gear({ item_level: 31, vendor_sell: 1 }), 5000)).toBeNull();
  });
  test("gear with no vendor price is never suspect (no multiple to judge)", () => {
    expect(suspectReason(gear({ vendor_sell: 0 }), 5000)).toBeNull();
    expect(suspectReason(gear({ vendor_sell: 0, quality: 2, item_level: 10 }), 9_000_000)).toBeNull();
  });
  test("Winter Veil wearables are exempt by id, not by sales", () => {
    const clothes = gear({ item_id: 34085, item_level: 1, vendor_sell: 7 });
    expect(suspectReason(clothes, 500_000, 0)).toBeNull();
    expect(suspectReason(gear({ item_id: 21524, quality: 2, item_level: 1, vendor_sell: 1 }), 900_000)).toBeNull();
    // the same listing on a non-seasonal id is still flagged, however much it "sells"
    expect(suspectReason(gear({ item_id: 99999, item_level: 1, vendor_sell: 7 }), 500_000, 5000)).not.toBeNull();
  });
  test("grey gear is covered by the white rule", () => {
    expect(suspectReason(gear({ quality: 0, vendor_sell: 1 }), 10000)).toContain("grey");
  });
  test("green gear: Bluegill Breeches case", () => {
    const g = gear({ quality: 2, item_level: 23, vendor_sell: 1085 });
    expect(suspectReason(g, 290000)).toContain("267×"); // Bluegill Breeches: 29g vs 10s85c
  });
  test("green thresholds", () => {
    const g = (o: Partial<SuspectItem>) => gear({ quality: 2, item_level: 23, vendor_sell: 100, ...o });
    expect(suspectReason(g({}), 50000)).not.toBeNull(); // 5g, 500x
    expect(suspectReason(g({}), 49999)).toBeNull();
    expect(suspectReason(g({ vendor_sell: 250 }), 50000)).not.toBeNull(); // exactly 200x
    expect(suspectReason(g({ vendor_sell: 251 }), 50000)).toBeNull();
    expect(suspectReason(g({ item_level: 24 }), 50000)).not.toBeNull();
    expect(suspectReason(g({ item_level: 25 }), 50000)).toBeNull();
  });
  test("blue and better are never suspect", () => {
    expect(suspectReason(gear({ quality: 3, vendor_sell: 1 }), 99999999)).toBeNull();
  });
  test("non-gear and unknown class are never suspect", () => {
    for (const c of ["Trade Goods", "Consumable", "Recipe", "Miscellaneous", null]) expect(suspectReason(gear({ item_class: c, vendor_sell: 1 }), 99999999)).toBeNull();
  });
  test("missing quality or ilvl is not suspect", () => {
    expect(suspectReason(gear({ quality: null }), 99999999)).toBeNull();
    expect(suspectReason(gear({ item_level: null }), 99999999)).toBeNull();
  });
  test("weapons count", () => {
    expect(suspectReason(gear({ item_class: "Weapon", item_level: 4, vendor_sell: 16 }), 500000)).toContain("ilvl 4");
  });
});

describe("loadPricing flags", () => {
  const setup = () => {
    const db = openDb(":memory:");
    const s = db.query("INSERT INTO snapshots (house_id, kind, fetched_at, market_at, n_auctions) VALUES (113, 'items', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z', 1) RETURNING id").get() as { id: number };
    const ip = db.prepare("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit) VALUES (?, ?, ?, ?, ?, ?, ?)");
    ip.run(s.id, 1, 5, 5, 980000, 980000, 980000); // suspect bracers
    ip.run(s.id, 2, 5, 5, 4000, 4000, 4000); // grey junk (trade goods), not suspect
    ip.run(s.id, 3, 5, 5, 6000, 6000, 6000); // honest white trade good
    db.exec(`INSERT INTO items (item_id, name, vendor_sell, quality, item_class, item_level) VALUES
      (1, 'Bracers', 28, 1, 'Armor', 9), (2, 'Grey Thing', 5, 0, 'Miscellaneous', 1), (3, 'Linen', 50, 1, 'Trade Goods', 1);`);
    return db;
  };
  test("default excludes both and falls back to vendor, but reports the suspect", () => {
    const p = loadPricing(setup(), 113);
    expect(p.value(1)).toEqual({ v: 28, how: "vendor" });
    expect(p.value(2)).toEqual({ v: 5, how: "vendor" });
    expect(p.value(3)).toMatchObject({ v: 5700, how: "ah" }); // net of the 5% AH cut
    expect([...p.suspect.keys()]).toEqual([1]);
    expect(p.suspect.get(1)).toContain("35,000×");
  });
  test("includeSuspect and includeGrey are independent", () => {
    const db = setup();
    const s = loadPricing(db, 113, undefined, { includeSuspect: true });
    expect(s.value(1)).toMatchObject({ v: 931000, how: "ah" });
    expect(s.value(2).how).toBe("vendor");
    const g = loadPricing(db, 113, undefined, { includeGrey: true });
    expect(g.value(2)).toMatchObject({ v: 3800, how: "ah" });
    expect(g.value(1).how).toBe("vendor");
    expect(g.suspect.has(1)).toBe(true);
  });
  test("crafting product values follow the flags", () => {
    const db = setup();
    db.exec(`INSERT INTO recipes (recipe_id, name, profession, profession_id, category, skill, item_id, qty_min, qty_max, learned, origin) VALUES (1, 'Bracers', 'Leatherworking', 165, null, 40, 1, 1, 1, null, 't');`);
    const recipes = loadRecipes(db);
    const val = (o: object) => craftAll(db, 113, recipes, new Map(), new Map(), undefined, loadPricing(db, 113, undefined, o)).rows[0];
    expect(val({})).toMatchObject({ valueHow: "vendor", unitValue: 28 });
    expect(val({ includeSuspect: true })).toMatchObject({ valueHow: "ah" });
  });
});

// Commodities and other non-gear.
const goods = (quality: number, vendor_sell: number, item_class = "Trade Goods") => ({ quality, vendor_sell, item_class, item_level: 50 });

test("grey junk at absurd prices is flagged regardless of sales (Bad Rock, Broken Mirror)", () => {
  expect(suspectReason(goods(0, 1, "Miscellaneous"), 2_000_000, 10)).toContain("grey");
  expect(suspectReason(goods(0, 66, "Miscellaneous"), 1_000_100, 0)).toContain("grey");
  expect(suspectReason(goods(0, 66, "Miscellaneous"), 5000, 0)).toBeNull(); // under 1g
});
test("expensive goods that sell are a market; the same price with no sales is not", () => {
  expect(suspectReason(goods(2, 1000), 140_000, 1585)).toBeNull(); // Black Lotus
  expect(suspectReason(goods(2, 500), 57_998, 1841)).toBeNull(); // Living Essence
  expect(suspectReason(goods(1, 200, "Consumable"), 89_092, 0)).toContain("no sales");
  expect(suspectReason(goods(1, 200, "Consumable"), 89_092, null)).toBeNull(); // unknown sales never flag
  expect(suspectReason(goods(1, 500), 160_905, 0)).toContain("no sales"); // 322x
  expect(suspectReason(goods(1, 0), 900_000, 0)).toBeNull(); // no vendor price: can't judge a multiple
});
test("gear rules unchanged", () => {
  expect(suspectReason({ quality: 1, vendor_sell: 10, item_class: "Armor", item_level: 10 }, 50_000)).toContain("ilvl 10 white");
  expect(suspectReason({ quality: 3, vendor_sell: 10, item_class: "Armor", item_level: 10 }, 5_000_000)).toBeNull();
});
test("rare recipes are slow sellers, not gold-selling", () => {
  expect(suspectReason({ quality: 2, vendor_sell: 1000, item_class: "Recipe", item_level: 50 }, 376_000, 0)).toBeNull();
});
