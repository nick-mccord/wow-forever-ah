import { describe, expect, test } from "bun:test";
import { openDb } from "../lib/db";
import { craftAll, craftRank, evalRecipe, loadMarkets, loadRecipes, productValue, reagentCost, vendorBuyMap, type CraftCtx, type Market, type ProductValue, type RecipeIn } from "../lib/crafting";

const mk = (min: number, listings: number, p20 = min, median = p20): Market => ({ min, p20, median, listings, quantity: listings * 5 });

describe("reagentCost", () => {
  test("AH min with 3+ listings", () => {
    expect(reagentCost(mk(100, 3, 150), null)).toMatchObject({ unit: 100, source: "ah" });
  });
  test("thin AH (under 3 listings) uses p20 and is flagged", () => {
    expect(reagentCost(mk(100, 2, 140), null)).toMatchObject({ unit: 140, source: "ah-thin" });
  });
  test("vendor wins when cheaper, AH when cheaper", () => {
    expect(reagentCost(mk(100, 10), 20)).toMatchObject({ unit: 20, source: "vendor", ahUnit: 100, vendorUnit: 20 });
    expect(reagentCost(mk(15, 10), 20)).toMatchObject({ unit: 15, source: "ah" });
  });
  test("vendor-only and nothing at all", () => {
    expect(reagentCost(undefined, 2500)).toMatchObject({ unit: 2500, source: "vendor" });
    expect(reagentCost(undefined, null)).toMatchObject({ unit: null, source: null });
    expect(reagentCost(undefined, 0)).toMatchObject({ unit: null, source: null });
  });
});

describe("productValue", () => {
  test("net of the AH cut", () => {
    const v = productValue({ price: 10000, liquid: true }, 100, 1, 0.05);
    expect(v).toMatchObject({ how: "ah", gross: 10000 });
    expect(v.v).toBeCloseTo(9500);
  });
  test("illiquid is halved like rank, then cut", () => {
    expect(productValue({ price: 10000, liquid: false }, 0, 2, 0.05)).toMatchObject({ how: "illiquid", v: 4750 });
  });
  test("vendor sell is the floor", () => {
    expect(productValue({ price: 100, liquid: true }, 200, 1, 0.05)).toMatchObject({ how: "vendor", v: 200 });
    expect(productValue(undefined, 50, 1)).toMatchObject({ how: "vendor", v: 50, ahMarket: false });
  });
  test("greys are vendor-only even with an AH price", () => {
    expect(productValue({ price: 99999, liquid: true }, 7, 0)).toMatchObject({ how: "vendor", v: 7 });
  });
});

const recipe = (over: Partial<RecipeIn> = {}): RecipeIn => ({
  recipeId: 1, name: "Test Elixir", profession: "Alchemy", category: "Elixirs", skill: 100, learned: "trainer",
  itemId: 900, qtyMin: 1, qtyMax: 1, reagents: [{ itemId: 1, count: 2 }, { itemId: 2, count: 1 }], ...over,
});
const ctx = (markets: Record<number, Market>, vendor: Record<number, number>, product: Record<number, ProductValue>, sold: Record<number, number | null> = {}): CraftCtx => ({
  market: (id) => markets[id], vendorBuy: (id) => vendor[id] ?? null,
  product: (id) => product[id] ?? { v: 0, gross: 0, how: "vendor", ahMarket: false }, soldPerDay: (id) => sold[id] ?? null,
});

describe("evalRecipe", () => {
  test("cost, value, profit, margin with mixed sources", () => {
    const r = evalRecipe(recipe(), ctx({ 1: mk(100, 5), 900: mk(1000, 4) }, { 2: 20 }, { 900: { v: 950, gross: 1000, how: "ah", ahMarket: true } }, { 900: 3 }));
    expect(r.cost).toBe(220);
    expect(r.value).toBe(950);
    expect(r.profit).toBe(730);
    expect(r.margin).toBeCloseTo(730 / 220);
    expect(r.reagents.map((g) => g.source)).toEqual(["ah", "vendor"]);
    expect(r).toMatchObject({ incomplete: false, soldPerDay: 3, listings: 4, illiquid: false });
  });
  test("average of min/max quantity", () => {
    const r = evalRecipe(recipe({ qtyMin: 1, qtyMax: 3 }), ctx({ 1: mk(100, 5) }, { 2: 20 }, { 900: { v: 100, gross: 100, how: "ah", ahMarket: true } }));
    expect(r.qty).toBe(2);
    expect(r.value).toBe(200);
  });
  test("a reagent with no price makes the recipe incomplete", () => {
    const r = evalRecipe(recipe(), ctx({ 1: mk(100, 5) }, {}, { 900: { v: 950, gross: 1000, how: "ah", ahMarket: true } }));
    expect(r).toMatchObject({ incomplete: true, cost: null, profit: null, margin: null, missing: [2] });
  });
  test("zero sell-through flags illiquid", () => {
    const r = evalRecipe(recipe(), ctx({ 1: mk(1, 5) }, { 2: 1 }, { 900: { v: 950, gross: 1000, how: "ah", ahMarket: true } }, { 900: 0 }));
    expect(r.illiquid).toBe(true);
  });
});

describe("craftRank", () => {
  const c = ctx({ 1: mk(100, 5) }, { 2: 20 }, { 900: { v: 950, gross: 1000, how: "ah", ahMarket: true }, 901: { v: 300, gross: 300, how: "ah", ahMarket: true } }, { 900: 5, 901: 0.5 });
  const rows = [
    evalRecipe(recipe(), c),
    evalRecipe(recipe({ recipeId: 2, name: "Cheap Thing", itemId: 901, profession: "Tailoring" }), c),
    evalRecipe(recipe({ recipeId: 3, name: "Unpriced", reagents: [{ itemId: 3, count: 1 }] }), c),
  ];
  test("incomplete hidden by default, sorted by profit", () => {
    expect(craftRank(rows).map((r) => r.recipeId)).toEqual([1, 2]);
    expect(craftRank(rows, { includeIncomplete: true }).map((r) => r.recipeId)).toEqual([1, 2, 3]);
  });
  test("filters", () => {
    expect(craftRank(rows, { profession: "Tailoring" }).map((r) => r.recipeId)).toEqual([2]);
    expect(craftRank(rows, { minProfit: 100 }).map((r) => r.recipeId)).toEqual([1]);
    expect(craftRank(rows, { minMargin: 1 }).map((r) => r.recipeId)).toEqual([1]);
    expect(craftRank(rows, { minSold: 1 }).map((r) => r.recipeId)).toEqual([1]);
    expect(craftRank(rows, { q: "cheap" }).map((r) => r.recipeId)).toEqual([2]);
  });
});

test("vendorBuyMap keeps only vendor-sold items with a price", () => {
  const m = vendorBuyMap([{ id: 1, buy_price_copper: 20, source_types: "vendor" }, { id: 2, buy_price_copper: 500, source_types: "drop" }, { id: 3, buy_price_copper: 0, source_types: "vendor" }, { id: 4, buy_price_copper: 500, source_types: "container,drop,vendor" }]);
  expect([...m]).toEqual([[1, 20], [4, 500]]);
});

test("DB round trip: recipes + markets + pricing", () => {
  const db = openDb(":memory:");
  const s = db.query("INSERT INTO snapshots (house_id, kind, fetched_at, market_at, n_auctions) VALUES (113, 'commodities', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z', 1) RETURNING id").get() as { id: number };
  const ip = db.prepare("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit) VALUES (?, ?, ?, ?, ?, ?, ?)");
  ip.run(s.id, 1, 5, 50, 100, 110, 120); // reagent
  ip.run(s.id, 900, 4, 4, 900, 1000, 1100); // product
  ip.run(s.id, 901, 9, 9, 50000, 50000, 50000); // grey product with silly AH listings
  db.exec(`INSERT INTO items (item_id, name, vendor_sell, quality) VALUES (900, 'Test Elixir', 10, 1), (901, 'Junk', 3, 0);
    INSERT INTO recipes (recipe_id, name, profession, profession_id, category, skill, item_id, qty_min, qty_max, learned, origin)
      VALUES (1, 'Test Elixir', 'Alchemy', 171, 'Elixirs', 100, 900, 1, 1, 'trainer', 't'), (2, 'Junk', 'Alchemy', 171, null, null, 901, 1, 1, null, 't');
    INSERT INTO recipe_reagents VALUES (1, 1, 2), (1, 2, 1), (2, 1, 1);`);
  expect(loadMarkets(db, 113).get(1)).toMatchObject({ min: 100, listings: 5 });
  const recipes = loadRecipes(db);
  expect(recipes.find((r) => r.recipeId === 1)!.reagents).toEqual([{ itemId: 1, count: 2 }, { itemId: 2, count: 1 }]);
  const { rows } = craftAll(db, 113, recipes, new Map([[2, 20]]), new Map());
  const a = rows.find((r) => r.recipeId === 1)!, b = rows.find((r) => r.recipeId === 2)!;
  expect(a.cost).toBe(220);
  expect(a.unitValue).toBeCloseTo(1000 * 0.95); // lower of p20/median, net of 5%
  expect(b).toMatchObject({ valueHow: "vendor", unitValue: 3, cost: 100, profit: -97 });
});
