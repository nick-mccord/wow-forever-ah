# Data model and APIs

## Blizzard Game Data API for WoW: Forever (US, verified December 2026)

- Namespace `dynamic-forever-us`. Rulesets replace realms: `/data/wow/ruleset/index` returns 1 PvP, 2 Normal, 3 Roleplay, 15 Roleplay PvP.
- `/data/wow/ruleset/{id}/auctions/` lists the houses. Every ruleset returns the same house data, so the house ID is what partitions it.
- `/auctions/{house}` holds non-stackable gear (`buyout`, quantity always 1). `/auctions/{house}/commodities` holds stackables (`unit_price`). Both arrays are keyed `auctions`.
- Static data (recipes, items, media) is in `static-forever-us`, which resolves to the current Forever build.
- Limits: 100 requests per second and 36,000 per hour per client; tokens last about 24h. A snapshot run is 1 token call plus 2 calls per house, each with `If-Modified-Since`.
- Icons come from `/data/wow/media/item/{id}`, looked up lazily at no more than 5 requests per second and cached in `data/icons/` (misses included), so no item is looked up twice.

## Database (`data/ah.sqlite`, schema in `lib/db.ts`)

| Table | Contents |
|---|---|
| `snapshots` | One row per house and kind (gear/commodities) per fetch, with `market_at` (Blizzard's Last-Modified) |
| `item_prices` | Per item per snapshot: min, p20, median unit price, listings, quantity, estimated sold. Kept for the raw window only (see Retention) |
| `item_2h` | Per item per 2-hour local-time bucket, for the period between the raw floor and 63 days back: mean listings/quantity, lowest min, geometric-mean p20 and median, summed sold, sample count |
| `live_auctions` | Current auctions, used to infer sales between snapshots |
| `items` | Names, quality, class, subclass, item level, vendor prices |
| `drops`, `pace` | Expected quantity per kill and kills/hour per source, with origin (`db`, `est`, `own-log`) |
| `runs` | Logged farming sessions (`log-run.ts`); kind `dungeon` with source = a dungeon key (e.g. `strat-ud`) or name is one clear and sets that dungeon's clear time |
| `dungeon_clear_times` | Your clear time in minutes per 55-60 dungeon key (`lib/dungeons.ts`), set from the farm ranking row |
| `item_binding` | Binding per item (`ON_ACQUIRE`, `ON_EQUIP`, `ON_USE`, `QUEST`, `NONE`; null = 404 miss), origin `tooltip` or `api`, filled once by `bindings.ts` |
| `recipes`, `recipe_reagents` | Crafting recipes from the API |
| `fetch_log` | Every request snapshot.ts makes (200, 304, errors) with Last-Modified; `bun cadence.ts` reads it |
| `events`, `event_recur` | Raids, patches, maintenance, holidays; recurring series such as weekly reset |
| `item_daily` | Per item, house, UTC day and kind: samples, min/p20/median of per-snapshot p20, averages, summed sold. Kept 180 days, then archived |
| `item_how` | Per item, hour-of-week bucket: samples, summed p20 and quantity (heatmap). All-time sums, bounded by items x 168, never pruned |
| `market_hourly`, `market_basket` | Market dashboard series and the fixed CPI basket |
| `recipe_changes`, `item_changes` | Diffs recorded by the watchers |
| `watch` | Watchlist (hidden in the shared copy) |

Item tooltips are cached separately in `data/tooltips.sqlite`. Rollups (`item_daily`, `item_how`) and the market series are refreshed at the end of each snapshot run; a failure there is reported but never fails the run.

## Retention and archive (`retention.ts`, `lib/retention.ts`, `lib/history.ts`)

`item_prices` grew about 10 MB a day (table plus its two indexes). It is now kept as a rolling window, and older periods are read from rollups. Snapshots, `fetch_log`, `item_how` and `market_hourly` are small or bounded and are never pruned; `live_auctions` holds one run and is replaced every run.

| Tier | Period | Resolution | Lives in |
|---|---|---|---|
| raw | newer than the raw floor (30 days) | every snapshot (about one per kind per hour) | `item_prices` |
| 2-hour | raw floor to 63 days | one row per item per 2-hour local-time (`timeZone`) bucket | `item_2h` |
| daily | up to 180 days | one row per item per UTC day | `item_daily` |
| archive | everything that left the local machine | as raw (and daily) | archive target `archive/raw-YYYY-MM.sqlite` |

The floors are in `kv` (`retention_raw_floor`, `retention_bucket_floor`, `retention_daily_floor`). With none set, every reader returns exactly what it returned before retention existed.

### Reader audit

Every reader of the raw per-snapshot data, its longest lookback, and where it reads from. Source of truth is `READERS` in `lib/retention.ts` (tested): `raw` readers must fit the raw window, `tiered` ones read raw inside it and rollups before it.

| Reader | Where | Lookback | Resolution needed | Source |
|---|---|---|---|---|
| Item page chart | serve.ts apiItem, history.itemHistory | all | per snapshot; 2h, then 1d before the floor | tiered |
| Item coverage note | serve.ts coverage | all | counts | tiered |
| Best time to sell (weekProfile, timingAdvice) | serve.ts apiSell, signals.loadSamples | 56 d (HISTORY_DAYS) | >= 2 samples per 4h block per week, so 2h buckets | tiered |
| Forecast baseline (Phase 3) | lib/forecast.ts | 7 d before as-of | per snapshot | tiered |
| backtest.ts | backtest.ts | all | nearest sample within 1h | tiered (63 d on the local machine, more from the archive target) |
| Sell card (vsNormal, supplyShock, marketDepth) | serve.ts apiSell | 8 d | per snapshot | raw |
| Movers flags, crafting sold/day (loadSamplesBulk) | serve.ts loadBulk, lib/crafting.ts | 8 d | per snapshot | raw |
| Farm rank pricing and its 24h-ago comparison | lib/rank.ts, serve.ts prevBase | ~8.1 d (7 d before an as-of up to 24h back) | per snapshot | raw |
| Sparklines | lib/sparkline.ts | ~8.1 d | per snapshot | raw |
| Movers (vs 24h / prev) | serve.ts apiMovers | ~1.1 d | two snapshots | raw |
| Watchlist 24h base | serve.ts | 2 d | per snapshot | raw |
| Gone from the AH | lib/gone.ts | ~1.1 d | two snapshots | raw |
| Crafting prices, identify.ts, latest price | lib/crafting.ts, identify.ts, serve.ts | ~1.1 d | latest snapshot | raw |
| Market rollup (also `--full`) and basket | lib/market.ts | new snapshots + 24h trail; never below the raw floor | per snapshot | raw (guarded) |
| Daily / hour-of-week rollup | lib/rollup.ts | new snapshots; never below the raw floor | per snapshot | raw (guarded) |
| Sales estimate | lib/store.ts | previous run | one run | `live_auctions` |
| Hour-of-week heatmap | lib/heatmap.ts | all | hour of week | `item_how` |
| Market dashboard | serve.ts apiMarket | 90 d | per market time | `market_hourly` |
| Search index, tooltip fill | serve.ts apiIndex, tooltips.ts | all | item ids | `item_prices` + `item_how` |
| Cadence, staleness, If-Modified-Since, patch-watch | lib/cadence.ts, lib/store.ts, snapshot.ts, patch-watch.ts | all | per fetch | `snapshots`, `fetch_log` |

The longest raw-only lookback is about 8.1 days. With a 3-day margin, the hard floor for `--days` is 12 (anything shorter needs `--allow-short`), and the raw window is max(30, 12) = 30 days. The 2-hour tier spans 63 days (HISTORY_DAYS + 7) because best-time-to-sell needs 8 weeks at intra-day resolution.

### What a run does

Nothing is deleted unless every check passes. A failed check exits 1 and deletes nothing.

1. Catch up `rollup.ts`, then check that every leaving snapshot is in `rollup_done`, has `item_daily` rows for its day, and that `market_hourly` reaches past it.
2. Build `item_2h` for the leaving snapshots and check it against raw: one row per distinct (kind, bucket, item), and the sample counts add up to the raw rows. The cutoff is a local midnight, which is a bucket boundary, so no bucket is built from half its snapshots.
3. For each month: fetch the existing `raw-YYYY-MM.sqlite` from the archive target (if any), append (`INSERT OR IGNORE`, so re-runs are idempotent by snapshot id), check per snapshot that the file has every live row, upload it as `.part`, then check the far side: same sha256, `quick_check` ok, and row totals plus this run's rows counted by `sqlite3` on the archive host. Only then promote `.part` to the real name.
4. Set the raw floor, then delete `item_prices` one snapshot per transaction (about 60 ms each, so a running snapshot.ts waits at most that long). Archive and delete `item_daily` past 180 days. Delete `item_2h` past 63 days (no archive needed: it can be rebuilt from the raw archive).
5. With `--compact`: in-place `VACUUM`, then `wal_checkpoint(TRUNCATE)`. This rewrites the same inode, so serve.ts's read-only connection keeps working. `VACUUM INTO` plus a rename was rejected because the server would keep reading the old unlinked file until it restarted. Writers are handled two ways: the snapshot kill switch (`snapshotKillSwitch`, default `data/.snapshot-disabled`) is created for the duration and removed afterwards (only if retention created it), and `BEGIN IMMEDIATE` with a 120 s busy timeout waits out a store already in progress. VACUUM of the ~320 MB copy took 1.5 s; it needs about twice the database size in free disk. Without `--compact` the file does not shrink, but freed pages are reused by new snapshots, so it plateaus anyway.

`rollup.ts` and `updateMarket` (including `bun market.ts --full` / `--rebuild-basket`) skip snapshots below the raw floor. Otherwise they would rebuild those days or market points from empty raw data and overwrite good rollups.

### Commands

```
bun retention.ts --dry-run          # what would roll up, archive and delete; projected and steady-state sizes
bun retention.ts                    # real run; NO_ACTION when nothing is due, else one summary line
bun retention.ts --compact          # also VACUUM in place under the kill switch
bun retention.ts --days N [--allow-short] [--bucket-days N] [--daily-days N] [--db path] [--archive-target host:/dir | /local/dir]
```

The archive target is `--archive-target`, `ARCHIVE_TARGET`, or config `archiveTarget`. If none is set, it is `backupTarget` with its last segment replaced by `archive`, which is `backup-host:/path/to/wow-forever-ah/archive`.

### Restore an archived month (for analysis)

```
mkdir -p /tmp/ah-restore && rsync -a backup-host:/path/to/wow-forever-ah/archive/raw-2027-01.sqlite /tmp/ah-restore/
sqlite3 /tmp/ah-restore/raw-2027-01.sqlite "CREATE INDEX IF NOT EXISTS idx_item ON item_prices(item_id, snapshot_id)"
sqlite3 /tmp/ah-restore/raw-2027-01.sqlite "SELECT COALESCE(s.market_at, s.fetched_at) AS t, ip.p20_unit FROM item_prices ip JOIN snapshots s ON s.id = ip.snapshot_id WHERE ip.item_id = 14047 ORDER BY t"
```

The file has the live schemas of `snapshots`, `item_prices` and `item_daily`. To get a full-history database for backtests, merge months into a COPY, never into the live `ah.sqlite` (the floors would hide the rows, and rollup.ts would skip them):

```
cp data/ah.sqlite /tmp/ah-full.sqlite   # or sqlite3 data/ah.sqlite ".backup /tmp/ah-full.sqlite"
sqlite3 /tmp/ah-full.sqlite "ATTACH '/tmp/ah-restore/raw-2027-01.sqlite' AS a; INSERT OR IGNORE INTO item_prices SELECT * FROM a.item_prices; DELETE FROM kv WHERE k LIKE 'retention_%';"
bun backtest.ts --db /tmp/ah-full.sqlite
```

## HTTP API (`serve.ts`)

All JSON, served on 127.0.0.1. The UI reads the database through a read-only connection; writes (events, watchlist, runs, dungeon clear times, feedback) go through a second connection, require a `Content-Type` of exactly `application/json` and refuse a foreign or unparsable `Origin`. Every request whose `Host` is not on the allowlist gets 421 (see [configuration.md](configuration.md), `allowedHosts`). The shared copy refuses every write except `POST /api/feedback`; see [shared-copy.md](shared-copy.md) for its limits.

The cached ranking endpoints (`rank`, `movers`, `movers/gone`, `crafting`, `market`) read only the parameters listed below; others are ignored. `top` is clamped to 1-500 on `/api/rank` and 1-2000 on `/api/crafting`, `limit` to 1-1000 on `/api/movers`, `days` to 1-90 and `hours` to 1-720.

| Endpoint | Purpose |
|---|---|
| `GET /api/meta` | House, snapshot counts, data age, next expected update |
| `GET /api/index` | Item, mob and recipe names for search |
| `GET /api/rank?minKills=&skin=1&all=1&zone=&top=&grey=1&suspect=1&group=solo&dungeonMobs=1` | Farm ranking; 55-60 dungeon clears are rows with `kind: "dungeon"` and a `dungeon` detail object (`group` defaults to 5-man) |
| `POST /api/dungeon-time {dungeon, minutes}` | Set (1-600) or clear (null) your clear time for a dungeon key; hidden on the shared copy |
| `GET /api/crafting?profession=&minProfit=&minMargin=&minSold=&incomplete=1&q=&top=&grey=1&suspect=1` | Crafting ranking |
| `GET /api/movers?vs=24h\|prev&minListings=&minPrice=&flag=all\|high\|cheap\|undercut\|thin\|sellnow` | Movers |
| `GET /api/market?days=` | Market dashboard |
| `GET /api/item/{id}`, `/api/item/{id}/heatmap`, `/api/sell/{id}?qty=` | Item detail, best time to sell, sell card |
| `GET /api/mob/{source}`, `/api/zones` | Mob detail, zone list |
| `GET/POST /api/events`, `DELETE /api/events/{id}` | Market events |
| `GET /api/movers/gone?hours=&minListings=&grey=1&suspect=1` | Items that had listings `hours` ago and have none now |
| `GET/POST /api/watch`, `DELETE /api/watch/{id}` | Watchlist; hidden on the shared copy |
| `GET/POST /api/runs?source=` | Logged farming runs; hidden on the shared copy |
| `POST /api/feedback {text, name?, page?}` | Header feedback form; 5 per visitor and 40 overall per hour, the shared copy's one write |
| `GET /api/tooltip/{id}` | Hover card; on the shared copy only for cached items |
| `GET /api/characters?q=&limit=` | Character autocomplete from the local index (`limit` 1-20) |
| `GET /api/icons` | Icon cache statistics |
| `GET /icons/{id}.jpg`, `/icons/spell/{id}.jpg` | Item and talent icons (placeholder SVG when unknown) |
| `GET /addon/ForeverAH.zip`, `/addon/Data.lua`, `/addon/version.json`, `/addon/ForeverAH-Updater.exe` | Addon download and the desktop updater's files. See [addon.md](addon.md) |
| `POST /login`, `POST /logout` | Shared copy only: the passphrase gate |
| `GET /api/cadence` | Blizzard publish cadence |
| `GET /api/candidate/{name-surname}`, `/api/candidate/{name-surname}/wcl`, `/candidate-media/{name-surname}/avatar\|main` | Candidate scouting: Blizzard character profile, Warcraft Logs, proxied render images. See [candidate.md](candidate.md) |
