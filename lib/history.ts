// Tiered price history. Raw per-snapshot rows (item_prices) are kept for the retention window only
// (retention.ts); older periods are read from rollups:
//   raw      t >= raw floor                      every snapshot (about one per kind per hour)
//   item_2h  bucket floor <= t < raw floor       one row per item per local 2-hour bucket
//   item_daily  day < bucket floor              one row per item per UTC day (charts only)
// The floors live in kv and are written by retention.ts only. With no floor set (nothing archived yet)
// every reader here returns exactly what the raw-only query returned before retention existed.
import type { Database } from "bun:sqlite";
import type { Sample } from "./signals";
import { localBucketStart, HOUR } from "./time";

export const BUCKET_H = 2; // half of timing.ts's 4-hour block, so a block still sees >= 2 samples a week
export const RAW_FLOOR_KEY = "retention_raw_floor";
export const BUCKET_FLOOR_KEY = "retention_bucket_floor";
export const DAILY_FLOOR_KEY = "retention_daily_floor";
export const KINDS = ["items", "commodities"] as const;
const T = "COALESCE(s.market_at, s.fetched_at)";

/** A retention floor (ISO UTC, or YYYY-MM-DD for the daily one); "" when nothing has been archived. */
export function floorOf(db: Database, key: string): string {
  try {
    return (db.query("SELECT v FROM kv WHERE k = ?").get(key) as { v: string } | null)?.v ?? "";
  } catch { return ""; } // a bare test DB without kv
}
export const rawFloor = (db: Database) => floorOf(db, RAW_FLOOR_KEY);

export function setFloor(db: Database, key: string, value: string) {
  db.query("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(key, value);
}

export const bucketOf = (ms: number) => localBucketStart(ms, BUCKET_H);
/** item_2h stores bucket in epoch hours and t in epoch seconds; everything outside this file uses ms. */
export const bucketKey = (ms: number) => Math.round(ms / HOUR);
const sec = (ms: number) => Math.round(ms / 1000);

type RawRow = { snapshot_id: number; item_id: number; listings: number; quantity: number; min_unit: number | null; p20_unit: number | null; median_unit: number | null; sold_est: number };
export type BucketRow = { item_id: number; t: number; samples: number; listings: number; quantity: number; min_unit: number | null; p20_unit: number | null; median_unit: number | null; sold_est: number };

const geoMean = (xs: (number | null)[]) => {
  const v = xs.filter((x): x is number => x != null && x > 0);
  return v.length ? Math.round(Math.exp(v.reduce((s, x) => s + Math.log(x), 0) / v.length)) : null;
};

/** Aggregate one bucket's raw rows (all its snapshots, one kind) into one row per item. Pure. */
export function aggregateBucket(rows: RawRow[], timeOf: Map<number, number>): BucketRow[] {
  const by = new Map<number, RawRow[]>();
  for (const r of rows) { const l = by.get(r.item_id) ?? []; l.push(r); by.set(r.item_id, l); }
  const avg = (l: RawRow[], f: (r: RawRow) => number) => l.reduce((s, r) => s + f(r), 0) / l.length;
  return [...by].map(([item_id, l]) => {
    const mins = l.map((r) => r.min_unit).filter((x): x is number => x != null);
    return {
      item_id, t: Math.round(avg(l, (r) => timeOf.get(r.snapshot_id)!)), samples: l.length,
      listings: Math.round(avg(l, (r) => r.listings)), quantity: Math.round(avg(l, (r) => r.quantity)),
      min_unit: mins.length ? Math.min(...mins) : null, p20_unit: geoMean(l.map((r) => r.p20_unit)), median_unit: geoMean(l.map((r) => r.median_unit)),
      sold_est: l.reduce((s, r) => s + r.sold_est, 0),
    };
  });
}

/**
 * Build item_2h for every (kind, bucket) that holds one of `snapshotIds`, recomputed from the raw rows of
 * all that bucket's snapshots, so a re-run gives the same rows (idempotent). The caller passes only
 * snapshots in buckets wholly older than the raw floor it is about to set (retention cuts at a local
 * midnight, which is a bucket boundary), so a bucket is never rebuilt from half its snapshots.
 */
export function rollupBuckets(db: Database, houseId: number, snapshotIds: number[]): { buckets: number; rows: number } {
  if (!snapshotIds.length) return { buckets: 0, rows: 0 };
  const snaps = db.query(`SELECT s.id, s.kind, ${T} AS t FROM snapshots s WHERE s.house_id = ?`).all(houseId) as { id: number; kind: string; t: string }[];
  const timeOf = new Map(snaps.map((s) => [s.id, Date.parse(s.t)]));
  const keyOf = (s: { kind: string; id: number }) => `${s.kind}|${bucketOf(timeOf.get(s.id)!)}`;
  const members = new Map<string, number[]>();
  for (const s of snaps) { const k = keyOf(s); const l = members.get(k) ?? []; l.push(s.id); members.set(k, l); }
  const want = new Set(snapshotIds);
  const touched = new Set(snaps.filter((s) => want.has(s.id)).map(keyOf));
  const read = db.prepare(`SELECT snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit, sold_est FROM item_prices
    WHERE snapshot_id IN (SELECT value FROM json_each(?))`);
  const ins = db.prepare(`INSERT OR REPLACE INTO item_2h (house_id, kind, item_id, bucket, t, samples, listings, quantity, min_unit, p20_unit, median_unit, sold_est)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let rows = 0;
  for (const key of touched) {
    const [kind, bucket] = key.split("|");
    const agg = aggregateBucket(read.all(JSON.stringify(members.get(key))) as RawRow[], timeOf);
    db.transaction(() => {
      for (const r of agg) ins.run(houseId, kind, r.item_id, bucketKey(Number(bucket)), sec(r.t), r.samples, r.listings, r.quantity, r.min_unit, r.p20_unit, r.median_unit, r.sold_est);
    })();
    rows += agg.length;
  }
  return { buckets: touched.size, rows };
}

/** The item's kind: the newest one in raw history, else the newest in item_2h (only consulted once something is archived). */
export function itemKind(db: Database, houseId: number, itemId: number): string | null {
  const k = db.query(`SELECT s.kind FROM item_prices ip JOIN snapshots s ON s.id = ip.snapshot_id WHERE ip.item_id = ? AND s.house_id = ? ORDER BY s.id DESC LIMIT 1`).get(itemId, houseId) as { kind: string } | null;
  if (k || !rawFloor(db)) return k?.kind ?? null;
  let best: string | null = null, at = -Infinity;
  for (const kind of KINDS) {
    const r = db.query("SELECT MAX(bucket) AS b FROM item_2h WHERE house_id = ? AND kind = ? AND item_id = ?").get(houseId, kind, itemId) as { b: number | null };
    if (r.b != null && r.b > at) { at = r.b; best = kind; }
  }
  return best;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** item_2h rows as signals.ts samples, for market times in [sinceIso, untilIso). */
export function bucketSamples(db: Database, houseId: number, itemId: number, kind: string, sinceIso: string, untilIso: string): Sample[] {
  const since = sinceIso ? Date.parse(sinceIso) : 0;
  const rows = db.query(`SELECT t, p20_unit AS p20, quantity, listings, sold_est AS sold FROM item_2h
    WHERE house_id = ? AND kind = ? AND item_id = ? AND bucket >= ? AND t >= ? AND t < ? ORDER BY t`)
    .all(houseId, kind, itemId, bucketKey(since) - BUCKET_H, Math.ceil(since / 1000), sec(Date.parse(untilIso))) as (Omit<Sample, "t"> & { t: number })[];
  return rows.map((r) => ({ ...r, t: iso(r.t * 1000) }));
}

export type HistoryRow = { t: string; kind: string; listings: number; quantity: number; min: number | null; p20: number | null; median: number | null; sold: number; n?: number; res?: "2h" | "1d" };

/** Chart history for one item, both kinds, oldest first: daily rollup, then 2-hour rollup, then raw. */
export function itemHistory(db: Database, houseId: number, itemId: number): HistoryRow[] {
  const floor = rawFloor(db);
  const raw = db.query(`SELECT ${T} AS t, s.kind, ip.listings, ip.quantity, ip.min_unit AS min, ip.p20_unit AS p20, ip.median_unit AS median, ip.sold_est AS sold
    FROM item_prices ip JOIN snapshots s ON s.id = ip.snapshot_id WHERE s.house_id = ? AND ip.item_id = ? AND ${T} >= ? ORDER BY t`).all(houseId, itemId, floor) as HistoryRow[];
  if (!floor) return raw;
  const bucketFloor = floorOf(db, BUCKET_FLOOR_KEY);
  const old: HistoryRow[] = [];
  for (const kind of KINDS) {
    for (const r of db.query(`SELECT t, listings, quantity, min_unit AS min, p20_unit AS p20, median_unit AS median, sold_est AS sold, samples AS n FROM item_2h
      WHERE house_id = ? AND kind = ? AND item_id = ? AND t < ?`).all(houseId, kind, itemId, sec(Date.parse(floor))) as (Omit<HistoryRow, "t" | "kind"> & { t: number })[])
      old.push({ ...r, t: iso(r.t * 1000), kind, res: "2h" });
    if (bucketFloor) for (const r of db.query(`SELECT day, ROUND(avg_listings) AS listings, ROUND(avg_quantity) AS quantity, min_p20 AS min, median_p20 AS p20, sold_est AS sold, samples AS n
      FROM item_daily WHERE house_id = ? AND kind = ? AND item_id = ? AND day < ?`).all(houseId, kind, itemId, bucketFloor.slice(0, 10)) as (Omit<HistoryRow, "t" | "kind" | "median"> & { day: string })[]) {
      const { day, ...rest } = r;
      old.push({ ...rest, t: `${day}T12:00:00.000Z`, kind, median: null, res: "1d" });
    }
  }
  old.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  return [...old, ...raw];
}
