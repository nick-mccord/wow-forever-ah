# Candidate scouting page

`#/candidate/<name-surname>` shows one WoW: Forever character for guild recruiting, top to bottom: profile header (active talents, average item level, GearScore, honorable kills, last login); equipment as the in-game character sheet with the 3D render in the middle and a gear list beside it; Warcraft Logs parses with a DPS / Healing toggle, one block per Forever raid with the last logged run and whether the character is locked out this week, and links to the official logs; both talent specs as in-game talent trees; every character stat; professions and PvP; reputations, mounts and pets, recent achievements; and an Appendix of recent Warcraft Logs reports. It is read-only and is also served on the shared guild copy.

The Blizzard "Raid progress" section was removed in v3: `/encounters/raids` returns nothing for Forever characters, and Warcraft Logs covers the same ground. It is no longer fetched.

Hash param: `?metric=dps|hps` picks the Warcraft Logs table, e.g. `#/candidate/testy-testerson?metric=hps`. Without it the page opens on the character's role (below); clicking the role's own metric removes the param again.

## Character addressing (verified 2026-12-22)

WoW: Forever is realmless. A character's address is the lowercase `{name}-{surname}` slug in namespace `profile-forever-us`, using the same client-credentials token as the rest of the app (`apiGet` in `lib/api.ts`). Examples below use the made-up `testy-testerson`.

- 200: `/profile/wow/character/{slug}` plus `/equipment`, `/specializations`, `/statistics`, `/character-media`, `/appearance` (not fetched since v2: customization choices were dropped from the page), `/professions`, `/pvp-summary`, `/encounters/raids` (no longer fetched, see above), `/reputations`, `/achievements`, `/collections/mounts`, `/collections/pets`, `/titles`, `/status`.
- 404: `/talents` and `/hunter-pets`. Talents are in `/specializations` as `specialization_groups[].specializations[]` (classic three-tree layout, two groups, one `is_active`).
- A character under level 10, or one that has not logged out since launch, returns 404 on the profile. The page says so.
- Blizzard's equipment response carries no item level on Forever, and Forever's static item data is missing most of a sampled level 60's gear (13 of 18 equipped items are 404 in `static-forever-us`). Item levels are resolved per item, first hit wins (`lib/item-level.ts`): the app's item data (`data/sources/forever-kb/items.json`), then Blizzard `/data/wow/item/{id}` in `static-forever-us` then `static-classic1x-us` (`fetchTooltip` in `tooltips.ts`, cached in `data/tooltips.sqlite` like hover tooltips, now with the `level` field), then Wowhead's public tooltip JSON for the Forever data environment (`nether.wowhead.com/tooltip/item/{id}?dataEnv=16`, only the "Item Level" number is kept; cached in `item_levels_ext` in the same file). Some of those items exist only on Wowhead. Each item's tooltip names its source; anything none of them has stays unknown and the header says "n/m known". Classic Era levels can differ from Forever's for re-used items (the Five Thunders set reads ilvl 55-65 there).
- `/encounters/raids` was empty for the sampled character. The mapper handles the retail shape (expansions, instances, modes); that shape is assumed, not observed on Forever.

## Talent trees (verified 2026-12-22, `static-forever-us`)

- `/data/wow/talent-tree/index`: 200. `spec_talent_trees[]` hrefs are `.../talent-tree/{classTreeId}/playable-specialization/{specId}` (shaman: tree 1082, specs 375 Elemental Combat, 373 Enhancement, 374 Restoration, in game order).
- `/data/wow/talent-tree/{treeId}/playable-specialization/{specId}`: 200. `spec_talent_nodes[]` has `display_row` (tier 1-7), `display_col`, `raw_position_x/y`, `unlocks`/`locked_by` (node ids), and `ranks[]` with each rank's `tooltip.talent.id`, spell id and description. `display_col` is class-wide (Elemental 1-4, Enhancement 7-10, Restoration 14-17), so `lib/talents.ts` shifts each tree to start at column 1, assuming each tree uses its leftmost column (all three shaman trees do). Dependency arrows (`unlocks`) are not drawn yet.
- `/data/wow/talent-tree/{treeId}` (class tree, 50 nodes for shaman) and `/data/wow/talent/{id}` (`rank_descriptions[]`) also answer 200; the page doesn't need them. `/data/wow/media/talent-tree/...` is 404.
- The profile's `/specializations` lists only spent talents (`talent.id`, `talent_rank`); they are matched to tree nodes by talent id. A spent talent missing from the tree data is listed under the tree, never dropped.
- Icons: `/data/wow/media/spell/{spellId}` returns `assets[key=icon]` on `render.worldofwarcraft.com/forever-us/icons/56/{fileDataId}.jpg`.
- Trees are cached on disk in `data/talent-trees/` for 7 days (a stale copy is used if a refresh fails). If the trees can't be loaded the page falls back to a per-tree list of spent talents.

## Item sources

The gear list's Source column and the "Source:" line in each item tooltip say where an item comes from. `bun import-sources.ts` builds the `item_source` table (`item_id, kind, boss, instance, instance_kind, pct, kills, confidence, origin, via`); `lib/item-source.ts` picks the line to show. The API adds `source: {label, detail, confidence, links}` to every equipment entry at response time, so a new import needs no restart once the server runs this code.

Data from [ForeverDB.net](https://foreverdb.net) (GPL-3.0; section 7(b) requires that credit). The import reads `Data/Loot.lua` and `Data/GearSources.lua` from the Companion addon download manifest (`https://foreverdb.net/downloads/addon-manifest.json`), checks each file's sha256, skips unchanged files, and parses them as text (never executed). Their robots.txt allows tools to use these files; the paid `/api/v1` is not used.

Order of preference: ForeverDB sources seen in Forever (boss drops with the most looted kills first), ForeverDB Classic data, ForeverDB unconfirmed client clues, wow-forever-kb (Classic databases), then the app's own drop table. Labels: "(17 kills)" is the sample the rate was measured over; "(Classic rate)" means the drop was seen in Forever but the percentage is Classic's; "(Classic data)" means the source itself is from Classic and may differ; "(unconfirmed)" is a client clue. Items none of them knows read "Unknown" with links to their ForeverDB and Wowhead pages (neither Wowhead's pages nor Mobalytics are scraped).

Run it weekly; it needs no key. `--no-fetch` re-parses the files already in `data/sources/foreverdb/`.

## GearScore

`lib/gearscore.ts` is an original TypeScript implementation of the GearScore module of the TacoTip addon by anzz1 (Classic/TBC/WotLK, based on GearScoreLite by Mirrikat45): `gearscore.lua` at github.com/anzz1/TacoTip, commit `99cb7f2e`, whose numeric weights it uses. Slot weights (`GS_ItemTypes`), formula tables A/B/C, scale 1.8618, the rarity remap (legendary x1.3, common/poor x0.005, heirloom fixed at 187.05), shirt and tabard excluded, a two-hander's own weight of 2.0, both weapons halved when a two-hander is paired with an off-hand, and the hunter weights (melee x0.3164, ranged x5.3224). Labelled "GearScore (TacoTip formula)" with an ⓘ: it is an addon convention, not a Blizzard number, and Forever's item levels run higher than Classic Era's, so compare it only between Forever characters. Items with an unknown level score 0 and are named in the ⓘ.

## Server endpoints (`serve.ts`)

| Endpoint | Purpose |
|---|---|
| `GET /api/characters?q=<text>&limit=10` | Autocomplete from the character index only (no upstream call). `q` 2-40 letters, spaces, hyphens, apostrophes, else 400; `limit` clamped to 1-20. Returns `[{slug, name, surname, level, classId, class, guild}]`, cached 60 s per query |
| `GET /api/candidate/{slug}` | Mapped profile (`lib/character.ts`). 400 bad slug, 404 unknown character, 429 lookup cap hit, 502 Blizzard down |
| `GET /api/candidate/{slug}/wcl` | Warcraft Logs summary (`lib/wcl.ts`). 404 unless the character was looked up first |
| `GET /candidate-media/{slug}/avatar`, `/main` | Proxied render images (avatar jpg, full-body png) |
| `GET /icons/spell/{spellId}.jpg` | Talent icons, same cache and throttle as item icons (`/icons/{itemId}.jpg`) |

- **Validation:** `normalizeSlug` accepts "Name Surname" or "name-surname" and allows only letters (Latin-1 and Latin Extended-A) and one hyphen, 2 to 24 letters each side. Everything else is a 400 before any upstream call. The slug is still `encodeURIComponent`-ed into the Blizzard path.
- **Caching:** profiles in memory for 15 minutes (not-found for 5), at most 300 characters. One fresh lookup is about 14 Blizzard calls. WCL results are cached for 1 hour (errors for 5 minutes). Render images are cached on disk in `data/candidate-media/{characterId}-{key}.{ext}` for 24 hours, and a stale copy is served if the refresh fails.
- **Shared copy:** GET only, like everything there. Fresh lookups are capped at 60 per hour on the shared copy, so guests can't spend the Blizzard quota (36,000 per hour) the snapshot job needs. Item icons for a looked-up character's gear are allowed through the guest icon gate.
- **Icon proxy allowlist:** item and spell icon URLs from Blizzard's media records must pass `isIconUrl` (https `render.worldofwarcraft.com`, default port, no credentials, path `/{ns}/icons/{size}/{name}.jpg`), redirects are refused, the response must be `image/*` and at most 1 MB; ids must be integers below 10^9 (the route only accepts 1-9 digits). On the shared copy a spell icon is only looked up for spell ids that appear in a talent tree this server has shown.
- **Image proxy is not an open proxy:** it only fetches a URL Blizzard returned in `/character-media` for a character already in the cache. The URL must be `https://render.worldofwarcraft.com` on the default port with no credentials (`isRenderUrl`), redirects are refused, the response must be `image/*`, and it is capped at 8 MB. Needed because the shared copy's CSP is `img-src 'self' data:`.

## Warcraft Logs

**Status: key added 2026-12-22.** Verified live that day:

- The Forever API lives on its own host: `https://forever.warcraftlogs.com` (token `POST /oauth/token`, GraphQL `/api/v2/client`). `www.warcraftlogs.com` only knows retail zones.
- Zones 3001 (Onyxia's Lair), 3002 (Hyjal Summit), 3003 (The Barrow Deeps) are confirmed.
- Characters are named "Name Surname"; `serverSlug` is the ruleset slug (`pvp`, `normal`), `serverRegion` is `us`. The page links to the character by its WCL id.
- The website itself still answers a bot check ("One Quick Check") to automated clients; only the API is used.

How it works: client credentials (`POST https://forever.warcraftlogs.com/oauth/token`, Basic auth) then GraphQL at `https://forever.warcraftlogs.com/api/v2/client` with a Bearer header. The token is never in a URL. Character identity travels only as GraphQL variables. Query 1 gets `zoneRankings` per Forever zone for `dps` and `hps`, plus `recentReports(limit: 10)`. Query 2 gets `encounterRankings` for up to 16 bosses with kills, to link the best-ranked kill (`/reports/{code}#fight={id}`). Report codes are validated before a link is built. The parser is unit-tested against fixtures shaped per the v2 schema (`test/wcl.test.ts`), not against a live response.

Credentials: `WCL_CLIENT_ID` and `WCL_CLIENT_SECRET` env vars, else macOS Keychain generic passwords `warcraftlogs-client-id` and `warcraftlogs-client-secret` under the Battle.net account (`BNET_KEYCHAIN_ACCOUNT`, else config `keychain.bnetAccount`). Create a client at https://www.warcraftlogs.com/api/clients (no redirect URL needed), then:

```sh
security add-generic-password -a wow-forever-ah -s warcraftlogs-client-id -w '<client id>'
security add-generic-password -a wow-forever-ah -s warcraftlogs-client-secret -w '<client secret>'
```

Restart the servers afterwards. The first real lookup will show whether the API knows Forever characters: "not-found" for a character you know has logs means the `serverSlug` guess is wrong.

## Character index and autocomplete

Blizzard has no character search on Forever (`/data/wow/search/character` is 404), so the app keeps its own index of characters it has seen, and the header search bar suggests from it while a `#/candidate…` page is open. Everywhere else the bar stays the item, recipe and mob search.

**Search bar (character mode).** Placeholder "Search characters: Name Surname". Suggestions show `Name Surname · level class · <guild>` in class colour; arrow keys, Enter or click opens `#/candidate/name-surname`. Enter on text with no suggestion looks the name up directly, as the old in-page box did (so a character the index has never seen still works). Requests are debounced 120 ms, and a response for older text is dropped. The candidate page has no search box of its own any more; with no character selected it shows a hint pointing at the bar.

**Tables** (`lib/roster.ts`, created at server start and by the crawl, in `ah.sqlite`):

- `characters(slug PK, name, surname, level, class_id, race_id, faction, guild_slug, guild_name, source, seen_at, name_f, surname_f, full_f, looked_up_at)`. `*_f` are folded for search: lowercase, accents removed, `ß`→`ss`, `ø`→`o` and similar. Search is a prefix match (SQLite `GLOB`, indexed) on name, on surname and on "name surname"; exact full name first, then characters looked up on the candidate page (newest first), then name prefix, then surname prefix, then higher level. Hyphens in the query count as spaces, apostrophes are dropped.
- `guilds(slug PK, name, faction, members, roster_at, tried_at, last_status, source)`. A roster is re-fetched when `tried_at` (or `roster_at`) is older than 24 h; a failed fetch also waits 24 h.
- `guild_names(name PK, slug, checked_at)`: Warcraft Logs guild name to Blizzard slug, so a name is probed once. A name no variant resolves is re-probed after 7 days.
- `class_names(id PK, name, fetched_at)`: from `/data/wow/playable-class/index` (static namespace), refreshed when older than 30 days. No hand-typed class table.

**Who writes.** A lookup or roster row is authoritative, including the guild (a lookup with no guild makes the character guildless). A Warcraft Logs row only adds characters the index doesn't have yet; it never overwrites Blizzard's data. Characters who leave a guild keep their old guild until a lookup or another roster says otherwise.

**Feeding it.**

1. Every successful candidate lookup upserts that character and, when its guild's roster wasn't attempted in the last 24 h, fetches the roster in the background (one Blizzard call, never awaited by the page; one in flight per guild). On the shared copy this rides on the existing 60-lookups-per-hour cap.
2. `roster-crawl.ts`, nightly. Seeds guild names from Warcraft Logs `characterRankings` for every encounter in zones 3001-3003 (23 bosses, US region, first page of 100 by default; `--pages` for more), also adding the ranked characters themselves; resolves each new name to a Blizzard guild slug; then fetches every known guild's roster not attempted in 24 h, oldest first.

```sh
bun roster-crawl.ts                    # the nightly run (one summary line on stdout, exit 0)
bun roster-crawl.ts --dry-run          # no network, no writes: how many rosters a real run would fetch
bun roster-crawl.ts --max-guilds 50 --pages 1 --wcl-budget 100 --no-wcl --guild test-guild --verbose
```

Exit 1 only when there is no Blizzard token or the database fails; a WCL problem (not configured, budget, error) only skips seeding and is named in the summary line. It stops starting new work after 9 minutes. Idempotent: a re-run within 24 h fetches no roster and re-probes no known guild name.

**Guild slug rules (probed 2026-12-22, `/data/wow/guild/{slug}` in `profile-forever-us`).** Lowercase, spaces become hyphens, and the lookup is case-insensitive: "MiXeD cAsE" → `mixed-case`, "test guild" → `test-guild`, "Three Word Guild" → `three-word-guild`. Every guild name on the first rankings page probed resolved with that rule. Blizzard returns the guild's own casing, which can differ from WCL's. Accents are KEPT: "Exámple" → `exámple`. Never fold them: `example` is a different guild. So a slug only counts when the guild name Blizzard returns matches WCL's, ignoring case and apostrophes only (`sameGuildName`). All 637 names resolved in the baseline used the first variant. Not yet observed: a guild name with an apostrophe; the crawl then tries the apostrophe dropped, then as a hyphen. 5 WCL names didn't resolve: 404s (probably renamed or disbanded since the logged kill), a name containing a slash (can't be a slug), and a WCL name with an extra prefix that the name check rejects. Assumed: a guild name is unique across Forever's rulesets (PvP, Normal, Roleplay); if two rulesets had the same name, the slug would find only one of them.

**Roster shape (verified).** `GET /data/wow/guild/{slug}/roster` returns `guild {name, id, faction}` and `members[]`, each `{character: {name, surname, slug, id, level, playable_class.id, playable_race.id, faction.type, key.href}, rank}`. Forever rosters carry `surname` and `slug` directly; the slug in `key.href` is the fallback (`slugFromHref`).

**Budgets.**

- Warcraft Logs: hourly 1,000 points, plus a hidden "database points" budget that `rateLimitData` doesn't show (error "no database points remaining"). One `characterRankings` page costs about 2 hourly points (measured 260.92 → 262.93); a candidate page lookup about 52. The database budget is the one that binds: in the baseline it refused the 32nd query while the hourly counter stood at about 370 of 1,000, which is why the default is now 1 page per boss (23 queries). The crawl reads `pointsSpentThisHour` on every query, stops at `--wcl-budget` (default 350) and on any points error, and reports what it spent. A refused run still fetches every roster; it only seeds fewer new guild names. Run it when nobody is scouting: a candidate lookup in the same hour competes for the same database budget.
- Blizzard: 100 req/s and 36,000 req/h per client, shared with the hourly snapshot. The crawl throttles itself to 20 req/s with 4 workers: one call per known guild per day, plus 1-4 calls per newly seen guild name.

**First run, roughly.** With 2 pages per boss, the database budget refused the 32nd WCL query; the run still resolved several hundred guild names and fetched rosters up to the 500-roster cap in under two minutes. A second `--no-wcl` run fetched the remaining rosters in seconds, and a third made no calls. A refused run now reports the WCL points it spent.

**Ranking note.** A two-letter prefix can match hundreds of indexed characters, so characters looked up on the candidate page rank first (`looked_up_at`, kept across roster refreshes). Without this, a character can be buried behind many others on a short prefix.

## Code

- `lib/character.ts`: slug validation, render-host and icon allowlists, section list, fetch fan-out, response mapping, gear summary (pure).
- `lib/item-level.ts`, `lib/gearscore.ts`, `lib/talents.ts`: item-level resolution order, GearScore, talent-tree layout (pure; the server injects the fetchers).
- `lib/wcl.ts`: Warcraft Logs client, query builders, parsers, links; also the crawl's encounter and characterRankings queries.
- `lib/roster.ts`, `lib/roster-crawl.ts`, `roster-crawl.ts`: character index (schema, upserts, search), the crawl as a pure function over injected fetchers, and its CLI.
- `web/ui/search.js`: the header search; on `#/candidate…` it switches to character mode.
- `lib/foreverdb.ts`, `lib/item-source.ts`, `import-sources.ts`: item sources (download and parsers, resolver and table, import). Tests in `test/item-source.test.ts` use made-up data in the same Lua shape (`test/fixtures/foreverdb/`); no ForeverDB rows are included.
- `web/pages/candidate.js`, `web/css/candidate.css`: the page. Item and talent hover cards use the shared tooltip (`web/ui/tooltip.js` `setLocalTips`, `data-local-tip`); they open on hover, keyboard focus, or tap.
- Tests: `test/candidate.test.ts` (fixtures in `test/fixtures/candidate/` are synthetic responses for a made-up character in the shape of the real API, plus the mage talent trees, the talent-tree index and an invented item 990406), `test/candidate-v2.test.ts` (GearScore, item-level fallback, talent layout, icon allowlist), `test/wcl.test.ts`, `test/serve-candidate.test.ts` (shared-copy routes incl. `/api/characters`, no network), `test/roster.test.ts` (index, search, slug rules, crawl planning; fixtures in `test/fixtures/roster/` are a synthetic roster and a synthetic characterRankings page in the shape of the real responses, plus the Forever encounter list and the class index).
