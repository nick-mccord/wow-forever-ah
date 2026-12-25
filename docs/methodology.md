# Methodology

How every number in the app is derived, and what is and isn't validated. The logic lives in pure modules under `lib/`, all covered by `bun run test`.

## Farm ranking (`lib/rank.ts`, `lib/stats.ts`)

`per kill = Σ (expected quantity per kill × unit value)`, `gold/hour = per kill × kills per hour`.

- **Unit value.** An item with 3+ listings is valued at `latest × (1 − 0.05)`, where `latest` is the lower of p20 and median unit buyout in the newest snapshot, unless `latest` is an anomaly; then it is held at `min(latest, median7)`, `median7` being the median of per-snapshot p20 over the last 7 days (used once there are enough samples). It is halved when no sales were estimated in 7 days (illiquid). Fewer than 3 listings means vendor sell price. Vendor price is always the floor.
- **Anomalies** (`lib/anomaly.ts`; none of the thresholds is backtested). One flag per item, first match wins:

  | Flag | Rule | Value |
  |------|------|-------|
  | buyout | listings down 50%+ against the snapshot about 2h earlier (at most 3.5h) and price up 5%+ | held at the median |
  | spike | more than 30% over the 7-day median | held at the median |
  | dip | more than 30% under the 7-day median | latest (flag only) |
  | thin | under 10 listings | held at the median |

- **AH now.** The newest p20 before the AH cut, shown beside the value on the farm ranking, crafting, watchlist and item pages, and in the API as `ahNow` and `anomaly` (`bestAhNow` and `bestAnomaly` on ranking rows).
- **Reliable vs luck.** Gold/hour counts only drops seen on 3+ corpses. Rarer drops are summed into "luck per kill": real upside, unreliable rate.
- **Ranges.** Each drop's rate gets a Wilson score interval on "seen on x of n corpses" with z = 1.645 (one-sided 95% per bound, so a 90% range), applied as a ratio to the expected quantity. Own-log rates use their estimated seen count so they get a real range too.
- **Pace.** No public source has kills/hour. Open-world mobs get a flat 60/h estimate (origin `est`, shown as "pace assumed"). Dungeons and Forever-only maps get none. A run logged with `log-run.ts` replaces both pace and drop rates for that source (origin `own-log`).
- **Saturation.** `farmValue` compares units farmed per hour against the item's estimated sales per day. When farming one hour would produce more than a day of sales, the excess is valued at vendor price and the row is flagged saturated.
- **Listing filter.** Mobs need 30+ recorded kills to be listed by default (`--min-kills`).

### Dungeon clears (`lib/dungeons.ts`)

Level 55-60 dungeons rank as whole clears (rows of kind `dungeon`): Stratholme Live and Undead, Scholomance, Dire Maul East/West/North, Lower and Upper Blackrock Spire, Blackrock Depths. The Forever-only dungeons in ForeverDB (City of Dalaran, Excavation Site: Wetlands, Ruins of Lordaeron, The Hall of Thanes) drop item level 21-38 loot, so none is in range.

`gold per clear = Σ bosses (expected loot, each boss once) + Σ trash (estimated count × per-kill value)`, `gold/hour = gold per clear × 60 / clear minutes`.

- **Mob mapping.** A mob belongs to a dungeon by its drop-table zone plus a name pattern (Stratholme, Dire Maul and Blackrock Spire are split by mob family), or by npc id where the drop tables leave the zone empty (all of BRD and a few bosses). The Live/Undead split of Stratholme's roaming ghouls and cadavers is a judgement call.
- **Trash count (estimate).** A mob's corpse count ÷ the dungeon's runs, where runs = the median corpse count over its sampled bosses, rounded to 0.1 and clamped to 0.2-40. Under two sampled bosses, each trash mob counts 3 per clear.
- **Boss loot.** ForeverDB's percent per boss (Forever-seen rows first), unless the drop tables have the same boss on more corpses. A published rate with no kill count counts as 10 kills. Coin comes from the drop tables. All boss loot counts as value (a boss always drops something); its 90% range carries the noise. Trash follows the open-world reliable/luck split.
- **Soulbound.** Bind-on-pickup and quest items are valued at vendor price only. Binding comes from the tooltip cache's binding line or the Blizzard item API (`preview_item.binding.type`), cached in `item_binding` by `bun bindings.ts`. Unknown binding (not looked up, or a 404 in Forever) counts as tradeable and is flagged.
- **Group.** 5-man (default) shares every item drop five ways; coin is not divided (`COIN_SPLIT` in `lib/dungeons.ts`). Solo counts the full loot. Saturation uses your share per hour.
- **Clear time.** Logged dungeon runs > your entered time (the input on the row) > an assumed default per dungeon (30-90 min), shown as "clear time assumed".
- **No double counting.** The 55-60 dungeons' trash and boss mobs are hidden as single-mob rows unless "Dungeon mobs as rows" (`dungeonMobs=1`) is on.

## Sales estimate

A sale is inferred when a listing that had `VERY_LONG` time left disappears before the next snapshot. It undercounts real sales (short-duration sales are invisible) and includes cancellations. It feeds liquidity, sold/day, saturation, trade volume and the sell card.

## Gold-seller filter (`lib/suspect.ts`)

Gold sellers list cheap low-level gear at absurd prices to launder gold. Those listings are real but are not a market, so they must not inflate farm values, crafting profit, movers or sell verdicts.

- An item is suspect when its class is Armor or Weapon and its price is either: quality grey or white, item level 30 or lower, at least 50s and at least 100× vendor sell; or quality green, item level under 25, at least 5g and at least 200× vendor sell. A vendor price of 0 counts as 1c. Trade goods and consumables are never suspect.
- By default grey items and suspect items fall back to vendor value in the farm ranking, crafting product values and their 24h comparisons, and are left out of Movers. The item page still shows the real AH price with a "Suspected gold-selling listing" pill and reason.
- "Include grey items" and "Include suspected gold-selling listings" toggles (API `grey=1`, `suspect=1`) are independent, kept in the URL, and remembered in localStorage.

## Market signals (`lib/signals.ts`)

- **Market time.** Every time-based calculation uses Blizzard's `Last-Modified` (stored as `snapshots.market_at`), not fetch time. Windows are anchored at the item's latest snapshot and the baseline excludes it.
- **vs normal.** Current p20 against the median p20 of earlier snapshots in the last 24h and 7d; ±15% labels it cheap or high. Fewer than 3 earlier snapshots means "not enough history".
- **Supply shock.** Listed quantity vs the 24h median: +50% with price not yet down 10% is "undercut risk"; −40% or more is "supply thin".
- **Depth.** Quantity you hold ÷ estimated units sold per day over 7 days, with a "post N per day" split.
- **Verdict.** "Sell now", "Sell, but split over N days", "Hold — price below normal" or "Not enough history", always with the evidence. Expected net uses the 5% cut; deposits are ignored. Events that started in the last 72h or start in the next 24h are named.
- **Best time to sell grid** (`lib/heatmap.ts`). Average p20 per hour-of-week bucket (168 buckets), drawn faded until there are about two samples per bucket. These are all-time averages, so a price trend can show up in them.
- **Best window** (`lib/timing.ts`). Each p20 sample from the last 8 weeks is compared with its own week's level, so a trend is not mistaken for a weekly pattern, then averaged per 4-hour block of the week (in the configured `timeZone`). A window is named only when all 42 blocks have 2+ weeks with 2+ samples each, and the best block is 3%+ above the item's level, in every week, by 3+ standard errors. Otherwise the page says "not enough history" or "no clear best window". Confidence: 2 weeks low, 3 medium, 4+ high.
- **Timing** (`lib/timing.ts`). With a best window, the sell card says sell now or hold until the next one, for your quantity, net of the 5% cut. Waiting must be worth 3%+. A recent decline counts against holding; a rise is not counted. Undercut-risk and Hold verdicts take priority.

Validated: the arithmetic, window logic and not-enough-history paths (unit tests). Not validated: every threshold, the 5% cut, and whether following the card improves outcomes. Treat it as a rule of thumb.

## Market dashboard (`lib/market.ts`)

- **Market cap**: Σ listed units × price for items with 3+ listings; price is the lower of p20 and median, clipped to 4× the item's trailing 24h median. Grey and suspect items are always excluded.
- **Trade volume**: Σ estimated sales × price, from snapshots published at that time. **AH cut** is 5% of it.
- **Staples index (CPI)**: a fixed basket of up to 25 commodities with 20+ listings in every snapshot, weighted by traded gold. 100 = basket prices at the first snapshot. `bun market.ts --rebuild-basket` chooses the basket again and recomputes history.
- **Categories**: cap and 24h volume by item class, Trade Goods split by subclass.

## Crafting (`lib/crafting.ts`)

`profit = product value × average quantity made − Σ reagent costs`, `margin = profit / cost`.

- **Reagent cost**: the cheaper of AH and vendor. AH is the lowest unit buyout with 3+ listings, else the p20 of the few there are (flagged "thin mats"). Vendor buy price applies only to vendor-sold items.
- **Product value**: the farm-ranking AH value net of the 5% cut, vendor sell as floor.
- **Opportunity cost**: mats are priced at what they cost or would sell for now, so profit is what crafting earns over selling the mats.
- **Incomplete**: a recipe with a reagent that has neither an AH listing nor a vendor price is hidden unless "Hide incomplete" is unticked.
- **Recipes** come from the Game Data API (`static-forever-us`), so reagent lists are Forever-accurate. Required skill comes from the wow-forever-kb DB2 export. "Learned from" is a name heuristic (a matching "Recipe:/Pattern:/Plans:/..." item exists, else trainer, presumed). Enchants that apply to gear have no crafted item and are left out.

## Forecast (`lib/forecast.ts`, `backtest.ts`)

The contract is `(itemId, horizonHours) => { expected, low, high, method, confidence, samples } | null`. Today it is a naive 7-day median of p20 with the observed min/max as the band, null under 12 samples, labelled `unvalidated`. `backtest.ts` replays history without look-ahead and reports MAPE and band coverage once there are 30+ scored pairs.
