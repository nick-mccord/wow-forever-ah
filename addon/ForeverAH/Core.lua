-- ForeverAH: start-up, events, settings and the /fah slash command.
local ADDON, ns = ...
local AH = ns.AH

local DEFAULTS = { tooltip = true, panel = true, vendor = true }

local f = CreateFrame("Frame")

local function onEvent(_, event, arg1)
  if event == "ADDON_LOADED" and arg1 == ADDON then
    ForeverAHDB = ForeverAHDB or {}
    for k, v in pairs(DEFAULTS) do
      if ForeverAHDB[k] == nil then ForeverAHDB[k] = v end
    end
    ns.HookTooltips()
    if AH.UILoaded() then ns.CreatePanel() end
  elseif event == "ADDON_LOADED" and arg1 == AH.UI_ADDON then
    ns.CreatePanel()
  elseif event == AH.EVENT_SHOW then
    ns.CreatePanel()
    ns.RefreshPanel()
  elseif event == AH.EVENT_CLOSED then
    ns.ForgetLive()
  elseif event == AH.EVENT_SELL_SLOT then
    ns.RefreshPanel()
  elseif event == AH.EVENT_RESULTS then
    ns.OnResults()
  end
end

f:RegisterEvent("ADDON_LOADED")
for _, e in ipairs({ AH.EVENT_SHOW, AH.EVENT_CLOSED, AH.EVENT_SELL_SLOT, AH.EVENT_RESULTS }) do
  -- pcall: an event this client doesn't know would otherwise stop the whole file loading.
  pcall(f.RegisterEvent, f, e)
end
f:SetScript("OnEvent", onEvent)

-- Runs the shared posting cases (SuggestCases.lua) through Suggest.lua.
local function selfTest()
  local fails = 0
  for i, c in ipairs(ns.SUGGEST_CASES or {}) do
    local price, code = ns.SuggestPrice({
      lowest = c.lowest, median7 = c.median7, p20 = c.p20, vendor = c.vendor, cut = c.cut or 0.05, dipRatio = c.dipRatio or 0.7,
    })
    if price ~= c.price or code ~= c.code then
      fails = fails + 1
      ns.Print(string.format("case %d: got %s %s, want %s %s", i, tostring(price), code, tostring(c.price), c.code))
    end
  end
  ns.Print(string.format("selftest: %d cases, %d failed", #(ns.SUGGEST_CASES or {}), fails))
end

local function toggle(key, label)
  ForeverAHDB[key] = not ForeverAHDB[key]
  ns.Print(label .. " " .. (ForeverAHDB[key] and "on" or "off"))
  ns.RefreshPanel()
end

local function status()
  local d = ns.Data()
  local age = ns.DataAge()
  if age then
    ns.Print(string.format("prices %s old (%s), %d items.", age, d.asOf or "?", d.count or 0))
  else
    ns.Print("no price data loaded (Data.lua missing). Download a fresh copy from the guild site.")
  end
  if age and time() - (d.updated or 0) > 3 * 86400 then
    ns.Print("that's stale: grab the fresh zip from the guild site (rebuilt hourly), or run ForeverAH-Updater to keep it fresh.")
  end
end

SLASH_FOREVERAH1 = "/fah"
SLASH_FOREVERAH2 = "/foreverah"
SlashCmdList.FOREVERAH = function(msg)
  local cmd = (msg or ""):lower():match("^%s*(%S*)")
  if cmd == "tooltip" then toggle("tooltip", "tooltip prices")
  elseif cmd == "panel" then toggle("panel", "posting panel")
  elseif cmd == "vendor" then toggle("vendor", "vendor price line")
  elseif cmd == "age" or cmd == "status" then status()
  elseif cmd == "selftest" then selfTest()
  else
    ns.Print("commands:")
    ns.Print("  /fah age - how old the built-in prices are")
    ns.Print("  /fah tooltip - prices on item tooltips on/off (" .. (ForeverAHDB.tooltip and "on" or "off") .. ")")
    ns.Print("  /fah panel - posting helper at the AH on/off (" .. (ForeverAHDB.panel and "on" or "off") .. ")")
    ns.Print("  /fah vendor - vendor price line on/off (" .. (ForeverAHDB.vendor and "on" or "off") .. ")")
    ns.Print("  /fah selftest - check the posting rule")
    status()
  end
end
