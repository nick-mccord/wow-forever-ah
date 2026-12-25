#!/usr/bin/env bun
// Prefetch item tooltips into data/tooltips.sqlite so the UI's hover never calls Blizzard.
// Candidates: every item seen on the AH, in a drop table, or in a recipe (as output or reagent).
// Each item is fetched once; static item data doesn't change between patches. Rate-limited well
// under Blizzard's 100 req/s.
//   bun tooltips.ts                 fetch every uncached candidate
//   bun tooltips.ts --limit 200     at most 200 (snapshot.ts calls fillTooltips with a cap)
//   bun tooltips.ts --refresh       re-fetch everything (after a patch)
//   bun tooltips.ts --retry-misses  re-try items cached as missing
import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";
import { join } from "node:path";
import { DATA_DIR, openDb } from "./lib/db";
import { apiGet, NS_STATIC } from "./lib/api";
import { makeThrottle } from "./lib/throttle";
import { cachedIds, getTooltip, initTooltipDb, putTooltip, toTooltip } from "./lib/tooltip";

const TOOLTIP_DB = join(DATA_DIR, "tooltips.sqlite");
const GAP_MS = 50; // 20 req/s per worker pool, total
const WORKERS = 4;

export function openTooltipDb(path = TOOLTIP_DB): Database {
  const db = new Database(path, { create: true });
  initTooltipDb(db);
  return db;
}

function candidateIds(ah: Database): number[] {
  return (ah.query(`SELECT DISTINCT item_id FROM item_prices
    UNION SELECT item_id FROM item_how
    UNION SELECT item_id FROM drops
    UNION SELECT item_id FROM recipes WHERE item_id IS NOT NULL
    UNION SELECT item_id FROM recipe_reagents`).all() as { item_id: number }[])
    .map((r) => r.item_id).filter((n) => Number.isInteger(n) && n > 0);
}

// Forever's static namespace is missing some classic items (e.g. 647 Destiny, 720 Brawler Gloves are
// 404 there but listed on the AH), so fall back to Classic Era data and say so on the card.
const FALLBACK_NS = "static-classic1x-us";

/** Fetch one item: Tooltip on 200, null (cached miss) when neither namespace has it, throws on anything transient. */
export async function fetchTooltip(id: number) {
  for (const ns of [NS_STATIC, FALLBACK_NS]) {
    const r = await apiGet<any>(`/data/wow/item/${id}`, ns);
    if (r.status === 404) continue;
    if (r.kind !== "ok") throw new Error(`item ${id} ${ns}: HTTP ${r.status}`);
    const tip = toTooltip(r.body);
    if (tip && ns !== NS_STATIC) tip.lines.push({ t: "Stats from Classic Era data (missing from Forever's)", c: "grey" });
    return tip;
  }
  return null;
}

/** Fill uncached candidates (or all with refresh). Never throws; returns counts. */
export async function fillTooltips(ah: Database, tdb: Database, opts: { limit?: number; refresh?: boolean; retryMisses?: boolean } = {}) {
  const have = opts.refresh ? new Set<number>() : cachedIds(tdb, !opts.retryMisses);
  const todo = candidateIds(ah).filter((id) => !have.has(id)).slice(0, opts.limit ?? Infinity);
  const out = { todo: todo.length, hit: 0, miss: 0, errors: 0, named: 0, firstError: "" };
  const throttle = makeThrottle(GAP_MS);
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const id = todo[next++];
      await throttle();
      try {
        const tip = await fetchTooltip(id);
        putTooltip(tdb, id, tip);
        tip ? out.hit++ : out.miss++;
      } catch (e) {
        out.errors++;
        out.firstError ||= String(e).slice(0, 160);
      }
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));
  try { out.named = backfillNames(ah, tdb); } catch (e) { out.firstError ||= `names: ${String(e).slice(0, 120)}`; }
  return out;
}

/** Items on the AH with no name (newer ids than the item import knows) get name/quality/vendor price from the tooltip cache. */
function backfillNames(ah: Database, tdb: Database): number {
  const missing = ah.query(`SELECT p.item_id FROM (SELECT DISTINCT item_id FROM item_prices UNION SELECT item_id FROM item_how) p LEFT JOIN items i USING (item_id)
    WHERE i.item_id IS NULL OR i.name IS NULL OR i.name = ''`).all() as { item_id: number }[];
  const up = ah.prepare(`INSERT INTO items (item_id, name, vendor_sell, quality) VALUES (?, ?, ?, ?)
    ON CONFLICT(item_id) DO UPDATE SET name = excluded.name, vendor_sell = COALESCE(NULLIF(items.vendor_sell, 0), excluded.vendor_sell), quality = COALESCE(items.quality, excluded.quality)`);
  let n = 0;
  ah.transaction(() => {
    for (const { item_id } of missing) {
      const t = getTooltip(tdb, item_id)?.tip;
      if (t) { up.run(item_id, t.name, t.sell ?? 0, t.quality); n++; }
    }
  })();
  return n;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { limit: { type: "string" }, refresh: { type: "boolean" }, "retry-misses": { type: "boolean" } } });
  const ah = openDb();
  const tdb = openTooltipDb();
  const t0 = Date.now();
  const r = await fillTooltips(ah, tdb, { limit: values.limit ? Number(values.limit) : undefined, refresh: values.refresh, retryMisses: values["retry-misses"] });
  console.log(`tooltips: ${r.todo} to fetch, ${r.hit} cached, ${r.miss} in neither namespace, ${r.errors} errors, ${r.named} names filled in ${((Date.now() - t0) / 1000).toFixed(0)}s${r.firstError ? ` (first: ${r.firstError})` : ""}`);
}
