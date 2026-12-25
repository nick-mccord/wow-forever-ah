// Item sources: parsers against synthetic fixtures in the ForeverDB.net addon file format, the resolver order and
// labels, the sha256-checked download, and the table round trip. No network.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bossNames, mergeForeverDb, parseGearSources, parseLoot, syncForeverDb } from "../lib/foreverdb";
import { describeSource, fromDrop, fromKb, loadItemSources, writeItemSources, type SourceRow } from "../lib/item-source";

const fx = (f: string) => readFileSync(join(import.meta.dir, "fixtures", "foreverdb", f), "utf8");
const loot = parseLoot(fx("Loot.lua"));
const gear = parseGearSources(fx("GearSources.lua"), bossNames(loot));
const all = mergeForeverDb(loot, gear);
const of = (id: number) => all.filter((r) => r.item_id === id);
const row = (p: Partial<SourceRow>): SourceRow => ({ item_id: 1, kind: "boss", boss: "B", instance: "I", instance_kind: "dungeon", pct: null, kills: null, confidence: "forever", origin: "foreverdb", via: null, ...p });

describe("Loot.lua", () => {
  test("boss entries carry rate and the kills it was measured over", () => {
    expect(loot.rows.find((r) => r.item_id === 13001)).toMatchObject({ kind: "boss", boss: "Prior Mudwell", instance: "Saltmarsh Priory", instance_kind: "dungeon", pct: 15, kills: 32, confidence: "forever", origin: "foreverdb" });
  });
  test("an empty kills field (only a seen count) means the rate is not measured in Forever", () => {
    expect(loot.rows.find((r) => r.item_id === 11815)).toMatchObject({ boss: "Warden Ashcroft", pct: 40, kills: null, confidence: "forever" });
  });
  test("trash lines, Classic `c` entries and clue lines", () => {
    expect(loot.rows.find((r) => r.item_id === 16683)).toMatchObject({ kind: "trash", boss: null, instance: "Skyforge Bastion", instance_kind: "raid", pct: null });
    expect(loot.rows.find((r) => r.item_id === 1155)).toMatchObject({ boss: "Captain Brine", instance: "Tidepool Cavern", pct: 7.5, confidence: "classic" });
    expect(loot.rows.find((r) => r.item_id === 942)).toMatchObject({ kind: "other", boss: null, instance: "Bramblecourt", confidence: "clue" });
    expect(loot.rows.find((r) => r.item_id === 11662)).toMatchObject({ kind: "boss", boss: "Mother Thornback", instance: "Bramblecourt", confidence: "clue" });
  });
  test("an entry with an unknown source letter is skipped", () => expect(loot.rows.find((r) => r.item_id === 4306)).toBeUndefined());
  test("unrecognised input yields nothing rather than guesses", () => expect(parseLoot("<html>nope</html>").rows).toEqual([]));
});

describe("GearSources.lua", () => {
  test("ids are base 36 and `~` separates several sources", () => {
    const g = gear.filter((r) => r.item_id === 13001);
    expect(g.map((r) => [r.kind, r.boss])).toEqual([["boss", "Prior Mudwell"], ["other", "Brother Quillon"]]);
    expect(g[0]).toMatchObject({ instance: "Saltmarsh Priory", pct: 15, kills: null });
  });
  test("vendor, quest, instance trash, crafted, chest, world, rare, reputation, pvp", () => {
    expect(gear.find((r) => r.item_id === 18467)).toMatchObject({ kind: "vendor", boss: "Merchant Pell" });
    expect(gear.find((r) => r.item_id === 2580)).toMatchObject({ kind: "quest", boss: "Bounty on the Bog Strider" });
    expect(gear.find((r) => r.item_id === 16683)).toMatchObject({ kind: "trash", instance: "Skyforge Bastion", instance_kind: "raid", confidence: "forever" });
    const kinds = new Set(gear.map((r) => `${r.kind}:${r.via ?? ""}`));
    for (const k of ["crafted:", "other:chest", "other:container", "world:", "rare:", "other:reputation", "other:pvp"]) expect(kinds).toContain(k);
    expect(gear.find((r) => r.boss === "Cinder Imp")).toMatchObject({ kind: "other", instance: "Gloomreach Vault", confidence: "classic" });
    expect(gear.find((r) => r.boss === "Lost Diver")).toMatchObject({ kind: "other", instance: "instance 7199", instance_kind: null, via: "mob" });
  });
  test("an item with an empty source field has no rows", () => expect(of(13198)).toEqual([]));
  test("merging keeps the Loot.lua row (it has the kills) over the GearSources duplicate", () => {
    expect(of(13001).filter((r) => r.boss === "Prior Mudwell")).toHaveLength(1);
    expect(of(13001).find((r) => r.boss === "Prior Mudwell")!.kills).toBe(32);
  });
});

describe("resolver", () => {
  const label = (rows: SourceRow[]) => describeSource(1, rows).label;
  test("labels", () => {
    expect(describeSource(13001, of(13001)).label).toBe("Prior Mudwell · Saltmarsh Priory · 15% (32 kills)");
    expect(describeSource(12930, of(12930)).label).toBe("Prior Mudwell · Saltmarsh Priory · 3.1% (32 kills)");
    expect(describeSource(11815, of(11815)).label).toBe("Warden Ashcroft · Gloomreach Vault · 40% (Classic rate)");
    expect(describeSource(16683, of(16683)).label).toBe("Trash · Skyforge Bastion");
    expect(describeSource(14551, gear.filter((r) => r.item_id === 14551)).label).toBe("Vendor: Quartermaster Oro (Classic data)");
    expect(describeSource(18467, of(18467)).label).toBe("Vendor: Merchant Pell");
    expect(describeSource(1155, of(1155)).label).toBe("Captain Brine · Tidepool Cavern · 7.5% (Classic data)");
    expect(label([row({ kind: "world", boss: null, instance: null, origin: "kb", confidence: "classic" })])).toBe("World drop (Classic data)");
    expect(label([row({ confidence: "clue", boss: null, kind: "other" })])).toBe("I (unconfirmed)");
  });
  test("order: Forever boss with most kills, other Forever, Classic, kb, droptables", () => {
    const rows = [
      row({ origin: "droptables", boss: "drop" }), row({ origin: "kb", confidence: "classic", boss: "kb" }),
      row({ confidence: "classic", boss: "classic" }), row({ kind: "vendor", boss: "vendor" }),
      row({ boss: "few", kills: 2 }), row({ boss: "many", kills: 40 }),
    ];
    const expected = ["many", "few", "vendor", "classic", "kb", "drop"];
    for (let i = 0; i < expected.length; i++) expect(label(rows.filter((r) => !expected.slice(0, i).includes(r.boss!)))).toContain(expected[i]);
  });
  test("a fallback source for the same boss doesn't add a second rate", () => {
    expect(describeSource(1, [row({ kills: 17, pct: 5.9 }), row({ kind: "other", origin: "kb", confidence: "classic", instance: null, pct: 19 })]).detail).toEqual([]);
  });
  test("other sources are listed for the tooltip; unknown items link out", () => {
    const s = describeSource(13001, of(13001));
    expect(s.confidence).toBe("forever");
    expect(s.detail).toEqual(["Drops from Brother Quillon"]);
    const u = describeSource(16686, []);
    expect(u).toMatchObject({ label: "Unknown", confidence: null, detail: [] });
    expect(u.links.map((l) => l.url)).toEqual(["https://foreverdb.net/item/16686", "https://www.wowhead.com/forever/item=16686"]);
  });
});

describe("kb and drop-table fallbacks", () => {
  const kb = (p: object) => fromKb({ item_id: 1, kind: "drop", source_id: 5, name: "Mushgog", zone: "Kalimdor", extra: "rare elite", chance: 2.564, ...p });
  test("kb rows map to kinds and are labelled Classic data", () => {
    expect(kb({})).toMatchObject({ kind: "rare", boss: "Mushgog", instance: "Kalimdor", pct: 2.564, confidence: "classic", origin: "kb" });
    expect(kb({ source_id: 0, name: "World drop", extra: "43 creatures", zone: null })).toMatchObject({ kind: "world", boss: null });
    expect(kb({ extra: "boss" })!.kind).toBe("boss");
    expect(kb({ kind: "quest", name: "Frost Shock and You", zone: "Dire Maul", chance: null })).toMatchObject({ kind: "quest", boss: "Frost Shock and You" });
    expect(describeSource(1, [kb({ kind: "quest", name: "Frost Shock and You", zone: "Dire Maul", chance: null })!]).label).toBe("Quest: Frost Shock and You · Dire Maul (Classic data)");
  });
  test("drop-table rows: rate per kill becomes a percentage, the npc id leaves the name", () => {
    expect(fromDrop({ item_id: 1, source: "Mushgog (11447)", zone: "Feralas", drop_rate: 0.25, sample_size: 8 })).toMatchObject({ kind: "other", boss: "Mushgog", instance: "Feralas", pct: 25, kills: 8, origin: "droptables" });
  });
});

test("the table round trip is idempotent, and a database without the table reads as empty", () => {
  const db = new Database(":memory:");
  expect(loadItemSources(db, [13001]).size).toBe(0);
  writeItemSources(db, all);
  writeItemSources(db, all);
  expect(loadItemSources(db, [13001]).get(13001)).toEqual(of(13001));
  expect((db.query("SELECT COUNT(*) n FROM item_source").get() as { n: number }).n).toBe(all.length);
});

test("downloads are sha256-checked, skipped when unchanged and refused on mismatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wfa-fdb-"));
  const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
  try {
  let body = "-- loot", calls = 0;
  const manifest = () => ({ data: { version: "v1", files: ["Data/Loot.lua", "Data/GearSources.lua"].map((path) => ({ path, url: `downloads/${path}`, sha256: sha("-- loot") })) } });
  const get = async (url: string) => { expect(url.startsWith("https://foreverdb.net/downloads/")).toBe(true); if (url.endsWith(".json")) return new TextEncoder().encode(JSON.stringify(manifest())); calls++; return new TextEncoder().encode(body); };
  expect((await syncForeverDb(dir, get)).downloaded).toBe(2);
  expect((await syncForeverDb(dir, get)).downloaded).toBe(0);
  expect(calls).toBe(2);
  rmSync(join(dir, "Loot.lua"));
  body = "tampered";
  await expect(syncForeverDb(dir, get)).rejects.toThrow(/sha256/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
