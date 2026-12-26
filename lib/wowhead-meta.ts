// Name, quality, item level and binding for Forever's own items (new raid, dungeon and trash gear) that the community
// item list doesn't have and Blizzard's item API answers 404 for. Source: Wowhead's tooltip JSON for the Forever data
// environment (dataEnv=16, the same endpoint serve.ts already uses for item levels). Each item is fetched once; a 404
// is cached as a miss so it isn't asked again.
import type { Database } from "bun:sqlite";
import { wowheadItemLevel } from "./item-level";
import { bindingOfTooltipLine, putBinding } from "./dungeons";
import { makeThrottle } from "./throttle";

export const WOWHEAD_TIP = (id: number) => `https://nether.wowhead.com/tooltip/item/${id}?dataEnv=16&locale=0`;
export type WowheadMeta = { name: string | null; quality: number | null; itemLevel: number | null; binding: string | null };

const BIND_LINES = ["Binds when picked up", "Binds when equipped", "Binds when used", "Quest Item"];

/** Pure parse of one tooltip response. */
export function parseWowheadMeta(body: unknown): WowheadMeta {
  const b = (body ?? {}) as { name?: unknown; quality?: unknown; tooltip?: unknown };
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : null;
  const quality = Number.isInteger(b.quality) && (b.quality as number) >= 0 && (b.quality as number) <= 7 ? (b.quality as number) : null;
  const html = typeof b.tooltip === "string" ? b.tooltip : "";
  const line = BIND_LINES.find((l) => html.includes(l));
  return { name, quality, itemLevel: wowheadItemLevel(body), binding: line ? bindingOfTooltipLine(line) : null };
}

export function ensureWowheadSchema(db: Database) {
  db.exec("CREATE TABLE IF NOT EXISTS item_meta_ext (item_id INTEGER PRIMARY KEY, status TEXT NOT NULL, fetched_at TEXT NOT NULL)");
}

/** Items players can search (seen on the AH, in item_how, or in a drop table) with no quality on file, not yet asked. */
export function wowheadCandidates(db: Database, known: Set<number>): number[] {
  ensureWowheadSchema(db);
  const rows = db.query(`SELECT DISTINCT item_id FROM (SELECT item_id FROM item_prices UNION SELECT item_id FROM item_how UNION SELECT item_id FROM drops)
    WHERE item_id > 0 AND item_id NOT IN (SELECT item_id FROM item_meta_ext)
      AND item_id NOT IN (SELECT item_id FROM items WHERE quality IS NOT NULL AND name IS NOT NULL)`).all() as { item_id: number }[];
  return rows.map((r) => r.item_id).filter((id) => !known.has(id));
}

/** Store what Wowhead knows without overwriting anything already on file. */
export function applyWowheadMeta(db: Database, id: number, m: WowheadMeta) {
  db.query(`INSERT INTO items (item_id, name, vendor_sell, quality, item_level) VALUES (?1, ?2, 0, ?3, ?4)
    ON CONFLICT(item_id) DO UPDATE SET name = COALESCE(NULLIF(items.name, ''), excluded.name),
      quality = COALESCE(items.quality, excluded.quality), item_level = COALESCE(items.item_level, excluded.item_level)`).run(id, m.name, m.quality, m.itemLevel);
  if (m.binding && !db.query("SELECT 1 FROM item_binding WHERE item_id = ? AND origin != 'miss'").get(id)) putBinding(db, id, m.binding as never, "wowhead");
}

export async function fillWowheadMeta(db: Database, ids: number[], get: (url: string) => Promise<Response> = (u) => fetch(u, { redirect: "error", signal: AbortSignal.timeout(10_000) }), gapMs = 300) {
  ensureWowheadSchema(db);
  const throttle = makeThrottle(gapMs);
  const mark = db.prepare("INSERT OR REPLACE INTO item_meta_ext (item_id, status, fetched_at) VALUES (?, ?, ?)");
  let hit = 0, miss = 0, err = 0;
  for (const id of ids) {
    await throttle();
    try {
      const r = await get(WOWHEAD_TIP(id));
      if (r.status === 404) { mark.run(id, "miss", new Date().toISOString()); miss++; continue; }
      if (!r.ok) { err++; continue; }
      const m = parseWowheadMeta(await r.json());
      if (!m.name && m.quality == null) { mark.run(id, "miss", new Date().toISOString()); miss++; continue; }
      applyWowheadMeta(db, id, m);
      mark.run(id, "hit", new Date().toISOString());
      hit++;
    } catch { err++; }
  }
  return { hit, miss, err };
}
