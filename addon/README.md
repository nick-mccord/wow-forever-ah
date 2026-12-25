# ForeverAH

Auction house prices for **WoW: Forever** in your item tooltips, plus a posting helper at the auction house. No in-game scan needed: the prices come built in, from hourly scans of the whole Forever auction house.

## What you get

- **Tooltip prices** on every item: market value (per unit and for the stack), what the AH asks now against its 7-day median, how many listings are up, a plain-words warning when the price looks odd (spike, dip, buyout, thin market, new price level), the vendor price, and how old the prices are.
- **Posting helper**: put an item in the AH sell slot and a small panel suggests a price per unit with the reason (1c under the lowest listing; held at the 7-day median if the lowest is a dip; never below what a vendor would pay you). **Use suggested** fills the bid and buyout boxes. You still click Blizzard's **Create Auction** yourself: ForeverAH never posts, bids or buys.
- **Rescan**: one search of the AH for just that item, to replace the built-in lowest price with a live one. It respects the AH's search throttle.
- `/fah` for help, toggles and the data age.

## Fresh prices

The copy on CurseForge carries the prices from the day it was packaged. The guild site's download (Addon link in the footer) is rebuilt every hour, so it is always fresher. Install it the same way: unzip into `World of Warcraft/_classic_era_/Interface/AddOns` (or your Forever client's `Interface/AddOns`) and `/reload`.

## Credits and licence

Original addon, MIT licence. Price data from the Blizzard Game Data API via the Forever AH tracker. Inspired by what Auctionator does for other servers; it shares no code with it.
