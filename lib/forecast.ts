// Forecasting interface. The only implementation today is a naive baseline: the median p20
// of the last 7 days (market time), with the observed min/max over that window as the band.
// Nothing this returns is a prediction until backtest.ts has scored it on real history; the
// `confidence` field says so ("unvalidated") until a backtested method replaces the baseline.
import type { Database } from "bun:sqlite";
import { loadSamples } from "./signals";
import { DAY } from "./time";

export type Forecast = {
  expected: number;          // copper per unit, p20 basis
  low: number;
  high: number;
  method: string;
  confidence: "unvalidated" | "low" | "medium" | "high";
  samples: number;
};

/** The contract a forecaster implements: price `horizonHours` after the as-of time, or null without enough data. */
export type Forecaster = (itemId: number, horizonHours: number) => Forecast | null;

export const NAIVE_MIN_SAMPLES = 12; // about one day of 2h snapshots

/** Naive baseline. `asOf` (ISO, market time) lets backtest.ts replay history without look-ahead. */
export function naiveForecaster(db: Database, houseId: number, asOf?: string, minSamples = NAIVE_MIN_SAMPLES): Forecaster {
  return (itemId: number, _horizonHours: number) => {
    const end = asOf ? Date.parse(asOf) : Date.now();
    const since = new Date(end - 7 * DAY).toISOString();
    const xs = loadSamples(db, houseId, itemId, since)
      .filter((s) => Date.parse(s.t) <= end && s.p20 != null).map((s) => s.p20!).sort((a, b) => a - b);
    if (xs.length < minSamples) return null;
    const m = xs.length >> 1;
    const expected = xs.length % 2 ? xs[m] : Math.round((xs[m - 1] + xs[m]) / 2);
    return { expected, low: xs[0], high: xs.at(-1)!, method: "naive-7d-median-p20", confidence: "unvalidated", samples: xs.length };
  };
}
