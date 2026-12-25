-- ForeverAH: shared helpers. Price lookup from Data.lua, money formatting, small string helpers.
local _, ns = ...

-- Field positions in a Data.lua row (lib/addon-export.ts writes them in this order).
local F_VALUE, F_HOW, F_MIN, F_P20, F_MEDIAN7, F_LISTINGS, F_SOLD, F_ANOMALY, F_VENDOR = 1, 2, 3, 4, 5, 6, 7, 8, 9

ns.HOW = { [0] = "vendor", [1] = "ah", [2] = "illiquid", [3] = "suspect" }
ns.ANOMALY = { [1] = "spike", [2] = "dip", [3] = "thin", [4] = "buyout", [5] = "shift" }

-- Plain-words explanation of each anomaly kind (rules: lib/anomaly.ts in the tracker).
ns.ANOMALY_TEXT = {
  spike = "Spike: well above its 7-day median, valued at the median",
  dip = "Dip: well below its 7-day median",
  thin = "Thin market: few listings, valued at the median",
  buyout = "Buyout in progress: listings vanishing, price rising",
  shift = "New price level: high for 2h+, valued at it",
}

local function emptyData()
  return { updated = nil, items = {}, count = 0, cut = 0.05, dipRatio = 0.7 }
end

function ns.Data()
  return ns.data or emptyData()
end

-- Price record for an item id, or nil. Fields: value, how, min, p20, median7, listings, soldPerDay, anomaly, vendor.
function ns.Lookup(itemId)
  if not itemId then return nil end
  local row = ns.Data().items[itemId]
  if row == nil then return nil end
  if type(row) == "number" then
    return { vendor = row, vendorOnly = true }
  end
  return {
    value = row[F_VALUE],
    how = ns.HOW[row[F_HOW] or 0] or "vendor",
    min = row[F_MIN],
    p20 = row[F_P20],
    median7 = row[F_MEDIAN7],
    listings = row[F_LISTINGS],
    soldPerDay = row[F_SOLD],
    anomaly = ns.ANOMALY[row[F_ANOMALY] or 0],
    vendor = row[F_VENDOR] or 0,
  }
end

function ns.ItemIdFromLink(link)
  if type(link) ~= "string" then return nil end
  local id = link:match("item:(%d+)")
  return id and tonumber(id) or nil
end

-- "1g 2s 3c" with coin colours; zero units are left out ("5s", "1g 3c"). Rounds to whole copper.
function ns.Money(copper)
  if not copper then return "?" end
  copper = math.floor(copper + 0.5)
  if copper <= 0 then return "|cffeda55f0c|r" end
  local g = math.floor(copper / 10000)
  local s = math.floor(copper / 100) % 100
  local c = copper % 100
  local parts = {}
  if g > 0 then parts[#parts + 1] = string.format("|cffffd700%dg|r", g) end
  if s > 0 then parts[#parts + 1] = string.format("|cffc7c7cf%ds|r", s) end
  if c > 0 then parts[#parts + 1] = string.format("|cffeda55f%dc|r", c) end
  return table.concat(parts, " ")
end

-- "+12%" / "-30%"; nil when either side is missing.
function ns.Pct(now, base)
  if not now or not base or base <= 0 then return nil end
  local p = (now - base) / base * 100
  if p >= 0 then
    return string.format("+%d%%", math.floor(p + 0.5))
  end
  return string.format("-%d%%", math.floor(-p + 0.5))
end

-- Age of the price data as "45m", "2h", "3d"; nil when Data.lua is missing.
function ns.DataAge()
  local updated = ns.Data().updated
  if not updated then return nil end
  local secs = time() - updated
  if secs < 0 then secs = 0 end
  if secs < 3600 then return string.format("%dm", math.floor(secs / 60)) end
  if secs < 172800 then return string.format("%dh", math.floor(secs / 3600)) end
  return string.format("%dd", math.floor(secs / 86400))
end

function ns.Print(msg)
  DEFAULT_CHAT_FRAME:AddMessage("|cff33aaffForeverAH|r: " .. tostring(msg))
end
