// The ForeverAH posting helper's price rule, as a test-only TypeScript reference: addon/ForeverAH/Suggest.lua is the shipped code and a line-for-line mirror; both are
// checked against the one case table in addon/ForeverAH/SuggestCases.lua (test/addon.test.ts here, /fah selftest in game).
//   1. Undercut the lowest current buyout per unit by 1 copper.
//   2. If that lowest listing is a dip (under DIP_RATIO x the 7-day median, lib/anomaly.ts), hold at the median instead.
//   3. No listings now: the 7-day median, else the latest p20.
//   4. Never below vendor: the floor is the price that nets vendor sell after the AH cut, ceil(vendor / (1 - cut)).
import { DIP_RATIO } from "./anomaly";
import { ahCut } from "./signals";

export type SuggestIn = { lowest: number | null; median7: number | null; p20: number | null; vendor: number; cut?: number; dipRatio?: number };
export type SuggestCode = "undercut" | "dip-hold" | "median" | "p20" | "vendor-floor" | "none";
export type Suggestion = { price: number | null; code: SuggestCode };

const pos = (x: number | null | undefined): x is number => x != null && x > 0;

export function suggestPrice(a: SuggestIn): Suggestion {
  const cut = a.cut ?? ahCut, dip = a.dipRatio ?? DIP_RATIO;
  let base = 0, code: SuggestCode = "none";
  if (pos(a.lowest)) {
    if (pos(a.median7) && a.lowest < a.median7 * dip) { base = a.median7; code = "dip-hold"; }
    else { base = Math.max(1, a.lowest - 1); code = "undercut"; }
  } else if (pos(a.median7)) { base = a.median7; code = "median"; }
  else if (pos(a.p20)) { base = a.p20; code = "p20"; }
  const floor = a.vendor > 0 ? Math.ceil(a.vendor / (1 - cut)) : 0;
  if (base < floor) return { price: floor, code: "vendor-floor" };
  return code === "none" ? { price: null, code } : { price: base, code };
}
