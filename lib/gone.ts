// "Gone" items: listed in volume ~N hours ago, with no listings at all in the latest snapshot of the same kind.
import type { Database } from "bun:sqlite";
import { WINDOW_SLACK_MS } from "./signals";

export type GoneRow = { item_id: number; name: string; quality: number; lastListings: number; lastPrice: number; lastSeenAt: string };
export type GoneOpts = {
  hours: number; minListings: number; limit?: number;
  /** true to drop the item (grey / suspect), given its id and the price it last had */
  exclude?: (itemId: number, price: number) => boolean;
  describe: (itemId: number) => { name: string; quality: number };
};

export function goneItems(db: Database, houseId: number, o: GoneOpts): GoneRow[] {
  const T = "COALESCE(market_at, fetched_at)";
  const out: GoneRow[] = [];
  for (const kind of ["items", "commodities"]) {
    const latest = db.query(`SELECT id, ${T} AS t FROM snapshots WHERE house_id = ? AND kind = ? ORDER BY id DESC LIMIT 1`).get(houseId, kind) as { id: number; t: string } | null;
    if (!latest) continue;
    const target = new Date(Date.parse(latest.t) - o.hours * 3.6e6 + WINDOW_SLACK_MS).toISOString();
    // Same base-snapshot rule as /api/movers: newest snapshot at or before now-hours (plus WINDOW_SLACK_MS for publish drift), else the oldest earlier one.
    const base = (db.query(`SELECT id, ${T} AS t FROM snapshots WHERE house_id = ? AND kind = ? AND id < ? AND ${T} <= ? ORDER BY id DESC LIMIT 1`).get(houseId, kind, latest.id, target)
      ?? db.query(`SELECT id, ${T} AS t FROM snapshots WHERE house_id = ? AND kind = ? AND id < ? ORDER BY id ASC LIMIT 1`).get(houseId, kind, latest.id)) as { id: number; t: string } | null;
    if (!base) continue;
    const rows = db.query(`SELECT b.item_id, b.listings, b.p20_unit AS p20 FROM item_prices b
      LEFT JOIN item_prices a ON a.item_id = b.item_id AND a.snapshot_id = ?
      WHERE b.snapshot_id = ? AND b.listings >= ? AND b.p20_unit IS NOT NULL AND b.item_id != 0 AND (a.item_id IS NULL OR a.listings = 0)`).all(latest.id, base.id, o.minListings) as { item_id: number; listings: number; p20: number }[];
    for (const r of rows) {
      if (o.exclude?.(r.item_id, r.p20)) continue;
      const d = o.describe(r.item_id);
      out.push({ item_id: r.item_id, name: d.name, quality: d.quality, lastListings: r.listings, lastPrice: r.p20, lastSeenAt: base.t });
    }
  }
  return out.sort((a, b) => b.lastListings * b.lastPrice - a.lastListings * a.lastPrice).slice(0, o.limit ?? 100);
}
