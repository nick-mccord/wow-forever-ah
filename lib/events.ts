// Event writes shared by event.ts (CLI) and serve.ts (POST /api/events). Validates kind and times.
import type { Database } from "bun:sqlite";
import { parseWhen } from "./time";

export const EVENT_KINDS = ["raid", "patch", "maintenance", "holiday", "other"] as const;

export type NewEvent = { kind: string; title: string; at: string; ends?: string | null; approximate?: boolean; notes?: string | null; impact?: "none" | "low" | "medium" | "high" | null };

export function addEvent(db: Database, e: NewEvent): number {
  if (!(EVENT_KINDS as readonly string[]).includes(e.kind)) throw new Error(`kind must be one of ${EVENT_KINDS.join(", ")}`);
  const title = String(e.title ?? "").trim();
  if (!title || title.length > 200) throw new Error("title is required (max 200 chars)");
  const starts = parseWhen(String(e.at));
  const ends = e.ends ? parseWhen(String(e.ends)) : null;
  if (ends && ends < starts) throw new Error("ends must be after start");
  const notes = e.notes ? String(e.notes).slice(0, 1000) : null;
  const impact = e.impact && ["none", "low", "medium", "high"].includes(e.impact) ? e.impact : null;
  const r = db.query("INSERT INTO events (starts_at, ends_at, kind, title, notes, approximate, impact, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id")
    .get(starts, ends, e.kind, title, notes, e.approximate ? 1 : 0, impact, new Date().toISOString()) as { id: number };
  return r.id;
}

export function removeEvent(db: Database, id: number): boolean {
  return db.query("DELETE FROM events WHERE id = ?").run(id).changes > 0;
}
