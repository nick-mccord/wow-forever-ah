// Feedback from the header button (POST /api/feedback), on both the private and the guild copy. Stored in the
// feedback table; feedback-notify.ts (run on a schedule) prints unsent rows for forwarding to the site owner and marks them.
// The guild copy is otherwise read-only, so this is its only write: text is capped, and submissions are rate-limited
// per visitor and overall (in memory, per process).
import { zone } from "./time";
import type { Database } from "bun:sqlite";

export const MAX_TEXT = 2000;
export const MAX_NAME = 40;
export const PER_VISITOR_HOUR = 5;
export const TOTAL_HOUR = 40;

export function ensureFeedbackSchema(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, copy TEXT NOT NULL, page TEXT, name TEXT, text TEXT NOT NULL, sent_at TEXT)`);
}

// Control characters out (newlines and tabs kept), trimmed, capped.
const clean = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, max);

export type FeedbackInput = { text: string; name: string | null; page: string | null };
export function parseFeedback(body: unknown): FeedbackInput | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const raw = String(b.text ?? "").trim();
  if (raw.length > MAX_TEXT) return { error: `Keep it under ${MAX_TEXT} characters.` };
  const text = clean(b.text, MAX_TEXT);
  if (text.length < 3) return { error: "Write a few words first." };
  const page = clean(b.page, 200);
  return { text, name: clean(b.name, MAX_NAME) || null, page: page.startsWith("#") ? page : null };
}

export function saveFeedback(db: Database, f: FeedbackInput, copy: "private" | "guild", now = new Date()): number {
  ensureFeedbackSchema(db);
  const r = db.query("INSERT INTO feedback (at, copy, page, name, text) VALUES (?, ?, ?, ?, ?)").run(now.toISOString(), copy, f.page, f.name, f.text);
  return Number(r.lastInsertRowid);
}

/** Sliding-window limiter (default one hour): per key and overall. A refused call is not counted. At most
 *  `maxKeys` keys are remembered; past that the least recently seen key is forgotten (it gets a fresh allowance),
 *  so spraying keys can't wipe everyone else's history. serve.ts also uses it for its other per-client limits. */
export function makeLimiter(perKey = PER_VISITOR_HOUR, total = TOTAL_HOUR, windowMs = 3600_000, maxKeys = 5000) {
  const hits = new Map<string, number[]>();
  let all: number[] = [];
  return (key: string, now = Date.now()): boolean => {
    all = all.filter((t) => now - t < windowMs);
    const mine = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    hits.delete(key); // re-inserted below: Map order is the eviction order
    const ok = all.length < total && mine.length < perKey;
    if (ok) { mine.push(now); all.push(now); }
    if (mine.length) hits.set(key, mine);
    while (hits.size > maxKeys) hits.delete(hits.keys().next().value!);
    return ok;
  };
}

export type FeedbackRow = { id: number; at: string; copy: string; page: string | null; name: string | null; text: string };
export function unsent(db: Database, limit = 20): FeedbackRow[] {
  ensureFeedbackSchema(db);
  return db.query("SELECT id, at, copy, page, name, text FROM feedback WHERE sent_at IS NULL ORDER BY id LIMIT ?").all(limit) as FeedbackRow[];
}
export function markSent(db: Database, ids: number[], now = new Date()) {
  if (!ids.length) return;
  db.query(`UPDATE feedback SET sent_at = ? WHERE id IN (${ids.map(() => "?").join(",")})`).run(now.toISOString(), ...ids);
}

/** One plain-text message for a chat notification. */
export function formatDigest(rows: FeedbackRow[]): string {
  const head = `Forever AH feedback (${rows.length} new)`;
  const body = rows.map((r) => {
    const t = new Date(r.at).toLocaleString("en-US", { timeZone: zone(), timeZoneName: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    return `• ${r.name ?? "anonymous"} · ${r.copy === "guild" ? "guild site" : "your copy"} · ${t}${r.page ? ` · ${r.page}` : ""}\n${r.text}`;
  });
  return [head, ...body].join("\n\n");
}
