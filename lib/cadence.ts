// Blizzard publish cadence: intervals between distinct Last-Modified values per house and kind.
// Sources: fetch_log (every request since it existed) unioned with snapshots (every 200 ever stored),
// so the history before fetch_log existed still counts.
import type { Database } from "bun:sqlite";

export type Cadence = {
  houseId: number; kind: string;
  publishes: string[];             // distinct market_at, ascending
  intervalsMin: number[];          // minutes between consecutive publishes
  medianMin: number | null; minMin: number | null; maxMin: number | null;
  polls: number; byStatus: Record<string, number>;
  lagMin: number | null;           // median minutes from publish to our first fetch that saw it
};

export function cadence(db: Database, houseId?: number): Cadence[] {
  const keys = db.query(`SELECT DISTINCT house_id, kind FROM snapshots WHERE (? IS NULL OR house_id = ?) ORDER BY house_id, kind`).all(houseId ?? null, houseId ?? null) as { house_id: number; kind: string }[];
  return keys.map(({ house_id, kind }) => {
    const rows = db.query(`SELECT market_at, MIN(seen) AS first_seen FROM (
        SELECT market_at, fetched_at AS seen FROM snapshots WHERE house_id = ? AND kind = ? AND market_at IS NOT NULL
        UNION ALL SELECT market_at, requested_at FROM fetch_log WHERE house_id = ? AND kind = ? AND status = 200 AND market_at IS NOT NULL)
      GROUP BY market_at ORDER BY market_at`).all(house_id, kind, house_id, kind) as { market_at: string; first_seen: string }[];
    const publishes = rows.map((r) => r.market_at);
    const intervalsMin = publishes.slice(1).map((t, i) => (Date.parse(t) - Date.parse(publishes[i])) / 60000);
    const sorted = [...intervalsMin].sort((a, b) => a - b);
    const lags = rows.map((r) => (Date.parse(r.first_seen) - Date.parse(r.market_at)) / 60000).sort((a, b) => a - b);
    const st = db.query("SELECT status, COUNT(*) AS n FROM fetch_log WHERE house_id = ? AND kind = ? GROUP BY status").all(house_id, kind) as { status: number; n: number }[];
    return {
      houseId: house_id, kind, publishes, intervalsMin,
      medianMin: sorted.length ? sorted[sorted.length >> 1] : null, minMin: sorted[0] ?? null, maxMin: sorted.at(-1) ?? null,
      polls: st.reduce((s, r) => s + r.n, 0), byStatus: Object.fromEntries(st.map((r) => [String(r.status), r.n])),
      lagMin: lags.length ? lags[lags.length >> 1] : null,
    };
  });
}
