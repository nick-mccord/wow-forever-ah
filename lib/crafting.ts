// Crafting profitability: what the reagents cost to buy now vs what the product sells for.
//   profit = product value x average quantity made - sum(reagent costs)      margin = profit / cost
// Reagent cost (per unit) = the cheaper of
//   AH:     min_unit when the item has MIN_LISTINGS+ listings, else p20 of the few listings there are (flagged thin)
//   vendor: the vendor buy price, only for items a vendor sells (wow-forever-kb source_types has "vendor")
// Mats are priced at market, so profit is over the opportunity cost: crafting with your own mats earns
// this profit on top of what selling the mats would have brought.
// Product value (per unit) = max(vendor sell, AH price x liquidity x (1 - ahCut)), with the AH price and
// liquidity exactly as lib/rank.ts loadPricing has them (3+ listings, latest price unless anomalous, halved when no
// sales in 7 days). Grey products and suspected gold-selling listings are vendor-only unless pricing was loaded with them included. A recipe with a reagent that has neither an AH
// nor a vendor price is "incomplete": cost unknown, excluded from the profit ranking by default.
// The pure part (reagentCost, productValue, evalRecipe, craftRank) takes plain inputs; the loaders at the
// bottom read them from the DB.
import type { Database } from "bun:sqlite";
import { MIN_LISTINGS, loadPricing, type Pricing } from "./rank";
import { ahCut as AH_CUT, loadSamplesBulk, marketDepth, type Sample } from "./signals";
import { DAY } from "./time";

/** One item's row in the latest snapshot: per-unit prices in copper. */
export type Market = { min: number | null; p20: number | null; median: number | null; listings: number; quantity: number };
export type CostSource = "ah" | "ah-thin" | "vendor";
export type UnitCost = { unit: number | null; source: CostSource | null; ahUnit: number | null; vendorUnit: number | null };

/** Cheapest way to buy one unit of a reagent right now, and where that price came from. */
export function reagentCost(m: Market | undefined | null, vendorBuy: number | null | undefined): UnitCost {
  let ahUnit: number | null = null, thin = false;
  if (m && m.listings > 0) {
    if (m.listings >= MIN_LISTINGS && m.min != null) ahUnit = m.min;
    else { ahUnit = m.p20 ?? m.min; thin = true; }
  }
  const vendorUnit = vendorBuy && vendorBuy > 0 ? vendorBuy : null;
  if (ahUnit == null && vendorUnit == null) return { unit: null, source: null, ahUnit, vendorUnit };
  if (vendorUnit != null && (ahUnit == null || vendorUnit <= ahUnit)) return { unit: vendorUnit, source: "vendor", ahUnit, vendorUnit };
  return { unit: ahUnit, source: thin ? "ah-thin" : "ah", ahUnit, vendorUnit };
}

export type ProductValue = { v: number; gross: number; how: "ah" | "illiquid" | "vendor"; ahMarket: boolean };

/** What one crafted unit is worth to the crafter: AH net of the cut (rank's rules), vendor sell as a floor. */
export function productValue(ah: { price: number; liquid: boolean } | undefined, vendorSell: number, quality: number | null, cut = AH_CUT): ProductValue {
  if (quality === 0 || !ah) return { v: vendorSell, gross: vendorSell, how: "vendor", ahMarket: !!ah && quality !== 0 };
  const gross = ah.price * (ah.liquid ? 1 : 0.5);
  const net = gross * (1 - cut);
  return net > vendorSell ? { v: net, gross, how: ah.liquid ? "ah" : "illiquid", ahMarket: true } : { v: vendorSell, gross: vendorSell, how: "vendor", ahMarket: true };
}

export type RecipeIn = {
  recipeId: number; name: string; profession: string; category: string | null; skill: number | null; learned: string | null;
  itemId: number; qtyMin: number; qtyMax: number; reagents: { itemId: number; count: number }[];
};
export type ReagentLine = { itemId: number; count: number } & UnitCost & { total: number | null };
export type CraftRow = {
  recipeId: number; name: string; profession: string; category: string | null; skill: number | null; learned: string | null;
  itemId: number; qty: number; reagents: ReagentLine[];
  cost: number | null; unitValue: number; value: number; valueHow: ProductValue["how"];
  profit: number | null; margin: number | null; incomplete: boolean; missing: number[]; thinReagents: number;
  soldPerDay: number | null; listings: number; illiquid: boolean;
};

export type CraftCtx = {
  market: (id: number) => Market | undefined;
  vendorBuy: (id: number) => number | null;
  product: (id: number) => ProductValue;
  soldPerDay: (id: number) => number | null;
};

export function evalRecipe(r: RecipeIn, ctx: CraftCtx): CraftRow {
  const reagents: ReagentLine[] = r.reagents.map((g) => {
    const c = reagentCost(ctx.market(g.itemId), ctx.vendorBuy(g.itemId));
    return { ...g, ...c, total: c.unit == null ? null : c.unit * g.count };
  });
  const missing = reagents.filter((g) => g.unit == null).map((g) => g.itemId);
  const incomplete = missing.length > 0;
  const cost = incomplete ? null : reagents.reduce((s, g) => s + g.total!, 0);
  const qty = (r.qtyMin + r.qtyMax) / 2;
  const pv = ctx.product(r.itemId);
  const value = pv.v * qty;
  const profit = cost == null ? null : value - cost;
  const sold = ctx.soldPerDay(r.itemId);
  return {
    recipeId: r.recipeId, name: r.name, profession: r.profession, category: r.category, skill: r.skill, learned: r.learned,
    itemId: r.itemId, qty, reagents, cost, unitValue: pv.v, value, valueHow: pv.how,
    profit, margin: profit == null || !cost ? null : profit / cost, incomplete, missing,
    thinReagents: reagents.filter((g) => g.source === "ah-thin").length,
    soldPerDay: sold, listings: ctx.market(r.itemId)?.listings ?? 0,
    // Illiquid like rank: AH-valued but no sales in 7 days, or a measured zero sell-through.
    illiquid: pv.how === "illiquid" || sold === 0,
  };
}

export type CraftFilter = { profession?: string | null; minProfit?: number | null; minMargin?: number | null; minSold?: number | null; includeIncomplete?: boolean; q?: string | null };

/** Rows passing the filter, most profitable first; incomplete recipes (no profit) last when included. */
export function craftRank(rows: CraftRow[], f: CraftFilter = {}): CraftRow[] {
  const q = f.q?.trim().toLowerCase() || null;
  return rows.filter((r) => {
    if (r.incomplete && !f.includeIncomplete) return false;
    if (f.profession && r.profession !== f.profession) return false;
    if (q && !r.name.toLowerCase().includes(q)) return false;
    // Profit filters apply to priced recipes; an included incomplete recipe has no profit to compare.
    if (!r.incomplete) {
      if (f.minProfit != null && r.profit! < f.minProfit) return false;
      if (f.minMargin != null && (r.margin ?? -Infinity) < f.minMargin) return false;
    }
    if (f.minSold != null && f.minSold > 0 && (r.soldPerDay ?? 0) < f.minSold) return false;
    return true;
  }).sort((a, b) => (b.profit ?? -Infinity) - (a.profit ?? -Infinity) || a.name.localeCompare(b.name));
}

// ---------- loaders ----------
const T = "COALESCE(market_at, fetched_at)";

export function loadRecipes(db: Database): RecipeIn[] {
  const rs = db.query("SELECT recipe_id, name, profession, category, skill, learned, item_id, qty_min, qty_max FROM recipes ORDER BY profession, skill, name").all() as
    { recipe_id: number; name: string; profession: string; category: string | null; skill: number | null; learned: string | null; item_id: number; qty_min: number; qty_max: number }[];
  const reag = new Map<number, { itemId: number; count: number }[]>();
  for (const g of db.query("SELECT recipe_id, item_id, count FROM recipe_reagents ORDER BY recipe_id, item_id").all() as { recipe_id: number; item_id: number; count: number }[]) {
    const l = reag.get(g.recipe_id) ?? [];
    l.push({ itemId: g.item_id, count: g.count });
    reag.set(g.recipe_id, l);
  }
  return rs.map((r) => ({ recipeId: r.recipe_id, name: r.name, profession: r.profession, category: r.category, skill: r.skill, learned: r.learned,
    itemId: r.item_id, qtyMin: r.qty_min, qtyMax: r.qty_max, reagents: reag.get(r.recipe_id) ?? [] }));
}

/** Every item's row in the latest snapshot of each kind at or before `asOf` (same snapshots loadPricing uses). */
export function loadMarkets(db: Database, houseId: number, asOf?: string | null): Map<number, Market> {
  const out = new Map<number, Market>();
  for (const r of db.query(`WITH latest AS (SELECT kind, MAX(id) AS id FROM snapshots WHERE house_id = ? AND ${T} <= ? GROUP BY kind)
    SELECT ip.item_id, ip.min_unit AS min, ip.p20_unit AS p20, ip.median_unit AS median, ip.listings, ip.quantity
    FROM item_prices ip JOIN latest l ON l.id = ip.snapshot_id`).all(houseId, asOf ?? "9999") as (Market & { item_id: number })[]) {
    const { item_id, ...m } = r;
    if (!out.has(item_id)) out.set(item_id, m);
  }
  return out;
}

/**
 * Estimated units sold per day over the last 7 days (signals' marketDepth); null under a day of history.
 * `samples` lets a caller pass an already-loaded loadSamplesBulk result for the same window (serve.ts shares one per snapshot).
 */
export function loadSoldPerDay(db: Database, houseId: number, now = Date.now(), samples?: Map<number, Sample[]>): Map<number, number | null> {
  const out = new Map<number, number | null>();
  for (const [id, s] of samples ?? loadSamplesBulk(db, houseId, new Date(now - 8 * DAY).toISOString())) out.set(id, marketDepth(s, 1).soldPerDay);
  return out;
}

/** Vendor buy price per item a vendor sells, from wow-forever-kb items.json records. */
export function vendorBuyMap(items: { id: number; buy_price_copper?: number | null; source_types?: string | null }[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const it of items) if (it.buy_price_copper && it.buy_price_copper > 0 && (it.source_types ?? "").split(",").includes("vendor")) m.set(it.id, it.buy_price_copper);
  return m;
}

export function craftCtx(pricing: Pricing, markets: Map<number, Market>, vendorBuy: Map<number, number>, sold: Map<number, number | null>, cut = AH_CUT): CraftCtx {
  return {
    market: (id) => markets.get(id),
    vendorBuy: (id) => vendorBuy.get(id) ?? null,
    // Exclusions are already applied in pricing.ah, so pass no quality: a grey product with includeGrey is AH-valued.
    product: (id) => productValue(pricing.ah.get(id), pricing.items.get(id)?.vendor_sell ?? 0, null, cut),
    soldPerDay: (id) => sold.get(id) ?? null,
  };
}

/** All recipes evaluated at `asOf` (default: latest). Sold/day is always current. */
export function craftAll(db: Database, houseId: number, recipes: RecipeIn[], vendorBuy: Map<number, number>, sold: Map<number, number | null>, asOf?: string, pricing = loadPricing(db, houseId, asOf)) {
  const ctx = craftCtx(pricing, loadMarkets(db, houseId, asOf ?? pricing.asOf), vendorBuy, sold);
  return { pricing, rows: recipes.map((r) => evalRecipe(r, ctx)) };
}
