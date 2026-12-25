// Per-boss medians for the candidate page's colour coding, built from data candidate lookups already fetch, so they
// cost no extra Warcraft Logs points. Every lookup's encounterRankings returns that character's ranked kills, each
// with amount, rankPercent (WCL's percentile within the spec) and duration; they're stored as observations.
//   DPS / HPS median: per boss, metric and spec, the amount at the 50th percentile, interpolated between the nearest
//     observed parses either side of 50. Spec-relative, because rankPercent is.
//   Kill-time median: per boss, the median duration over distinct logged kills (report + fight) seen so far.
// Replaced 2026-12-23: a nightly job paging WCL rankings to the middle row. Deep pages drain WCL's hidden database
// budget (one page cost 164 points) and the job stored 0 of 69 medians on its first run.
import type { Database } from "bun:sqlite";
import { median } from "./stats";

export type Obs = { encounterId: number; metric: "dps" | "hps"; spec: string; character: string; report: string; fight: number; amount: number; rankPercent: number; durationMs: number | null };

/** Below this many distinct kills, kill time stays uncoloured: a median of a handful says little. */
export const MIN_KILLS = 10;

export function ensureBossMedianSchema(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS wcl_parse_obs (
    encounter_id INTEGER NOT NULL, metric TEXT NOT NULL, spec TEXT NOT NULL, character TEXT NOT NULL, report TEXT NOT NULL, fight INTEGER NOT NULL,
    amount REAL NOT NULL, rank_percent REAL NOT NULL, duration_ms INTEGER, seen_at TEXT NOT NULL,
    PRIMARY KEY (encounter_id, metric, character, report, fight))`);
}

export function saveObservations(db: Database, obs: Obs[], nowIso = new Date().toISOString()) {
  if (!obs.length) return;
  const st = db.prepare(`INSERT INTO wcl_parse_obs (encounter_id, metric, spec, character, report, fight, amount, rank_percent, duration_ms, seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(encounter_id, metric, character, report, fight)
    DO UPDATE SET amount = excluded.amount, rank_percent = excluded.rank_percent, spec = excluded.spec, duration_ms = excluded.duration_ms, seen_at = excluded.seen_at`);
  db.transaction(() => { for (const o of obs) st.run(o.encounterId, o.metric, o.spec.toLowerCase(), o.character.toLowerCase(), o.report, o.fight, o.amount, o.rankPercent, o.durationMs, nowIso); })();
}

/** Amount at the 50th percentile from (percentile, amount) points: linear between the nearest point at or below 50
 *  and the nearest at or above. Null unless there's a point on each side (an exact 50 counts as both). */
export function interpolateMedian(points: { pct: number; amount: number }[]): number | null {
  const below = points.filter((p) => p.pct <= 50).sort((a, b) => b.pct - a.pct)[0];
  const above = points.filter((p) => p.pct >= 50).sort((a, b) => a.pct - b.pct)[0];
  if (!below || !above) return null;
  if (above.pct === below.pct) return (above.amount + below.amount) / 2;
  return below.amount + ((50 - below.pct) / (above.pct - below.pct)) * (above.amount - below.amount);
}

export type MedianLookup = {
  amount: (encounterId: number, metric: string, spec: string | null) => { median: number; points: number } | null;
  kill: (encounterId: number) => { median: number; kills: number } | null;
};

/** Reads every observation once and answers per-boss questions from memory. Empty when the table doesn't exist. */
export function loadMedians(db: Database): MedianLookup {
  let rows: { encounter_id: number; metric: string; spec: string; report: string; fight: number; amount: number; rank_percent: number; duration_ms: number | null }[] = [];
  try { rows = db.query("SELECT encounter_id, metric, spec, report, fight, amount, rank_percent, duration_ms FROM wcl_parse_obs").all() as typeof rows; } catch { /* no table yet */ }
  const pts = new Map<string, { pct: number; amount: number }[]>();
  const kills = new Map<number, Map<string, number>>();
  for (const r of rows) {
    const k = `${r.encounter_id}|${r.metric}|${r.spec}`;
    (pts.get(k) ?? pts.set(k, []).get(k)!).push({ pct: r.rank_percent, amount: r.amount });
    if (r.duration_ms && r.duration_ms > 0) (kills.get(r.encounter_id) ?? kills.set(r.encounter_id, new Map()).get(r.encounter_id)!).set(`${r.report}#${r.fight}`, r.duration_ms);
  }
  return {
    amount: (id, metric, spec) => {
      const p = spec ? pts.get(`${id}|${metric}|${spec.toLowerCase()}`) : undefined;
      const m = p ? interpolateMedian(p) : null;
      return m == null ? null : { median: m, points: p!.length };
    },
    kill: (id) => {
      const d = [...(kills.get(id)?.values() ?? [])];
      return d.length >= MIN_KILLS ? { median: median(d)!, kills: d.length } : null;
    },
  };
}

/** Colour band for a value against its boss median. Higher is better for dps/hps, lower for kill time.
 *  great: a quarter or more better than median · good: at or better · fair: up to 20% worse (kill time: up to 25% slower) · poor: worse than that. */
export function medianBand(value: number | null, med: number | null | undefined, lowerIsBetter: boolean): "great" | "good" | "fair" | "poor" | null {
  if (value == null || !med || med <= 0 || value <= 0) return null;
  const r = lowerIsBetter ? med / value : value / med;
  return r >= 1.25 ? "great" : r >= 1 ? "good" : r >= 0.8 ? "fair" : "poor";
}
