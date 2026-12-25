// Compact per-item price series for table sparklines (movers, crafting, rank), plus the liquidity
// numbers that ride along with them. One SQL pass per request for a whole id set (json_each), never
// one query per item. Series are p20 per snapshot in market time, downsampled to at most 24 points.
import type { Database } from "bun:sqlite";
import { DAY } from "./time";

export const SPARK_MAX = 24;
export const LOW_CONF_LISTINGS = 5; // poe.ninja-style "few listings": current listings under this
export const LOW_CONF_POINTS = 3;   // or fewer than this many priced points in the window

export type Point = { t: number; p20: number | null; listings: number; quantity: number; sold: number };
export type Spark = {
  spark: (number | null)[];  // p20 copper per downsampled point, oldest first; null = no price in that chunk
  sparkListings: number[];   // average listings per point, same length
  lowConfidence: boolean;
  soldPerDay: number | null; // sold_est per day over the loaded history; null under 24h of history
  listings: number | null;   // latest point
  quantity: number | null;   // latest point
};
export type SparkWindow = "24h" | "7d";
export const WINDOW_MS: Record<SparkWindow, number> = { "24h": DAY, "7d": 7 * DAY };

/** Index-chunked downsample: n points into at most `max` chunks of ceil(n/max), each the mean of its values. */
export function downsample(points: Point[], max = SPARK_MAX): { p20: (number | null)[]; listings: number[] } {
  if (!points.length) return { p20: [], listings: [] };
  const k = Math.max(1, Math.ceil(points.length / max));
  const p20: (number | null)[] = [], listings: number[] = [];
  for (let i = 0; i < points.length; i += k) {
    const c = points.slice(i, i + k);
    const priced = c.map((x) => x.p20).filter((v): v is number => v != null);
    p20.push(priced.length ? Math.round(priced.reduce((s, v) => s + v, 0) / priced.length) : null);
    listings.push(Math.round(c.reduce((s, x) => s + x.listings, 0) / c.length));
  }
  return { p20, listings };
}

/** Few listings now, or too few priced points to draw a meaningful line. */
export function lowConfidence(points: Point[]): boolean {
  const last = points.at(-1);
  const priced = points.filter((p) => p.p20 != null).length;
  return !last || last.listings < LOW_CONF_LISTINGS || priced < LOW_CONF_POINTS;
}

/**
 * Units sold per day: sold_est summed over every point after the first (each counts sales since the
 * previous snapshot), divided by the span in days. Null when the span is under `minSpanMs` (24h).
 */
export function soldPerDay(points: Point[], minSpanMs = DAY): number | null {
  if (points.length < 2) return null;
  const span = points.at(-1)!.t - points[0].t;
  if (span < minSpanMs) return null;
  const sold = points.slice(1).reduce((s, p) => s + p.sold, 0);
  return +(sold / (span / DAY)).toFixed(2);
}

export function buildSpark(all: Point[], windowMs: number, nowMs?: number, max = SPARK_MAX): Spark {
  const end = nowMs ?? all.at(-1)?.t ?? 0;
  const w = all.filter((p) => p.t > end - windowMs && p.t <= end);
  const ds = downsample(w, max);
  const last = w.at(-1);
  return {
    spark: ds.p20, sparkListings: ds.listings, lowConfidence: lowConfidence(w), soldPerDay: soldPerDay(all),
    listings: last?.listings ?? null, quantity: last?.quantity ?? null,
  };
}

/**
 * Points per item for `ids`, one query. History loaded is max(window, 7d) so soldPerDay has up to
 * 7 days to average over. An id in both kinds keeps the first kind seen (as loadSamplesBulk does).
 */
export function loadPoints(db: Database, houseId: number, ids: number[], sinceIso: string): Map<number, Point[]> {
  const out = new Map<number, Point[]>();
  if (!ids.length) return out;
  const T = "COALESCE(s.market_at, s.fetched_at)";
  const rows = db.query(`SELECT ip.item_id AS id, s.kind, ${T} AS t, ip.p20_unit AS p20, ip.listings, ip.quantity, ip.sold_est AS sold
    FROM item_prices ip JOIN snapshots s ON s.id = ip.snapshot_id
    WHERE s.house_id = ? AND ip.item_id IN (SELECT value FROM json_each(?)) AND ${T} >= ?
    ORDER BY t`).all(houseId, JSON.stringify([...new Set(ids)]), sinceIso) as { id: number; kind: string; t: string; p20: number | null; listings: number; quantity: number; sold: number }[];
  const kindOf = new Map<number, string>();
  for (const r of rows) {
    const k = kindOf.get(r.id);
    if (k && k !== r.kind) continue;
    kindOf.set(r.id, r.kind);
    const l = out.get(r.id) ?? [];
    l.push({ t: Date.parse(r.t), p20: r.p20, listings: r.listings, quantity: r.quantity, sold: r.sold });
    out.set(r.id, l);
  }
  return out;
}

/** Sparks for a set of items, ending at the latest market time. */
export function sparksFor(db: Database, houseId: number, ids: number[], window: SparkWindow = "24h"): Map<number, Spark> {
  const end = Date.parse((db.query("SELECT MAX(COALESCE(market_at, fetched_at)) AS t FROM snapshots WHERE house_id = ?").get(houseId) as { t: string | null }).t ?? new Date().toISOString());
  const since = new Date(end - Math.max(WINDOW_MS[window], 7 * DAY)).toISOString();
  const pts = loadPoints(db, houseId, ids, since);
  const out = new Map<number, Spark>();
  for (const id of ids) out.set(id, buildSpark(pts.get(id) ?? [], WINDOW_MS[window], end));
  return out;
}
