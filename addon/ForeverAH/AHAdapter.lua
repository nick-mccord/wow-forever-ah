-- ForeverAH: every call into the auction house API lives here, and nowhere else.
-- Written against the Classic Era (1.13-1.15) auction API. WoW: Forever's client API is UNVERIFIED: if anything in
-- the AH breaks there, this is the one file to fix. ForeverAH never posts, bids or buys: there is deliberately no
-- wrapper here for PostAuction/StartAuction/PlaceAuctionBid. Filling the price boxes is the most it does; the player
-- still clicks Blizzard's own Create Auction button.
local _, ns = ...

local AH = {}
ns.AH = AH

-- Blizzard_AuctionUI is load-on-demand; true once its frames exist.
function AH.UILoaded()
  return AuctionFrame ~= nil and AuctionFrameAuctions ~= nil
end

function AH.MainFrame()
  return AuctionFrame
end

-- The "Auctions" (posting) tab's frame, parent of the sell slot.
function AH.SellTabFrame()
  return AuctionFrameAuctions
end

-- Hidden tooltip, used only when GetAuctionSellItemInfo does not return an item id.
local scanTip
local function sellSlotLink()
  if not scanTip then
    scanTip = CreateFrame("GameTooltip", "ForeverAHScanTooltip", UIParent, "GameTooltipTemplate")
  end
  scanTip:SetOwner(UIParent, "ANCHOR_NONE")
  scanTip:ClearLines()
  if not scanTip.SetAuctionSellItem then return nil end
  scanTip:SetAuctionSellItem()
  local _, link = scanTip:GetItem()
  scanTip:Hide()
  return link
end

-- The item in the sell slot: { name, count, itemId, link } or nil when the slot is empty.
function AH.GetSellItem()
  if not GetAuctionSellItemInfo then return nil end
  -- Classic Era: name, texture, count, quality, canUse, price, pricePerUnit, stackCount, totalCount, itemID
  local name, _, count, _, _, _, _, _, _, itemId = GetAuctionSellItemInfo()
  if not name then return nil end
  local link
  if not itemId then
    link = sellSlotLink()
    itemId = ns.ItemIdFromLink(link)
  end
  return { name = name, count = count or 1, itemId = itemId, link = link }
end

-- Stack size being posted (the stack-size box when the UI has one, else the slot's count).
function AH.GetPostStackSize()
  if AuctionsStackSizeEntry and AuctionsStackSizeEntry.GetNumber then
    local n = AuctionsStackSizeEntry:GetNumber()
    if n and n > 0 then return n end
  end
  local item = AH.GetSellItem()
  return (item and item.count) or 1
end

-- True when the posting UI shows prices per stack rather than per unit (Classic Era's price-type dropdown: 1 unit, 2 stack).
local function pricesPerStack()
  return AuctionFrameAuctions ~= nil and AuctionFrameAuctions.priceType == 2
end

-- Fills Blizzard's bid and buyout boxes from per-unit prices. Does NOT post. Returns false if the boxes are missing.
function AH.SetPostPrices(bidPerUnit, buyoutPerUnit)
  if not (StartPrice and BuyoutPrice and MoneyInputFrame_SetCopper) then return false end
  local mult = 1
  if pricesPerStack() then mult = AH.GetPostStackSize() end
  MoneyInputFrame_SetCopper(StartPrice, math.floor(bidPerUnit * mult + 0.5))
  MoneyInputFrame_SetCopper(BuyoutPrice, math.floor(buyoutPerUnit * mult + 0.5))
  return true
end

-- Whether the server will take a search right now (the AH throttles searches).
function AH.CanQuery()
  if not CanSendAuctionQuery then return false end
  local canQuery = CanSendAuctionQuery()
  return canQuery and true or false
end

-- One search for an exact item name, first page only. Call only from a button click.
function AH.QueryItem(name)
  if not (QueryAuctionItems and AH.CanQuery()) then return false end
  -- Cheapest per unit first, when the client supports sorting the list (pcall: sort names vary between clients).
  if SortAuctionClearSort and SortAuctionSetSort then
    pcall(SortAuctionClearSort, "list")
    pcall(SortAuctionSetSort, "list", "unitprice", false)
  end
  -- Classic Era: QueryAuctionItems(text, minLevel, maxLevel, page, usable, rarity, getAll, exactMatch, filterData)
  QueryAuctionItems(name, nil, nil, 0, false, nil, false, true, nil)
  return true
end

-- Reads the current search results for one item id. Returns { lowest, lowestCount, seen, total, own }:
-- lowest = cheapest buyout per unit among other players' listings (nil if none have a buyout).
function AH.ReadResults(itemId)
  local out = { lowest = nil, lowestCount = 0, seen = 0, total = 0, own = 0 }
  if not (GetNumAuctionItems and GetAuctionItemInfo) then return out end
  local batch, total = GetNumAuctionItems("list")
  out.total = total or batch or 0
  local me = UnitName("player")
  for i = 1, (batch or 0) do
    -- name, texture, count, quality, canUse, level, levelColHeader, minBid, minIncrement, buyoutPrice, bidAmount,
    -- highBidder, bidderFullName, owner, ownerFullName, saleStatus, itemId, hasAllInfo
    local name, _, count, _, _, _, _, _, _, buyout, _, _, _, owner, _, _, id = GetAuctionItemInfo("list", i)
    if name and (id == nil or id == itemId) then
      out.seen = out.seen + 1
      if owner ~= nil and owner == me then
        out.own = out.own + 1
      elseif buyout and buyout > 0 and count and count > 0 then
        local unit = buyout / count
        if out.lowest == nil or unit < out.lowest then
          out.lowest = math.floor(unit)
          out.lowestCount = count
        end
      end
    end
  end
  return out
end

-- Event names the rest of the addon listens for (kept here so a renamed event is a one-line fix).
AH.EVENT_SHOW = "AUCTION_HOUSE_SHOW"
AH.EVENT_CLOSED = "AUCTION_HOUSE_CLOSED"
AH.EVENT_SELL_SLOT = "NEW_AUCTION_UPDATE"
AH.EVENT_RESULTS = "AUCTION_ITEM_LIST_UPDATE"
AH.UI_ADDON = "Blizzard_AuctionUI"
