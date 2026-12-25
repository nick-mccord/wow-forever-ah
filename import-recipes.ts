#!/usr/bin/env bun
// Import crafting recipes (reagents -> product) for WoW: Forever from the Battle.net Game Data API.
//   bun import-recipes.ts            # crawl what is not cached yet, then (re)build the recipes tables
//   bun import-recipes.ts --offline  # rebuild from the cache only, zero API calls
// Walks /data/wow/profession/index -> /profession/{id} -> /skill-tier/{id} -> /recipe/{id} in namespace
// static-forever-us (Forever build 1.60.1). Every response is cached under data/sources/bnet-recipes/,
// so a re-run makes zero calls. Calls are throttled to at most 5 per second.
// Required skill comes from the wow-forever-kb DB2 export (data/sources/forever-kb/wow_forever.db,
// item_sources kind 'crafted'), matched on crafted item + profession name.
// "learned": 'recipe-item' when an item named "Recipe:/Pattern:/Plans:/Formula:/Schematic:/Manual: <name>"
// exists in items.json, else 'trainer' (presumed). That is a name heuristic, not game data.
import { parseArgs } from "node:util";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { DATA_DIR, openDb } from "./lib/db";
import { apiGet, NS_STATIC } from "./lib/api";
import { SKIP_PROFESSIONS } from "./lib/recipe-diff";
import { makeThrottle } from "./lib/throttle";

const { values } = parseArgs({ options: { offline: { type: "boolean" }, verbose: { type: "boolean" } } });
const CACHE = join(DATA_DIR, "sources", "bnet-recipes");
mkdirSync(CACHE, { recursive: true });
const throttle = makeThrottle(200); // at most 5 calls per second
let calls = 0, cached = 0;

async function get<T>(path: string, file: string): Promise<T | null> {
  const f = join(CACHE, file);
  if (existsSync(f)) { cached++; return (await Bun.file(f).json()) as T; }
  if (values.offline) return null;
  await throttle();
  calls++;
  const r = await apiGet<T>(path, NS_STATIC);
  if (values.verbose) console.log(r.status, path);
  if (r.status === 404) { await Bun.write(f, "null"); return null; } // cache misses too
  if (r.kind !== "ok") throw new Error(`${path}: HTTP ${r.status} ${"error" in r ? r.error : ""}`);
  await Bun.write(f, JSON.stringify(r.body));
  return r.body;
}

type Ref = { id: number; name: string };
type Recipe = { id: number; name: string; crafted_item?: Ref; reagents?: { reagent: Ref; quantity: number }[];
  crafted_quantity?: { value?: number; minimum?: number; maximum?: number } };

const idx = await get<{ professions: Ref[] }>("/data/wow/profession/index", "profession-index.json");
if (!idx) throw new Error("profession index not cached; run without --offline");
type Out = { recipe: Recipe; profession: Ref; category: string };
const out: Out[] = [];
let noItem = 0;
for (const prof of idx.professions.filter((p) => !SKIP_PROFESSIONS.has(p.name))) {
  const p = await get<{ skill_tiers?: Ref[] }>(`/data/wow/profession/${prof.id}`, `profession-${prof.id}.json`);
  for (const tier of p?.skill_tiers ?? []) {
    const t = await get<{ categories?: { name: string; recipes: Ref[] }[] }>(`/data/wow/profession/${prof.id}/skill-tier/${tier.id}`, `skill-tier-${prof.id}-${tier.id}.json`);
    for (const cat of t?.categories ?? []) {
      for (const ref of cat.recipes) {
        const r = await get<Recipe>(`/data/wow/recipe/${ref.id}`, `recipe-${ref.id}.json`);
        if (!r) continue;
        if (!r.crafted_item) { noItem++; continue; } // enchants on gear etc.: nothing to sell
        out.push({ recipe: r, profession: prof, category: cat.name });
      }
    }
  }
}

// Required skill from the wow-forever-kb DB2 export, keyed by crafted item + profession.
const skill = new Map<string, number>();
const KB_DB = join(DATA_DIR, "sources", "forever-kb", "wow_forever.db");
if (existsSync(KB_DB)) {
  const kb = new Database(KB_DB, { readonly: true });
  for (const r of kb.query("SELECT item_id, name, MIN(min_level) AS s FROM item_sources WHERE kind = 'crafted' AND min_level IS NOT NULL GROUP BY item_id, name").all() as { item_id: number; name: string; s: number }[])
    skill.set(`${r.item_id}|${r.name}`, r.s);
  kb.close();
} else console.warn(`no ${KB_DB}: skill levels left empty`);

// Recipe items by name, for the learned-from heuristic.
const recipeItems = new Set<string>();
const KB_ITEMS = join(DATA_DIR, "sources", "forever-kb", "items.json");
if (existsSync(KB_ITEMS)) {
  for (const it of (await Bun.file(KB_ITEMS).json()) as { name: string }[]) {
    const m = it.name?.match(/^(?:Recipe|Pattern|Plans|Formula|Schematic|Manual): (.+)$/);
    if (m) recipeItems.add(m[1].toLowerCase());
  }
}

const db = openDb();
db.transaction(() => {
  db.exec("DELETE FROM recipe_reagents; DELETE FROM recipes;");
  const ins = db.prepare("INSERT OR REPLACE INTO recipes (recipe_id, name, profession, profession_id, category, skill, item_id, qty_min, qty_max, learned, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const insR = db.prepare("INSERT OR REPLACE INTO recipe_reagents (recipe_id, item_id, count) VALUES (?, ?, ?)");
  for (const { recipe: r, profession, category } of out) {
    const q = r.crafted_quantity ?? {};
    const qMin = q.minimum ?? q.value ?? 1, qMax = q.maximum ?? q.value ?? qMin;
    const sk = skill.get(`${r.crafted_item!.id}|${profession.name}`) ?? null;
    ins.run(r.id, r.name, profession.name, profession.id, category, sk, r.crafted_item!.id, qMin, qMax,
      recipeItems.has(r.name.toLowerCase()) ? "recipe-item" : "trainer", `bnet-${NS_STATIC}`);
    for (const g of r.reagents ?? []) insR.run(r.id, g.reagent.id, g.quantity);
  }
})();

// Forever-only items (e.g. 273930 Grimstitch Spaulders) have no public item record (item API and search
// both 404) and aren't in the community item list, but recipes name them: fill in names that are missing.
const named = db.prepare(`INSERT INTO items (item_id, name, vendor_sell) VALUES (?, ?, 0)
  ON CONFLICT(item_id) DO UPDATE SET name = excluded.name WHERE items.name IS NULL OR items.name = ''`);
let filled = 0;
db.transaction(() => {
  for (const { recipe: r } of out) for (const ref of [r.crafted_item!, ...(r.reagents ?? []).map((g) => g.reagent)])
    if (ref?.id && ref.name) filled += named.run(ref.id, ref.name).changes;
})();
if (filled) console.log(`${filled} item names filled from recipe data`);

const by = db.query("SELECT profession, COUNT(*) AS n, SUM(skill IS NULL) AS noskill FROM recipes GROUP BY profession ORDER BY n DESC").all() as { profession: string; n: number; noskill: number }[];
console.log(`API calls ${calls}, cache hits ${cached}. ${out.length} recipes that create an item (${noItem} without a crafted item skipped).`);
for (const b of by) console.log(`  ${b.profession.padEnd(16)} ${String(b.n).padStart(4)}${b.noskill ? `  (${b.noskill} without a skill level)` : ""}`);
