// Name, quality, item level and binding for Forever's own items (new raid, dungeon and trash gear) that the community
// item list doesn't have. Kept current by a standing check that runs with every import-sources.ts run:
//   1. new items (seen on the AH, in item_how or a drop table, with no catalogue entry) are resolved;
//   2. items whose metadata came from Wowhead are re-asked of Blizzard after RECHECK_DAYS, so they move over to
//      Blizzard's item API as soon as it covers them (and pick up any rebalance Wowhead has seen meanwhile);
//   3. Blizzard-sourced items are refreshed after REFRESH_DAYS, so a rebalance (quality, item level, binding) lands.
// Each lookup asks Blizzard's item API first (/data/wow/item/{id}) and falls back to Wowhead's tooltip JSON for the
// Forever data environment (dataEnv=16, the endpoint serve.ts already uses for item levels). A miss in both is cached
// and asked again after RECHECK_DAYS. Fresh values overwrite what an earlier check stored for these items; items the
// community list has are never touched (serve.ts reads their metadata from that list).
import type { Database } from "bun:sqlite";
import { wowheadItemLevel } from "./item-level";
import { bindingOfTooltipLine, putBinding } from "./dungeons";
import { makeThrottle } from "./throttle";

export const WOWHEAD_TIP = (id: number) => `https://nether.wowhead.com/tooltip/item/${id}?dataEnv=16&locale=0`;
export const RECHECK_DAYS = 7, REFRESH_DAYS = 30;
export type ItemMeta = { name: string | null; quality: number | null; itemLevel: number | null; binding: string | null };
export type MetaSource = "blizzard" | "wowhead" | "miss";
/** One lookup: the parsed metadata, null for a 404/empty answer, or throws on any other failure. */
export type Lookup = (id: number) => Promise<ItemMeta | null>;

const BIND_LINES = ["Binds when picked up", "Binds when equipped", "Binds when used", "Quest Item"];
const QUALITY: Record<string, number> = { POOR: 0, COMMON: 1, UNCOMMON: 2, RARE: 3, EPIC: 4, LEGENDARY: 5, ARTIFACT: 6, HEIRLOOM: 7 };
const BINDINGS = new Set(["ON_ACQUIRE", "ON_EQUIP", "ON_USE", "QUEST", "NONE"]);
const empty = (m: ItemMeta) => !m.name && m.quality == null;

/** Pure parse of one Wowhead tooltip response. */
export function parseWowheadMeta(body: unknown): ItemMeta {
  const b = (body ?? {}) as { name?: unknown; quality?: unknown; tooltip?: unknown };
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : null;
  const quality = Number.isInteger(b.quality) && (b.quality as number) >= 0 && (b.quality as number) <= 7 ? (b.quality as number) : null;
  const html = typeof b.tooltip === "string" ? b.tooltip : "";
  const line = BIND_LINES.find((l) => html.includes(l));
  return { name, quality, itemLevel: wowheadItemLevel(body), binding: line ? bindingOfTooltipLine(line) : null };
}

/** Pure parse of one Blizzard item API response. */
export function parseBlizzardMeta(body: unknown): ItemMeta {
  const b = (body ?? {}) as { name?: unknown; quality?: { type?: unknown }; level?: unknown; preview_item?: { binding?: { type?: unknown } } };
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : null;
  const q = typeof b.quality?.type === "string" ? QUALITY[b.quality.type] : undefined;
  const lvl = Number.isInteger(b.level) && (b.level as number) > 0 && (b.level as number) < 1000 ? (b.level as number) : null;
  const bt = b.preview_item?.binding?.type;
  return { name, quality: q ?? null, itemLevel: lvl, binding: typeof bt === "string" && BINDINGS.has(bt) ? bt : null };
}

export function ensureWowheadSchema(db: Database) {
  db.exec("CREATE TABLE IF NOT EXISTS item_meta_ext (item_id INTEGER PRIMARY KEY, status TEXT NOT NULL, fetched_at TEXT NOT NULL)");
  const cols = new Set((db.query("PRAGMA table_info(item_meta_ext)").all() as { name: string }[]).map((c) => c.name));
  // status: hit | miss (first version); source says who answered: blizzard | wowhead | miss.
  if (!cols.has("source")) {
    db.exec("ALTER TABLE item_meta_ext ADD COLUMN source TEXT");
    db.exec("UPDATE item_meta_ext SET source = CASE status WHEN 'hit' THEN 'wowhead' ELSE 'miss' END WHERE source IS NULL");
  }
}

const SEARCHABLE = "SELECT item_id FROM item_prices UNION SELECT item_id FROM item_how UNION SELECT item_id FROM drops";

/** Items players can search with no quality or name on file, never asked. `known` = ids the community list has. */
export function wowheadCandidates(db: Database, known: Set<number>): number[] {
  ensureWowheadSchema(db);
  const rows = db.query(`SELECT DISTINCT item_id FROM (${SEARCHABLE})
    WHERE item_id > 0 AND item_id NOT IN (SELECT item_id FROM item_meta_ext)
      AND item_id NOT IN (SELECT item_id FROM items WHERE quality IS NOT NULL AND name IS NOT NULL)`).all() as { item_id: number }[];
  return rows.map((r) => r.item_id).filter((id) => !known.has(id));
}

/** Already-checked items due again, oldest first: Wowhead/miss after RECHECK_DAYS, Blizzard after REFRESH_DAYS. */
export function dueForRecheck(db: Database, known: Set<number>, now = new Date()): number[] {
  ensureWowheadSchema(db);
  const ago = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
  const rows = db.query(`SELECT item_id FROM item_meta_ext
    WHERE (source IN ('wowhead', 'miss') AND fetched_at < ?1) OR (source = 'blizzard' AND fetched_at < ?2)
    ORDER BY fetched_at, item_id`).all(ago(RECHECK_DAYS), ago(REFRESH_DAYS)) as { item_id: number }[];
  return rows.map((r) => r.item_id).filter((id) => !known.has(id));
}

/** Store a lookup's answer. Non-null fields overwrite: these items' metadata only ever comes from this check (or a
 *  ForeverDB name), so the newest answer is the right one. vendor_sell is left as it is. */
export function applyWowheadMeta(db: Database, id: number, m: ItemMeta, origin: "api" | "wowhead" = "wowhead") {
  db.query(`INSERT INTO items (item_id, name, vendor_sell, quality, item_level) VALUES (?1, ?2, 0, ?3, ?4)
    ON CONFLICT(item_id) DO UPDATE SET name = COALESCE(excluded.name, items.name),
      quality = COALESCE(excluded.quality, items.quality), item_level = COALESCE(excluded.item_level, items.item_level)`).run(id, m.name, m.quality, m.itemLevel);
  if (m.binding) putBinding(db, id, m.binding as never, origin);
}

export const blizzardLookup = (apiGet: (path: string) => Promise<{ kind: string; status: number; body?: unknown }>): Lookup => async (id) => {
  const r = await apiGet(`/data/wow/item/${id}`);
  if (r.kind === "ok") { const m = parseBlizzardMeta(r.body); return empty(m) ? null : m; }
  if (r.status === 404) return null;
  throw new Error(`blizzard ${id}: HTTP ${r.status}`);
};

export const wowheadLookup = (get: (url: string) => Promise<Response> = (u) => fetch(u, { redirect: "error", signal: AbortSignal.timeout(10_000) })): Lookup => async (id) => {
  const r = await get(WOWHEAD_TIP(id));
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`wowhead ${id}: HTTP ${r.status}`);
  const m = parseWowheadMeta(await r.json());
  return empty(m) ? null : m;
};

export type FillResult = { blizzard: number; wowhead: number; miss: number; err: number };

/** Resolve each id: Blizzard first, then Wowhead. An error leaves the item's previous state for the next run. */
export async function fillWowheadMeta(db: Database, ids: number[], src: { blizzard?: Lookup; wowhead: Lookup }, gapMs = 300, now = () => new Date()): Promise<FillResult> {
  ensureWowheadSchema(db);
  const throttle = makeThrottle(gapMs);
  const mark = db.prepare("INSERT OR REPLACE INTO item_meta_ext (item_id, status, fetched_at, source) VALUES (?, ?, ?, ?)");
  const res: FillResult = { blizzard: 0, wowhead: 0, miss: 0, err: 0 };
  for (const id of ids) {
    await throttle();
    try {
      let source: MetaSource = "miss";
      let m = src.blizzard ? await src.blizzard(id) : null;
      if (m) source = "blizzard";
      else { m = await src.wowhead(id); if (m) source = "wowhead"; }
      if (m) applyWowheadMeta(db, id, m, source === "blizzard" ? "api" : "wowhead");
      mark.run(id, m ? "hit" : "miss", now().toISOString(), source);
      res[source]++;
    } catch { res.err++; }
  }
  return res;
}

/** Counts for the status page: how many Forever-only items each source covers, and how many are due. */
export function metaCoverage(db: Database): { blizzard: number; wowhead: number; miss: number; lastChecked: string | null } {
  // Read-only callers (serve.ts) may predate the table or its source column: report zeros rather than migrate.
  const cols = new Set((db.query("PRAGMA table_info(item_meta_ext)").all() as { name: string }[]).map((c) => c.name));
  if (!cols.has("source")) return { blizzard: 0, wowhead: 0, miss: 0, lastChecked: null };
  const rows = db.query("SELECT source, COUNT(*) AS n FROM item_meta_ext GROUP BY source").all() as { source: string; n: number }[];
  const n = (s: string) => rows.find((r) => r.source === s)?.n ?? 0;
  const last = (db.query("SELECT MAX(fetched_at) AS t FROM item_meta_ext").get() as { t: string | null }).t;
  return { blizzard: n("blizzard"), wowhead: n("wowhead"), miss: n("miss"), lastChecked: last };
}
