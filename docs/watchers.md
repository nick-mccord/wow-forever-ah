# Jobs and watchers

Every job prints `NO_ACTION` when there is nothing to report and a short summary otherwise, so any scheduler or wrapper can forward only real output (email, chat, notification). Write jobs accept `--dry-run`.

## `snapshot.ts` (hourly)

Pulls gear and commodity auctions for each configured house, stores per-item aggregates, estimates sales from auctions that vanished, logs every request in `fetch_log`, then refreshes rollups, the market series and a capped batch of tooltips. Blizzard publishes about hourly, so a pair of runs a few minutes past the usual publish minute (e.g. `35,55 * * * *`) catches each one; an unchanged house costs a `304`.

It alerts only after several failed runs in a row, and once more on recovery. The failure streak lives in `data/snapshot-state.json`; `data/last-success.txt` is touched on every good run for external staleness checks. It always exits 0 so a scheduler's failure breaker never disables it. `SNAPSHOT_FORCE_FAIL=1` exercises the alert path without calling the API.

## `recipe-watch.ts` (daily)

Re-fetches every Forever profession recipe and diffs it against the cache in `data/sources/bnet-recipes/`. Changes are logged in `recipe_changes`, the cache and recipe tables are rebuilt, and one `patch` event is added per run so it appears on the Events page and as a chart marker.

## `item-watch.ts` (weekly, after maintenance)

Re-fetches every cached item tooltip and diffs stats, armor, damage, binding, effects, requirements, quality and vendor sell price. Changes go to `item_changes`, the tooltip cache and `items.vendor_sell` are updated (vendor price is the ranking's fallback), and one `patch` event is added per run. `--limit N` checks only the first N items.

## `patch-watch.ts` (daily)

Reads Blizzard's official WoW: Forever hotfix posts from the public forum JSON (one request per topic page, descriptive User-Agent), splits them into dated sections, and asks a small LLM to judge each new or edited section for auction-house impact: drop rates, recipes and reagents, vendor prices, consumable effects, raid access, AH rules. Relevant sections become `patch` events naming the items involved. `--no-llm` records sections without judging them.

## `tooltips.ts`

Prefetches tooltips for every item seen on the AH, in a drop table or in a recipe into `data/tooltips.sqlite`, so hovering in the UI never calls Blizzard. `--refresh` re-fetches everything after a patch; `--retry-misses` retries items cached as missing.

## `abuse-watch.ts` (daily, shared copy only)

Reads the last 24h of `data/access-public.jsonl` and flags wrong-passphrase guessing and lockouts, a possibly leaked passphrase (too many signed-in IPs or new countries), scrapers, scanner probes and server errors. It checks the tunnel and public service are up, appends a summary to `data/abuse-daily.jsonl`, and prunes the access log to 14 days.

## `feedback-notify.ts` (every 15 minutes or so, shared copy only)

Prints every guest feedback message (the header Feedback button, `lib/feedback.ts`) not yet forwarded as one digest and marks them sent, or `NO_ACTION` when there is nothing new, so a scheduler can forward its output to a chat. `--dry-run` prints without marking.

## `deploy/backup.ts` (nightly, optional)

Online copy of each `data/*.sqlite` with `VACUUM INTO` from a read-only connection (consistent while other jobs write), `quick_check`, gzip, then `rsync` over SSH to a configurable remote host and path, pruning to the newest N copies. Every command is an argv array; no shell interpolation. Target host and path come from configuration (see [configuration.md](configuration.md)).
