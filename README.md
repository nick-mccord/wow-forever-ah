# Forever AH

Ranks World of Warcraft: Forever (classic-era) farming spots by expected gold per hour. It multiplies live Auction House prices from Blizzard's official Game Data API by community drop rates and a kill pace, then serves the result, along with crafting profit, price movers, a market index and per-item price history, as a small local web app. The point is to answer "where should I farm right now, and should I sell or hold what I have?" with numbers you can check.

Prices come only from the official developer API. There is no memory reading and no gameplay automation. The repo also ships an optional in-game addon (ForeverAH), which only reads the prices it carries and the game's own UI data and never posts, bids or buys, and an optional Windows updater that refreshes that addon's files in `Interface\AddOns\ForeverAH` and can start the game ([docs/addon.md](docs/addon.md)).

## Screenshots

| Farm ranking | Item page (price history, "Should I sell?") |
|---|---|
| ![Farm ranking](docs/screenshots/farm-ranking.png) | ![Item page](docs/screenshots/item.png) |
| **Crafting profit** | **Movers** |
| ![Crafting](docs/screenshots/crafting.png) | ![Movers](docs/screenshots/movers.png) |
| **Market index** | **Mob page** |
| ![Market](docs/screenshots/market.png) | ![Mob page](docs/screenshots/mob.png) |
| **Hover tooltip** | |
| ![Tooltip](docs/screenshots/tooltip.png) | |

## Features

- **Farm ranking**: every mob, dungeon and gathering source by gold/hour, with a 90% range, the best reliable drop, a 24h sparkline and movement vs yesterday. Filter by zone, minimum kills, skinning, or switch to per-kill for dungeons.
- **Crafting**: recipes ranked by profit per craft after the AH cut, with reagent cost (cheaper of AH and vendor), margin, sell-through and a 24h comparison.
- **Movers**: biggest price changes vs ~24h ago or the previous snapshot, flagged high/cheap vs normal, undercut risk or thin supply, plus a "Sell now" preset.
- **Market**: market cap, trade volume, gold removed by the AH cut, a fixed-basket staples price index (CPI) and a breakdown by category.
- **Item pages**: current min/p20/median, price and quantity history with event markers, a "Should I sell?" verdict with its evidence, a best-time-to-sell heatmap (hour of week), the mobs that drop it, and what it is crafted from and used in.
- **Events**: raids, weekly resets, patches and hotfixes, and detected recipe and item changes, drawn as markers on every chart.
- **Candidate scouting**: look up a guild applicant by name and surname for their gear, talents, full stats, appearance, professions, PvP and Warcraft Logs parses with links to the logs; the top search bar suggests characters as you type on that page ([docs/candidate.md](docs/candidate.md)).
- **Watchlist**, global search (`/`), and item hover tooltips everywhere.
- **ForeverAH addon**: these prices in your in-game tooltips plus an AH posting helper, with the price data built in (no in-game scan). `bun addon-package.ts` builds the CurseForge zip; the web UI serves an hourly-fresh one at `/addon/ForeverAH.zip` ([docs/addon.md](docs/addon.md)).
- **Gold-seller filter**: overpriced low-level gear listed to launder gold is valued at vendor price unless you opt in.
- **Optional shared copy**: a password-gated, read-only instance you can expose to friends or a guild.

## How the numbers are computed

`gold/hour = Σ (expected quantity per kill × unit value) × kills per hour`

- **Price basis**: for an item with 3+ listings, the latest price (lower of p20 and median unit buyout in the newest snapshot); a spike, buyout or thin market is held at the 7-day median p20 and flagged (see docs/methodology.md).
- **AH cut**: values are net of a 5% auction house cut (assumed from Classic; unverified for Forever).
- **Liquidity**: an item with no estimated sales in 7 days is valued at half.
- **Drop rates**: crowd-sourced kill counts, with a Wilson score interval (one-sided 95% each side, so a 90% range). Gold/hour uses only drops seen on 3+ corpses; rarer ones show separately as "luck per kill".
- **Pace**: open-world mobs get an assumed 60 kills/hour (labelled "pace assumed") until you log a real run with `log-run.ts`, which then replaces both the pace and the drop rates for that source. Dungeons have no pace until logged.
- **Saturation cap**: if you would farm more of an item per hour than the market absorbs in about a day, the excess is valued at vendor price, so a thin market can't top the list.
- **Sales estimate**: an auction that disappears while it still had "very long" time left counts as sold. This undercounts real sales and includes cancellations.

All thresholds are heuristics, and the sell verdict is labelled unvalidated in the UI. Full detail: [docs/methodology.md](docs/methodology.md).

## Quick start

Requires [Bun](https://bun.sh) 1.x.

1. Create an API client at [develop.battle.net](https://develop.battle.net/access/clients): log in with a Battle.net account, choose "Create Client", give it any name. No redirect URL is needed for the client-credentials flow. Note the client ID and secret.
2. Supply them as `BNET_CLIENT_ID` and `BNET_CLIENT_SECRET` in the environment (a `.env` file works and is gitignored). On macOS they can live in the Keychain instead; see [docs/configuration.md](docs/configuration.md).
3. Set your ruleset and auction house in `config.json`. `bun identify.ts` compares common-material prices across houses to help you find yours.
4. Load reference data, take a first snapshot and start the UI:

```sh
bun install
bun import-drops.ts --fetch   # drop tables, item names, vendor prices
bun import-sources.ts         # where items come from (candidate page); run after import-drops
bun import-recipes.ts         # crafting recipes (one-time crawl, cached)
bun run snapshot              # pull current auctions
bun run serve                 # web UI at http://127.0.0.1:31350/
```

Signals improve as history accumulates: liquidity after about a day, vs-normal labels after a few snapshots, the best-time-to-sell heatmap after about two weeks.

## Commands

| Command | What it does |
|---|---|
| `bun run serve` | Web UI and JSON API on 127.0.0.1:31350 (`--port` to change, `--public` for the shared copy) |
| `bun run snapshot` | Pull the configured auction houses and refresh rollups |
| `bun run rank` | Ranked farm list in the terminal (`--top 20`, `--all`, `--skin`, `--zone "Winterspring"`, `--grey`, `--suspect`) |
| `bun run test` | Unit tests (in-memory fixtures, no network) |
| `bun run typecheck` | TypeScript check |
| `bun log-run.ts` | Log a farming session: `--source "Scholomance" --kind dungeon --minutes 45 --kills 1 --loot 14047:60,12808:2` |
| `bun import-drops.ts [--fetch]` | Import drop tables and item metadata |
| `bun import-sources.ts [--no-fetch]` | Import item sources (boss, quest, vendor) for the candidate page |
| `bun import-recipes.ts [--offline]` | Crawl recipes from the API (cached) or rebuild from the cache |
| `bun tooltips.ts` | Prefetch item tooltips so hovering never calls Blizzard |
| `bun recipe-watch.ts`, `bun item-watch.ts`, `bun patch-watch.ts` | Detect recipe, item and hotfix changes and record them as events |
| `bun abuse-watch.ts` | Daily access-log review for the shared copy |
| `bun event.ts list\|add\|remove` | Manage market events by hand |
| `bun roster-crawl.ts` | Nightly guild-roster crawl for the candidate page's name autocomplete (`--dry-run`, `--no-wcl`) |
| `bun bindings.ts` | Resolve bind-on-pickup flags for dungeon loot (tooltip cache first, then the item API) |
| `bun retention.ts` | Roll up, archive and prune raw price history (`--dry-run` first) |
| `bun feedback-notify.ts` | Print new guest feedback for a scheduler to forward, then mark it sent (`NO_ACTION` when none) |
| `bun addon-export.ts` | Write just `addon/ForeverAH/Data.lua` (fast; `addon-package.ts` also builds the zip and version.json) |
| `bun market.ts`, `bun cadence.ts`, `bun backtest.ts` | Market index backfill, publish cadence, forecaster backtest |

The watchers accept `--dry-run`. See [docs/watchers.md](docs/watchers.md) for what each one does.

## Scheduling

Blizzard publishes auction data about once an hour. Two runs a few minutes after the usual publish time catch it, and an unchanged house costs a single `304`. Example crontab:

```cron
35,55 * * * *  cd /path/to/forever-ah && bun run snapshot
10 6 * * *     cd /path/to/forever-ah && bun recipe-watch.ts && bun patch-watch.ts
30 18 * * 2    cd /path/to/forever-ah && bun item-watch.ts
```

Watchers print `NO_ACTION` when nothing changed, so a wrapper can notify you only on real output. `bun run serve` reads the database read-only and picks up new snapshots without a restart; keep it running under launchd, systemd or any process manager.

## Optional shared copy

`bun run serve --public` serves a read-only copy meant to sit behind a tunnel such as Cloudflare Tunnel (for example `https://ah.example.com`), with no inbound port open on the host.

- One shared passphrase. A correct one sets an HMAC-signed, HttpOnly, Secure cookie for 30 days; changing the passphrase logs everyone out.
- Failed logins are rate-limited per client (IPv4 address or IPv6 /64) and globally. Every write except the rate-limited feedback form is refused, and the watchlist and run log are hidden. Guests never trigger Blizzard lookups for arbitrary items; candidate lookups, which do call Blizzard, are capped per client and per hour.
- Strict Content-Security-Policy, HSTS, `noindex`, generic error messages, and a JSON access log that `abuse-watch.ts` reviews daily.

Setup and operations: [docs/shared-copy.md](docs/shared-copy.md).

## Data sources and attribution

- **Auction prices, recipes, item tooltips, icons**: [Blizzard Battle.net Game Data API](https://develop.battle.net/documentation/world-of-warcraft-classic). World of Warcraft and Blizzard are trademarks of Blizzard Entertainment; this project is not affiliated with or endorsed by Blizzard.
- **Item sources** (candidate page): **Data from [ForeverDB.net](https://foreverdb.net)**, from its Companion addon data files, [GPL-3.0](https://www.gnu.org/licenses/gpl-3.0.html) with a section 7(b) attribution term. Downloaded by `import-sources.ts` into the gitignored `data/` and not redistributed. The Lua files in `test/fixtures/foreverdb/` are synthetic (made-up names and rates in the same format), not ForeverDB content.
- **Drop counts**: [Forever Drop Tables](https://github.com/valcheffnet/DropTables) contributors, licensed [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Anything built from that data must be shared under the same license.
- **Item names, vendor prices, item level, skill requirements**: [wow-forever-kb](https://github.com/gBlaku/wow-forever-kb), used locally and not redistributed.
- **Tooltip fallback**: for Forever-only items Blizzard hasn't published, the browser fetches Wowhead's public tooltip endpoint and keeps the text only. Item and NPC links point to Wowhead.
- **GearScore** (candidate page): the formula and its numeric weights come from the GearScore module of the [TacoTip](https://github.com/anzz1/TacoTip) addon by anzz1, itself based on GearScoreLite by Mirrikat45. `lib/gearscore.ts` is an original TypeScript implementation; only the published constants (slot weights, formula tables, scale) are taken from TacoTip.
- **Hotfix notes**: Blizzard's official WoW: Forever forum posts (public JSON, one request per page).

Downloaded source data lives in `data/`, which is not committed.

## Terms of service

The app uses only Blizzard's official, documented Game Data API with your own client credentials, well under its published limits (100 requests/second, 36,000/hour): a snapshot run is one token call plus two calls per house, each sent with `If-Modified-Since`. The tracker never reads the game's memory or automates play. The optional addon runs inside the game's own addon sandbox, and the optional updater only writes the addon's folder (its updates are Ed25519-signed) and launches the game when asked.

## Project layout

```
serve.ts          web UI + JSON API (Bun.serve); --public for the shared copy
snapshot.ts       auction snapshot job
roster-crawl.ts   nightly guild-roster crawl feeding the candidate page's character autocomplete
rank.ts, log-run.ts, event.ts, market.ts, cadence.ts, backtest.ts, identify.ts   CLIs
*-watch.ts        recipe, item, patch-note and abuse watchers
import-*.ts       drop table and recipe importers; tooltips.ts prefetches tooltips
lib/              pure logic: ranking, stats, signals, crafting, market, gold-seller filter, rollups, forecast, gate, schema
web/              single-page UI, native ES modules (main.js routes, pages/, ui/, core/), bundled in memory by serve.ts
test/             bun tests and fixtures
addon/            the ForeverAH in-game addon (prices in tooltips, posting helper)
updater/          Windows desktop updater for the addon (signed updates, setup dialog, hourly task)
deploy/           tunnel launcher and SQLite backup script
docs/             methodology, data model, watchers, shared copy, configuration, addon and updater
research/         design notes from building it (data sources, competitors, UI audit)
```

[docs/data-model.md](docs/data-model.md) covers the database tables, the Blizzard API shape for Forever, and the HTTP API.

## Limitations

- Tracks one auction house at a time, and UI times use one configured zone (`timeZone`, default UTC).
- Drop rates are crowd-sourced and thin for many mobs; the 90% ranges are shown for a reason.
- Kill pace is assumed until you log runs, so gold/hour for unlogged sources is an estimate.
- The 5% AH cut, the gold-seller thresholds and every signal threshold are unverified heuristics; sales are inferred, not observed.
- Some Forever-only map and instance IDs don't have names yet.
- The forecaster is a naive 7-day median until there is enough history to backtest it.

## Releases and code signing

The Windows updater (`ForeverAH-Updater.exe`) is built from this repo by a GitHub Actions workflow on GitHub-hosted runners and signed through SignPath Foundation; each signing request is approved by hand. Signed builds and their SHA-256 are attached to GitHub releases tagged `updater-v<version>`. Free code signing provided by SignPath.io, certificate by SignPath Foundation. What is signed, who approves it, and the updater's privacy statement: [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md).

## License

Code: MIT, see [LICENSE](LICENSE). Drop-table data from Forever Drop Tables is separately licensed CC BY-SA 4.0 (see attribution above). All test fixtures are synthetic.

By [nick-mccord](https://github.com/nick-mccord).
