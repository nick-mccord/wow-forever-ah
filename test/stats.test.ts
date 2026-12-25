import { expect, test } from "bun:test";
import { wilson, dropRange, paceRange } from "../lib/stats";

/** Half-width of a range as a share of its point value. */
const spread = (est: number, [lo, hi]: [number, number]) => (hi - lo) / 2 / est;

test("wilson: brackets the estimate, narrows with n, stays in [0,1]", () => {
  const [lo, hi] = wilson(3, 106);
  expect(lo).toBeLessThan(3 / 106); expect(hi).toBeGreaterThan(3 / 106);
  const [lo2, hi2] = wilson(30, 1060);
  expect(hi2 - lo2).toBeLessThan(hi - lo);
  expect(wilson(5, 5)[1]).toBeCloseTo(1, 9); expect(wilson(0, 10)[0]).toBe(0);
  expect(wilson(1, 0)).toEqual([0, 1]);
});
test("dropRange scales the stack-adjusted rate; no counts, no claimed range", () => {
  const [lo, hi] = dropRange(0.06, 3, 100); // 3 corpses, 2 per stack
  expect(lo).toBeLessThan(0.06); expect(hi).toBeGreaterThan(0.06);
  expect(dropRange(0.2, null, null)).toEqual([0.2, 0.2]);
  expect(dropRange(0.2, 5, 3)).toEqual([0.2, 0.2]);
});
test("paceRange: a 10-minute sample is wide, an hour is much tighter", () => {
  const ten = paceRange(12, 10), hour = paceRange(72, 60);
  expect(spread(72, ten)).toBeGreaterThan(0.4);
  expect(spread(72, hour)).toBeLessThan(0.22);
  expect(ten[0]).toBeLessThan(72); expect(ten[1]).toBeGreaterThan(72);
  expect(paceRange(0, 10)[0]).toBe(0);
});
