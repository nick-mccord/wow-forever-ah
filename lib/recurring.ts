// Recurring events. A weekly event is stored once (one events row plus an event_recur row, or an
// events row whose notes contain "recur=weekly") and expanded into occurrences on read. Existing
// one-row-per-week series (the 12 "Weekly reset" rows) keep working: they are explicit occurrences,
// collapsed into one `series` entry for display, and never duplicated by an expansion.
// Weekly steps are fixed 7 x 24h in UTC (the US reset is a UTC time), so in a DST zone the local time
// shifts an hour across DST; that is fine for resets and noted here deliberately.
import type { Database } from "bun:sqlite";
import { DAY, HOUR } from "./time";
import { hasTable } from "./db";

export const WEEK = 7 * DAY;
export const RECUR_FREQS = ["weekly"] as const;

export type Ev = { id: number; starts_at: string; ends_at: string | null; kind: string; title: string; notes: string | null; approximate: number; impact?: string | null };
export type Rule = { eventId: number; freq: "weekly"; until: string | null };
export type Occurrence = { eventId: number; starts_at: string; ends_at: string | null; kind: string; title: string; approximate: number; impact?: string | null; recurring: boolean; explicit: boolean };
export type Series = { kind: string; title: string; freq: "weekly"; ids: number[]; first: string; last: string | null; count: number | null; next: string | null; source: "rule" | "rows" };

/** Writer-side schema: one row per recurring event. Idempotent. */
export function ensureRecurSchema(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS event_recur (
    event_id INTEGER PRIMARY KEY,         -- events.id
    freq TEXT NOT NULL CHECK (freq IN ('weekly')),
    until TEXT                            -- ISO UTC, inclusive; null = open-ended
  )`);
}

export function setRecur(db: Database, eventId: number, freq: string, until?: string | null) {
  if (!(RECUR_FREQS as readonly string[]).includes(freq)) throw new Error(`recur must be one of ${RECUR_FREQS.join(", ")}`);
  db.query("INSERT OR REPLACE INTO event_recur (event_id, freq, until) VALUES (?, ?, ?)").run(eventId, freq, until ?? null);
}
export function clearRecur(db: Database, eventId: number) { db.query("DELETE FROM event_recur WHERE event_id = ?").run(eventId); }


/** Rules from event_recur plus any event whose notes say recur=weekly (until=YYYY-MM-DD optional). */
export function loadRules(db: Database, events: Ev[]): Rule[] {
  const rules = new Map<number, Rule>();
  for (const e of events) {
    const m = e.notes?.match(/\brecur\s*[=:]\s*weekly\b/i);
    if (!m) continue;
    const u = e.notes!.match(/\buntil\s*[=:]\s*(\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?)/i);
    // An unparsable date (e.g. month 13) leaves the series open-ended rather than throwing on every read.
    const ms = u ? Date.parse(u[1].length === 10 ? `${u[1]}T23:59:59Z` : u[1]) : NaN;
    rules.set(e.id, { eventId: e.id, freq: "weekly", until: Number.isFinite(ms) ? new Date(ms).toISOString() : null });
  }
  if (hasTable(db, "event_recur"))
    for (const r of db.query("SELECT event_id, freq, until FROM event_recur").all() as { event_id: number; freq: "weekly"; until: string | null }[])
      rules.set(r.event_id, { eventId: r.event_id, freq: r.freq, until: r.until });
  return [...rules.values()];
}

const key = (kind: string, title: string, t: number) => `${kind}|${title}|${Math.round(t / 60000)}`;

/** Every occurrence in [fromMs, toMs]: explicit rows as-is plus expanded rule occurrences, sorted, no duplicates. */
export function expand(events: Ev[], rules: Rule[], fromMs: number, toMs: number): Occurrence[] {
  const byId = new Map(events.map((e) => [e.id, e]));
  const ruled = new Set(rules.map((r) => r.eventId));
  const seen = new Set<string>();
  const out: Occurrence[] = [];
  for (const e of events) {
    const t = Date.parse(e.starts_at);
    seen.add(key(e.kind, e.title, t));
    if (t >= fromMs && t <= toMs)
      out.push({ eventId: e.id, starts_at: e.starts_at, ends_at: e.ends_at, kind: e.kind, title: e.title, approximate: e.approximate, impact: e.impact ?? null, recurring: ruled.has(e.id), explicit: true });
  }
  for (const r of rules) {
    const e = byId.get(r.eventId);
    if (!e) continue;
    const t0 = Date.parse(e.starts_at), dur = e.ends_at ? Date.parse(e.ends_at) - t0 : null;
    const end = Math.min(toMs, r.until ? Date.parse(r.until) : Infinity);
    // First step at or after fromMs (skipping the base row, which is already explicit).
    let n = Math.max(1, Math.ceil((fromMs - t0) / WEEK));
    for (let t = t0 + n * WEEK; t <= end; t = t0 + ++n * WEEK) {
      const k = key(e.kind, e.title, t);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ eventId: e.id, starts_at: new Date(t).toISOString(), ends_at: dur == null ? null : new Date(t + dur).toISOString(), kind: e.kind, title: e.title, approximate: e.approximate, impact: e.impact ?? null, recurring: true, explicit: false });
    }
  }
  return out.sort((a, b) => a.starts_at.localeCompare(b.starts_at));
}

/**
 * Display series: each rule is one series; explicit rows sharing kind + title that are 3+ rows a
 * week apart (within an hour) collapse into one series too. `next` is the first start after `nowMs`.
 */
export function seriesOf(events: Ev[], rules: Rule[], nowMs: number): Series[] {
  const out: Series[] = [];
  const ruled = new Set(rules.map((r) => r.eventId));
  for (const r of rules) {
    const e = events.find((x) => x.id === r.eventId);
    if (!e) continue;
    const t0 = Date.parse(e.starts_at);
    const n = Math.max(0, Math.ceil((nowMs - t0) / WEEK));
    const next = t0 + n * WEEK;
    const count = r.until ? Math.floor((Date.parse(r.until) - t0) / WEEK) + 1 : null;
    out.push({ kind: e.kind, title: e.title, freq: "weekly", ids: [e.id], first: e.starts_at, last: r.until, count,
      next: r.until && next > Date.parse(r.until) ? null : new Date(next).toISOString(), source: "rule" });
  }
  const groups = new Map<string, Ev[]>();
  for (const e of events) {
    if (ruled.has(e.id)) continue;
    const k = `${e.kind}|${e.title}`;
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  for (const g of groups.values()) {
    if (g.length < 3) continue;
    const ts = g.map((e) => Date.parse(e.starts_at)).sort((a, b) => a - b);
    if (!ts.slice(1).every((t, i) => Math.abs(t - ts[i] - WEEK) <= HOUR)) continue;
    const sorted = [...g].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
    const next = sorted.find((e) => Date.parse(e.starts_at) > nowMs);
    out.push({ kind: g[0].kind, title: g[0].title, freq: "weekly", ids: sorted.map((e) => e.id), first: sorted[0].starts_at, last: sorted.at(-1)!.starts_at,
      count: g.length, next: next?.starts_at ?? null, source: "rows" });
  }
  return out.sort((a, b) => (a.next ?? "~").localeCompare(b.next ?? "~"));
}
