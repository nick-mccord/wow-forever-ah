// Item tooltips built from Blizzard's own display strings (Game Data API /data/wow/item/{id},
// static-forever-us), cached locally in data/tooltips.sqlite so hovering never calls out.
// toTooltip() is pure; the cache helpers take a Database so tests can use :memory:.
import type { Database } from "bun:sqlite";

/** One tooltip row. c = colour key the UI maps to CSS; r = right-aligned text on the same row. */
export type TipLine = { t: string; c?: "green" | "yellow" | "red" | "grey"; r?: string };
/** level = item level (absent on rows cached before 2026-12-22, which the candidate page refetches once). */
export type Tooltip = { id: number; name: string; quality: number; lines: TipLine[]; sell: number | null; level?: number };

const QUALITY: Record<string, number> = { POOR: 0, COMMON: 1, UNCOMMON: 2, RARE: 3, EPIC: 4, LEGENDARY: 5, ARTIFACT: 6, HEIRLOOM: 7 };
const SKIP_SLOT = new Set(["NON_EQUIP", "BAG", "AMMO", "QUIVER"]);

const s = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const colourOf = (c: { r?: number; g?: number; b?: number } | undefined): TipLine["c"] | undefined =>
  !c ? undefined : c.g === 255 && !c.r && !c.b ? "green" : c.r === 255 && c.g === 0 ? "red" : undefined;

/** Blizzard item body (or its preview_item) -> compact tooltip. Unknown fields are ignored, never thrown on. */
export function toTooltip(body: any): Tooltip | null {
  const p = body?.preview_item ?? body;
  const id = Number(p?.item?.id ?? body?.id);
  const name = s(p?.name) ?? s(body?.name);
  if (!Number.isInteger(id) || !name) return null;
  const lines: TipLine[] = [];
  const push = (t: unknown, c?: TipLine["c"], r?: unknown) => {
    const tt = s(t);
    if (tt) lines.push({ t: tt, ...(c ? { c } : {}), ...(s(r) ? { r: s(r)! } : {}) });
  };

  push(p.binding?.name);
  push(p.unique_equipped);
  push(p.limit_category);
  if (p.container_slots?.display_string) push(p.container_slots.display_string);
  const slot = p.inventory_type?.type;
  if (slot && !SKIP_SLOT.has(slot)) push(p.inventory_type?.name, undefined, p.is_subclass_hidden ? null : p.item_subclass?.name);
  if (p.weapon) {
    push(p.weapon.damage?.display_string, undefined, p.weapon.attack_speed?.display_string);
    for (const extra of p.weapon.additional_damage ?? []) push(extra?.display_string);
    push(p.weapon.dps?.display_string);
  }
  push(p.armor?.display?.display_string);
  push(p.shield_block?.display?.display_string);
  const stats = (p.stats ?? []) as any[];
  for (const st of stats.filter((x) => !x?.is_equip_bonus)) push(st?.display?.display_string, colourOf(st?.display?.color));
  for (const st of stats.filter((x) => x?.is_equip_bonus)) push(st?.display?.display_string, "green");
  if (p.durability?.display_string) push(p.durability.display_string);
  const req = p.requirements ?? {};
  push(req.playable_classes?.display_string);
  push(req.playable_races?.display_string);
  push(req.level?.display_string);
  push(req.skill?.display_string);
  push(req.ability?.display_string);
  push(req.reputation?.display_string);
  for (const sp of p.spells ?? []) push(sp?.description, "green");
  if (p.recipe) {
    push(p.recipe.reagents_display_string);
    const made = toTooltip(p.recipe.item);
    if (made) push(`Creates: ${made.name}`, "grey");
  }
  if (p.set) {
    push(p.set.display_string, "yellow");
    for (const it of p.set.items ?? []) push(`  ${it?.item?.name ?? ""}`, "grey");
    for (const ef of p.set.effects ?? []) push(ef?.display_string, "grey");
  }
  if (p.description) push(`"${String(p.description).trim()}"`, "yellow");
  push(p.crafting_reagent, "grey");
  const sell = Number(p.sell_price?.value);
  const level = Number(typeof body?.level === "number" ? body.level : p.level?.value);
  return { id, name, quality: QUALITY[p.quality?.type] ?? 1, lines, sell: Number.isFinite(sell) && sell > 0 ? sell : null, ...(Number.isInteger(level) && level > 0 ? { level } : {}) };
}

// ---------- cache ----------
export function initTooltipDb(db: Database): void {
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000;
    CREATE TABLE IF NOT EXISTS item_tooltips (
      item_id INTEGER PRIMARY KEY,
      status TEXT NOT NULL,              -- 'hit' | 'miss' (404 in Forever and Classic Era)
      json TEXT,                         -- Tooltip, when status = 'hit'
      fetched_at TEXT NOT NULL
    )`);
}
export function getTooltip(db: Database, id: number): { status: string; tip: Tooltip | null } | null {
  const r = db.query("SELECT status, json FROM item_tooltips WHERE item_id = ?").get(id) as { status: string; json: string | null } | null;
  return r ? { status: r.status, tip: r.json ? (JSON.parse(r.json) as Tooltip) : null } : null;
}
export function putTooltip(db: Database, id: number, tip: Tooltip | null): void {
  db.query("INSERT OR REPLACE INTO item_tooltips (item_id, status, json, fetched_at) VALUES (?, ?, ?, ?)")
    .run(id, tip ? "hit" : "miss", tip ? JSON.stringify(tip) : null, new Date().toISOString());
}
export function cachedIds(db: Database, includeMisses = true): Set<number> {
  return new Set((db.query(`SELECT item_id FROM item_tooltips${includeMisses ? "" : " WHERE status = 'hit'"}`).all() as { item_id: number }[]).map((r) => r.item_id));
}
