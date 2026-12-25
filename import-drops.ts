#!/usr/bin/env bun
// Import drop tables and item names.
//   bun import-drops.ts [--fetch]
// --fetch re-downloads both sources into data/sources/ first (each is one file; please don't hammer them).
//
// Drops: Forever Drop Tables shared.json, (c) Forever Drop Tables contributors,
//   https://github.com/valcheffnet/DropTables, CC BY-SA 4.0. Crowd-sourced kill counts per mob.
//   Expected quantity per kill = lootable/kills x qty/opened (group sizes merged first, per their README).
//   Coin is stored as item 0 (expected copper per kill). Skinning rows use source_kind 'skin'.
// Items: wow-forever-kb items.json (https://github.com/gBlaku/wow-forever-kb), names, vendor sell
//   prices, quality, class and item level (the last two feed lib/suspect.ts), used locally only.
// Pace: no source has kills/hour. Open-world mobs get a flat estimate (DEFAULT_PACE, origin "est");
//   dungeon and Forever-only maps get none until you log a run.
import { parseArgs } from "node:util";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, openDb } from "./lib/db";
import { Database } from "bun:sqlite";
import { isOpenWorld, resolveMobName, resolveZone, sourceKey } from "./lib/maps";
import { migrateSourceKeys, unnamedRenames } from "./lib/source-keys";

const DEFAULT_PACE = 60; // open-world kills per hour, a deliberate rough prior
const SRC = join(DATA_DIR, "sources");
const URLS = {
  drops: "https://raw.githubusercontent.com/valcheffnet/DropTables/main/data/shared.json",
  items: "https://gblaku.github.io/wow-forever-kb/api/items.json",
};
const KB_DB = join(SRC, "forever-kb", "wow_forever.db");
const FILES = { drops: join(SRC, "droptables", "shared.json"), items: join(SRC, "forever-kb", "items.json") };

const { values } = parseArgs({ options: { fetch: { type: "boolean" } } });
if (values.fetch) {
  for (const k of ["drops", "items"] as const) {
    const res = await fetch(URLS[k]);
    if (!res.ok) throw new Error(`${k}: HTTP ${res.status}`);
    mkdirSync(join(FILES[k], ".."), { recursive: true });
    await Bun.write(FILES[k], await res.arrayBuffer());
  }
}

type Bucket = { kills: number; lootable: number; opened: number; items?: Record<string, { drops: number; qty: number }>; money?: { drops: number; copper: number } };
type Mob = { name?: string; maps?: Record<string, number>; buckets?: Record<string, Bucket>; skins?: { skinned: number; items: Record<string, { drops: number; qty: number }> } };
const shared = (await Bun.file(FILES.drops).json()) as { mobs: Record<string, Mob>; built: number; submissions: number };
const items = (await Bun.file(FILES.items).json()) as { id: number; name: string; sell_price_copper: number | null; quality: number | null; item_class: string | null; subclass?: string | null; item_level: number | null }[];

// kb npcs (names + zones) and items (names for ids the items.json export omits as hidden/junk).
const kbNpcs = new Map<number, { name: string | null; zone: string | null }>();
const kbItems: { id: number; name: string; sell: number | null; quality: number | null; cls: string | null; ilvl: number | null }[] = [];
if (existsSync(KB_DB)) {
  const kb = new Database(KB_DB, { readonly: true });
  for (const n of kb.query("SELECT id, name, zone FROM npcs").all() as { id: number; name: string | null; zone: string | null }[]) kbNpcs.set(n.id, { name: n.name, zone: n.zone });
  for (const i of kb.query("SELECT id, name, sell_price_copper AS sell, quality, item_class AS cls, item_level AS ilvl FROM items").all() as typeof kbItems) kbItems.push(i);
  kb.close();
}
const mobIdentity = (npcId: string, m: Mob) => {
  const kbn = kbNpcs.get(Number(npcId));
  const topMap = Object.entries(m.maps ?? {}).sort((a, b) => b[1] - a[1])[0];
  const mapId = topMap ? Number(topMap[0]) : null;
  const name = resolveMobName(m.name, kbn?.name);
  return { name, source: sourceKey(name, npcId), mapId, zone: resolveZone(mapId, kbn?.zone) };
};

const db = openDb();
const countUnnamedMobs = () => (db.query("SELECT COUNT(DISTINCT source) AS n FROM drops WHERE source LIKE 'unnamed (%)'").get() as { n: number }).n;
const countUnnamedItems = () => (db.query("SELECT COUNT(DISTINCT d.item_id) AS n FROM drops d LEFT JOIN items i ON i.item_id = d.item_id WHERE d.item_id > 0 AND (i.item_id IS NULL OR i.name IS NULL OR i.name = '')").get() as { n: number }).n;
const before = { mobs: countUnnamedMobs(), items: countUnnamedItems() };

// Own-log rows keyed by the old "unnamed (<id>)" follow the mob to its new name.
const names = new Map<number, string>();
for (const [id, m] of Object.entries(shared.mobs)) { const n = mobIdentity(id, m).name; if (n !== "unnamed") names.set(Number(id), n); }
const moved = migrateSourceKeys(db, unnamedRenames(db, names));

let mobs = 0, rows = 0, skinRows = 0;
db.transaction(() => {
  const insItem = db.prepare("INSERT INTO items (item_id, name, vendor_sell, quality, item_class, item_level, subclass) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET name = excluded.name, vendor_sell = excluded.vendor_sell, quality = excluded.quality, item_class = excluded.item_class, item_level = excluded.item_level, subclass = excluded.subclass");
  insItem.run(0, "Coin", 1, null, null, null, null);
  for (const it of items) insItem.run(it.id, it.name, it.sell_price_copper ?? 0, it.quality ?? null, it.item_class ?? null, it.item_level ?? null, it.subclass ?? null);
  const insMissing = db.prepare("INSERT OR IGNORE INTO items (item_id, name, vendor_sell, quality, item_class, item_level) VALUES (?, ?, ?, ?, ?, ?)");
  for (const it of kbItems) if (it.name) insMissing.run(it.id, it.name, it.sell ?? 0, it.quality, it.cls, it.ilvl);

  db.query("DELETE FROM drops WHERE origin IN ('droptables', 'droptables-skin')").run();
  db.query("DELETE FROM pace WHERE origin = 'est'").run();
  const ins = db.prepare("INSERT INTO drops (source, source_kind, zone, item_id, drop_rate, sample_size, origin, observed, npc_id, map_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const insPace = db.prepare("INSERT INTO pace (source, per_hour, origin) VALUES (?, ?, 'est') ON CONFLICT(source) DO NOTHING");

  for (const [npcId, m] of Object.entries(shared.mobs)) {
    const { source, mapId, zone } = mobIdentity(npcId, m);
    const nid = Number(npcId);

    // Merge group-size buckets, then divide.
    const t = { kills: 0, lootable: 0, opened: 0, items: new Map<number, number>(), seen: new Map<number, number>(), copper: 0, moneyDrops: 0 };
    for (const b of Object.values(m.buckets ?? {})) {
      t.kills += b.kills; t.lootable += b.lootable; t.opened += b.opened;
      for (const [id, v] of Object.entries(b.items ?? {})) { t.items.set(Number(id), (t.items.get(Number(id)) ?? 0) + v.qty); t.seen.set(Number(id), (t.seen.get(Number(id)) ?? 0) + v.drops); }
      t.copper += b.money?.copper ?? 0; t.moneyDrops += b.money?.drops ?? 0;
    }
    if (t.kills > 0 && t.opened > 0) {
      const loot = t.lootable / t.kills / t.opened;
      for (const [id, qty] of t.items) { ins.run(source, "mob", zone, id, loot * qty, t.kills, "droptables", t.seen.get(id) ?? 0, nid, mapId); rows++; }
      if (t.copper) { ins.run(source, "mob", zone, 0, loot * t.copper, t.kills, "droptables", t.moneyDrops, nid, mapId); rows++; }
      if (mapId != null && isOpenWorld(mapId)) insPace.run(source, DEFAULT_PACE);
      mobs++;
    }
    if (m.skins?.skinned) {
      for (const [id, v] of Object.entries(m.skins.items)) { ins.run(source, "skin", zone, Number(id), v.qty / m.skins.skinned, m.skins.skinned, "droptables-skin", v.drops, nid, mapId); skinRows++; }
    }
  }
})();
console.log(`Drop Tables built ${new Date(shared.built * 1000).toISOString()} from ${shared.submissions} submissions: ${mobs} mobs, ${rows} drop rows, ${skinRows} skinning rows; ${items.length} item names`);

// Own-log drops carry npc_id too (parsed from the key) so links work for them as well.
db.query("UPDATE drops SET npc_id = CAST(substr(source, instr(source, '(') + 1, length(source) - instr(source, '(') - 1) AS INTEGER) WHERE npc_id IS NULL AND source GLOB '* ([0-9]*)'").run();
const after = { mobs: countUnnamedMobs(), items: countUnnamedItems() };
const zoned = (db.query("SELECT COUNT(DISTINCT source) AS n FROM drops WHERE source_kind = 'mob' AND origin LIKE 'droptables%' AND zone IS NOT NULL AND zone NOT LIKE 'map %'").get() as { n: number }).n;
const noZone = (db.query("SELECT COUNT(DISTINCT source) AS n FROM drops WHERE origin LIKE 'droptables%' AND (zone IS NULL OR zone LIKE 'map %')").get() as { n: number }).n;
console.log(`unnamed mobs ${before.mobs} -> ${after.mobs}; unnamed items ${before.items} -> ${after.items}; mobs with a real zone ${zoned}, without ${noZone}; own-log rows migrated: ${JSON.stringify(moved)}`);
if (after.items) console.log("still-unnamed item ids:", (db.query("SELECT DISTINCT d.item_id AS id FROM drops d LEFT JOIN items i ON i.item_id = d.item_id WHERE d.item_id > 0 AND (i.item_id IS NULL OR i.name IS NULL OR i.name = '') LIMIT 40").all() as { id: number }[]).map((r) => r.id).join(","));
