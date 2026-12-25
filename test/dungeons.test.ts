import { describe, expect, test } from "bun:test";
import { openDb } from "../lib/db";
import { loadPricing, rank } from "../lib/rank";
import { ensureRunsSchema } from "../lib/runs";
import {
  DEFAULT_TRASH, TRASH_MAX, TRASH_MIN, assignMob, clearMinutes, dungeonClears, dungeonUnitValue, ensureDungeonSchema,
  perHourOf, putBinding, runsEstimate, setClearTime, shareOf, trashPerClear, bindingOfItem, bindingOfTooltipLine,
} from "../lib/dungeons";

const H = 113;

describe("trash count estimate", () => {
  test("runs = median boss corpse count, needs two sampled bosses", () => {
    expect(runsEstimate([8, 9, 10])).toBe(9);
    expect(runsEstimate([6, 10])).toBe(8);
    expect(runsEstimate([0, 9])).toBeNull();
    expect(runsEstimate([])).toBeNull();
  });
  test("corpses ÷ runs, rounded to 0.1 and clamped", () => {
    expect(trashPerClear(59, 9)).toBe(6.6);
    expect(trashPerClear(1, 9)).toBe(TRASH_MIN);
    expect(trashPerClear(5000, 2)).toBe(TRASH_MAX);
  });
  test("no runs estimate or no corpses: the default", () => {
    expect(trashPerClear(40, null)).toBe(DEFAULT_TRASH);
    expect(trashPerClear(0, 9)).toBe(DEFAULT_TRASH);
  });
});

describe("group split", () => {
  test("solo keeps everything; 5-man shares items and coin five ways", () => {
    expect(shareOf(123, "solo")).toBe(1);
    expect(shareOf(123, "5man")).toBe(0.2);
    expect(shareOf(0, "5man")).toBe(0.2);
    expect(shareOf(0, "5man", false)).toBe(1);
    expect(shareOf(0, "5man", true)).toBe(0.2);
  });
});

describe("clear time priority", () => {
  const def = { minutes: 45 };
  test("logged runs beat an entered time, which beats the assumed default", () => {
    expect(clearMinutes(def, { runs: 2, minutes: 70 }, 30)).toEqual({ minutes: 35, source: "logged" });
    expect(clearMinutes(def, { runs: 0, minutes: 0 }, 30)).toEqual({ minutes: 30, source: "entered" });
    expect(clearMinutes(def, null, null)).toEqual({ minutes: 45, source: "assumed" });
  });
  test("gold/hour = per clear × 60 / minutes", () => {
    expect(perHourOf(100_000, 30)).toBe(200_000);
    expect(perHourOf(100_000, 90)).toBeCloseTo(66_666.67, 1);
    expect(perHourOf(100_000, 0)).toBe(0);
  });
});

describe("binding parse", () => {
  test("API preview_item.binding.type and tooltip first line", () => {
    expect(bindingOfItem({ preview_item: { binding: { type: "ON_ACQUIRE" } } })).toBe("ON_ACQUIRE");
    expect(bindingOfItem({ preview_item: {} })).toBe("NONE");
    expect(bindingOfTooltipLine("Binds when picked up")).toBe("ON_ACQUIRE");
    expect(bindingOfTooltipLine("Binds when equipped")).toBe("ON_EQUIP");
    expect(bindingOfTooltipLine("Two-Hand")).toBe("NONE");
  });
});

describe("mob assignment", () => {
  test("zone + name pattern, boss aliases, and zoneless npc ids", () => {
    expect(assignMob("Skeletal Guardian (10390)", "Stratholme")).toEqual({ key: "strat-ud", boss: null });
    expect(assignMob("Crimson Conjuror (10419)", "Stratholme")).toEqual({ key: "strat-live", boss: null });
    expect(assignMob("Ras Frostwhisper (10508)", "Scholomance")).toEqual({ key: "scholo", boss: "Ras Frostwhisperer|Ras Frostwhisper" });
    expect(assignMob("Anvilrage Guardsman (8891)", null)).toEqual({ key: "brd", boss: null });
    expect(assignMob("Shadowforge Digger (4846)", "Badlands")).toBeNull();
    expect(assignMob("Blackhand Veteran (9819)", "Blackrock Spire")?.key).toBe("ubrs");
    expect(assignMob("Spire Spiderling (10375)", "Blackrock Spire")?.key).toBe("lbrs");
  });
});

/** A tiny Stratholme (Undead): two sampled bosses (10 corpses each), one trash mob on 50 corpses, priced items. */
function seedDungeon() {
  const db = openDb(":memory:");
  ensureDungeonSchema(db);
  ensureRunsSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS item_source (item_id INTEGER NOT NULL, kind TEXT NOT NULL, boss TEXT, instance TEXT, instance_kind TEXT,
      pct REAL, kills INTEGER, confidence TEXT NOT NULL, origin TEXT NOT NULL, via TEXT)`);
  const t = "2026-12-20T00:00:00.000Z";
  const { id } = db.prepare("INSERT INTO snapshots (house_id, kind, fetched_at, market_at, n_auctions) VALUES (?, 'items', ?, ?, 1) RETURNING id").get(H, t, t) as { id: number };
  const item = db.prepare("INSERT INTO items (item_id, name, vendor_sell, quality, item_class, item_level) VALUES (?, ?, ?, 2, 'Trade Goods', 58)");
  const price = db.prepare("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit, sold_est) VALUES (?, ?, 10, 50, ?, ?, ?, 1000)");
  item.run(1, "Runecloth", 100); price.run(id, 1, 10_000, 10_000, 10_000);         // tradeable, AH 1g -> 0.95g
  item.run(2, "Bound Sword", 5_000); price.run(id, 2, 1_000_000, 1_000_000, 1_000_000); // BoP: vendor 50s only
  const drop = db.prepare("INSERT INTO drops (source, source_kind, zone, item_id, drop_rate, sample_size, origin, observed) VALUES (?, 'mob', 'Stratholme', ?, ?, ?, 'droptables', ?)");
  drop.run("Baron Rivendare (10440)", 0, 1, 10, 10);      // coin 1c per kill
  drop.run("Ramstein the Gorger (10439)", 0, 1, 10, 10);
  drop.run("Skeletal Guardian (10390)", 1, 0.5, 50, 25);  // 50 corpses / 10 runs = 5 per clear, 0.5 cloth each
  db.prepare("INSERT INTO item_source VALUES (2, 'boss', 'Baron Rivendare', 'Stratholme', 'dungeon', 50, 20, 'forever', 'foreverdb', NULL)").run();
  putBinding(db, 2, "ON_ACQUIRE", "api");
  putBinding(db, 1, "NONE", "api");
  return db;
}

describe("dungeon clears", () => {
  test("solo: bosses once, trash count × per kill, BoP at vendor", () => {
    const db = seedDungeon();
    const p = loadPricing(db, H);
    const d = dungeonClears(db, p, { group: "solo", only: ["strat-ud"] })[0];
    expect(d.runsEstimate).toBe(10);
    expect(d.trash[0]).toMatchObject({ source: "Skeletal Guardian (10390)", count: 5 });
    // Boss: 0.5 × 5000 (vendor, BoP) + 1c coin from drops (Baron) ; Ramstein: 1c coin. Trash: 5 × 0.5 × 9500.
    expect(d.totals.boss).toBeCloseTo(2500 + 1 + 1, 6);
    expect(d.totals.trash).toBeCloseTo(23_750, 6);
    expect(d.perClear).toBeCloseTo(26_252, 6);
    expect(d.bopExcluded.map((x) => x.name)).toEqual(["Bound Sword"]);
    expect(d.clearSource).toBe("assumed");
    expect(d.perHour).toBeCloseTo((26_252 * 60) / 45, 6);
  });
  test("5-man divides items and coin by five", () => {
    const db = seedDungeon();
    const d = dungeonClears(db, loadPricing(db, H), { group: "5man", only: ["strat-ud"] })[0];
    expect(d.perClear).toBeCloseTo((2500 + 23_750) / 5 + 2 / 5, 6);
  });
  test("an entered clear time drives gold/hour; logged runs override it", () => {
    const db = seedDungeon();
    setClearTime(db, "strat-ud", 30);
    let d = dungeonClears(db, loadPricing(db, H), { group: "solo", only: ["strat-ud"] })[0];
    expect(d).toMatchObject({ minutes: 30, clearSource: "entered" });
    expect(d.perHour).toBeCloseTo(d.perClear * 2, 6);
    db.prepare("INSERT INTO runs (at, source, zone, kind, minutes, kills, loot_json) VALUES ('x', 'strat-ud', NULL, 'dungeon', 40, 60, '{}')").run();
    d = dungeonClears(db, loadPricing(db, H), { group: "solo", only: ["strat-ud"] })[0];
    expect(d).toMatchObject({ minutes: 40, clearSource: "logged" });
    expect(setClearTime(db, "strat-ud", null).minutes).toBeNull();
    expect(() => setClearTime(db, "nowhere", 30)).toThrow("unknown dungeon");
    expect(() => setClearTime(db, "strat-ud", 9999)).toThrow();
  });
  test("rank(): the clear is a dungeon row and its mobs are not ranked on their own", () => {
    const db = seedDungeon();
    const rows = rank(db, { houseId: H, minKills: 0, all: true }).rows;
    expect(rows.some((r) => r.kind === "dungeon" && r.source === "Stratholme (Undead)")).toBe(true);
    expect(rows.some((r) => r.source === "Skeletal Guardian (10390)")).toBe(false);
    const withMobs = rank(db, { houseId: H, minKills: 0, all: true, dungeonMobs: true }).rows;
    expect(withMobs.some((r) => r.source === "Skeletal Guardian (10390)")).toBe(true);
    expect(rank(db, { houseId: H, minKills: 0, all: true, dungeons: false }).rows.some((r) => r.kind === "dungeon")).toBe(false);
  });
  test("BoP rule: vendor only, and unknown binding values as tradeable", () => {
    const db = seedDungeon();
    const p = loadPricing(db, H);
    expect(dungeonUnitValue(p, 2, 1, "ON_ACQUIRE")).toMatchObject({ v: 5_000, how: "bop" });
    expect(dungeonUnitValue(p, 2, 1, undefined).v).toBeCloseTo(950_000, 6);
    expect(dungeonUnitValue(p, 2, 1, "ON_EQUIP").v).toBeCloseTo(950_000, 6);
  });
});
