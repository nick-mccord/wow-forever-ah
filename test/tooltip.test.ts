import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { toTooltip, initTooltipDb, putTooltip, getTooltip, cachedIds } from "../lib/tooltip";
import { tipHtml, tipTarget } from "../web/ui/tooltip.js";
import items from "./fixtures/bnet-items.json";
import { wowheadLines } from "../web/ui/tooltip.js";

const tip = (id: string) => toTooltip((items as any)[id])!;

describe("toTooltip", () => {
  test("armor: binding, slot/type row, armor, base stats then green equip bonuses, req, durability", () => {
    const t = tip("12640");
    expect(t).toMatchObject({ id: 12640, name: "Lionheart Helm", quality: 4, sell: 21894 });
    expect(t.lines.map((l) => l.t)).toEqual(["Binds when equipped", "Head", "565 Armor", "+18 Strength", "+20 Hit", "+28 Critical Strike", "Durability 100 / 100", "Requires Level 56"]);
    expect(t.lines[1].r).toBe("Plate");
    expect(t.lines.filter((l) => l.c === "green").map((l) => l.t)).toEqual(["+20 Hit", "+28 Critical Strike"]);
  });
  test("weapon: damage with speed on the right, then dps", () => {
    const t = tip("12784");
    const d = t.lines.find((l) => l.t.endsWith("Damage"))!;
    expect(d.r).toBe("Speed 3.80");
    expect(t.lines.some((l) => l.t === "(53.8 damage per second)")).toBe(true);
  });
  test("consumable: Use: line is green, no slot row", () => {
    const t = tip("13446");
    expect(t.lines.find((l) => l.t.startsWith("Use:"))?.c).toBe("green");
    expect(t.lines.some((l) => l.t === "Non-equippable")).toBe(false);
  });
  test("reagent: crafting reagent tag, never throws on sparse or junk input", () => {
    expect(tip("14047").lines.at(-1)).toEqual({ t: "Crafting Reagent", c: "grey" });
    expect(toTooltip(null)).toBeNull();
    expect(toTooltip({ id: 5 })).toBeNull();
    expect(toTooltip({ id: 5, name: "X", preview_item: { item: { id: 5 }, name: "X", stats: [null, {}] } })?.lines).toEqual([]);
  });
});

describe("tooltip cache", () => {
  test("hit and miss round-trip", () => {
    const db = new Database(":memory:");
    initTooltipDb(db);
    putTooltip(db, 12640, tip("12640"));
    putTooltip(db, 99, null);
    expect(getTooltip(db, 12640)?.tip?.name).toBe("Lionheart Helm");
    expect(getTooltip(db, 99)).toEqual({ status: "miss", tip: null });
    expect(getTooltip(db, 1)).toBeNull();
    expect([...cachedIds(db)].sort((a, b) => a - b)).toEqual([99, 12640]);
  });
});

describe("hover card", () => {
  test("html escapes, colours by quality and shows AH price or its absence", () => {
    const h = tipHtml({ ...tip("12640"), name: "<b>x</b>", ah: { min: 100000, p20: 120000, listings: 3 } });
    expect(h).toContain('class="tn q4"');
    expect(h).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(h).toContain("3 listed");
    expect(tipHtml({ ...tip("14047"), ah: null })).toContain("Not on the AH now");
  });
  test("target: item links and data-item-tip, nothing else", () => {
    const el = (href: string | null, tipId?: string) => ({ closest: () => ({ getAttribute: () => href, dataset: tipId ? { itemTip: tipId } : {} }) });
    expect(tipTarget(el("#/item/14047"))?.id).toBe(14047);
    expect(tipTarget(el(null, "7078"))?.id).toBe(7078);
    expect(tipTarget(el("#/item/abc"))).toBeNull();
    expect(tipTarget({ closest: () => null })).toBeNull();
  });
});

test("Wowhead tooltip HTML -> plain lines (no markup survives, sell price dropped, effects green)", () => {
  const html = `<table><tr><td><b class="q4">Grimstitch Spaulders</b><br>Item Level 60<br>Binds when equipped<table width="100%"><tr><td>Shoulder</td><th>Leather</th></tr></table>138 Armor<br>Equip: Improves crit by 1%.<br>(2) Set : +1% hit.<br>Sell Price: 2 50 9<script>alert(1)</script></td></tr></table>`;
  const l = wowheadLines(html);
  expect(l.map((x) => x.t)).toEqual(["Grimstitch Spaulders", "Item Level 60", "Binds when equipped", "Shoulder", "138 Armor", "Equip: Improves crit by 1%.", "(2) Set : +1% hit."]);
  expect(l.find((x) => x.t === "Shoulder")?.r).toBe("Leather");
  expect(l.find((x) => x.t.startsWith("Equip"))?.c).toBe("green");
});

test("real Wowhead markup: table rows, comments and entities stay in order", async () => {
  const real = `<table><tr><td><b class="q4">Grim</b><br><table width="100%"><tr><td>Shoulder</td><th><!--sc--><span class="q1">Leather</span></th></tr></table><!--rf--><span><!--amr-->138 Armor</span><br><span>+9 Strength</span><br>+7 Nature Resistance<div class="x">Classes: <a href="/c">Rogue</a></div></td></tr></table><table><tr><td>Requires Level <!--rlvl-->60<br><span class="q2">Equip: A &amp; B.</span></td></tr></table>`;
  expect(wowheadLines(real).map((x) => (x.r ? `${x.t}|${x.r}` : x.t))).toEqual(["Grim", "Shoulder|Leather", "138 Armor", "+9 Strength", "+7 Nature Resistance", "Classes: Rogue", "Requires Level 60", "Equip: A & B."]);
});
