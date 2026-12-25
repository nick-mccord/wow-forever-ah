# Competitor research: WoW Forever AH tracker

Researched 2026-12-09 from a few page reads and searches per site. Many sites render client-side or block fetchers, so anything marked "unverified" came from search snippets or third-party descriptions, not the site itself. Sizes: S under half a day, M a day or two, L a week or more.

## 1. Top 15 ideas to adopt, ranked

1. Show "sold per day" and auction count next to every price, and grey out rows below a floor of sales (Umbral Market columns, TSM DBRegionSaleRate / Region Sold Per Day) | analytics | M
2. Per-item "sale rate" (sell-through) as the core liquidity number, shown to 1 decimal so slow sellers stay visible (TSM) | analytics | M
3. Keep two price sources side by side: current min buyout vs a smoothed "market value" (TSM DBMinBuyout vs DBMarket, Umbral buyout vs market value), and flag when they diverge a lot | analytics | S
4. A low-confidence marker: dashed or faded sparkline plus a "few listings" badge when listing count or sales are under a threshold (poe.ninja `lowConfidenceSparkline` and `listingCount` fields; threshold undocumented, pick our own) | ui-ux | S
5. Price history ranges 24h / 7d / 30d / All as a tab strip on the item page, with tap/hover tooltips on the chart (Umbral Market) | ui-ux | S
6. Table sparklines with a plain % change column (7d sparkline in poe.ninja equipment tables; Umbral shows a bare 24h %) | ui-ux | M
7. Sell verdict wording that shows its evidence: "Sell now: 18% above 30d median, sells ~12/day" instead of a bare label (TSM operation thresholds, Auctionator sell tab) | wording | S
8. "Out of stock" opportunity view: items that sell daily but have zero or near-zero listings (Saddlebag Out of Stock Search, Umbral "Include Out-of-Stock" filter) | functionality | M
9. Crafting profit table using Blizzard recipe data: cost of reagents at market vs product price, profit, sale rate, and a "shopping list" of reagents for the top N crafts (Umbral recipes endpoint, Saddlebag shopping list, Auctionator crafting view) | functionality | L
10. Favorites tab and a saved watchlist with last-seen time for unavailable items (Umbral "Favorites", "unavailable items show when last seen") | functionality | S
11. Filters: rarity range, level range, "only below vendor price", ignore varieties/suffix variants (Umbral Exchange Refine panel) | ui-ux | S
12. Item names link to our own item page; icons and tooltips from Wowhead; always add a plain outbound Wowhead link as fallback (Umbral links names to internal pages, icons from Wowhead CDN) | links | S
13. Attribution and API etiquette: if we ever republish anything, "Data by ..." link and a User-Agent naming the tool (Umbral terms, OSRS wiki API rules) | links | S
14. Margin-first flipping columns: buy price, sell price, margin after the 5% AH cut, ROI %, volume (OSRS wiki prices / GE trackers, high-low split) | analytics | M
15. Dense table default sorted by one meaningful column (Umbral sorts by gold on market) with "Show more" instead of paging, and a freshness stamp ("data 23 min old") on every page (Umbral, OSRS timestamps on latest prices) | ui-ux | S

Note on item 14: OSRS GE has per-item buy limits; WoW AH has no buy limit, so the analogue is stack size and listing depth, not a cap.

## 2. Per-site notes

### TradeSkillMaster (TSM)
- Price sources are the vocabulary to copy. DBMinBuyout is the cheapest listing at the last Blizzard API update and does not advance after you buy it. DBMarket is a realm market value built from scan history (the exact formula is not on the support page I read). DBHistorical is a 60-day average of DBMarket. DBRegionMarketAvg averages DBMarket across the region. DBRegionSaleAvg comes from Accounting data uploaded by desktop-app users. DBRegionSaleRate is sell-through (0.4 means it sells about 40% of the time) and Region Sold Per Day gives volume. A later update added a decimal place to both so slow sellers are distinguishable.
- Community advice worth encoding as verdict logic: treat region average as equilibrium for commodities, distrust DBMarket for thin items because it is volatile and manipulable.
- Operations (sell above X% of a source, undercut by Y) drive posting and are the model for our "sell now / hold" thresholds: expose the thresholds so the user can see why a verdict fired.
- We cannot copy the Accounting-based sources (no addon data), only the Blizzard-API-derivable ones.
- Gold-making dashboards: TSM's web app and desktop app show gold-over-time and profit by item; I could not read their current pages, so unverified.

### Auctionator (addon)
- Shopping lists: saved searches with filters, run all at once, a dropdown to pick/rename/delete lists. Third-party add-ons add live cost totals and list sharing.
- Tooltips add prices to item tooltips and the crafting window, plus vendor price and disenchant value. Core shows current price only; history and trend tooltips come from third-party plugins (Price History and Trends).
- Selling tab is the model for a "sell now / hold" flow: one place that shows price, undercut, and quantity.
- Crafting view shows reagent cost and profit with a button to find missing reagents. That is the crafting-profit pattern to copy.

### The Undermine Exchange (undermine.exchange)
- Current state: the fetched page said it is under maintenance, so details come from that cached page plus Umbral Market. It is a paid-membership site (Patron features: item-level and breed pricing).
- Search flow: realm, category, subcategory, name, then sortable columns; unavailable items show when last seen.
- Detail page: current auctions on the right, pricing statistics in the centre, charts and heat maps below. Hover shows the item tooltip on result rows; charts have hover and tap tooltips.
- Filters: level range, rarity range, era (Vanilla to Midnight), ignore varieties, only below vendor price, include out-of-stock, region median column, Arbitrage Mode across a whole region.
- Does not mention Wowhead links. No volume or confidence display described.

### Umbral Market (umbralmarket.com/forever), the closest WoW Forever-specific competitor
- Free, covers EU and US WoW: Forever houses, hourly Blizzard data, so the same data source as ours. Has tabs All items / Sniper / Favorites, faction tabs, realm-type dropdown, quality chips, level/ilvl ranges, class icons.
- Table columns: icon+name, buyout, market value, quantity available, sold per day, 24h change as plain percent, auction count. No sparklines seen in the text capture; no confidence measure. That is a gap we can beat.
- Item page: history 24h/7d/30d/All, sections Variants, Auction houses, How it sells, All realm types, and an Inspect feature showing the worn item and tooltip.
- Separate "Crafting profits" page exists (not read). Public JSON API with endpoints for houses, items, search, item, history (period=7d), recipes (products, reagents, skill levels), plus CSV. Prices in copper per unit. Forever item IDs: new items above 200,000.
- Terms: free for hobby and commercial use, but show a visible "Data by Umbral Market" link to umbralmarket.com/forever, link item names to their item pages, about 1 request per house per hour, 200 req/min per IP and endpoint, descriptive User-Agent, do not resell or republish the data as your own feed. Our app uses Blizzard directly, so this matters only if we cross-check against them. Their recipe endpoint could validate our crafting data.
- Icons load from Wowhead's image CDN.

### Nexus Hub (nexushub.co)
- Launched March 2020 for Classic, built with the TSM team: live and historical AH data across realms and factions, item price statistics, most profitable deals on your realm, most profitable crafting recipes with material info.
- I could not retrieve its current item page layout; its current status for WoW Forever is unverified. Copy the "profitable deals" and "profitable recipes" entry points as top-level nav items.

### Saddlebag Exchange (saddlebagexchange.com)
- WoW tools include Market Overview, Out of Stock Search (high-demand items with no listings on top realms), Shopping List (where to buy for resale across servers), Best Deals (undervalued items), and a legacy market share page. Item pages live at /wow/item-data/{id}.
- Their own guides chain the tools: find what to sell (out of stock), where to buy (shopping list), what is undervalued (best deals). Copyable as a guided workflow on our movers page.
- Cross-realm angle matters less for one realm group, but "buy on realm A, sell on realm B" could apply if the group has several connected houses.
- The tool pages themselves would not load for me, so output columns and liquidity thresholds are unverified.

### Wowhead
- Forever has a section at wowhead.com/forever (news and guides, forever client pages per locale, a Character Planner). Wowhead's tooltip backend can be asked for a data environment, with Forever listed as environment 16 (third-party description, not Wowhead docs). I could not confirm an item URL scheme such as wowhead.com/forever/item=ID or the exact power.js attribute for Forever, so test it live: add a link, hover, and see whether the Forever stats render.
- Embed pattern: set `window.whTooltips = { colorLinks: true, iconizeLinks: true, renameLinks: true }` before loading `https://wow.zamimg.com/widgets/power.js` (older forum posts and plugins reference static.wowhead.com/widgets/power.js). For links added after load, call `$WowheadPower.refreshLinks()`. This matters for our app since tables re-render.
- Terms of use for the script: not found in what I could read (the /tooltips page fetch returned only a title). Wowhead has long allowed free third-party use via the script, but treat that as unverified and read their official tooltips page and terms before shipping. Do not scrape Wowhead data; use only the script.
- Third-party mirrors with Forever item databases exist (RankedBoost, about 22,018 items per its page, Metaforge); useful for cross-checking item names, not for a licensed data source.

### poe.ninja
- Equipment tables carry a 7-day price sparkline (PoE 2 Economy section). API exposes `listingCount` (how many listings back a price), a `sparkline` and, per a third-party wrapper, a `lowConfidenceSparkline`; the threshold is not public. Values are estimates from live trade listings refreshed about hourly.
- Pattern: price in a primary currency with the sparkline beside it, change percent coloured, and a muted treatment when evidence is thin. The poe.ninja docs returned 403, so details come from search snippets.

### OSRS Grand Exchange trackers (prices.runescape.wiki)
- Real-time API gives latest high and low price with timestamps (null if never seen), 5m and 1h averages with number traded, timeseries over 6h to 1y, and a mapping with the GE buy `limit`. Margin is derived from the high-low spread.
- Etiquette: bulk endpoints, no per-item loops, descriptive User-Agent with contact, default library user agents blocked.
- UX pattern to copy: sortable table of margin, ROI, volume and limit, with "last traded" timestamps so stale prices are obvious. I could not load the front-end page content, so osrs.cloud and GE Tracker specifics are unverified.

### Warcraft Logs-style presentation
- Not researched with page reads. General pattern from memory, unverified: rank-percentile colour bands (grey, green, blue, purple, orange) on a number. Applicable idea: colour farm-ranking rows by percentile within the table rather than absolute thresholds, with a legend.

### Other Forever economy tools found
- Addons: AuctionLens, AHledger, Hammerprice, Forever Price Checkin, ForeverAH, ForeverSell, AzerothCharts (CurseForge). In-game price tooltips, not web.
- Power Up Gaming's guide describes a Forever tracker with min buyout, median, quantity listed and price trend. That matches Umbral's feature set and is the baseline users will expect.

## 3. Sources
- https://umbralmarket.com/forever (via https://claudemarketplaces.com/mcp/com.umbralmarket/wow-forever-prices for the API and terms)
- https://undermine.exchange
- https://support.tradeskillmaster.com/custom-strings/which-price-sources-can-i-use-and-what-do-they-mean
- https://blog.tradeskillmaster.com
- https://www.curseforge.com/wow/addons/auctionator and https://warcrafttavern.com/wow/guides/auctionator-addon-guide
- https://www.warcrafttavern.com/news/introducing-nexushub-a-wow-classic-live-historical-auction-house-database/
- https://saddlebagexchange.com/blog/wow/how-to-use-the-wow-out-of-stock-search
- https://saddlebagexchange.com/blog/wow/how-to-trade-using-our-wow-market-overview
- https://www.wowhead.com/forever
- https://www.wowhead.com/tooltips (title only, terms not read)
- https://classic.wowhead.com/forums&topic=3464.28/powered-tooltips-guide
- https://rankedboost.com/world-of-warcraft/forever/items/
- https://poe.ninja/docs/api (403 to fetch; snippets only) and https://poe.ninja/posts/poe2-economy-and-rise-of-the-abyssal
- https://oldschool.runescape.wiki/w/RuneScape:Real-time_Prices
- https://powerupgaming.co.uk/?p=110408
