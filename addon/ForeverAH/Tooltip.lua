-- ForeverAH: price lines on item tooltips (GameTooltip and ItemRefTooltip, the chat-link tooltip).
local _, ns = ...

local GREY = { 0.7, 0.7, 0.7 }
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

local GOOD = { 0.4, 0.9, 0.4 }

-- First line: where to sell, comparing what the AH nets (after the cut) with the vendor price.
local function recommendLine(tt, p, count, vendorOn)
  local vendor = (vendorOn and p.vendor and p.vendor > 0) and p.vendor or nil
  local ah = (not p.vendorOnly) and p.how ~= "vendor" and p.value or nil
  if ah and (not vendor or ah > vendor) then
    local right = ns.Money(ah)
    if count and count > 1 then right = right .. " |cffaaaaaax" .. count .. "=|r" .. ns.Money(ah * count) end
    if vendor then right = right .. " |cffaaaaaa(vend " .. ns.Money(vendor) .. ")|r" end
    tt:AddDoubleLine("Sell: AH", right, GOOD[1], GOOD[2], GOOD[3], 1, 1, 1)
  elseif vendor then
    local right = ns.Money(vendor)
    if count and count > 1 then right = right .. " |cffaaaaaax" .. count .. "=|r" .. ns.Money(vendor * count) end
    -- p.value is floored at vendor, so show what the AH would actually net: p20 after the cut.
    local cut = (ns.data and ns.data.cut) or 0.05
    if not p.vendorOnly and p.p20 then right = right .. " |cffaaaaaa(AH " .. ns.Money(math.floor(p.p20 * (1 - cut))) .. ")|r" end
    tt:AddDoubleLine("Sell: vendor", right, WARN[1], WARN[2], WARN[3], 1, 1, 1)
  end
end

local function addLines(tt, itemId, count)
  local db = ForeverAHDB or {}
  if db.tooltip == false then return end
  local p = ns.Lookup(itemId)
  if not p then return end
  recommendLine(tt, p, count, db.vendor ~= false)
  if p.vendorOnly then return end
  if p.how == "illiquid" then tt:AddLine("Slow seller: value halved", GREY[1], GREY[2], GREY[3])
  elseif p.how == "suspect" then tt:AddLine("Odd listings: valued at vendor", WARN[1], WARN[2], WARN[3]) end
  if p.p20 then
    local pct = ns.Pct(p.p20, p.median7)
    local right = ns.Money(p.p20)
    if pct then right = right .. " |cffaaaaaa" .. pct .. " 7d|r" end
    tt:AddDoubleLine("AH now", right, GREY[1], GREY[2], GREY[3], 1, 1, 1)
  end
  if p.listings then
    local right = tostring(p.listings)
    if p.soldPerDay and p.soldPerDay > 0 then right = right .. string.format(" |cffaaaaaa~%s/d|r", p.soldPerDay >= 10 and string.format("%d", p.soldPerDay) or string.format("%.1f", p.soldPerDay)) end
    tt:AddDoubleLine("Listed", right, GREY[1], GREY[2], GREY[3], 1, 1, 1)
  end
  if p.anomaly and ns.ANOMALY_TEXT[p.anomaly] then
    tt:AddLine(ns.ANOMALY_TEXT[p.anomaly], WARN[1], WARN[2], WARN[3])
  end
  local age = ns.DataAge()
  if age then tt:AddLine("ForeverAH: " .. age .. " old", 0.5, 0.5, 0.5) end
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
