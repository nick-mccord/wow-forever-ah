import { expect, test } from "bun:test";
import { recipeDiff, reagentDelta } from "../lib/recipe-diff";

const r = (reagents: [number, string, number][], q = 1, made = { id: 1, name: "Flask" }) =>
  ({ id: 9, name: "Flask of the Titans", crafted_item: made, crafted_quantity: { value: q }, reagents: reagents.map(([id, name, quantity]) => ({ reagent: { id, name }, quantity })) });

test("quantity changes, swaps and yield", () => {
  const before = r([[8846, "Gromsblood", 30], [8956, "Stonescale Oil", 10], [18256, "Imbued Vial", 1]]);
  const after = r([[8846, "Gromsblood", 20], [8956, "Stonescale Oil", 6], [8925, "Crystal Vial", 1]], 2);
  expect(recipeDiff(before, after)).toEqual(["Gromsblood 30→20", "Stonescale Oil 10→6", "Imbued Vial ×1 removed", "Crystal Vial ×1 added", "yield 1→2"]);
  expect(reagentDelta(before, after)).toBe(-14);
});
test("identical recipes have no diff; reagent order doesn't matter", () => {
  expect(recipeDiff(r([[1, "A", 2], [2, "B", 3]]), r([[2, "B", 3], [1, "A", 2]]))).toEqual([]);
});
