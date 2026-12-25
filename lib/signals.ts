// Sell-verdict decision table (first matching row wins; label = price vs normal, supply = shock status):
//  0. not in the latest snapshot of its kind -> Not listed (the last price is stale)
//  1. label unknown                          -> Not enough history
//  2. price cheap (<= -15%)                  -> Hold — price below normal
//  3. normal price + supply thin             -> Hold — supply thin, price may rise
//  4. supply undercut-risk (normal/high)     -> Sell now, before the undercut
//  5. depth known, qty > 1 day of demand     -> Sell, but split over N days
//  6. price high (>= +15%)                   -> Sell now
//  7. normal + depth known, sold/day > 0     -> Sell now (market absorbs it in a day)
//  8. normal + depth unknown or no sales     -> No strong signal — price is normal
// Confidence: high = 24h baseline + distinct 7d baseline + sold/day known; medium = 24h baseline plus
// one of those; low otherwise. A started event in the last 72h lowers it one step. Evidence: <=4 facts.
// Phase 1 market signals: vs normal, supply shock, market depth, and a one-line sell verdict.
// Pure functions over a list of per-snapshot samples for one item; loaders read them from the DB.
// All windows use market time (snapshots.market_at = Blizzard's Last-Modified), anchored at the
// item's latest sample. The baseline excludes the current sample. None of the thresholds below
// are validated against outcomes yet; they are starting points, stated so they can be argued with.
import type { Database } from "bun:sqlite";
import { median } from "./stats";
import { bucketSamples, itemKind, rawFloor } from "./history";
import { DAY, HOUR, localDate } from "./time";

export const ahCut = 0.05; // assumed Classic 5%, unverified for Forever
export const BAND = 0.15; // +/-15% vs normal = cheap / high
export const MIN_SAMPLES = 3; // baseline samples needed in a window
export const SHOCK_UP = 0.5; // listed quantity +50% vs 24h median
export const SHOCK_DOWN = -0.4; // listed quantity -40%
export const PRICE_REACTED = -0.1; // price already down 10%: the market has absorbed the shock
export const EVENT_WINDOW_H = 72;
// "~24h ago" lookups take the newest snapshot at or before (anchor - span + WINDOW_SLACK_MS). Blizzard's publish
// time wanders by seconds from hour to hour, so the snapshot a day back is often a second or two *after*
// anchor - 24h (live: 12-22 02:32:30 vs 12-21 02:32:31); a strict <= skips it and the window becomes 25h.
export const WINDOW_SLACK_MS = 10 * 60_000;

export type Sample = { t: string; p20: number | null; quantity: number; listings: number; sold: number };
export type EventRow = { id: number; starts_at: string; ends_at: string | null; kind: string; title: string; notes: string | null; approximate: number; impact?: string | null };

const pctTxt = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(0)}%`;

/** Samples strictly before the anchor and within `ms` of it. */
function baseline(samples: Sample[], ms: number): Sample[] {
  const last = samples.at(-1);
  if (!last) return [];
  const a = Date.parse(last.t);
  return samples.filter((s) => { const t = Date.parse(s.t); return t < a && t >= a - ms; });
}

// ---------- vs normal ----------
export type Win = { window: "24h" | "7d"; samples: number; median: number | null; deltaPct: number | null; enough: boolean };
export type VsNormal = { current: number | null; at: string | null; w24: Win; w7d: Win; basis: "24h" | "7d" | null; label: "cheap" | "normal" | "high" | null; deltaPct: number | null; note: string };

export function vsNormal(samples: Sample[]): VsNormal {
  const last = samples.at(-1);
  const current = last?.p20 ?? null;
  const win = (window: "24h" | "7d", ms: number): Win => {
    const b = baseline(samples, ms).map((s) => s.p20).filter((v): v is number => v != null);
    const med = median(b);
    const enough = b.length >= MIN_SAMPLES && med != null && med > 0 && current != null;
    return { window, samples: b.length, median: med, deltaPct: enough ? (current! - med!) / med! : null, enough };
  };
  const w24 = win("24h", DAY), w7d = win("7d", 7 * DAY);
  // 7d is the better baseline once it reaches further back than 24h; until then they hold the same samples.
  const basisWin = w7d.enough && w7d.samples > w24.samples ? w7d : w24.enough ? w24 : null;
  if (current == null) return { current, at: last?.t ?? null, w24, w7d, basis: null, label: null, deltaPct: null, note: "not listed in the latest snapshot" };
  if (!basisWin) return { current, at: last!.t, w24, w7d, basis: null, label: null, deltaPct: null, note: `not enough history (${w24.samples} earlier snapshot(s) in 24h, need ${MIN_SAMPLES})` };
  const d = basisWin.deltaPct!;
  const label = d <= -BAND ? "cheap" : d >= BAND ? "high" : "normal";
  return { current, at: last!.t, w24, w7d, basis: basisWin.window, label, deltaPct: d, note: `p20 ${pctTxt(d)} vs ${basisWin.window} median (${basisWin.samples} snapshots)` };
}

// ---------- supply shock ----------
export type Shock = { status: "insufficient" | "undercut-risk" | "adjusting" | "thin" | "normal"; quantity: number | null; medianQty: number | null; qtyDeltaPct: number | null; priceDeltaPct: number | null; samples: number; note: string };

export function supplyShock(samples: Sample[]): Shock {
  const last = samples.at(-1);
  const b = baseline(samples, DAY);
  const medQ = median(b.map((s) => s.quantity));
  const priceMed = median(b.map((s) => s.p20).filter((v): v is number => v != null));
  if (!last || b.length < MIN_SAMPLES || !medQ) {
    return { status: "insufficient", quantity: last?.quantity ?? null, medianQty: medQ, qtyDeltaPct: null, priceDeltaPct: null, samples: b.length, note: `not enough history (${b.length} earlier snapshot(s) in 24h, need ${MIN_SAMPLES})` };
  }
  const q = (last.quantity - medQ) / medQ;
  const p = last.p20 != null && priceMed ? (last.p20 - priceMed) / priceMed : null;
  const base = { quantity: last.quantity, medianQty: medQ, qtyDeltaPct: q, priceDeltaPct: p, samples: b.length };
  if (q >= SHOCK_UP && (p == null || p > PRICE_REACTED)) return { ...base, status: "undercut-risk", note: `listed quantity ${pctTxt(q)} vs 24h median while price is ${p == null ? "unknown" : pctTxt(p)}: undercut risk` };
  if (q >= SHOCK_UP) return { ...base, status: "adjusting", note: `listed quantity ${pctTxt(q)} vs 24h median; price already ${pctTxt(p!)}` };
  if (q <= SHOCK_DOWN) return { ...base, status: "thin", note: `listed quantity ${pctTxt(q)} vs 24h median: supply thin, price may rise` };
  return { ...base, status: "normal", note: `listed quantity ${pctTxt(q)} vs 24h median` };
}

// ---------- market depth ----------
export type Depth = { enough: boolean; qty: number; spanHours: number; soldPerDay: number | null; daysOfDemand: number | null; splitDays: number | null; postPerDay: number | null; note: string };

/** Demand from sold_est over the last 7 days. sold_est on a sample covers the interval since the previous one. */
export function marketDepth(samples: Sample[], qty: number): Depth {
  const last = samples.at(-1);
  const w = last ? samples.filter((s) => Date.parse(s.t) >= Date.parse(last.t) - 7 * DAY) : [];
  const spanMs = w.length >= 2 ? Date.parse(w.at(-1)!.t) - Date.parse(w[0].t) : 0;
  const spanHours = spanMs / HOUR;
  if (spanMs < DAY) return { enough: false, qty, spanHours, soldPerDay: null, daysOfDemand: null, splitDays: null, postPerDay: null, note: `sales history under 1 day (${spanHours.toFixed(1)}h), depth unknown` };
  const sold = w.slice(1).reduce((s, x) => s + x.sold, 0);
  const perDay = sold / (spanMs / DAY);
  if (perDay <= 0) return { enough: true, qty, spanHours, soldPerDay: 0, daysOfDemand: null, splitDays: null, postPerDay: null, note: `no estimated sales in ${(spanMs / DAY).toFixed(1)} days` };
  const days = qty / perDay;
  const split = Math.max(1, Math.ceil(days));
  const post = Math.ceil(qty / split);
  return { enough: true, qty, spanHours, soldPerDay: perDay, daysOfDemand: days, splitDays: split, postPerDay: post, note: `market sold ~${perDay.toFixed(perDay < 10 ? 1 : 0)}/day; ${qty} is ${days.toFixed(1)} day(s) of demand${split > 1 ? `, post ~${post} per day` : ""}` };
}

// ---------- events ----------
/** Events that started within the last 72h (or start within the next 24h), relative to `now`. */
export function recentEvents(events: EventRow[], now: number): { ev: EventRow; started: boolean; text: string }[] {
  return events.flatMap((ev): { ev: EventRow; started: boolean; text: string }[] => {
    const t = Date.parse(ev.starts_at);
    const d = `${localDate(ev.starts_at)}${ev.approximate ? " (time approximate)" : ""}`;
    if (t <= now && t >= now - EVENT_WINDOW_H * HOUR) return [{ ev, started: true, text: `${ev.kind} "${ev.title}" started ${d}; prices may still be moving` }];
    if (t > now && t <= now + DAY) return [{ ev, started: false, text: `${ev.kind} "${ev.title}" starts ${d}; expect movement` }];
    return [];
  });
}

// ---------- verdict ----------
export type Confidence = "low" | "medium" | "high";
export type Verdict = {
  verdict: "Not listed — none on the AH now" | "Sell now" | "Sell now, before the undercut" | `Sell, but split over ${number} days` | "Hold — price below normal" | "Hold — supply thin, price may rise" | "No strong signal — price is normal" | "Not enough history";
  reason: string; netEach: number | null; netTotal: number | null;
  confidence: Confidence; evidence: string[];
};

const CONF: Confidence[] = ["low", "medium", "high"];

export function sellVerdict(vs: VsNormal, shock: Shock, depth: Depth, events: { text: string; started?: boolean }[] = [], listed = true): Verdict {
  if (!listed) {
    // Sold out / delisted: the last sample's price is history, not a market to sell into.
    const last = vs.at ? ` (last seen ${vs.at.slice(0, 16).replace("T", " ")}Z${vs.current != null ? ` at p20 ${vs.current}c` : ""})` : "";
    return { verdict: "Not listed — none on the AH now", reason: `No listings in the latest snapshot${last}; there is no current price to judge a sale against.`, netEach: null, netTotal: null, confidence: "low", evidence: [] };
  }
  const netEach = vs.current != null ? Math.floor(vs.current * (1 - ahCut)) : null;
  const netTotal = netEach != null ? netEach * depth.qty : null;
  const join = (parts: string[]) => parts.filter(Boolean).join("; ");
  // Confidence: 24h baseline enough + a distinct 7d baseline + known sold/day = high.
  const w7 = vs.w7d.enough && vs.w7d.samples > vs.w24.samples;
  let ci = !vs.w24.enough ? 0 : w7 && depth.enough ? 2 : w7 || depth.enough ? 1 : 0;
  const recent = events.filter((e) => e.started !== false);
  if (recent.length) ci = Math.max(0, ci - 1);
  const confidence = CONF[ci];
  const evidence = [
    vs.label != null ? vs.note : "",
    ...events.map((e) => e.text),
    depth.enough ? depth.note : `no sold/day yet: ${depth.note}`,
    shock.status === "insufficient" ? "" : shock.note,
  ].filter(Boolean).slice(0, 4);
  const done = (verdict: Verdict["verdict"], reason: string): Verdict => ({ verdict, reason, netEach, netTotal, confidence, evidence });
  const tail = events.map((e) => e.text);
  if (vs.label == null) return done("Not enough history", join([vs.note, shock.status === "insufficient" ? "" : shock.note, ...tail]));
  if (vs.label === "cheap") return done("Hold — price below normal", join([vs.note, shock.status === "thin" || shock.status === "undercut-risk" ? shock.note : "", ...tail]));
  const priceWhy = vs.label === "high" ? `${vs.note} (above normal)` : `${vs.note} (normal)`;
  const shockWhy = shock.status === "undercut-risk" || shock.status === "adjusting" || shock.status === "thin" ? shock.note : "";
  const reason = join([priceWhy, depth.note, shockWhy, ...tail]);
  const split = depth.enough && depth.splitDays != null && depth.splitDays > 1 ? depth.splitDays : null;
  if (vs.label === "normal" && shock.status === "thin") return done("Hold — supply thin, price may rise", reason);
  if (shock.status === "undercut-risk") return done("Sell now, before the undercut", reason);
  if (split) return done(`Sell, but split over ${split} days`, reason);
  if (vs.label === "high") return done("Sell now", reason);
  // normal price: only sell if depth is known and the market absorbs the quantity (something positive)
  if (depth.enough && depth.soldPerDay != null && depth.soldPerDay > 0) return done("Sell now", reason);
  return done("No strong signal — price is normal", reason);
}

// ---------- loaders ----------
/** Samples for one item at one house since `sinceIso` (market time), from the item's most recent kind. */
export function loadSamples(db: Database, houseId: number, itemId: number, sinceIso: string): Sample[] {
  // Older than the raw floor (retention.ts) the samples come from the 2-hour rollup, one per bucket.
  const kind = itemKind(db, houseId, itemId);
  if (!kind) return [];
  const floor = rawFloor(db);
  const raw = db.query(`SELECT COALESCE(s.market_at, s.fetched_at) AS t, ip.p20_unit AS p20, ip.quantity, ip.listings, ip.sold_est AS sold
    FROM item_prices ip JOIN snapshots s ON s.id = ip.snapshot_id
    WHERE ip.item_id = ? AND s.house_id = ? AND s.kind = ? AND COALESCE(s.market_at, s.fetched_at) >= ? ORDER BY t`).all(itemId, houseId, kind, sinceIso >= floor ? sinceIso : floor) as Sample[];
  return floor && sinceIso < floor ? [...bucketSamples(db, houseId, itemId, kind, sinceIso, floor), ...raw] : raw;
}

/** Whether the item has listings in the latest snapshot of its (most recent) kind. A sold-out item has no
 *  row there, so its last sample is from an older snapshot and must not be read as the current price. */
export function listedNow(db: Database, houseId: number, itemId: number): boolean {
  const r = db.query(`SELECT s.kind, s.id FROM item_prices ip JOIN snapshots s ON s.id = ip.snapshot_id WHERE ip.item_id = ? AND s.house_id = ? AND ip.listings > 0 ORDER BY s.id DESC LIMIT 1`).get(itemId, houseId) as { kind: string; id: number } | null;
  if (!r) return false;
  const latest = db.query("SELECT MAX(id) AS id FROM snapshots WHERE house_id = ? AND kind = ?").get(houseId, r.kind) as { id: number };
  return latest.id === r.id;
}

/** All items' samples for one house since `sinceIso`, keyed by item_id (each item keeps one kind). */
export function loadSamplesBulk(db: Database, houseId: number, sinceIso: string): Map<number, Sample[]> {
  const out = new Map<number, Sample[]>();
  const kindOf = new Map<number, string>();
  const rows = db.query(`SELECT ip.item_id, s.kind, COALESCE(s.market_at, s.fetched_at) AS t, ip.p20_unit AS p20, ip.quantity, ip.listings, ip.sold_est AS sold
    FROM snapshots s JOIN item_prices ip ON ip.snapshot_id = s.id
    WHERE s.house_id = ? AND COALESCE(s.market_at, s.fetched_at) >= ? ORDER BY t`).all(houseId, sinceIso) as (Sample & { item_id: number; kind: string })[];
  for (const { item_id, kind, ...s } of rows) {
    const k = kindOf.get(item_id);
    if (k && k !== kind) continue; // an id in both kinds is rare; keep the first seen
    kindOf.set(item_id, kind);
    const l = out.get(item_id) ?? [];
    l.push(s);
    out.set(item_id, l);
  }
  return out;
}

export function loadEvents(db: Database): EventRow[] {
  return db.query("SELECT id, starts_at, ends_at, kind, title, notes, approximate, impact FROM events ORDER BY starts_at").all() as EventRow[];
}

export type SellReport = { qty: number; vs: VsNormal; shock: Shock; depth: Depth; events: { text: string; started: boolean; id: number }[]; verdict: Verdict; ahCut: number };

/** Everything the "Should I sell?" card needs, for one item and quantity. `now` drives event awareness;
 *  `listed` false (see listedNow) gives the Not listed verdict whatever the history says. */
export function sellReport(samples: Sample[], qty: number, events: EventRow[], now: number, listed = true): SellReport {
  const vs = vsNormal(samples), shock = supplyShock(samples), depth = marketDepth(samples, qty);
  const ev = recentEvents(events, now);
  return { qty, vs, shock, depth, events: ev.map((e) => ({ text: e.text, started: e.started, id: e.ev.id })), verdict: sellVerdict(vs, shock, depth, ev, listed), ahCut };
}

/** Default quantity for the depth input: one stack. Stack sizes are not in the data, so 20 for commodities, 1 for gear. */
export const defaultQty = (kind: string | null | undefined) => (kind === "commodities" ? 20 : 1);
