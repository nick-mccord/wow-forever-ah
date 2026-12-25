// Item levels for a candidate's equipped gear. Blizzard's profile /equipment carries no item level on Forever, and
// Forever's static item data misses many items (verified 2026-12-22: 13 of a sampled character's 18 equipped items
// are 404 in static-forever-us). Resolution order, first hit wins:
//   1. the app's item table (data/sources/forever-kb, no network)
//   2. Blizzard /data/wow/item/{id}: static-forever-us, then static-classic1x-us (tooltips.ts fetchTooltip, cached in
//      data/tooltips.sqlite exactly like hover tooltips)
//   3. Wowhead's public tooltip JSON for the Forever data environment (only for items in neither namespace; the
//      text is parsed for the "Item Level" number and nothing else is kept), cached in the same sqlite file
// A level that none of them has stays null and the page says "n/m known".
import type { Database } from "bun:sqlite";

export type LevelSource = "app" | "blizzard" | "classic-era" | "wowhead";
export type Level = { level: number; source: LevelSource } | null;
export type LevelDeps = {
  app: (id: number) => number | null;
  /** Cached answer, or undefined when nothing is cached yet. A cached null means "looked, nobody has it". */
  cached: (id: number) => Level | undefined;
  /** Blizzard item record: Level, null when neither namespace has the item. Throws on transient errors. */
  blizzard: (id: number) => Promise<Level>;
  /** Wowhead's item level, null when Wowhead doesn't know it. Throws on transient errors. */
  wowhead: (id: number) => Promise<number | null>;
  /** Persist a resolved answer (including null). */
  store: (id: number, l: Level) => void;
};

/** Resolve every id; a transient failure leaves that id null for this call and caches nothing. */
export async function resolveItemLevels(ids: number[], d: LevelDeps): Promise<Map<number, Level>> {
  const out = new Map<number, Level>();
  for (const id of new Set(ids.filter((x) => Number.isInteger(x) && x > 0))) {
    const app = d.app(id);
    if (app != null && app > 0) { out.set(id, { level: app, source: "app" }); continue; }
    const c = d.cached(id);
    if (c !== undefined) { out.set(id, c); continue; }
    try {
      let l = await d.blizzard(id);
      if (!l) { const w = await d.wowhead(id); l = w ? { level: w, source: "wowhead" } : null; }
      d.store(id, l);
      out.set(id, l);
    } catch { out.set(id, null); }
  }
  return out;
}

/** "Item Level" from a Wowhead tooltip JSON body ({tooltip: "<table>...<!--ilvl-->75..."}). null when absent. */
export function wowheadItemLevel(body: unknown): number | null {
  const html = (body as { tooltip?: unknown } | null)?.tooltip;
  if (typeof html !== "string") return null;
  const m = /<!--ilvl-->\s*(\d{1,3})\b/.exec(html) ?? /Item Level\s*(?:<[^>]*>\s*)*(\d{1,3})\b/.exec(html);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n > 0 && n < 1000 ? n : null;
}

// ---------- cache (Wowhead answers; Blizzard answers live in item_tooltips) ----------
export function initLevelDb(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS item_levels_ext (item_id INTEGER PRIMARY KEY, level INTEGER, source TEXT NOT NULL, fetched_at TEXT NOT NULL)`);
}
export function getExtLevel(db: Database, id: number): Level | undefined {
  const r = db.query("SELECT level, source FROM item_levels_ext WHERE item_id = ?").get(id) as { level: number | null; source: string } | null;
  if (!r) return undefined;
  return r.level ? { level: r.level, source: r.source as LevelSource } : null;
}
export function putExtLevel(db: Database, id: number, l: Level): void {
  db.query("INSERT OR REPLACE INTO item_levels_ext (item_id, level, source, fetched_at) VALUES (?, ?, ?, ?)").run(id, l?.level ?? null, l?.source ?? "none", new Date().toISOString());
}
