import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ensureBossMedianSchema, interpolateMedian, loadMedians, medianBand, MIN_KILLS, saveObservations, type Obs } from "../lib/boss-median";
import { median } from "../lib/stats";
import { parseObservations } from "../lib/wcl";

const obs = (o: Partial<Obs>): Obs => ({ encounterId: 1084, metric: "dps", spec: "Elemental", character: "A B", report: "AAAAAAAA1", fight: 1, amount: 800, rankPercent: 50, durationMs: 200_000, ...o });

describe("interpolateMedian", () => {
  test("linear between the nearest points either side of 50", () => {
    expect(interpolateMedian([{ pct: 40, amount: 800 }, { pct: 60, amount: 1000 }, { pct: 10, amount: 300 }])).toBe(900);
    expect(interpolateMedian([{ pct: 50, amount: 777 }])).toBe(777);
  });
  test("null without a point on each side", () => {
    expect(interpolateMedian([{ pct: 70, amount: 1000 }, { pct: 90, amount: 1200 }])).toBeNull();
    expect(interpolateMedian([])).toBeNull();
  });
});

describe("median", () => {
  test("odd, even, empty", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});

describe("medianBand", () => {
  test("higher is better for dps", () => {
    expect(medianBand(1300, 1000, false)).toBe("great");
    expect(medianBand(1000, 1000, false)).toBe("good");
    expect(medianBand(850, 1000, false)).toBe("fair");
    expect(medianBand(700, 1000, false)).toBe("poor");
    expect(medianBand(null, 1000, false)).toBeNull();
    expect(medianBand(900, null, false)).toBeNull();
  });
  test("lower is better for kill time", () => {
    expect(medianBand(150_000, 200_000, true)).toBe("great");
    expect(medianBand(200_000, 200_000, true)).toBe("good");
    expect(medianBand(240_000, 200_000, true)).toBe("fair");
    expect(medianBand(300_000, 200_000, true)).toBe("poor");
  });
});

describe("store and lookup", () => {
  test("spec-relative amount median, distinct-kill duration median with a floor", () => {
    const db = new Database(":memory:");
    expect(loadMedians(db).amount(1084, "dps", "Elemental")).toBeNull();
    ensureBossMedianSchema(db);
    saveObservations(db, [
      obs({ character: "A B", fight: 1, amount: 800, rankPercent: 40 }),
      obs({ character: "C D", fight: 1, amount: 1000, rankPercent: 60 }), // same kill as A B: one kill for the duration median
      obs({ spec: "Fury", character: "E F", fight: 2, amount: 5000, rankPercent: 45 }),
    ]);
    // re-seeing a parse updates it rather than duplicating
    saveObservations(db, [obs({ character: "A B", fight: 1, amount: 800, rankPercent: 40 })]);
    const m = loadMedians(db);
    expect(m.amount(1084, "dps", "elemental")).toEqual({ median: 900, points: 2 });
    expect(m.amount(1084, "dps", "Fury")).toBeNull(); // only one side of 50
    expect(m.amount(1084, "hps", "Elemental")).toBeNull();
    expect(m.kill(1084)).toBeNull(); // 2 distinct kills < MIN_KILLS
    saveObservations(db, Array.from({ length: MIN_KILLS }, (_, i) => obs({ character: "G H", fight: 10 + i, durationMs: 100_000 + i * 10_000 })));
    expect(loadMedians(db).kill(1084)?.kills).toBe(MIN_KILLS + 2);
  });
});

describe("parseObservations", () => {
  test("reads ranks from an encounterRankings response, skipping incomplete rows", () => {
    const body = { data: { characterData: { character: {
      id: 1,
      e1084_dps: { ranks: [
        { amount: 800, rankPercent: 50, duration: 240000, spec: "Elemental", report: { code: "FkLm4kArWhBHZ86V", fightID: 40 } },
        { amount: 700, rankPercent: null, duration: 1, spec: "Elemental", report: { code: "FkLm4kArWhBHZ86V", fightID: 41 } },
        { amount: 700, rankPercent: 20, spec: "Elemental", report: { code: "bad!", fightID: 42 } },
      ] },
      e3343_hps: { ranks: [{ amount: 300, rankPercent: 10, spec: "Restoration", report: { code: "FkqdCBFPQjrBnNyu", fightID: 3 } }] },
    } } } };
    expect(parseObservations(body, "Testy Testerson")).toEqual([
      { encounterId: 1084, metric: "dps", spec: "Elemental", character: "Testy Testerson", report: "FkLm4kArWhBHZ86V", fight: 40, amount: 800, rankPercent: 50, durationMs: 240000 },
      { encounterId: 3343, metric: "hps", spec: "Restoration", character: "Testy Testerson", report: "FkqdCBFPQjrBnNyu", fight: 3, amount: 300, rankPercent: 10, durationMs: null },
    ]);
  });
});
