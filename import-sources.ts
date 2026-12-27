#!/usr/bin/env bun
// Import where each item comes from into the item_source table (read by the candidate page).
//   bun import-sources.ts [--no-fetch] [--wowhead] [--wowhead-limit 1500] [--db path/to/other.sqlite]
//   --no-fetch skips every download; add --wowhead to still run the item metadata check (Blizzard, then Wowhead).
// 1. ForeverDB.net addon data (GPL-3.0, credit "Data from ForeverDB.net"): the manifest is fetched and a file is
//    downloaded only when its sha256 changed. --no-fetch uses what's already in data/sources/foreverdb/.
// 2. wow-forever-kb item_sources (data/sources/forever-kb/wow_forever.db), if present.
// 3. This database's own drops table (Forever Drop Tables, via import-drops.ts), as a last fallback.
import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { DATA_DIR, openDb } from "./lib/db";
import { bossNames, mergeForeverDb, parseGearNames, parseGearSources, parseLoot, syncForeverDb } from "./lib/foreverdb";
import { fillItemNames } from "./lib/item-names";
import { blizzardLookup, dueForRecheck, fillWowheadMeta, metaCoverage, wowheadCandidates, wowheadLookup } from "./lib/wowhead-meta";
import { apiGet, NS_STATIC } from "./lib/api";
import { compareSources, fromDrop, fromKb, writeItemSources, type DropSource, type KbSource, type SourceRow } from "./lib/item-source";

const PER_ITEM = 12; // some world drops list hundreds of mobs
const { values } = parseArgs({ options: { "no-fetch": { type: "boolean" }, wowhead: { type: "boolean" }, "wowhead-limit": { type: "string", default: "1500" }, db: { type: "string" } } });
const dir = join(DATA_DIR, "sources", "foreverdb");
const KB_JSON = join(DATA_DIR, "sources", "forever-kb", "items.json");

const sync = values["no-fetch"] ? null : await syncForeverDb(dir, async (url) => {
  const res = await fetch(url, { headers: { "User-Agent": "wow-forever-ah item-source import" }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`foreverdb: HTTP ${res.status} for ${new URL(url).pathname}`);
  return new Uint8Array(await res.arrayBuffer());
});
const loot = parseLoot(await Bun.file(join(dir, "Loot.lua")).text());
const gearText = await Bun.file(join(dir, "GearSources.lua")).text();
const gear = parseGearSources(gearText, bossNames(loot));
const gearNames = parseGearNames(gearText);
// A changed file format must not quietly empty the table.
if (loot.rows.length < 100 || gear.length < 100) throw new Error(`foreverdb: only ${loot.rows.length} loot and ${gear.length} gear rows parsed; format changed? Table left as it was.`);
const foreverdb = mergeForeverDb(loot, gear);

const kbPath = join(DATA_DIR, "sources", "forever-kb", "wow_forever.db");
const kb: SourceRow[] = [];
if (existsSync(kbPath)) {
  const k = new Database(kbPath, { readonly: true });
  for (const s of k.query("SELECT item_id, kind, source_id, name, zone, extra, chance FROM item_sources").all() as KbSource[]) { const r = fromKb(s); if (r) kb.push(r); }
  k.close();
}

const db = openDb(values.db);
const drops = (db.query("SELECT item_id, source, zone, drop_rate, sample_size FROM drops WHERE item_id > 0 AND origin = 'droptables'").all() as DropSource[]).map(fromDrop);

const byItem = new Map<string, SourceRow[]>();
for (const r of [...foreverdb, ...kb, ...drops]) { const key = `${r.item_id}|${r.origin}`; const l = byItem.get(key); if (l) l.push(r); else byItem.set(key, [r]); }
const rows = [...byItem.values()].flatMap((l) => l.sort(compareSources).slice(0, PER_ITEM));
writeItemSources(db, rows);
// Names for items the community item list lacks (Forever's new raid/dungeon/trash gear). Never overwrites a name it has.
const named = fillItemNames(db, gearNames);
const count = (o: string) => rows.filter((r) => r.origin === o).length;
console.log(`item sources: ${rows.length} rows for ${new Set(rows.map((r) => r.item_id)).size} items (foreverdb ${count("foreverdb")}, kb ${count("kb")}, droptables ${count("droptables")}); ForeverDB ${sync ? `${sync.version}, ${sync.downloaded} file(s) downloaded` : "local files"}`);
console.log(`item names: ${named} filled from ForeverDB`);
// Standing metadata check for Forever-only items (lib/wowhead-meta.ts): new items, then items due a re-check, oldest
// first. Blizzard's item API is asked first, Wowhead second, so items move to Blizzard as soon as it covers them.
if (!values["no-fetch"] || values["wowhead"]) {
  const kbIds = new Set<number>(existsSync(KB_JSON) ? ((await Bun.file(KB_JSON).json()) as { id: number }[]).map((i) => i.id) : []);
  const fresh = wowheadCandidates(db, kbIds), due = dueForRecheck(db, kbIds);
  const todo = [...fresh, ...due].slice(0, Number(values["wowhead-limit"]));
  const w = await fillWowheadMeta(db, todo, { blizzard: blizzardLookup((p) => apiGet(p, NS_STATIC)), wowhead: wowheadLookup() });
  const c = metaCoverage(db);
  console.log(`item meta: ${fresh.length} new, ${due.length} due; asked ${todo.length}: ${w.blizzard} Blizzard, ${w.wowhead} Wowhead, ${w.miss} missing, ${w.err} errors. Coverage: ${c.blizzard} Blizzard, ${c.wowhead} Wowhead, ${c.miss} unknown`);
}
db.close();
