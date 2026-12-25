// Storing one auction-house fetch: per-item aggregates (snapshots + item_prices) and the live_auctions
// set the next run's sales estimate is diffed against. Split out of snapshot.ts so it can be tested.
import type { Database } from "bun:sqlite";
import type { Auction } from "./api";
import { parseLastModified } from "./time";

/** Quantity-weighted percentile of unit prices (rows sorted ascending). */
export function pct(rows: { unit: number; qty: number }[], p: number): number {
  const total = rows.reduce((s, r) => s + r.qty, 0);
  let acc = 0;
  for (const r of rows) { acc += r.qty; if (acc >= total * p) return r.unit; }
  return rows.at(-1)!.unit;
}

const unitPrice = (a: Auction): number | null =>
  a.unit_price ?? (a.buyout && a.quantity > 0 ? Math.round(a.buyout / a.quantity) : null);

export type StoreResult = {
  snapshotId: number;
  auctions: number;    // auctions stored, after dropping duplicates and malformed rows
  items: number;
  soldItems: number;
  duplicates: number;  // auction ids repeated within the payload (kept the first)
  malformed: number;   // rows without id / item.id / quantity / time_left (skipped)
};

/**
 * Store one 200 response. Throws if the transaction fails (it is rolled back, nothing is half-written).
 * Defensive against payload quirks that used to abort the whole store: a repeated auction id in one
 * payload (would violate live_auctions' primary key) and rows missing a NOT NULL field.
 */
export function storeSnapshot(db: Database, houseId: number, kind: string, raw: Auction[], lastModified: string | null, now = new Date()): StoreResult {
  const seen = new Set<number>();
  const auctions: Auction[] = [];
  let duplicates = 0, malformed = 0;
  for (const a of raw) {
    if (a?.id == null || a.item?.id == null || !Number.isFinite(a.quantity) || !a.time_left) { malformed++; continue; }
    if (seen.has(a.id)) { duplicates++; continue; }
    seen.add(a.id);
    auctions.push(a);
  }

  // Sales estimate: an auction that was VERY_LONG last run cannot have expired within 6h,
  // so if it is gone now it sold (or was cancelled). A liquidity proxy, not a ledger.
  const sold = new Map<number, number>();
  const prevLive = db.query("SELECT auction_id, item_id, quantity FROM live_auctions WHERE house_id = ? AND kind = ? AND time_left = 'VERY_LONG'").all(houseId, kind) as { auction_id: number; item_id: number; quantity: number }[];
  for (const p of prevLive) if (!seen.has(p.auction_id)) sold.set(p.item_id, (sold.get(p.item_id) ?? 0) + p.quantity);

  const byItem = new Map<number, { unit: number; qty: number }[]>();
  const listings = new Map<number, number>();
  for (const a of auctions) {
    listings.set(a.item.id, (listings.get(a.item.id) ?? 0) + 1);
    const unit = unitPrice(a);
    if (unit == null) continue; // bid-only
    const list = byItem.get(a.item.id) ?? [];
    list.push({ unit, qty: a.quantity });
    byItem.set(a.item.id, list);
  }

  const snapshotId = db.transaction(() => {
    const snap = db.query("INSERT INTO snapshots (house_id, kind, fetched_at, last_modified, market_at, n_auctions) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
      .get(houseId, kind, now.toISOString(), lastModified, parseLastModified(lastModified), auctions.length) as { id: number };
    const ins = db.prepare("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit, sold_est) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const [itemId, n] of listings) {
      const rows = (byItem.get(itemId) ?? []).sort((x, y) => x.unit - y.unit);
      const qty = rows.reduce((s, r) => s + r.qty, 0);
      ins.run(snap.id, itemId, n, qty, rows[0]?.unit ?? null, rows.length ? pct(rows, 0.2) : null, rows.length ? pct(rows, 0.5) : null, sold.get(itemId) ?? 0);
    }
    db.query("DELETE FROM live_auctions WHERE house_id = ? AND kind = ?").run(houseId, kind);
    // OR REPLACE: live_auctions only feeds the sales estimate, so a key clash must never cost the snapshot.
    const live = db.prepare("INSERT OR REPLACE INTO live_auctions (house_id, kind, auction_id, item_id, quantity, time_left) VALUES (?, ?, ?, ?, ?, ?)");
    for (const a of auctions) live.run(houseId, kind, a.id, a.item.id, a.quantity, a.time_left);
    return snap.id;
  })();
  return { snapshotId, auctions: auctions.length, items: listings.size, soldItems: sold.size, duplicates, malformed };
}

export type StaleFeed = { houseId: number; kind: string; marketAt: string | null; ageH: number };

/**
 * Feeds whose newest stored market time is older than maxAgeMs. A 304 counts as a successful fetch,
 * so this is the only check that notices Blizzard (or our store) stopping. A feed with no snapshot
 * at all is reported with marketAt null.
 */
export function staleFeeds(db: Database, houseIds: number[], kinds: readonly string[], nowMs = Date.now(), maxAgeMs = 3 * 3.6e6): StaleFeed[] {
  const out: StaleFeed[] = [];
  const q = db.query("SELECT MAX(market_at) AS m FROM snapshots WHERE house_id = ? AND kind = ?");
  for (const houseId of houseIds) for (const kind of kinds) {
    const m = (q.get(houseId, kind) as { m: string | null }).m;
    const age = m ? nowMs - Date.parse(m) : Infinity;
    if (age > maxAgeMs) out.push({ houseId, kind, marketAt: m, ageH: Number.isFinite(age) ? Math.round(age / 3.6e5) / 10 : Infinity });
  }
  return out;
}
