// Watchlist: items the user is tracking, optionally with a target price (copper) that raises an alert.
import type { Database } from "bun:sqlite";

export function ensureWatchSchema(db: Database) {
  db.exec("CREATE TABLE IF NOT EXISTS watch (item_id INTEGER PRIMARY KEY, added_at TEXT NOT NULL, note TEXT, target INTEGER)");
}

export type WatchInput = { item_id: number; note?: string | null; target?: number | null };

/** Upsert; added_at is kept on update. Throws on bad input. */
export function addWatch(db: Database, w: WatchInput) {
  if (!Number.isInteger(w?.item_id) || w.item_id <= 0) throw new Error("item_id must be a positive integer");
  const target = w.target == null ? null : w.target;
  if (target != null && (!Number.isInteger(target) || target < 0)) throw new Error("target must be a non-negative integer (copper) or null");
  const note = w.note == null || w.note === "" ? null : String(w.note).slice(0, 500);
  db.query("INSERT INTO watch (item_id, added_at, note, target) VALUES (?, ?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET note = excluded.note, target = excluded.target")
    .run(w.item_id, new Date().toISOString(), note, target);
}

export function removeWatch(db: Database, itemId: number): boolean {
  return db.query("DELETE FROM watch WHERE item_id = ?").run(itemId).changes > 0;
}

export type WatchRow = { item_id: number; added_at: string; note: string | null; target: number | null };
export const loadWatch = (db: Database) => db.query("SELECT item_id, added_at, note, target FROM watch ORDER BY added_at DESC, item_id").all() as WatchRow[];
export const watchOf = (db: Database, id: number) => db.query("SELECT item_id, added_at, note, target FROM watch WHERE item_id = ?").get(id) as WatchRow | null;

/** alert: a target is set and the current p20 has reached it. */
export const isAlert = (target: number | null, p20: number | null) => target != null && p20 != null && p20 >= target;

/** p20 change in percent against the base price, null when either is missing or base is 0. */
export const pctChange = (now: number | null, base: number | null) => (now == null || !base ? null : (now - base) / base * 100);
