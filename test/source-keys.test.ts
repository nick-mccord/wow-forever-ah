import { describe, expect, test } from "bun:test";
import { openDb } from "../lib/db";
import { resolveMobName, resolveZone, sourceKey, wowheadZone } from "../lib/maps";
import { ensureRunsSchema } from "../lib/runs";
import { migrateSourceKeys, npcIdOfKey, unnamedRenames } from "../lib/source-keys";

describe("name and zone resolution", () => {
  test("dataset name wins, then kb name, else unnamed", () => {
    expect(resolveMobName("Kobold", "Other")).toBe("Kobold");
    expect(resolveMobName(undefined, " Kobold Digger ")).toBe("Kobold Digger");
    expect(resolveMobName("", null)).toBe("unnamed");
  });
  test("a named map wins over the kb zone; continent and unknown maps fall back to kb", () => {
    expect(resolveZone(1429, "Somewhere")).toBe("Elwynn Forest");
    expect(resolveZone(1414, "Ashenvale")).toBe("Ashenvale");
    expect(resolveZone(2521, "Hyjal")).toBe("Hyjal");
    expect(resolveZone(null, "Hyjal")).toBe("Hyjal");
    expect(resolveZone(null, null)).toBeNull();
  });
  test("wowhead zone ids and key", () => {
    expect(wowheadZone(1429)).toBe(12);
    expect(wowheadZone(99999)).toBeNull();
    expect(sourceKey("Boar", 11458)).toBe("Boar (11458)");
    expect(npcIdOfKey("Boar (11458)")).toBe(11458);
    expect(npcIdOfKey("Scarlet Monastery: Cathedral")).toBeNull();
  });
});

describe("unnamed key migration", () => {
  const mk = () => {
    const db = openDb(":memory:"); ensureRunsSchema(db);
    db.query("INSERT INTO drops (source, source_kind, item_id, drop_rate, origin) VALUES ('unnamed (11458)','mob',100,0.5,'own-log')").run();
    db.query("INSERT INTO drops (source, source_kind, item_id, drop_rate, origin) VALUES ('unnamed (11458)','mob',100,0.1,'droptables')").run();
    db.query("INSERT INTO pace (source, per_hour, origin) VALUES ('unnamed (11458)', 90, 'own-log')").run();
    db.query("INSERT INTO pace (source, per_hour, origin) VALUES ('Petty Thief (11458)', 60, 'est')").run();
    db.query("INSERT INTO runs (at, source, kind, minutes, kills, loot_json) VALUES ('2026-12-01','unnamed (11458)','mob',10,20,'{}')").run();
    return db;
  };
  test("own-log drops, pace and runs follow the mob to its new name", () => {
    const db = mk();
    const renames = unnamedRenames(db, new Map([[11458, "Petty Thief"]]));
    expect([...renames]).toEqual([["unnamed (11458)", "Petty Thief (11458)"]]);
    const moved = migrateSourceKeys(db, renames);
    expect(moved).toEqual({ drops: 1, pace: 1, runs: 1 });
    expect(db.query("SELECT origin FROM drops WHERE source = 'Petty Thief (11458)'").all()).toEqual([{ origin: "own-log" }]);
    expect(db.query("SELECT per_hour, origin FROM pace WHERE source = 'Petty Thief (11458)'").all()).toEqual([{ per_hour: 90, origin: "own-log" }]);
    expect((db.query("SELECT COUNT(*) AS n FROM runs WHERE source = 'Petty Thief (11458)'").get() as { n: number }).n).toBe(1);
    expect((db.query("SELECT COUNT(*) AS n FROM pace WHERE source LIKE 'unnamed%'").get() as { n: number }).n).toBe(0);
  });
  test("ids with no known name stay unnamed, and a second run is a no-op", () => {
    const db = mk();
    expect(unnamedRenames(db, new Map()).size).toBe(0);
    migrateSourceKeys(db, unnamedRenames(db, new Map([[11458, "Petty Thief"]])));
    expect(migrateSourceKeys(db, unnamedRenames(db, new Map([[11458, "Petty Thief"]])))).toEqual({ drops: 0, pace: 0, runs: 0 });
  });
});
