import { expect, test } from "bun:test";
import { tooltipDiff, wordDiff, suffixOnlyRename } from "../lib/item-diff";

const tip = (name: string, lines: string[], sell: number | null = 100, quality = 1) => ({ id: 1, name, quality, sell, lines: lines.map((t) => ({ t })) });

test("elixir duration change reads as the changed words only", () => {
  const d = tooltipDiff(tip("Elixir of the Mongoose", ["Use: Increases Agility by 25. Lasts for 30 min. (3 Sec Cooldown)"]), tip("Elixir of the Mongoose", ["Use: Increases Agility by 25. Lasts for 1 hour. (3 Sec Cooldown)"]));
  expect(d).toEqual(["Use: … for 30 min. → 1 hour. (3 …"]);
});
test("stat, sell price and quality changes; identical tooltips are []", () => {
  expect(tooltipDiff(tip("Helm", ["+12 Stamina"], 100), tip("Helm", ["+15 Stamina"], 200, 2))).toEqual(["quality Common → Uncommon", "+12 Stamina → +15 Stamina", "sell 1s → 2s"]);
  expect(tooltipDiff(tip("Helm", ["a", "b"]), tip("Helm", ["a", "b"]))).toEqual([]);
});
test("random-suffix re-rolls are not changes", () => {
  expect(suffixOnlyRename("Abjurer's Bands of the Owl", "Abjurer's Bands of Frozen Wrath")).toBe(true);
  expect(tooltipDiff(tip("Monk's Staff of the Owl", ["+5 Intellect"]), tip("Monk's Staff of the Bear", ["+5 Strength"]))).toEqual([]);
  expect(suffixOnlyRename("Flask of the Titans", "Flask of the Titans")).toBe(false);
});
test("wordDiff edge: change at start", () => {
  expect(wordDiff("20 min left", "30 min left")).toBe("20 → 30 min …");
});
