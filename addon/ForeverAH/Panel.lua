-- ForeverAH: the posting helper, a small panel beside the auction house's Auctions tab.
-- It suggests a price and can fill Blizzard's bid/buyout boxes. It never posts: the player clicks Create Auction.
local _, ns = ...
local AH = ns.AH

local panel
local live = {}           -- itemId -> result of the last rescan (AH.ReadResults), this AH visit only
local pending, pendingUntil -- the item a rescan is waiting on, and until when results count
local current = {}        -- what the panel shows now: itemId, name, price, code

local function vendorOf(itemId, p)
  if p and p.vendor and p.vendor > 0 then return p.vendor end
  if GetItemInfo and itemId then
    local sell = select(11, GetItemInfo(itemId))
    if sell and sell > 0 then return sell end
  end
  return 0
end

-- The suggestion for the item in the sell slot, from live rescan results when there are some, else Data.lua.
function ns.CurrentSuggestion(item)
  local p = ns.Lookup(item.itemId)
  local rec = (p and not p.vendorOnly) and p or nil
  local scan = live[item.itemId]
  local lowest, source
  if scan then
    lowest, source = scan.lowest, "live"
  elseif rec then
    lowest, source = rec.min, "data"
  end
  local price, code = ns.SuggestPrice({
    lowest = lowest,
    median7 = rec and rec.median7,
    p20 = rec and rec.p20,
    vendor = vendorOf(item.itemId, p),
  })
  return { price = price, code = code, lowest = lowest, source = source, scan = scan, rec = rec }
end

local function setText(fs, text)
  fs:SetText(text or "")
end

function ns.RefreshPanel()
  if not panel then return end
  local db = ForeverAHDB or {}
  local item = AH.GetSellItem()
  if db.panel == false or not item or not item.itemId then
    panel:Hide()
    return
  end
  local s = ns.CurrentSuggestion(item)
  current = { itemId = item.itemId, name = item.name, price = s.price, code = s.code }
  setText(panel.item, item.name)
  if s.price then
    setText(panel.price, "Suggested: " .. ns.Money(s.price) .. " each")
  else
    setText(panel.price, "Suggested: no price")
  end
  setText(panel.reason, ns.SUGGEST_REASON[s.code] or "")
  local lowestText
  if s.source == "live" then
    if s.lowest then
      lowestText = "Lowest now: " .. ns.Money(s.lowest) .. " (rescan, " .. s.scan.seen .. " of " .. s.scan.total .. " listings)"
    else
      lowestText = "Lowest now: none with a buyout (rescan)"
    end
  elseif s.lowest then
    lowestText = "Lowest: " .. ns.Money(s.lowest) .. " (data, " .. (ns.DataAge() or "?") .. " old)"
  else
    lowestText = "Lowest: not listed in the last scan"
  end
  if s.rec and s.rec.median7 then lowestText = lowestText .. "\n7-day median: " .. ns.Money(s.rec.median7) end
  setText(panel.lowest, lowestText)
  if s.price then panel.use:Enable() else panel.use:Disable() end
  panel:Show()
end

local function onUse()
  if not current.price then return end
  if not AH.SetPostPrices(current.price, current.price) then
    ns.Print("couldn't find the price boxes on this client; type the price in by hand.")
  end
end

local function onRescan()
  if not current.itemId or not current.name then return end
  if not AH.CanQuery() then
    setText(panel.status, "AH is busy; try again in a moment.")
    return
  end
  if AH.QueryItem(current.name) then
    pending, pendingUntil = current.itemId, GetTime() + 5
    setText(panel.status, "Searching…")
  end
end

-- Results can arrive in several AUCTION_ITEM_LIST_UPDATE events as item info loads; keep the latest for a few seconds.
function ns.OnResults()
  if not pending then return end
  if GetTime() > pendingUntil then pending = nil return end
  live[pending] = AH.ReadResults(pending)
  if panel then panel.status:SetText("") end
  ns.RefreshPanel()
end

function ns.ForgetLive()
  live, pending = {}, nil
end

local function button(parent, label, width)
  local b = CreateFrame("Button", nil, parent, "UIPanelButtonTemplate")
  b:SetSize(width, 22)
  b:SetText(label)
  return b
end

function ns.CreatePanel()
  if panel or not AH.UILoaded() then return end
  local template = BackdropTemplateMixin and "BackdropTemplate" or nil
  panel = CreateFrame("Frame", "ForeverAHPanel", AH.SellTabFrame(), template)
  panel:SetSize(240, 170)
  panel:SetPoint("TOPLEFT", AH.MainFrame(), "TOPRIGHT", -2, -12)
  if panel.SetBackdrop then
    panel:SetBackdrop({
      bgFile = "Interface\\Tooltips\\UI-Tooltip-Background",
      edgeFile = "Interface\\Tooltips\\UI-Tooltip-Border",
      tile = true, tileSize = 16, edgeSize = 16,
      insets = { left = 4, right = 4, top = 4, bottom = 4 },
    })
    panel:SetBackdropColor(0, 0, 0, 0.85)
  end
  local title = panel:CreateFontString(nil, "OVERLAY", "GameFontNormal")
  title:SetPoint("TOPLEFT", 10, -10)
  title:SetText("ForeverAH")
  panel.item = panel:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  panel.item:SetPoint("TOPLEFT", title, "BOTTOMLEFT", 0, -6)
  panel.item:SetWidth(220)
  panel.item:SetJustifyH("LEFT")
  panel.price = panel:CreateFontString(nil, "OVERLAY", "GameFontHighlight")
  panel.price:SetPoint("TOPLEFT", panel.item, "BOTTOMLEFT", 0, -6)
  panel.reason = panel:CreateFontString(nil, "OVERLAY", "GameFontDisableSmall")
  panel.reason:SetPoint("TOPLEFT", panel.price, "BOTTOMLEFT", 0, -3)
  panel.reason:SetWidth(220)
  panel.reason:SetJustifyH("LEFT")
  panel.lowest = panel:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  panel.lowest:SetPoint("TOPLEFT", panel.reason, "BOTTOMLEFT", 0, -6)
  panel.lowest:SetWidth(220)
  panel.lowest:SetJustifyH("LEFT")
  panel.use = button(panel, "Use suggested", 110)
  panel.use:SetPoint("BOTTOMLEFT", 8, 8)
  panel.use:SetScript("OnClick", onUse)
  panel.rescan = button(panel, "Rescan", 80)
  panel.rescan:SetPoint("LEFT", panel.use, "RIGHT", 6, 0)
  panel.rescan:SetScript("OnClick", onRescan)
  panel.status = panel:CreateFontString(nil, "OVERLAY", "GameFontDisableSmall")
  panel.status:SetPoint("BOTTOMLEFT", panel.use, "TOPLEFT", 2, 4)
  -- Grey out Rescan while the server's search throttle is on (reads CanSendAuctionQuery only; never searches by itself).
  local elapsed = 0
  panel:SetScript("OnUpdate", function(_, dt)
    elapsed = elapsed + dt
    if elapsed < 0.25 then return end
    elapsed = 0
    if AH.CanQuery() then panel.rescan:Enable() else panel.rescan:Disable() end
  end)
  panel:Hide()
end
