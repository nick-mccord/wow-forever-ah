#!/usr/bin/env bun
// Daily recipe watch: re-fetch every Forever profession recipe from the Battle.net Game Data API,
// diff it against the cached copy in data/sources/bnet-recipes/ (what import-recipes.ts built the
// crafting tables from), and when anything changed: log each change in recipe_changes, update the
// cache, rebuild the recipes tables (import-recipes.ts --offline) and add one 'patch' event for the
// run so it shows on the Events page and as one marker on item charts.
//   bun recipe-watch.ts             check and apply (daily scheduled job)
//   bun recipe-watch.ts --dry-run   report only; writes nothing
// Prints NO_ACTION when nothing changed, else a short summary for the scheduler to forward.
import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, openDb } from "./lib/db";
import { apiGet, NS_STATIC } from "./lib/api";
import { addEvent } from "./lib/events";
import { recipeDiff, reagentDelta, SKIP_PROFESSIONS, type Ref, type RecipeBody } from "./lib/recipe-diff";
import { makeThrottle } from "./lib/throttle";
import { reportFailures } from "./lib/fail";

reportFailures("wow-recipe-watch");

const { values } = parseArgs({ options: { "dry-run": { type: "boolean" } } });
const DRY = !!values["dry-run"];
const CACHE = join(DATA_DIR, "sources", "bnet-recipes");
const GAP_MS = 50, WORKERS = 4;
const throttle = makeThrottle(GAP_MS);
let calls = 0;

async function fresh<T>(path: string): Promise<{ body: T | null; lastModified: string | null }> {
  await throttle();
  calls++;
  const r = await apiGet<T>(path, NS_STATIC);
  if (r.status === 404) return { body: null, lastModified: null };
  if (r.kind !== "ok") throw new Error(`${path}: HTTP ${r.status}`);
  return { body: r.body, lastModified: r.lastModified };
}
const cached = async <T>(file: string): Promise<T | null> => {
  const f = join(CACHE, file);
  return existsSync(f) ? ((await Bun.file(f).json()) as T | null) : null;
};
const writes: [string, unknown][] = []; // cache updates, applied only after the whole walk succeeds

// 1. Walk professions -> skill tiers -> recipe refs, fresh.
const idx = (await fresh<{ professions: Ref[] }>("/data/wow/profession/index")).body;
if (!idx) throw new Error("profession index: 404");
type Job = { id: number; profession: string };
const jobs: Job[] = [];
for (const prof of idx.professions.filter((p) => !SKIP_PROFESSIONS.has(p.name))) {
  const p = (await fresh<{ skill_tiers?: Ref[] }>(`/data/wow/profession/${prof.id}`)).body;
  writes.push([`profession-${prof.id}.json`, p]);
  for (const tier of p?.skill_tiers ?? []) {
    const t = (await fresh<{ categories?: { name: string; recipes: Ref[] }[] }>(`/data/wow/profession/${prof.id}/skill-tier/${tier.id}`)).body;
    writes.push([`skill-tier-${prof.id}-${tier.id}.json`, t]);
    for (const cat of t?.categories ?? []) for (const ref of cat.recipes) jobs.push({ id: ref.id, profession: prof.name });
  }
}

// 2. Fetch every recipe and compare with the cache.
type Change = { recipe_id: number; name: string; profession: string; kind: "changed" | "added" | "removed"; summary: string; delta: number; before: RecipeBody | null; after: RecipeBody | null; lastModified: string | null };
const changes: Change[] = [];
let next = 0, errors = 0, firstError = "";
await Promise.all(Array.from({ length: WORKERS }, async () => {
  while (next < jobs.length) {
    const j = jobs[next++];
    try {
      const [{ body: now, lastModified }, before] = [await fresh<RecipeBody>(`/data/wow/recipe/${j.id}`), await cached<RecipeBody>(`recipe-${j.id}.json`)];
      if (!now && !before) continue;
      if (!before) changes.push({ recipe_id: j.id, name: now!.name, profession: j.profession, kind: "added", summary: "new recipe", delta: 0, before: null, after: now, lastModified });
      else if (!now) changes.push({ recipe_id: j.id, name: before.name, profession: j.profession, kind: "removed", summary: "recipe removed", delta: 0, before, after: null, lastModified });
      else {
        const d = recipeDiff(before, now);
        if (d.length) changes.push({ recipe_id: j.id, name: now.name, profession: j.profession, kind: "changed", summary: d.join(", "), delta: reagentDelta(before, now), before, after: now, lastModified });
      }
      writes.push([`recipe-${j.id}.json`, now]);
    } catch (e) { errors++; firstError ||= String(e).slice(0, 160); }
  }
}));
if (errors) {
  // A partial walk could misread a missing recipe as removed: apply nothing, say why.
  console.log(`wow-recipe-watch: ${errors} fetch errors out of ${jobs.length} recipes, nothing applied (first: ${firstError})`);
  process.exit(0);
}
if (!changes.length) { console.log("NO_ACTION"); process.exit(0); }

changes.sort((a, b) => a.profession.localeCompare(b.profession) || a.delta - b.delta || a.name.localeCompare(b.name));
const byProf = Map.groupBy(changes, (c) => c.profession);
const lines = [...byProf].map(([p, cs]) => `${p}: ${cs.length} recipe${cs.length > 1 ? "s" : ""} (${cs.slice(0, 3).map((c) => `${c.name}: ${c.summary}`).join("; ")}${cs.length > 3 ? "; …" : ""})`);
if (DRY) { console.log(`[dry run] ${changes.length} recipe changes, ${calls} calls\n${changes.map((c) => `  ${c.profession} · ${c.name}: ${c.summary}`).join("\n")}`); process.exit(0); }

// 3. Apply: log, cache, rebuild tables, events.
const db = openDb();
db.exec(`CREATE TABLE IF NOT EXISTS recipe_changes (
  id INTEGER PRIMARY KEY, detected_at TEXT NOT NULL, recipe_id INTEGER NOT NULL, name TEXT NOT NULL, profession TEXT NOT NULL,
  kind TEXT NOT NULL, summary TEXT NOT NULL, item_id INTEGER, before_json TEXT, after_json TEXT, last_modified TEXT, event_id INTEGER)`);
const now = new Date().toISOString();
const ins = db.prepare("INSERT INTO recipe_changes (detected_at, recipe_id, name, profession, kind, summary, item_id, before_json, after_json, last_modified, event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
/** First run (no earlier check recorded): link hotfix posts from the week before, not from the beginning of time. */
const FIRST_RUN_LOOKBACK = new Date(Date.now() - 7 * 86_400_000).toISOString();
const lastCheck = (db.query("SELECT MAX(detected_at) AS t FROM recipe_changes").get() as { t: string | null }).t;
db.transaction(() => {
  // One event per run (one marker on charts), detail per recipe in recipe_changes. Blizzard's Last-Modified
  // is when the static data was last republished (weekly maintenance re-stamps everything), so it only
  // bounds the change: it happened between the previous check and the newest Last-Modified.
  const lm = changes.map((c) => (c.lastModified ? Date.parse(c.lastModified) : NaN)).filter(Number.isFinite);
  const at = lm.length ? new Date(Math.min(...lm)).toISOString() : now;
  const cheaper = changes.filter((c) => c.delta < 0).length, dearer = changes.filter((c) => c.delta > 0).length;
  const title = `Recipe changes: ${changes.length} recipes across ${byProf.size} profession${byProf.size > 1 ? "s" : ""}${cheaper ? `, ${cheaper} cheaper` : ""}${dearer ? `, ${dearer} dearer` : ""}`;
  const notes = `Detected ${now.slice(0, 16)}Z by recipe-watch (Battle.net Game Data API). Changed after ${lastCheck ? lastCheck.slice(0, 16) + "Z (previous check)" : "the previous recipe import"}; date shown is Blizzard's data timestamp. ` +
    [...byProf].map(([p, cs]) => `${p} ${cs.length}`).join(", ") + ". Examples: " + changes.slice(0, 4).map((c) => `${c.name}: ${c.summary}`).join("; ");
  // Link the official hotfix posts (patch-watch.ts) published since the previous check, if any.
  const hasPatch = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'patch_sections'").get();
  const posts = hasPatch ? db.query("SELECT section_date, url FROM patch_sections WHERE relevant = 1 AND posted_at > ? ORDER BY posted_at").all(lastCheck ?? FIRST_RUN_LOOKBACK) as { section_date: string | null; url: string }[] : [];
  const links = posts.length ? ` Hotfix posts since then: ${posts.map((p) => `${p.section_date ?? ""} ${p.url}`).join(" ; ")}` : "";
  const eventId = addEvent(db, { at, kind: "patch", title, notes: (notes + links).slice(0, 1000), approximate: true });
  for (const c of changes) ins.run(now, c.recipe_id, c.name, c.profession, c.kind, c.summary, (c.after ?? c.before)?.crafted_item?.id ?? null, c.before ? JSON.stringify(c.before) : null, c.after ? JSON.stringify(c.after) : null, c.lastModified, eventId);
})();
for (const [f, body] of writes) await Bun.write(join(CACHE, f), body == null ? "null" : JSON.stringify(body));
const rebuild = Bun.spawnSync([process.execPath, "import-recipes.ts", "--offline"], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });
const rebuilt = rebuild.exitCode === 0 ? "crafting tables rebuilt" : `REBUILD FAILED: ${rebuild.stderr.toString().slice(0, 200)}`;
console.log(`wow-recipe-watch: ${changes.length} recipe change(s), ${rebuilt}\n${lines.join("\n")}`);
