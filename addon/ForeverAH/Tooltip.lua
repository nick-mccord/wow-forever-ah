-- ForeverAH: price lines on item tooltips (GameTooltip and ItemRefTooltip, the chat-link tooltip).
local _, ns = ...

local GREY = { 0.7, 0.7, 0.7 }
local GOLD = { 1, 0.82, 0 }
local WARN = { 0.88, 0.69, 0.29 }

-- Stack size when the tooltip is for a bag slot (owner is a ContainerFrameNItemM button), else 1.
local function bagCount(tt)
  local owner = tt:GetOwner()
  if not owner or not owner.GetName or not owner.GetID then return 1 end
  local name = owner:GetName()
  if not name or not name:match("^ContainerFrame%d+Item%d+$") then return 1 end
  local parent = owner:GetParent()
  if not parent or not parent.GetID then return 1 end
  local bag, slot = parent:GetID(), owner:GetID()
  if C_Container and C_Container.GetContainerItemInfo then
    local info = C_Container.GetContainerItemInfo(bag, slot)
    return (info and info.stackCount) or 1
  end
  if GetContainerItemInfo then
    local _, count = GetContainerItemInfo(bag, slot)
    return count or 1
  end
  return 1
end

local function moneyLine(tt, label, copper, count)
  local text = ns.Money(copper)
  if count and count > 1 then
    text = text .. "  |cffaaaaaa(x" .. count .. ": |r" .. ns.Money(copper * count) .. "|cffaaaaaa)|r"
  end
  tt:AddDoubleLine(label, text, GOLD[1], GOLD[2], GOLD[3], 1, 1, 1)
end

local function addLines(tt, itemId, count)
  local db = ForeverAHDB or {}
  if db.tooltip == false then return end
  local p = ns.Lookup(itemId)
  if not p then return end
  if p.vendorOnly then
    if db.vendor ~= false and p.vendor > 0 then moneyLine(tt, "Vendor", p.vendor, count) end
    return
  end
  local label = "Market value"
  if p.how == "vendor" then label = "Market value (vendor)"
  elseif p.how == "illiquid" then label = "Market value (slow seller)"
  elseif p.how == "suspect" then label = "Market value (vendor; odd listings)" end
  moneyLine(tt, label, p.value, count)
  if p.p20 then
    local pct = ns.Pct(p.p20, p.median7)
    local right = ns.Money(p.p20)
    if pct then right = right .. "  |cffaaaaaa(" .. pct .. " vs 7-day)|r" end
    tt:AddDoubleLine("AH now", right, GREY[1], GREY[2], GREY[3], 1, 1, 1)
  end
  if p.listings then
    local right = tostring(p.listings)
    if p.soldPerDay and p.soldPerDay > 0 then right = right .. string.format("  |cffaaaaaa(~%s sold/day)|r", p.soldPerDay >= 10 and string.format("%d", p.soldPerDay) or string.format("%.1f", p.soldPerDay)) end
    tt:AddDoubleLine("Listings now", right, GREY[1], GREY[2], GREY[3], 1, 1, 1)
  end
  if p.anomaly and ns.ANOMALY_TEXT[p.anomaly] then
    tt:AddLine(ns.ANOMALY_TEXT[p.anomaly], WARN[1], WARN[2], WARN[3], true)
  end
  if db.vendor ~= false and p.vendor and p.vendor > 0 then
    tt:AddDoubleLine("Vendor", ns.Money(p.vendor), GREY[1], GREY[2], GREY[3], 1, 1, 1)
  end
  local age = ns.DataAge()
  if age then tt:AddLine("ForeverAH: prices " .. age .. " old", 0.5, 0.5, 0.5) end
end

local function onItem(tt)
  if tt.fahDone then return end
  local _, link = tt:GetItem()
  local itemId = ns.ItemIdFromLink(link)
  if not itemId then return end
  tt.fahDone = true
  addLines(tt, itemId, bagCount(tt))
  tt:Show() -- resize to fit the new lines
end

local function onCleared(tt)
  tt.fahDone = nil
end

-- Classic Era clients have the OnTooltipSetItem script; newer ones replaced it with TooltipDataProcessor. Use
-- whichever this client has (Forever's client is unverified).
function ns.HookTooltips()
  local useProcessor = TooltipDataProcessor and TooltipDataProcessor.AddTooltipPostCall and Enum and Enum.TooltipDataType
    and Enum.TooltipDataType.Item and not (GameTooltip.HasScript and GameTooltip:HasScript("OnTooltipSetItem"))
  if useProcessor then
    if not ns.processorHooked then
      ns.processorHooked = true
      TooltipDataProcessor.AddTooltipPostCall(Enum.TooltipDataType.Item, function(tt)
        if tt == GameTooltip or tt == ItemRefTooltip then onItem(tt) end
      end)
    end
  end
  for _, tt in ipairs({ GameTooltip, ItemRefTooltip }) do
    if tt and not tt.fahHooked then
      tt.fahHooked = true
      if not useProcessor then tt:HookScript("OnTooltipSetItem", onItem) end
      tt:HookScript("OnTooltipCleared", onCleared)
    end
  end
end
