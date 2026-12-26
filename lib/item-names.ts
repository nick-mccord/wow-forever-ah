import type { Database } from "bun:sqlite";

/** Add a name for each item that has none (missing row, or a row with a NULL name). Existing names are left alone,
 *  so the community item list stays authoritative where it has the item. Returns how many were filled. */
export function fillItemNames(db: Database, names: Map<number, string>): number {
  const ins = db.prepare("INSERT INTO items (item_id, name, vendor_sell) VALUES (?, ?, 0) ON CONFLICT(item_id) DO UPDATE SET name = excluded.name WHERE items.name IS NULL OR items.name = ''");
  let n = 0;
  db.transaction(() => { for (const [id, name] of names) n += ins.run(id, name).changes; })();
  return n;
}
