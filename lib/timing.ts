// Best time to sell (Phase 2): a detrended hour-of-week profile for one item, the best weekly window when the
// data backs one, and sell-now / hold-until advice for a quantity. Pure functions over signals.ts samples.
//
// Why not item_how: its buckets are all-time averages, so a price that simply rises or falls over the
// weeks shows up as a fake weekly pattern, and it can't say whether a pattern repeated. Here each sample is
// compared with its own week's level instead, and every week votes separately.
//  - Weeks are 7-day spans counted back from the latest sample. A week counts when it covers >= 90% of blocks.
//  - Level = median log p20 of the week, placed at the week's centre and joined by straight lines
//    (end slopes extended), which removes drift.
//  - Blocks are 4 hours, local time (42 a week): block = floor(hourOfWeek / 4).
//  - Ready = every block has >= 2 weeks with >= 2 samples each.
//  - A best window must beat the item's level by >= 3%, do so in every week, and clear 3 standard errors.
//    The highest of 42 noisy blocks always looks good, hence the strict bar; otherwise "no clear window".
// None of the thresholds are validated against outcomes yet.
import { ahCut, type Confidence, type Sample } from "./signals";
import { MIN_LISTINGS } from "./rank";
import { median } from "./stats";
import { DAY, HOUR, hourOfWeek, zoneName } from "./time";

export const BLOCK_H = 4;
export const BLOCKS = 168 / BLOCK_H;
export const MIN_WEEKS = 2;
export const MIN_BLOCK_SAMPLES = 2; // per block per week
export const MIN_EDGE = 0.03; // the window, and the gain from waiting, must be worth 3%
export const Z = 3;
export const HISTORY_DAYS = 56; // older weeks say little about the current market
const WEEK = 7 * DAY;
const WEEK_COVERAGE = 0.9;

export type Block = { block: number; label: string; weeks: number; samples: number; pct: number | null; soldPerWeek: number | null };
export type BestWindow = { block: number; label: string; pct: number; weeks: number; confidence: Confidence; soldPerWeek: number };
export type Profile = {
  ready: boolean; weeks: number; needWeeks: number; blocksReady: number; blocksTotal: number;
  best: BestWindow | null; trendPerDay: number; // log price drift per day between the last two weeks
  blocks: Block[]; note: string;
};

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const hr = (h: number) => `${h % 12 || 12}${h % 24 < 12 ? "am" : "pm"}`;
export const blockLabel = (b: number) => { const h = (b * BLOCK_H) % 24; return `${DAYS[Math.floor((b * BLOCK_H) / 24)]} ${hr(h)}–${hr((h + BLOCK_H) % 24)} ${zoneName()}`; };
export const blockOf = (ms: number) => Math.floor(hourOfWeek(new Date(ms).toISOString()) / BLOCK_H);

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

export function weekProfile(samples: Sample[]): Profile {
  const pts = samples.filter((s) => s.p20 != null && s.p20 > 0 && s.listings >= MIN_LISTINGS)
    .map((s) => { const t = Date.parse(s.t); return { t, y: Math.log(s.p20!), sold: s.sold, block: blockOf(t) }; });
  const end = pts.at(-1)?.t ?? 0;
  type Pt = (typeof pts)[number];
  const byWeek = new Map<number, Pt[]>();
  for (const p of pts) { const w = Math.floor((end - p.t) / WEEK); const l = byWeek.get(w) ?? []; l.push(p); byWeek.set(w, l); }

  // Usable weeks, oldest first, each with its samples grouped by block.
  const weeks = [...byWeek].map(([w, l]) => {
    const blocks = new Map<number, Pt[]>();
    for (const p of l) { const b = blocks.get(p.block) ?? []; b.push(p); blocks.set(p.block, b); }
    const full = [...blocks].filter(([, b]) => b.length >= MIN_BLOCK_SAMPLES);
    return { centre: end - (w + 0.5) * WEEK, level: median(l.map((p) => p.y))!, blocks: new Map(full) };
  }).filter((w) => w.blocks.size >= BLOCKS * WEEK_COVERAGE).sort((a, b) => a.centre - b.centre);

  const slope = (i: number) => (weeks[i + 1].level - weeks[i].level) / (weeks[i + 1].centre - weeks[i].centre);
  const levelAt = (t: number) => {
    if (weeks.length < 2) return weeks[0].level;
    let i = 0;
    while (i < weeks.length - 2 && t > weeks[i + 1].centre) i++;
    return weeks[i].level + slope(i) * (t - weeks[i].centre);
  };

  // One vote per week per block: the mean log distance from the item's level.
  const votes: number[][] = Array.from({ length: BLOCKS }, () => []);
  const blocks: Block[] = votes.map((v, block) => {
    let n = 0, sold = 0;
    for (const w of weeks) {
      const l = w.blocks.get(block);
      if (!l) continue;
      v.push(mean(l.map((p) => p.y - levelAt(p.t))));
      n += l.length; sold += l.reduce((s, p) => s + p.sold, 0);
    }
    return { block, label: blockLabel(block), weeks: v.length, samples: n, pct: v.length ? Math.exp(mean(v)) - 1 : null, soldPerWeek: v.length ? sold / v.length : null };
  });
  const blocksReady = blocks.filter((b) => b.weeks >= MIN_WEEKS).length;
  const ready = blocksReady === BLOCKS;
  const trendPerDay = weeks.length >= 2 ? slope(weeks.length - 2) * DAY : 0;
  const out = { ready, weeks: weeks.length, needWeeks: MIN_WEEKS, blocksReady, blocksTotal: BLOCKS, trendPerDay, blocks };
  if (!ready) return { ...out, best: null, note: `${blocksReady}/${BLOCKS} four-hour blocks have ${MIN_WEEKS} weeks of samples (${weeks.length} full week${weeks.length === 1 ? "" : "s"} so far)` };

  // Week-to-week noise pooled over all blocks (a single block has too few weeks to estimate its own).
  const ss = votes.reduce((s, v) => { const m = mean(v); return s + v.reduce((a, x) => a + (x - m) ** 2, 0); }, 0);
  const sd = Math.sqrt(ss / votes.reduce((s, v) => s + v.length - 1, 0));
  const top = votes.map((v, block) => ({ block, v, m: mean(v) })).sort((a, b) => b.m - a.m)[0];
  const clear = top.m >= Math.log(1 + MIN_EDGE) && top.v.every((x) => x > 0) && top.m >= (Z * sd) / Math.sqrt(top.v.length);
  if (!clear) return { ...out, best: null, note: `no four-hour window reliably beats the rest over ${weeks.length} weeks` };
  const b = blocks[top.block];
  const confidence: Confidence = b.weeks >= 4 ? "high" : b.weeks === 3 ? "medium" : "low";
  return {
    ...out, best: { block: b.block, label: b.label, pct: b.pct!, weeks: b.weeks, confidence, soldPerWeek: b.soldPerWeek! },
    note: `${b.label} ran ${(b.pct! * 100).toFixed(1)}% above this item's level in each of ${b.weeks} weeks`,
  };
}

/** Start of the next occurrence of a block (ms), or `now` when it is running. Walks real hours, so DST-safe. */
export function nextWindow(block: number, now: number): number {
  if (blockOf(now) === block) return now;
  let t = Math.ceil(now / HOUR) * HOUR;
  while (blockOf(t) !== block) t += HOUR;
  return t;
}

export type Timing = {
  action: "sell-now" | "hold" | "none"; until: string | null; qty: number;
  gainPct: number | null;                         // expected price at `until` vs now
  netNow: number | null; netThen: number | null;  // copper for qty, after the AH cut
  windowSold: number | null;                      // estimated units sold per window (undercounts)
  confidence: Confidence | null; reason: string;
};

/**
 * Sell now or hold for the best window. The expected price then = price now x (window / current block), times
 * the recent drift when prices are falling. A rising trend is not counted: that would be a forecast (Phase 3).
 * `verdict` is the sell card's verdict: undercut risk and its Hold verdicts outrank the weekly pattern.
 */
export function timingAdvice(p: Profile, current: number | null, qty: number, now: number, verdict: string): Timing {
  const net = (price: number) => Math.floor(price * (1 - ahCut)) * qty;
  const base: Timing = { action: "none", until: null, qty, gainPct: null, netNow: current == null ? null : net(current), netThen: null, windowSold: p.best?.soldPerWeek ?? null, confidence: p.best?.confidence ?? null, reason: "" };
  if (current == null || !p.best) return { ...base, reason: p.best ? "no current price" : p.note };
  if (verdict.startsWith("Sell now, before")) return { ...base, reason: "undercut risk outranks the weekly pattern" };
  const holding = verdict.startsWith("Hold");
  const at = nextWindow(p.best.block, now);
  if (at === now) return holding ? { ...base, reason: "the best weekly window is on now, but the verdict above says hold" } : { ...base, action: "sell-now", gainPct: 0, netThen: base.netNow, reason: "the best weekly window is on now" };
  const here = p.blocks[blockOf(now)].pct ?? 0;
  const drift = Math.exp(Math.min(0, p.trendPerDay) * ((at - now) / DAY));
  const then = current * ((1 + p.best.pct) / (1 + here)) * drift;
  const gainPct = then / current - 1;
  const est = { ...base, gainPct, netThen: net(then) };
  if (gainPct >= MIN_EDGE) return { ...est, action: "hold", until: new Date(at).toISOString(), reason: `that window usually beats the current one${drift < 0.995 ? ", even after the recent price decline" : ""}` };
  if (holding) return { ...est, reason: "the next best window adds under 3%" };
  return { ...est, action: "sell-now", reason: `waiting for ${p.best.label} is worth ${gainPct <= 0 ? "nothing" : "under 3%"}${drift < 0.995 ? " after the recent price decline" : ""}` };
}
