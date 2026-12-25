-- ForeverAH: the posting rule's test cases, shared by both implementations.
-- test/addon.test.ts in the tracker parses these lines and runs lib/addon-suggest.ts on them; /fah selftest runs
-- Suggest.lua on them in game. Keep one case per line, in this exact shape (cut 0.05, dipRatio 0.7 unless given).
local _, ns = ...

ns.SUGGEST_CASES = {
  { lowest = 1000, median7 = 1100, p20 = 1050, vendor = 10, price = 999, code = "undercut" },
  { lowest = 1, median7 = nil, p20 = nil, vendor = 0, price = 1, code = "undercut" },
  { lowest = 600, median7 = 1000, p20 = 900, vendor = 10, price = 1000, code = "dip-hold" },
  { lowest = 700, median7 = 1000, p20 = 900, vendor = 10, price = 699, code = "undercut" },
  { lowest = 699, median7 = 1000, p20 = 900, vendor = 10, price = 1000, code = "dip-hold" },
  { lowest = nil, median7 = 2500, p20 = 3000, vendor = 10, price = 2500, code = "median" },
  { lowest = nil, median7 = nil, p20 = 3000, vendor = 10, price = 3000, code = "p20" },
  { lowest = nil, median7 = nil, p20 = nil, vendor = 0, price = nil, code = "none" },
  { lowest = nil, median7 = nil, p20 = nil, vendor = 95, price = 100, code = "vendor-floor" },
  { lowest = 50, median7 = 60, p20 = 55, vendor = 95, price = 100, code = "vendor-floor" },
  { lowest = 101, median7 = nil, p20 = nil, vendor = 95, price = 100, code = "undercut" },
  { lowest = 100, median7 = nil, p20 = nil, vendor = 96, price = 102, code = "vendor-floor" },
  { lowest = 650, median7 = 1000, p20 = 900, vendor = 0, price = 649, code = "undercut", dipRatio = 0.6 },
}
