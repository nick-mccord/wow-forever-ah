// Suspected gold-selling listings: cheap low-level gear, grey junk or never-selling goods listed at
// absurd prices (laundering gold or fake listings). Such a price is not a market, so the app values the item at vendor unless the user opts in.
// Pure; thresholds are heuristics, not validated against outcomes.
export const SUSPECT_CLASSES = ["Armor", "Weapon"];
// White/grey gear, ilvl <= 30: at least 50s AND at least 100x vendor sell.
export const WHITE_MAX_ILVL = 30, WHITE_MIN_PRICE = 5000, WHITE_MIN_MULT = 100;
// Green gear, ilvl < 25: at least 5g AND at least 200x vendor sell.
export const GREEN_MAX_ILVL = 24, GREEN_MIN_PRICE = 50000, GREEN_MIN_MULT = 200;

// Commodities and other non-gear: a grey item has no use but the vendor, so 1g+ and 50x vendor is not a
// market. Anything else (except recipes, which are rare and legitimately slow) needs a price of 5g+, 200x vendor AND no estimated sales in 7 days: real
// expensive goods sell (Black Lotus ~1,600 and Living Essence ~1,800 units in 5 days, 2026-12-13).
export const GREY_MIN_PRICE = 10000, GREY_MIN_MULT = 50;
export const GOODS_MIN_PRICE = 50000, GOODS_MIN_MULT = 200;

// Seasonal cosmetics: Winter Veil wearables (vendor 1-7c, ilvl 1) legitimately sell for gold in December. An
// explicit id list, not a sales rule: heavy "sales" alone must never clear a listing (wash trading fakes them).
export const SEASONAL_EXEMPT = new Set<number>([
  21524, // Red Winter Hat
  21525, // Green Winter Hat
  34085, // Red Winter Clothes
  34086, // Winter Boots
  34087, // Green Winter Clothes
]);

export type SuspectItem = { item_id?: number; quality: number | null; item_class: string | null; item_level: number | null; vendor_sell: number };

/**
 * Why this item at this price (p20, copper) looks like a gold-selling listing, or null.
 * sold7 = estimated units sold in the last 7 days; undefined/null = unknown, which never flags goods.
 * item.item_id (optional; ItemRow carries it) enables the SEASONAL_EXEMPT list.
 */
export function suspectReason(item: SuspectItem, price: number, sold7?: number | null): string | null {
  if (item.quality == null) return null;
  if (item.item_id != null && SEASONAL_EXEMPT.has(item.item_id)) return null;
  const mult = price / Math.max(item.vendor_sell, 1);
  const x = `${Math.round(mult).toLocaleString("en-US")}× vendor`;
  if (!item.item_class || !SUSPECT_CLASSES.includes(item.item_class)) {
    if (item.quality === 0 && price >= GREY_MIN_PRICE && mult >= GREY_MIN_MULT) return `${x} for a grey (vendor-only) item — likely gold-selling listing`;
    if (item.quality > 0 && item.item_class !== "Recipe" && item.vendor_sell > 0 && price >= GOODS_MIN_PRICE && mult >= GOODS_MIN_MULT && sold7 === 0) return `${x} and no sales in 7 days — likely gold-selling listing`;
    return null;
  }
  // Gear with no vendor price (quest rewards, event items) has no multiple to judge.
  if (item.item_level == null || !(item.vendor_sell > 0)) return null;
  const white = item.quality <= 1 && item.item_level <= WHITE_MAX_ILVL && price >= WHITE_MIN_PRICE && mult >= WHITE_MIN_MULT;
  const green = item.quality === 2 && item.item_level <= GREEN_MAX_ILVL && price >= GREEN_MIN_PRICE && mult >= GREEN_MIN_MULT;
  if (!white && !green) return null;
  const q = item.quality === 0 ? "grey" : item.quality === 1 ? "white" : "green";
  return `${x} for an ilvl ${item.item_level} ${q} item — likely gold-selling listing`;
}
