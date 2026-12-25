#!/usr/bin/env bun
// Fill item_binding (data/ah.sqlite) for the items the dungeon clear ranking values (lib/dungeons.ts): 55-60 boss loot
// and dungeon trash drops. Bind-on-pickup items are worth vendor only there. Each item is resolved once:
//   1. from the tooltip cache (data/tooltips.sqlite, whose first line is Blizzard's binding name), no network;
//   2. otherwise from the Blizzard item API (/data/wow/item/{id}, preview_item.binding.type), throttled.
// A 404 is cached as a miss (binding unknown, valued as tradeable but flagged). Never blocks a page load: run it by hand
// or from a job.
//   bun bindings.ts [--limit 300] [--no-api] [--retry-misses]
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DATA_DIR, openDb } from "./lib/db";
import { apiGet, NS_STATIC } from "./lib/api";
import { makeThrottle } from "./lib/throttle";
import { bindingCandidates, bindingOfItem, bindingOfTooltipLine, ensureDungeonSchema, putBinding } from "./lib/dungeons";

const { values } = parseArgs({ options: { limit: { type: "string", default: "300" }, "no-api": { type: "boolean" }, "retry-misses": { type: "boolean" } } });
const db = openDb();
ensureDungeonSchema(db);
const done = new Map((db.query("SELECT item_id, origin FROM item_binding").all() as { item_id: number; origin: string }[]).map((r) => [r.item_id, r.origin]));
const todo = bindingCandidates(db).filter((id) => !done.has(id) || (values["retry-misses"] && done.get(id) === "miss"));

let fromTip = 0;
const TIPS = join(DATA_DIR, "tooltips.sqlite");
const rest: number[] = [];
if (existsSync(TIPS)) {
  const tips = new Database(TIPS, { readonly: true });
  const q = tips.query("SELECT json FROM item_tooltips WHERE item_id = ? AND status = 'hit'");
  db.transaction(() => {
    for (const id of todo) {
      const r = q.get(id) as { json: string } | null;
      if (!r) { rest.push(id); continue; }
      putBinding(db, id, bindingOfTooltipLine(JSON.parse(r.json)?.lines?.[0]?.t), "tooltip");
      fromTip++;
    }
  })();
} else rest.push(...todo);

let api = 0, miss = 0, err = 0;
if (!values["no-api"]) {
  const throttle = makeThrottle(100); // 10 req/s, far under Blizzard's limit
  for (const id of rest.slice(0, Number(values.limit))) {
    await throttle();
    const r = await apiGet<unknown>(`/data/wow/item/${id}`, NS_STATIC);
    if (r.kind === "ok") { putBinding(db, id, bindingOfItem(r.body), "api"); api++; }
    else if (r.kind === "error" && r.status === 404) { putBinding(db, id, null, "miss"); miss++; }
    else err++;
  }
}
console.log(`bindings: ${todo.length} to resolve, ${fromTip} from tooltip cache, ${api} from the API, ${miss} missing, ${err} errors, ${Math.max(0, rest.length - api - miss - err)} left`);
