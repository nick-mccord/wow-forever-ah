// Own-log farming runs: stored per run in the `runs` table (and appended to data/runs.jsonl as a
// plain-text log of what was entered). Drop rates and pace for a source are recomputed from every run logged for it.
import type { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export type RunInput = { source: string; zone?: string | null; kind?: string; minutes: number; kills: number; loot: { item_id: number; count: number }[] };
export type RunResult = { source: string; runs: number; kills: number; minutes: number; perHour: number; items: number };
export const RUN_KINDS = ["mob", "dungeon", "node"] as const;

export function ensureRunsSchema(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source TEXT NOT NULL, zone TEXT, kind TEXT NOT NULL,
    minutes REAL NOT NULL, kills INTEGER NOT NULL, loot_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS runs_source ON runs (source, id)`);
}

/** One-time import of a pre-table data/runs.jsonl, only while the table is empty. */
function importJsonl(db: Database, jsonl: string) {
  if (!existsSync(jsonl) || (db.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n > 0) return;
  const ins = db.prepare("INSERT INTO runs (at, source, zone, kind, minutes, kills, loot_json) VALUES (?, ?, ?, ?, ?, ?, ?)");
  db.transaction(() => {
    for (const l of readFileSync(jsonl, "utf8").split("\n").filter(Boolean)) {
      const r = JSON.parse(l);
      ins.run(r.at, r.source, r.zone ?? null, r.kind ?? "mob", r.minutes, r.kills, JSON.stringify(r.loot ?? {}));
    }
  })();
}

/** Throws on invalid input. */
export function validateRun(r: RunInput): RunInput {
  const source = String(r?.source ?? "").trim();
  if (!source || source.length > 200) throw new Error("source is required (max 200 chars)");
  const minutes = Number(r.minutes), kills = Number(r.kills);
  if (!(minutes > 0) || !Number.isFinite(minutes)) throw new Error("minutes must be > 0");
  if (!Number.isInteger(kills) || kills <= 0) throw new Error("kills must be a positive integer");
  const kind = r.kind ?? "mob";
  if (!(RUN_KINDS as readonly string[]).includes(kind)) throw new Error(`kind must be one of ${RUN_KINDS.join(", ")}`);
  if (!Array.isArray(r.loot)) throw new Error("loot must be an array of {item_id, count}");
  const loot = r.loot.map((l) => {
    if (!Number.isInteger(l?.item_id) || l.item_id <= 0) throw new Error("loot item_id must be a positive integer");
    if (!Number.isInteger(l?.count) || l.count <= 0) throw new Error("loot count must be a positive integer");
    return { item_id: l.item_id, count: l.count };
  });
  return { source, zone: r.zone ? String(r.zone).slice(0, 100) : null, kind, minutes, kills, loot };
}

/** Validates and stores one run. `jsonl` is the text log path (null to skip it, as tests do). */
export function logRun(db: Database, input: RunInput, opts: { jsonl?: string | null } = {}): RunResult {
  const r = validateRun(input);
  ensureRunsSchema(db);
  const jsonl = opts.jsonl ?? null;
  if (jsonl) importJsonl(db, jsonl);
  const lootMap: Record<string, number> = {};
  for (const l of r.loot) lootMap[l.item_id] = (lootMap[l.item_id] ?? 0) + l.count;
  const at = new Date().toISOString();
  let res!: RunResult;
  db.transaction(() => {
    db.query("INSERT INTO runs (at, source, zone, kind, minutes, kills, loot_json) VALUES (?, ?, ?, ?, ?, ?, ?)").run(at, r.source, r.zone ?? null, r.kind!, r.minutes, r.kills, JSON.stringify(lootMap));
    const rows = db.query("SELECT minutes, kills, loot_json FROM runs WHERE source = ?").all(r.source) as { minutes: number; kills: number; loot_json: string }[];
    const kills = rows.reduce((s, x) => s + x.kills, 0), minutes = rows.reduce((s, x) => s + x.minutes, 0);
    const totals: Record<string, number> = {};
    for (const x of rows) for (const [id, n] of Object.entries(JSON.parse(x.loot_json) as Record<string, number>)) totals[id] = (totals[id] ?? 0) + n;
    db.query("DELETE FROM drops WHERE source = ? AND origin = 'own-log'").run(r.source);
    const ins = db.prepare("INSERT INTO drops (source, source_kind, zone, item_id, drop_rate, sample_size, origin) VALUES (?, ?, ?, ?, ?, ?, 'own-log')");
    // drop_rate here is expected count per kill, which is what the ranker multiplies by price.
    for (const [id, n] of Object.entries(totals)) ins.run(r.source, r.kind!, r.zone ?? null, Number(id), n / kills, kills);
    const perHour = +(kills / (minutes / 60)).toFixed(2);
    db.query("INSERT INTO pace (source, per_hour, origin) VALUES (?, ?, 'own-log') ON CONFLICT(source) DO UPDATE SET per_hour = excluded.per_hour, origin = 'own-log'").run(r.source, perHour);
    res = { source: r.source, runs: rows.length, kills, minutes, perHour, items: Object.keys(totals).length };
  })();
  if (jsonl) {
    mkdirSync(dirname(jsonl), { recursive: true });
    appendFileSync(jsonl, JSON.stringify({ at, source: r.source, zone: r.zone ?? null, kind: r.kind, minutes: r.minutes, kills: r.kills, loot: lootMap }) + "\n");
  }
  return res;
}

export function listRuns(db: Database, source: string | null, limit = 50) {
  const rows = (source
    ? db.query("SELECT id, at, source, minutes, kills, loot_json FROM runs WHERE source = ? ORDER BY id DESC LIMIT ?").all(source, limit)
    : db.query("SELECT id, at, source, minutes, kills, loot_json FROM runs ORDER BY id DESC LIMIT ?").all(limit)) as { id: number; at: string; source: string; minutes: number; kills: number; loot_json: string }[];
  return rows.map((r) => ({ id: r.id, at: r.at, source: r.source, minutes: r.minutes, kills: r.kills,
    loot: Object.entries(JSON.parse(r.loot_json) as Record<string, number>).map(([id, count]) => ({ item_id: Number(id), count })) }));
}
