// Price anomaly rules. The value of an item follows the latest p20 unless it is an outlier; an outlier is
// held at min(latest, 7-day median p20). Every threshold lives here. None is backtested.

/** Spike: latest p20 more than this many times the 7-day median. */
export const SPIKE_RATIO = 1.3;
/** Dip: latest p20 under this many times the 7-day median. Flagged, never capped. */
export const DIP_RATIO = 0.7;
/** Thin market: fewer current listings than this (under MIN_LISTINGS is already vendor-only, lib/rank.ts). */
export const THIN_LISTINGS = 10;
/** Buyout: listings fell by at least this share over BUYOUT_SPAN_H while p20 rose at least BUYOUT_PRICE_RISE. */
export const BUYOUT_LISTING_DROP = 0.5;
export const BUYOUT_PRICE_RISE = 0.05;
/** The comparison snapshot is the newest one at least this old, and no older than BUYOUT_MAX_AGE_H. */
export const BUYOUT_SPAN_H = 2;
export const BUYOUT_MAX_AGE_H = 3.5;
/** New level: a price above the spike line that was already there ~2h earlier (within this band) is a market move, not a spike. */
export const SHIFT_HOLD_BAND = 0.15;

export type AnomalyKind = "spike" | "dip" | "thin" | "buyout" | "shift";
/** pctVsMedian7 is a percentage (38 = +38%), null when there is no 7-day median yet. */
export type Anomaly = { kind: AnomalyKind; pctVsMedian7: number | null; note: string };
export type Prior = { listings: number; p20: number; hours: number };

const signed = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(0)}%`;
// Held at the median: spikes and thin markets (one odd listing can set the price). Buyouts are flagged but NOT
// held: the price is what buyers are actually paying (Winterfall Firewater, 2026-12-22, valued 1g42s while the AH
// sat at 1g70s). Dips are flagged and never held (a drop always pulls the value down).
const capped = (kind: AnomalyKind) => kind === "spike" || kind === "thin";

/** `latest` and `prior.p20` are copper per unit; `median7` null = not enough history for spike or dip. */
export function detectAnomaly(a: { latest: number; median7: number | null; listings: number; prior: Prior | null }): Anomaly | null {
  const { latest, median7, listings, prior } = a;
  const pct = median7 ? ((latest - median7) / median7) * 100 : null;
  const held = median7 != null && latest > median7 ? " — valued at the median" : "";
  const out = (kind: AnomalyKind, note: string): Anomaly => ({ kind, pctVsMedian7: pct == null ? null : Math.round(pct), note: capped(kind) ? note + held : note });
  if (prior && prior.listings > 0 && prior.p20 > 0
    && listings <= prior.listings * (1 - BUYOUT_LISTING_DROP) && latest >= prior.p20 * (1 + BUYOUT_PRICE_RISE)) {
    return out("buyout", `Buyout in progress: listings ${prior.listings}→${listings} in ${prior.hours.toFixed(0)}h, price ${signed((latest / prior.p20 - 1) * 100)}`);
  }
  // Call-outs are for clear anomalies only (2026-12-22: the first cut flagged 2,950 of 6,195 items). A spike or dip
  // needs a real market (THIN_LISTINGS+ listings); a thin market is only called out when it actually held the value.
  // A level that has held for ~2h (e.g. a patch repriced it: Hops 8c all week, 190c+ after the 2026-12-22 maintenance) is
  // flagged as a new price level and valued at it; only a fresh jump is held at the median.
  if (listings >= THIN_LISTINGS && median7 && latest > median7 * SPIKE_RATIO && prior && prior.p20 > median7 * SPIKE_RATIO
    && Math.abs(latest / prior.p20 - 1) <= SHIFT_HOLD_BAND) return out("shift", `New price level: ${signed(pct!)} vs 7-day median, held for ${prior.hours.toFixed(0)}h+`);
  if (listings >= THIN_LISTINGS && median7 && latest > median7 * SPIKE_RATIO) return out("spike", `Spike: ${signed(pct!)} vs 7-day median`);
  if (listings >= THIN_LISTINGS && median7 && latest < median7 * DIP_RATIO) return out("dip", `Dip: ${signed(pct!)} vs 7-day median`);
  if (listings < THIN_LISTINGS && median7 && latest > median7) return out("thin", `Thin market: ${listings} listings`);
  return null;
}

/** The AH price an item is valued on: the latest, unless it is an outlier (then no higher than the median). */
export function valueBasis(latest: number, median7: number | null, anomaly: Anomaly | null): number {
  return anomaly && capped(anomaly.kind) && median7 != null ? Math.min(latest, median7) : latest;
}
