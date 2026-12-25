// Canonical query strings for serve.ts's response cache. Each cached endpoint lists the params it reads and how to
// normalise them; everything else is dropped, numbers are clamped and strings capped. The cache key is built from the
// result and the endpoint computes from the same URL, so junk params (?x=1, ?x=2, ...) can't mint new cache entries
// and huge `top`/`limit` values can't ask for every row.
export type Param = readonly ["bool"] | readonly ["enum", readonly string[]] | readonly ["int" | "num", number, number] | readonly ["str", number];
const B = ["bool"] as const, SPARK = ["enum", ["0", "7d"]] as const;

export const QUERY_PARAMS = {
  rank: { minKills: ["int", 0, 1e6], skin: B, all: B, zone: ["str", 80], group: ["enum", ["solo"]], dungeonMobs: B, grey: B, suspect: B,
    show: ["enum", ["dungeon", "world"]], top: ["int", 1, 500], spark: SPARK },
  movers: { minListings: ["int", 0, 1e6], vs: ["enum", ["prev"]], limit: ["int", 1, 1000], minPrice: ["int", 0, 1e12], grey: B, suspect: B,
    flag: ["enum", ["all", "high", "cheap", "undercut", "thin", "sellnow"]], spark: SPARK },
  crafting: { profession: ["str", 40], minProfit: ["num", -1e12, 1e12], minMargin: ["num", -1e6, 1e6], minSold: ["num", 0, 1e9], incomplete: B,
    q: ["str", 60], top: ["int", 1, 2000], grey: B, suspect: B, spark: SPARK },
  gone: { hours: ["num", 1, 720], minListings: ["int", 0, 1e6], grey: B, suspect: B },
  market: { days: ["int", 1, 90] },
} satisfies Record<string, Record<string, Param>>;

/** A URL with `u`'s path and only `spec`'s params, normalised (booleans "1" or absent, enums from their list, numbers
 *  clamped, ints rounded, strings capped), in spec order. */
export function canonicalQuery(u: URL, spec: Record<string, Param>): URL {
  const out = new URL(u.pathname, "http://canonical");
  for (const [k, p] of Object.entries(spec)) {
    const v = u.searchParams.get(k);
    if (v == null || v === "") continue;
    if (p[0] === "bool") { if (v === "1") out.searchParams.set(k, "1"); }
    else if (p[0] === "enum") { if (p[1].includes(v)) out.searchParams.set(k, v); }
    else if (p[0] === "str") out.searchParams.set(k, v.slice(0, p[1]));
    else {
      const n = Number(v);
      if (v.trim() === "" || !Number.isFinite(n)) continue;
      const c = Math.min(p[2], Math.max(p[1], n));
      out.searchParams.set(k, String(p[0] === "int" ? Math.round(c) : c));
    }
  }
  return out;
}
