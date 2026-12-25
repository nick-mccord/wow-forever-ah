// Candidate page v2: GearScore (TacoTip formula), item-level resolution order, talent-tree layout from
// static-forever-us talent trees, and the icon URL allowlist used by the icon proxy.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { gearScore, itemScore } from "../lib/gearscore";
import { getExtLevel, initLevelDb, putExtLevel, resolveItemLevels, wowheadItemLevel, type Level, type LevelDeps } from "../lib/item-level";
import { classSpecs, layoutGroup, layoutTree, treeIdForSpec } from "../lib/talents";
import { applyItemLevels, CHARACTER_SECTIONS, isIconUrl, mapCandidate, type Raw } from "../lib/character";
import { toTooltip } from "../lib/tooltip";

const FX = join(import.meta.dir, "fixtures", "candidate");
const fx = async (name: string) => Bun.file(join(FX, `${name}.json`)).json();
async function rawAll(): Promise<Raw> {
  const raw: Raw = {};
  for (const s of CHARACTER_SECTIONS) raw[s.key] = { status: 200, body: await fx(s.path ? s.path.slice(1).replace("/", "_") : "profile") };
  return raw;
}

describe("itemScore (TacoTip GetItemScore)", () => {
  test("epic under ilvl 100 uses formula C", () => expect(itemScore(4, 66, "HEAD")).toBe(75)); // (66-0.25)/1.6275*1*1.8618
  test("rare uses formula B with the slot modifier", () => {
    expect(itemScore(3, 63, "NECK")).toBe(36); // (63-0.75)/1.8*0.5625*1.8618
    expect(itemScore(3, 63, "TWOHWEAPON")).toBe(128); // two-hander modifier 2.0
  });
  test("legendary scores as epic x1.3; common and poor almost nothing; heirloom fixed at 187.05", () => {
    expect(itemScore(5, 100, "HEAD")).toBe(149); // (100-26)/1.2*1.8618*1.3
    expect(itemScore(1, 60, "HEAD")).toBe(0);
    expect(itemScore(7, 1, "HEAD")).toBe(242); // (187.05-81.375)/0.8125*1.8618
  });
  test("high item levels switch to formula A", () => expect(itemScore(4, 200, "CHEST")).toBe(310));
  test("shirt, unknown slots and negative results are 0", () => {
    expect(itemScore(4, 66, "BODY")).toBe(0);
    expect(itemScore(4, 66, "BAG")).toBe(0);
    expect(itemScore(2, 5, "HEAD")).toBe(0);
  });
});

describe("gearScore (TacoTip GetScore)", () => {
  const it = (slot: string, invType: string, itemLevel: number | null, quality = 4) => ({ slot, invType, itemLevel, quality });
  test("shirt and tabard excluded; unknown levels are listed, not guessed", () => {
    const g = gearScore([it("HEAD", "HEAD", 66), it("SHIRT", "BODY", 1), it("TABARD", "TABARD", 1), it("LEGS", "LEGS", null)]);
    expect(g).toEqual({ score: 75, scored: 1, slots: 2, unknown: ["LEGS"] });
  });
  test("a two-hander alone counts double; with an off-hand (Titan's Grip) both weapons are halved", () => {
    expect(gearScore([it("MAIN_HAND", "TWOHWEAPON", 63, 3)]).score).toBe(128);
    expect(gearScore([it("MAIN_HAND", "TWOHWEAPON", 63, 3), it("OFF_HAND", "TWOHWEAPON", 63, 3)]).score).toBe(128);
  });
  test("hunter weights: ranged x5.3224, melee x0.3164", () => {
    const items = [it("RANGED", "RANGEDRIGHT", 66), it("MAIN_HAND", "TWOHWEAPON", 66)];
    const r = itemScore(4, 66, "RANGEDRIGHT"), m = itemScore(4, 66, "TWOHWEAPON");
    expect(gearScore(items).score).toBe(r + m);
    expect(gearScore(items, true).score).toBe(Math.floor(r * 5.3224 + m * 0.3164));
  });
});

describe("item level resolution", () => {
  const deps = (over: Partial<LevelDeps> = {}) => {
    const calls: string[] = [], stored = new Map<number, Level>();
    const d: LevelDeps = {
      app: (id) => (id === 1 ? 63 : null),
      cached: (id) => (id === 2 ? { level: 60, source: "classic-era" } : id === 3 ? null : undefined),
      blizzard: async (id) => { calls.push(`b${id}`); return id === 4 ? { level: 65, source: "blizzard" } : null; },
      wowhead: async (id) => { calls.push(`w${id}`); return id === 5 ? 75 : null; },
      store: (id, l) => stored.set(id, l),
      ...over,
    };
    return { d, calls, stored };
  };
  test("app table, then cache, then Blizzard, then Wowhead; misses are cached as null", async () => {
    const { d, calls, stored } = deps();
    const r = await resolveItemLevels([1, 2, 3, 4, 5, 6, 6, 0, -1], d);
    expect(Object.fromEntries(r)).toEqual({ 1: { level: 63, source: "app" }, 2: { level: 60, source: "classic-era" }, 3: null, 4: { level: 65, source: "blizzard" }, 5: { level: 75, source: "wowhead" }, 6: null });
    expect(calls).toEqual(["b4", "b5", "w5", "b6", "w6"]); // 1-3 never touch the network, 6 asked once
    expect([...stored.keys()]).toEqual([4, 5, 6]);
  });
  test("a transient error leaves the item unknown and caches nothing", async () => {
    const { d, stored } = deps({ blizzard: async () => { throw new Error("HTTP 503"); } });
    expect((await resolveItemLevels([7], d)).get(7)).toBeNull();
    expect(stored.size).toBe(0);
  });
  test("Blizzard's item record carries the level (toTooltip keeps it)", async () => {
    expect(toTooltip(await fx("item-990406"))?.level).toBe(65);
  });
  test("Wowhead tooltip parse keeps only the number", () => {
    expect(wowheadItemLevel({ tooltip: '<b class="q4">X</b><span class="q"><br>Item Level <!--ilvl-->75</span>' })).toBe(75);
    expect(wowheadItemLevel({ tooltip: "<b>no level</b>" })).toBeNull();
    expect(wowheadItemLevel(null)).toBeNull();
    expect(wowheadItemLevel({ tooltip: 75 })).toBeNull();
  });
  test("ext cache round-trips levels and misses", () => {
    const db = new Database(":memory:");
    initLevelDb(db);
    expect(getExtLevel(db, 9)).toBeUndefined();
    putExtLevel(db, 9, { level: 75, source: "wowhead" });
    putExtLevel(db, 10, null);
    expect(getExtLevel(db, 9)).toEqual({ level: 75, source: "wowhead" });
    expect(getExtLevel(db, 10)).toBeNull();
  });
  test("applying levels to the fixture equipment fills the summary; the rest stay counted as unknown", async () => {
    const c = mapCandidate("testy-testerson", await rawAll(), () => null);
    expect(c.itemLevel).toMatchObject({ avg: null, known: 0, slots: 16, gearScore: 0 });
    const lv = new Map<number, Level>(c.equipment.filter((e) => e.slot !== "LEGS").map((e) => [e.id, { level: 65, source: "blizzard" }]));
    applyItemLevels(c, lv);
    expect(c.itemLevel).toMatchObject({ avg: 65, known: 15, slots: 16, unknownSlots: ["LEGS"] });
    expect(c.itemLevel.gearScore).toBeGreaterThan(0);
    expect(c.equipment.find((e) => e.slot === "HEAD")).toMatchObject({ itemLevel: 65, levelSource: "blizzard" });
  });
});

describe("talent layout (static-forever-us trees)", () => {
  const load = async () => {
    const index = await fx("talent-tree-index");
    const trees = new Map<number, any>([[237, await fx("talent-tree-1112-237")], [8, await fx("talent-tree-1112-8")], [6, await fx("talent-tree-1112-6")]]);
    const c = mapCandidate("testy-testerson", await rawAll(), () => null);
    return { index, trees, c };
  };
  test("index: spec -> tree id, and the class's specs in game order", async () => {
    const { index } = await load();
    expect(treeIdForSpec(index, 237)).toBe(1112);
    expect(treeIdForSpec(index, 999999)).toBeNull();
    expect(classSpecs(index, 6).map((s) => s.name)).toEqual(["Arcane", "Fire", "Frost"]);
  });
  test("active group: every spent talent lands on the grid with its rank; points add up", async () => {
    const { index, trees, c } = await load();
    const g = c.talents.find((x) => x.active)!;
    const laid = layoutGroup(g, classSpecs(index, 237), trees);
    expect(laid.map((t) => `${t.name} ${t.points}`)).toEqual(["Arcane 21", "Fire 30", "Frost 0"]);
    for (const t of laid) {
      expect(t.unplaced).toEqual([]);
      expect(t.nodes.reduce((a, n) => a + n.rank, 0)).toBe(t.points);
      expect(t.cols).toBe(4);
      for (const n of t.nodes) { expect(n.row).toBeGreaterThanOrEqual(1); expect(n.col).toBeLessThanOrEqual(4); }
    }
    const arc = laid[0];
    expect(arc.nodes.find((n) => n.name === "Arcane Concentration")).toMatchObject({ row: 2, col: 3, rank: 5, maxRank: 5, spellId: 11213, next: null });
    expect(arc.nodes.find((n) => n.name === "Arcane Concentration")!.description).toContain("10% chance");
    expect(arc.rows).toBe(7);
  });
  test("inactive group: the tree it spent nothing in still shows, unspent", async () => {
    const { index, trees, c } = await load();
    const laid = layoutGroup(c.talents.find((x) => !x.active)!, classSpecs(index, 237), trees);
    expect(laid.map((t) => `${t.name} ${t.points}`)).toEqual(["Arcane 0", "Fire 11", "Frost 40"]);
    expect(laid[0].nodes.every((n) => n.rank === 0)).toBe(true);
    expect(laid[0].nodes[0].description).toBeTruthy(); // rank-1 text for unspent talents
  });
  test("a partial rank carries the next rank's text; a chosen talent missing from the tree is kept as unplaced", async () => {
    const { trees } = await load();
    const t = layoutTree(trees.get(237), "Arcane", 237, 3, new Map([[135340, { rank: 2, name: "Arcane Concentration", description: "4%" }], [1, { rank: 1, name: "Ghost", description: "?" }]]));
    expect(t.nodes.find((n) => n.talentId === 135340)).toMatchObject({ rank: 2 });
    expect(t.nodes.find((n) => n.talentId === 135340)!.next).toContain("6% chance");
    expect(t.unplaced).toEqual([{ rank: 1, name: "Ghost", description: "?" }]);
  });
});

describe("isIconUrl (icon proxy allowlist)", () => {
  test("only render.worldofwarcraft.com icon jpgs", () => {
    expect(isIconUrl("https://render.worldofwarcraft.com/forever-us/icons/56/136116.jpg")).toBe(true);
    expect(isIconUrl("https://render.worldofwarcraft.com/classic1x-us/icons/56/inv_helmet_08.jpg")).toBe(true);
    for (const bad of [
      "http://render.worldofwarcraft.com/forever-us/icons/56/1.jpg",
      "https://render.worldofwarcraft.com.evil.example/forever-us/icons/56/1.jpg",
      "https://evil.example/forever-us/icons/56/1.jpg",
      "https://render.worldofwarcraft.com:444/forever-us/icons/56/1.jpg",
      "https://u:p@render.worldofwarcraft.com/forever-us/icons/56/1.jpg",
      "https://render.worldofwarcraft.com/forever-us/character/1234/56/1000001-avatar.jpg",
      "https://render.worldofwarcraft.com/forever-us/icons/56/1.png",
      "https://render.worldofwarcraft.com/forever-us/icons/56/1.jpg?x=1",
      "https://render.worldofwarcraft.com/forever-us/icons/56/../../x.jpg",
      "not a url",
    ]) expect(isIconUrl(bad)).toBe(false);
  });
});
