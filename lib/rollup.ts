// Incremental rollups for Phase 2 (seasonality) and Phase 3 (forecasting). Run at the end of each
// snapshot.ts run. item_daily: every (kind, day) touched by a new snapshot is recomputed in full, so
// it is idempotent. item_how: each snapshot is folded in once, tracked by rollup_done. Snapshots older than
// the raw floor (retention.ts) are skipped: their item_prices rows are archived, and recomputing their day
// from what is left would wipe that day's item_daily rows.
import type { Database } from "bun:sqlite";
import { rawFloor } from "./history";
import { hourOfWeek } from "./time";

export function quantile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo));
}

export function rollup(db: Database, houseId: number): { snapshots: number; days: number; dailyRows: number } {
  const fresh = db.query(`SELECT id, kind, market_at FROM snapshots
    WHERE house_id = ? AND market_at IS NOT NULL AND market_at >= ? AND id NOT IN (SELECT snapshot_id FROM rollup_done) ORDER BY id`).all(houseId, rawFloor(db)) as { id: number; kind: string; market_at: string }[];
  if (!fresh.length) return { snapshots: 0, days: 0, dailyRows: 0 };
  const touched = new Set<string>();
  let dailyRows = 0;
  db.transaction(() => {
    const upHow = db.prepare(`INSERT INTO item_how (item_id, house_id, kind, how, samples, sum_p20, sum_quantity)
      SELECT item_id, ?, ?, ?, 1, p20_unit, quantity FROM item_prices WHERE snapshot_id = ? AND p20_unit IS NOT NULL
      ON CONFLICT (house_id, kind, item_id, how) DO UPDATE SET samples = samples + 1, sum_p20 = sum_p20 + excluded.sum_p20, sum_quantity = sum_quantity + excluded.sum_quantity`);
    for (const s of fresh) {
      upHow.run(houseId, s.kind, hourOfWeek(s.market_at), s.id);
      db.query("INSERT INTO rollup_done (snapshot_id) VALUES (?)").run(s.id);
      touched.add(`${s.kind}|${s.market_at.slice(0, 10)}`);
    }
    const del = db.prepare("DELETE FROM item_daily WHERE house_id = ? AND kind = ? AND day = ?");
    const ins = db.prepare(`INSERT INTO item_daily (item_id, house_id, day, kind, samples, min_p20, p20_p20, median_p20, avg_quantity, avg_listings, sold_est)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const key of touched) {
      const [kind, day] = key.split("|");
      del.run(houseId, kind, day);
      const rows = db.query(`SELECT ip.item_id, ip.p20_unit, ip.quantity, ip.listings, ip.sold_est FROM item_prices ip JOIN snapshots s ON s.id = ip.snapshot_id
        WHERE s.house_id = ? AND s.kind = ? AND s.market_at >= ? AND s.market_at < ?`).all(houseId, kind, `${day}T00:00:00`, `${day}T99`) as { item_id: number; p20_unit: number | null; quantity: number; listings: number; sold_est: number }[];
      const by = new Map<number, typeof rows>();
      for (const r of rows) { const l = by.get(r.item_id) ?? []; l.push(r); by.set(r.item_id, l); }
      for (const [itemId, l] of by) {
        const p = l.map((r) => r.p20_unit).filter((v): v is number => v != null).sort((a, b) => a - b);
        const avg = (f: (r: (typeof l)[number]) => number) => l.reduce((s, r) => s + f(r), 0) / l.length;
        ins.run(itemId, houseId, day, kind, l.length, p[0] ?? null, p.length ? quantile(p, 0.2) : null, p.length ? quantile(p, 0.5) : null,
          avg((r) => r.quantity), avg((r) => r.listings), l.reduce((s, r) => s + r.sold_est, 0));
        dailyRows++;
      }
    }
  })();
  return { snapshots: fresh.length, days: touched.size, dailyRows };
}
