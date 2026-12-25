import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { goneItems } from "../lib/gone";
import { addWatch, ensureWatchSchema, isAlert, loadWatch, pctChange, removeWatch } from "../lib/watch";
import { ensureRunsSchema, listRuns, logRun } from "../lib/runs";
import { Database } from "bun:sqlite";
import { loadRules } from "../lib/recurring";

const mem = () => openDb(":memory:");
const T0 = Date.parse("2026-12-08T00:00:00Z");
const iso = (h: number) => new Date(T0 + h * 3.6e6).toISOString();

function snap(db: ReturnType<typeof mem>, id: number, h: number, kind: string, rows: [number, number, number][]) {
  db.query("INSERT INTO snapshots (id, house_id, kind, fetched_at, market_at, n_auctions) VALUES (?, 1, ?, ?, ?, 0)").run(id, kind, iso(h), iso(h));
  for (const [item, listings, p20] of rows)
    db.query("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, item, listings, listings, p20, p20, p20);
}
const desc = (id: number) => ({ name: `item ${id}`, quality: 1 });

describe("gone", () => {
  test("listed ~24h ago, absent now; sorted by listings x price; thresholds and exclusion", () => {
    const db = mem();
    snap(db, 1, 0, "commodities", [[10, 5, 100], [11, 20, 50], [12, 2, 9999], [13, 6, 100], [14, 8, 100]]);
    snap(db, 2, 12, "commodities", [[10, 5, 100], [13, 6, 100], [14, 8, 100]]);
    snap(db, 3, 25, "commodities", [[10, 5, 100], [13, 0, 0], [99, 4, 5]]); // 11 + 12 absent; 13 zero listings; 14 absent
    const rows = goneItems(db, 1, { hours: 24, minListings: 3, describe: desc });
    expect(rows.map((r) => r.item_id)).toEqual([11, 14, 13]); // 1000, 800, 600; 12 under minListings; 10 still listed
    expect(rows[0]).toEqual({ item_id: 11, name: "item 11", quality: 1, lastListings: 20, lastPrice: 50, lastSeenAt: iso(0) });
    const ex = goneItems(db, 1, { hours: 24, minListings: 3, describe: desc, exclude: (id) => id === 11 });
    expect(ex.map((r) => r.item_id)).toEqual([14, 13]);
  });
  test("a single snapshot (nothing earlier to compare against) gives nothing", () => {
    const db = mem();
    snap(db, 1, 0, "items", [[1, 5, 10]]);
    expect(goneItems(db, 1, { hours: 24, minListings: 3, describe: desc })).toEqual([]);
  });
});

describe("watch", () => {
  test("upsert keeps added_at, updates note/target; delete reports removal", () => {
    const db = mem(); ensureWatchSchema(db);
    addWatch(db, { item_id: 5, note: "a", target: 100 });
    const first = loadWatch(db)[0];
    addWatch(db, { item_id: 5, note: "b" });
    const rows = loadWatch(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ item_id: 5, note: "b", target: null, added_at: first.added_at });
    expect(removeWatch(db, 5)).toBe(true);
    expect(removeWatch(db, 5)).toBe(false);
  });
  test("validation", () => {
    const db = mem(); ensureWatchSchema(db);
    expect(() => addWatch(db, { item_id: 0 })).toThrow();
    expect(() => addWatch(db, { item_id: 1.5 })).toThrow();
    expect(() => addWatch(db, { item_id: 1, target: -1 })).toThrow();
    expect(() => addWatch(db, { item_id: 1, target: 1.5 })).toThrow();
  });
  test("alert and pct", () => {
    expect(isAlert(100, 100)).toBe(true);
    expect(isAlert(100, 99)).toBe(false);
    expect(isAlert(null, 500)).toBe(false);
    expect(isAlert(100, null)).toBe(false);
    expect(pctChange(110, 100)).toBeCloseTo(10);
    expect(pctChange(110, null)).toBeNull();
    expect(pctChange(null, 100)).toBeNull();
  });
});

describe("runs", () => {
  const base = { source: "Defias Pillager", kind: "mob", minutes: 30, kills: 60, loot: [{ item_id: 1, count: 6 }, { item_id: 2, count: 3 }] };
  test("logRun stores a row, recomputes drops and pace across runs", () => {
    const db = mem();
    const r1 = logRun(db, base);
    expect(r1).toEqual({ source: "Defias Pillager", runs: 1, kills: 60, minutes: 30, perHour: 120, items: 2 });
    const r2 = logRun(db, { ...base, minutes: 90, kills: 60, loot: [{ item_id: 1, count: 6 }, { item_id: 1, count: 6 }] });
    expect(r2).toMatchObject({ runs: 2, kills: 120, minutes: 120, perHour: 60, items: 2 });
    const d = db.query("SELECT item_id, drop_rate, sample_size FROM drops WHERE source = ? AND origin = 'own-log' ORDER BY item_id").all(base.source);
    expect(d).toEqual([{ item_id: 1, drop_rate: 18 / 120, sample_size: 120 }, { item_id: 2, drop_rate: 3 / 120, sample_size: 120 }]);
    expect((db.query("SELECT per_hour FROM pace WHERE source = ?").get(base.source) as any).per_hour).toBe(60);
    const rows = listRuns(db, base.source);
    expect(rows.map((r) => r.minutes)).toEqual([90, 30]); // newest first
    expect(rows[1].loot).toEqual([{ item_id: 1, count: 6 }, { item_id: 2, count: 3 }]);
    expect(listRuns(db, "nope")).toEqual([]);
  });
  test("validation", () => {
    const db = mem(); ensureRunsSchema(db);
    for (const bad of [{ minutes: 0 }, { minutes: -1 }, { kills: 0 }, { kills: 1.5 }, { source: " " }, { kind: "x" },
      { loot: [{ item_id: 1, count: 0 }] }, { loot: [{ item_id: 1, count: 1.5 }] }, { loot: [{ item_id: 0, count: 1 }] }, { loot: "x" as any }])
      expect(() => logRun(db, { ...base, ...bad })).toThrow();
    expect(db.query("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 });
  });
  test("jsonl is appended and a pre-table jsonl is imported once", () => {
    const dir = mkdtempSync(join(tmpdir(), "runs-"));
    try {
      const jsonl = join(dir, "runs.jsonl");
      writeFileSync(jsonl, JSON.stringify({ at: "2026-01-01T00:00:00Z", source: "X", zone: null, kind: "mob", minutes: 10, kills: 10, loot: { "7": 5 } }) + "\n");
      const db = mem();
      const r = logRun(db, { source: "X", kind: "mob", minutes: 10, kills: 10, loot: [{ item_id: 7, count: 5 }] }, { jsonl });
      expect(r).toMatchObject({ runs: 2, kills: 20, minutes: 20 }); // the old line counts, as it did in the CLI
      const lines = readFileSync(jsonl, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatchObject({ source: "X", loot: { "7": 5 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("CLI parity: bun log-run.ts prints the legacy line, fills runs, drops, pace and jsonl", () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-"));
    try {
      const dbp = join(dir, "t.sqlite");
      openDb(dbp).close();
      const run = (kills: string) => Bun.spawnSync(["bun", join(import.meta.dir, "..", "log-run.ts"), "--source", "Parity Mob", "--minutes", "20", "--kills", kills, "--loot", "5:2,5:1,6:4"], { env: { ...process.env, AH_DB: dbp } });
      expect(run("40").stdout.toString().trim()).toBe("Parity Mob: 1 run(s), 40 kills in 20 min, 2 distinct items logged");
      expect(run("20").stdout.toString().trim()).toBe("Parity Mob: 2 run(s), 60 kills in 40 min, 2 distinct items logged");
      const db = openDb(dbp);
      expect(db.query("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 2 });
      expect((db.query("SELECT per_hour FROM pace WHERE source = 'Parity Mob'").get() as any).per_hour).toBe(90);
      expect((db.query("SELECT drop_rate FROM drops WHERE source = 'Parity Mob' AND item_id = 5").get() as any).drop_rate).toBeCloseTo(6 / 60);
      expect(readFileSync(join(dir, "runs.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("recurring rules from notes", () => {
  test("an unparsable until= date leaves the series open-ended instead of throwing", () => {
    const db = new Database(":memory:");
    const events = [{ id: 1, starts_at: "2026-01-06T15:00:00.000Z", ends_at: null, kind: "maintenance", title: "Reset", notes: "recur=weekly until=2026-13-45", approximate: 0 }];
    expect(loadRules(db, events)).toEqual([{ eventId: 1, freq: "weekly", until: null }]);
  });
});
