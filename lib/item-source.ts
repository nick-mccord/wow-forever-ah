// Where an item comes from: the item_source table (written by import-sources.ts) and the pure resolver that
// picks the line to show. Preference: ForeverDB sources seen in Forever (boss drops with the most looted
// kills first), then ForeverDB's Classic data, then its unconfirmed clues, then wow-forever-kb (Classic
// databases), then the crowd-sourced drop tables.
import type { Database } from "bun:sqlite";
import { hasTable } from "./db";

export type SourceKind = "boss" | "trash" | "quest" | "vendor" | "world" | "rare" | "crafted" | "other";
export type Confidence = "forever" | "classic" | "clue";
export type InstanceKind = "dungeon" | "raid";
export type Origin = "foreverdb" | "kb" | "droptables";
export type SourceRow = {
  item_id: number; kind: SourceKind;
  /** The boss, quest, vendor, mob or profession, depending on kind. */
  boss: string | null;
  instance: string | null; instance_kind: InstanceKind | null;
  /** Percent, null when unknown. */
  pct: number | null;
  /** Looted kills the percent was measured over, null when it wasn't measured. */
  kills: number | null;
  confidence: Confidence; origin: Origin;
  /** Which flavour of "other" `boss` names. */
  via: "mob" | "chest" | "container" | "pvp" | "reputation" | null;
};

const KIND_ORDER: SourceKind[] = ["boss", "quest", "vendor", "rare", "crafted", "other", "trash", "world"];
const tier = (r: SourceRow) => r.origin === "droptables" ? 5 : r.origin === "kb" ? 4 : r.confidence === "clue" ? 3 : r.confidence === "classic" ? 2 : r.kind === "boss" ? 0 : 1;
export const compareSources = (a: SourceRow, b: SourceRow) =>
  tier(a) - tier(b) || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || (b.kills ?? 0) - (a.kills ?? 0) || (b.pct ?? 0) - (a.pct ?? 0);

const fmtPct = (p: number) => `${p >= 10 ? Math.round(p) : p >= 0.1 ? p.toFixed(1) : p.toFixed(2)}%`;

function sourceText(r: SourceRow): string {
  const rate = r.pct == null ? null : fmtPct(r.pct)
    + (r.kills ? ` (${r.kills} kill${r.kills === 1 ? "" : "s"})` : r.origin === "foreverdb" && r.confidence === "forever" ? " (Classic rate)" : "");
  const named = (prefix: string) => (r.boss ? `${prefix}: ${r.boss}` : prefix);
  let parts: (string | null)[];
  if (r.kind === "boss") parts = [r.boss, r.instance, rate];
  else if (r.kind === "trash") parts = ["Trash", r.instance, rate];
  else if (r.kind === "quest") parts = [named("Quest"), r.instance];
  else if (r.kind === "vendor") parts = [named("Vendor"), r.instance];
  else if (r.kind === "world") parts = ["World drop"];
  else if (r.kind === "rare") parts = [named("Rare"), r.instance, rate];
  else if (r.kind === "crafted") parts = [named("Crafted")];
  else if (r.via === "chest") parts = [named("Chest"), r.instance, rate];
  else if (r.via === "container") parts = [named("Inside")];
  else if (r.via === "pvp") parts = [`PvP rank ${r.boss}`];
  else if (r.via === "reputation") parts = [named("Reputation")];
  else if (r.instance) parts = [r.boss, r.instance, rate];
  else parts = [r.boss ? `Drops from ${r.boss}` : "Drop", rate];
  const text = parts.filter(Boolean).join(" · ");
  return r.confidence === "classic" ? `${text} (Classic data)` : r.confidence === "clue" ? `${text} (unconfirmed)` : text;
}

export type ItemSource = { label: string; detail: string[]; confidence: Confidence | null; links: { label: string; url: string }[] };
const DETAIL_MAX = 4;

/** What the page shows for one item: the best source, the other sources, and where to look it up. */
export function describeSource(itemId: number, rows: SourceRow[]): ItemSource {
  const sorted = [...rows].sort(compareSources);
  // One line per boss/mob/vendor: the best-ranked row speaks for it, so a fallback never repeats it with another rate.
  const lines = new Map<string, string>();
  for (const r of sorted) { const key = r.boss ?? sourceText(r); if (!lines.has(key)) lines.set(key, sourceText(r)); }
  const [label, ...rest] = [...new Set(lines.values())];
  return {
    label: label ?? "Unknown",
    detail: rest.length > DETAIL_MAX ? [...rest.slice(0, DETAIL_MAX), `+${rest.length - DETAIL_MAX} more`] : rest,
    confidence: sorted[0]?.confidence ?? null,
    links: [{ label: "ForeverDB", url: `https://foreverdb.net/item/${itemId}` }, { label: "Wowhead", url: `https://www.wowhead.com/forever/item=${itemId}` }],
  };
}

export type KbSource = { item_id: number; kind: string; source_id: number | null; name: string | null; zone: string | null; extra: string | null; chance: number | null };
/** A wow-forever-kb item_sources row. Its quest, loot and vendor tables are Classic databases. */
export function fromKb(s: KbSource): SourceRow | null {
  const extra = s.extra ?? "";
  const world = s.kind === "drop" && s.name === "World drop";
  const kind: SourceKind | null = world ? "world"
    : s.kind === "drop" ? (extra === "boss" ? "boss" : extra.startsWith("rare") ? "rare" : "other")
    : s.kind === "quest" || s.kind === "vendor" || s.kind === "crafted" ? s.kind
    : s.kind === "object" || s.kind === "container" ? "other" : null;
  if (!kind) return null;
  const via = s.kind === "object" ? "chest" : s.kind === "container" ? "container" : kind === "other" ? "mob" : null;
  return { item_id: s.item_id, kind, boss: world ? null : s.name, instance: world ? null : s.zone || null, instance_kind: null,
    pct: s.chance && s.chance > 0 ? s.chance : null, kills: null, confidence: "classic", origin: "kb", via };
}

export type DropSource = { item_id: number; source: string; zone: string | null; drop_rate: number; sample_size: number | null };
/** A row of the app's own drops table (Forever Drop Tables): rate is expected quantity per kill. */
export function fromDrop(d: DropSource): SourceRow {
  return { item_id: d.item_id, kind: "other", boss: d.source.replace(/ \(\d+\)$/, ""), instance: d.zone, instance_kind: null,
    pct: d.drop_rate > 0 ? Math.min(100, d.drop_rate * 100) : null, kills: d.sample_size || null, confidence: "forever", origin: "droptables", via: "mob" };
}

const COLS = ["item_id", "kind", "boss", "instance", "instance_kind", "pct", "kills", "confidence", "origin", "via"] as const;

/** Replace the whole table in one transaction. */
export function writeItemSources(db: Database, rows: SourceRow[]): void {
  db.exec(`CREATE TABLE IF NOT EXISTS item_source (item_id INTEGER NOT NULL, kind TEXT NOT NULL, boss TEXT, instance TEXT, instance_kind TEXT,
      pct REAL, kills INTEGER, confidence TEXT NOT NULL, origin TEXT NOT NULL, via TEXT);
    CREATE INDEX IF NOT EXISTS ix_item_source ON item_source(item_id);`);
  const ins = db.prepare(`INSERT INTO item_source (${COLS.join(", ")}) VALUES (${COLS.map(() => "?").join(", ")})`);
  db.transaction(() => {
    db.query("DELETE FROM item_source").run();
    for (const r of rows) ins.run(...COLS.map((c) => r[c]));
  })();
}

/** Rows per item id. A database the import never ran against has no table: every item is just unknown. */
export function loadItemSources(db: Database, ids: number[]): Map<number, SourceRow[]> {
  const out = new Map<number, SourceRow[]>();
  if (!ids.length || !hasTable(db, "item_source")) return out;
  const rows = db.query(`SELECT ${COLS.join(", ")} FROM item_source WHERE item_id IN (${ids.map(() => "?").join(",")}) ORDER BY rowid`).all(...ids) as SourceRow[];
  for (const r of rows) { const l = out.get(r.item_id); if (l) l.push(r); else out.set(r.item_id, [r]); }
  return out;
}
