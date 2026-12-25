-- ForeverAH: posting price rule. A line-for-line mirror of lib/addon-suggest.ts in the tracker; both are checked
-- against SuggestCases.lua (bun test there, /fah selftest here). Change one, change the other.
--   1. Undercut the lowest current buyout per unit by 1 copper.
--   2. If that lowest listing is a dip (under dipRatio x the 7-day median), hold at the median instead.
--   3. No listings now: the 7-day median, else the latest p20.
--   4. Never below vendor: the floor is the price that nets vendor sell after the AH cut, ceil(vendor / (1 - cut)).
local _, ns = ...

local function pos(x)
  return x ~= nil and x > 0
end

-- a = { lowest, median7, p20, vendor, cut, dipRatio }. Returns price (copper per unit, or nil) and a code:
-- "undercut", "dip-hold", "median", "p20", "vendor-floor" or "none".
function ns.SuggestPrice(a)
  local cut = a.cut or ns.Data().cut or 0.05
  local dip = a.dipRatio or ns.Data().dipRatio or 0.7
  local base, code = 0, "none"
  if pos(a.lowest) then
    if pos(a.median7) and a.lowest < a.median7 * dip then
      base, code = a.median7, "dip-hold"
    else
      base, code = math.max(1, a.lowest - 1), "undercut"
    end
  elseif pos(a.median7) then
    base, code = a.median7, "median"
  elseif pos(a.p20) then
    base, code = a.p20, "p20"
  end
  local vendor = a.vendor or 0
  local floor = 0
  if vendor > 0 then floor = math.ceil(vendor / (1 - cut)) end
  if base < floor then return floor, "vendor-floor" end
  if code == "none" then return nil, code end
  return base, code
end

-- One-line reason for the panel.
ns.SUGGEST_REASON = {
  ["undercut"] = "1c under the lowest listing",
  ["dip-hold"] = "lowest listing is a dip; holding at the 7-day median",
  ["median"] = "no listings now; 7-day median",
  ["p20"] = "no listings now; last AH price",
  ["vendor-floor"] = "AH would net less than vendor; this is the vendor break-even",
  ["none"] = "no AH or vendor price known",
}
