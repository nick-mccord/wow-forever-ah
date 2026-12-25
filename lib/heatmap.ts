// Hour-of-week heatmap for one item from item_how (rollup.ts): 7 x 24 buckets in local time (lib/time.ts),
// how = dow*24 + hour, dow 0 = Sunday. Sparse by design: it fills in as history accumulates, and
// says `ready: false` until there are about two samples per bucket on average.
import type { Database } from "bun:sqlite";
import { zone } from "./time";

export const HOW_BUCKETS = 168;
export const READY_SAMPLES_PER_BUCKET = 2;

export type HowRow = { how: number; samples: number; sum_p20: number; sum_quantity: number };
export type Bucket = { how: number; dow: number; hour: number; samples: number; avgP20: number | null; avgQuantity: number | null; vsMeanPct: number | null };
export type Heatmap = {
  id: number; kind: string | null; tz: string;
  ready: boolean; samples: number; bucketsFilled: number; needSamples: number;
  mean: number | null; // sample-weighted mean p20 over all buckets
  buckets: Bucket[];   // always 168, index = how
  note: string;
};

export function buildHeatmap(id: number, kind: string | null, rows: HowRow[]): Heatmap {
  const by = new Map(rows.map((r) => [r.how, r]));
  const samples = rows.reduce((s, r) => s + r.samples, 0);
  const sumP20 = rows.reduce((s, r) => s + r.sum_p20, 0);
  const mean = samples ? sumP20 / samples : null;
  const buckets: Bucket[] = [];
  for (let how = 0; how < HOW_BUCKETS; how++) {
    const r = by.get(how);
    const avg = r && r.samples ? r.sum_p20 / r.samples : null;
    buckets.push({
      how, dow: Math.floor(how / 24), hour: how % 24, samples: r?.samples ?? 0,
      avgP20: avg == null ? null : Math.round(avg), avgQuantity: r && r.samples ? +(r.sum_quantity / r.samples).toFixed(1) : null,
      vsMeanPct: avg != null && mean ? +(((avg - mean) / mean) * 100).toFixed(1) : null,
    });
  }
  const need = HOW_BUCKETS * READY_SAMPLES_PER_BUCKET;
  const ready = samples >= need;
  const filled = rows.filter((r) => r.samples > 0).length;
  return {
    id, kind, tz: zone(), ready, samples, bucketsFilled: filled, needSamples: need, mean: mean == null ? null : Math.round(mean), buckets,
    note: ready ? `${samples} samples across ${filled}/168 hours` : `${samples}/${need} samples (${filled}/168 hours seen); patterns are not meaningful yet`,
  };
}

/** Heatmap for an item at a house; the kind with the most samples wins if the id is in both. */
export function itemHeatmap(db: Database, houseId: number, id: number): Heatmap {
  const kinds = db.query("SELECT kind, SUM(samples) AS n FROM item_how WHERE house_id = ? AND kind IN ('items', 'commodities') AND item_id = ? GROUP BY kind ORDER BY n DESC").all(houseId, id) as { kind: string; n: number }[];
  const kind = kinds[0]?.kind ?? null;
  const rows = kind ? db.query("SELECT how, samples, sum_p20, sum_quantity FROM item_how WHERE house_id = ? AND item_id = ? AND kind = ?").all(houseId, id, kind) as HowRow[] : [];
  return buildHeatmap(id, kind, rows);
}
