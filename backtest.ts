#!/usr/bin/env bun
// Walk market history, call the forecaster as of each snapshot (no look-ahead), and compare with the
// realized p20 `horizon` hours later (nearest snapshot within +/-1h). Prints MAPE, band coverage and
// the number of scored pairs. Until there are enough pairs it says "insufficient history": correct.
//   bun backtest.ts [--horizon 24] [--items 25] [--item 12803] [--min-pairs 30] [--db path]
import { parseArgs } from "node:util";
import { openDb } from "./lib/db";
import { naiveForecaster } from "./lib/forecast";
import { loadSamples } from "./lib/signals";
import { HOUR } from "./lib/time";
import { loadConfig } from "./lib/config";

const { values } = parseArgs({ options: {
  horizon: { type: "string", default: "24" }, items: { type: "string", default: "25" }, item: { type: "string" },
  "min-pairs": { type: "string", default: "30" }, db: { type: "string" },
} });
const cfg = loadConfig();
const houseId = cfg.houseIds[0];
const db = openDb(values.db);
const horizon = Number(values.horizon), minPairs = Number(values["min-pairs"]);

// Items to score: the given one, else the most-listed commodities in the latest snapshot (liquid, comparable).
const items = values.item ? [Number(values.item)] : (db.query(`SELECT ip.item_id FROM item_prices ip
  WHERE ip.snapshot_id = (SELECT MAX(id) FROM snapshots WHERE house_id = ? AND kind = 'commodities') ORDER BY ip.listings DESC LIMIT ?`).all(houseId, Number(values.items)) as { item_id: number }[]).map((r) => r.item_id);

const points = (db.query("SELECT DISTINCT market_at FROM snapshots WHERE house_id = ? AND market_at IS NOT NULL ORDER BY market_at").all(houseId) as { market_at: string }[]).map((r) => r.market_at);
const span = points.length > 1 ? (Date.parse(points.at(-1)!) - Date.parse(points[0])) / HOUR : 0;

let pairs = 0, apeSum = 0, inBand = 0, noForecast = 0;
for (const itemId of items) {
  // Tiered (lib/history.ts): raw inside the retention window, the 2-hour rollup before it.
  const realized = loadSamples(db, houseId, itemId, "").filter((s) => s.p20 != null) as { t: string; p20: number }[];
  for (const at of points) {
    const target = Date.parse(at) + horizon * HOUR;
    const hit = realized.find((r) => Math.abs(Date.parse(r.t) - target) <= HOUR);
    if (!hit) continue;
    const f = naiveForecaster(db, houseId, at)(itemId, horizon);
    if (!f) { noForecast++; continue; }
    pairs++;
    apeSum += Math.abs(f.expected - hit.p20) / hit.p20;
    if (hit.p20 >= f.low && hit.p20 <= f.high) inBand++;
  }
}

console.log(`Backtest naive-7d-median-p20 | house ${houseId} | horizon ${horizon}h | ${items.length} item(s) | ${points.length} market points over ${span.toFixed(1)}h`);
console.log(`Scored pairs: ${pairs} (forecaster declined ${noForecast} for too few samples)`);
if (pairs < minPairs) {
  console.log(`insufficient history: ${pairs} pair(s), need ${minPairs}. Nothing here is a validated prediction yet.`);
} else {
  console.log(`MAPE ${(apeSum / pairs * 100).toFixed(1)}% | band coverage ${(inBand / pairs * 100).toFixed(0)}%`);
}
