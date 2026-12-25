// Confidence ranges for thin samples. Drop rates come from a few dozen to a few hundred corpses, and
// a timed run gives a handful of kills, so a point estimate alone overstates what we know.
// Z = 1.645: each bound is one-sided 95%, so [low, high] is a 90% range.
export const Z = 1.645;

/** Wilson score interval for x successes in n trials. Returns [low, high] as proportions. */
export function wilson(x: number, n: number, z = Z): [number, number] {
  if (!(n > 0)) return [0, 1];
  const p = Math.min(Math.max(x / n, 0), 1), z2 = z * z;
  const mid = p + z2 / (2 * n), half = z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n)), den = 1 + z2 / n;
  return [Math.max(0, (mid - half) / den), Math.min(1, (mid + half) / den)];
}

/**
 * Range for a drop's per-kill rate. drop_rate already folds in stack size (qty per corpse), so the
 * Wilson range on "seen on x of n corpses" is applied as a ratio to it. No counts -> no range claimed.
 */
export function dropRange(rate: number, observed: number | null, kills: number | null): [number, number] {
  const x = observed ?? 0, n = kills ?? 0;
  if (!(n > 0) || !(x > 0) || x > n) return [rate, rate];
  const [lo, hi] = wilson(x, n), p = x / n;
  return [rate * (lo / p), rate * (hi / p)];
}

/** Poisson range on a kill count (Wilson-Hilferty), as kills per hour over `minutes`. */
export function paceRange(kills: number, minutes: number, z = Z): [number, number] {
  if (!(minutes > 0) || !(kills >= 0)) return [0, 0];
  const lo = kills === 0 ? 0 : kills * (1 - 1 / (9 * kills) - z / (3 * Math.sqrt(kills))) ** 3;
  const k1 = kills + 1, hi = k1 * (1 - 1 / (9 * k1) + z / (3 * Math.sqrt(k1))) ** 3;
  return [(lo * 60) / minutes, (hi * 60) / minutes];
}

/** Middle value (mean of the two middle ones for an even count); null when empty. */
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
