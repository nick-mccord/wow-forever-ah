#!/usr/bin/env bun
// Which auction house is yours? Prints the lowest buyout per unit for common materials in every
// configured house, from the latest local snapshot (no API calls). Compare with what the
// in-game AH shows; the house whose prices match is yours.
//   bun identify.ts
import { openDb } from "./lib/db";

const ITEMS: [number, string][] = [
  [2589, "Linen Cloth"], [2592, "Wool Cloth"], [4306, "Silk Cloth"], [4338, "Mageweave Cloth"],
  [14047, "Runecloth"], [2770, "Copper Ore"], [2772, "Iron Ore"], [2447, "Peacebloom"],
  [3820, "Stranglekelp"], [8836, "Arthas' Tears"],
];
const fmt = (c: number | null) => c == null ? "-" : `${Math.floor(c / 10000)}g ${Math.floor((c % 10000) / 100)}s ${c % 100}c`;

const db = openDb();
const houses = db.query("SELECT house_id, MAX(id) AS id FROM snapshots WHERE kind = 'commodities' GROUP BY house_id ORDER BY house_id").all() as { house_id: number; id: number }[];
if (!houses.length) { console.log("No snapshots yet. Run: bun snapshot.ts --verbose"); process.exit(1); }
const q = db.prepare("SELECT min_unit, quantity FROM item_prices WHERE snapshot_id = ? AND item_id = ?");
console.log(["Item".padEnd(16), ...houses.map((h) => `house ${h.house_id}`.padEnd(22))].join(""));
for (const [id, name] of ITEMS) {
  const cells = houses.map((h) => { const r = q.get(h.id, id) as { min_unit: number; quantity: number } | null; return `${fmt(r?.min_unit ?? null)} (${r?.quantity ?? 0})`.padEnd(22); });
  console.log([name.padEnd(16), ...cells].join(""));
}
