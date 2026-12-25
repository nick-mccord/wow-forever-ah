#!/usr/bin/env bun
// Market dashboard data (lib/market.ts). snapshot.ts keeps market_hourly current; this is for backfill and the basket.
//   bun market.ts                    fill any missing market points (builds the CPI basket if there is none)
//   bun market.ts --rebuild-basket   choose the staples basket again from all history, then recompute every point
//   bun market.ts --full             recompute every point with the current basket
import { parseArgs } from "node:util";
import { openDb } from "./lib/db";
import { buildBasket, loadBasket, loadMarket, updateMarket } from "./lib/market";
import { loadConfig } from "./lib/config";

const { values } = parseArgs({ options: { "rebuild-basket": { type: "boolean" }, full: { type: "boolean" } } });
const cfg = loadConfig();
const db = openDb();
const g = (c: number) => `${(c / 10000).toLocaleString("en-US", { maximumFractionDigits: 0 })}g`;
for (const houseId of cfg.houseIds) {
  if (values["rebuild-basket"]) console.log(`house ${houseId}: basket rebuilt, ${buildBasket(db, houseId).length} items`);
  const r = updateMarket(db, houseId, { full: values.full || values["rebuild-basket"] });
  const last = loadMarket(db, houseId).at(-1);
  console.log(`house ${houseId}: ${r.written} point(s) written${r.built ? `, basket built (${r.basket} items)` : ""}; basket ${loadBasket(db, houseId).length} items`);
  if (last) console.log(`  latest ${last.at}: cap ${g(last.cap)}, volume ${g(last.volume)}, AH cut ${g(last.ahcut)}, CPI ${last.cpi ?? "-"}, ${last.items} items / ${last.listings} listings / ${last.units} units`);
}
