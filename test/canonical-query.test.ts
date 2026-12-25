import { expect, test } from "bun:test";
import { canonicalQuery, QUERY_PARAMS } from "../lib/canonical-query";

const q = (s: string, spec: keyof typeof QUERY_PARAMS) => canonicalQuery(new URL(`http://h/api/x?${s}`), QUERY_PARAMS[spec]).search;

test("unknown params are dropped and known ones come out in a fixed order", () => {
  expect(q("x=1&top=100&minKills=30&zzz=2", "rank")).toBe("?minKills=30&top=100");
  expect(q("top=100&minKills=30", "rank")).toBe(q("minKills=30&top=100&x=9", "rank"));
});

test("top and limit are clamped, numbers normalised", () => {
  expect(q("top=1e9", "rank")).toBe("?top=500");
  expect(q("top=-5", "rank")).toBe("?top=1");
  expect(q("limit=1000000000&minListings=0&minPrice=0", "movers")).toBe("?minListings=0&limit=1000&minPrice=0");
  expect(q("top=100.0", "rank")).toBe(q("top=1e2", "rank"));
  expect(q("days=365", "market")).toBe("?days=90");
  expect(q("top=abc&minKills=Infinity", "rank")).toBe("");
});

test("booleans are 1 or absent, enums come from their list, strings are capped", () => {
  expect(q("skin=1&all=true&grey=0&group=solo&show=bogus&spark=7d", "rank")).toBe("?skin=1&group=solo&spark=7d");
  expect(q("flag=sellnow&vs=prev", "movers")).toBe("?vs=prev&flag=sellnow");
  expect(q("flag=<script>", "movers")).toBe("");
  expect(q(`q=${"a".repeat(500)}`, "crafting")).toBe(`?q=${"a".repeat(60)}`);
});
