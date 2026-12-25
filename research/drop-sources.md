# WoW Forever drop-source evaluation (client 1.60.1)

Researched 2026-12-08, web only, a few page reads per source, no bulk scraping. Items marked UNVERIFIED were not confirmed by reading the primary page.

## Ranked recommendation (top 3)

1. Forever Drop Tables Data (CurseForge, Data.lua, CC BY-SA 4.0). It is the only source I found that is crowd-sourced Forever kill/loot counts, redistributable, local-parseable, and updated daily (last file 2026.12.08.12). It has raw counts per mob per item (about 2,400 mobs), so you get percentage AND corpse count, and can compute your own confidence intervals. Integrate: download the addon zip on a schedule, parse Data.lua (a Lua table) with a small Lua-table parser in bun, store npcId/itemId/kills/drops, and carry the corpse count as a weight. Attribute CC BY-SA. Its API docs are in Api.lua, with GetChance(npcId,itemId) returning percent and corpse count. Also carries money per kill and skinning (per ForeverDB's description).
2. ForeverDB (CurseForge forever-db, rebuilt twice daily, v2026.12.08.135). It merges everything (Forever client tables, QuestieDB, VMaNGOS, CMaNGOS, pfQuest, Drop Tables, player recordings from DBCollector/ForeverDB Sync) into one global `ForeverDB` Lua table, drop chance stored as chance per 10000 (0 = unknown), and says recordings always win over datamined/copied data. Use it as the broad fallback and for NPC/zone/spawn coverage including Forever-new NPCs; use #1 where you need sample sizes. Its page states no per-rate sample counts, so you cannot tell recorded from copied rows unless the GitHub build tooling exposes provenance (UNVERIFIED, check its repo).
3. Your own loot logs, via LootInsight Forever 3.0.0 (GPLv3, logs kills, loot, observed drop rates, AH value; guild sync) and/or Forever Drop Tables 0.7.2 (`/dt export`, repo github.com/valcheffnet/DropTables). Use them to calibrate the top-N farms you actually run, and to detect where #1/#2 are Classic-derived. The addons' SavedVariables file names are not stated on their pages; inspect WTF/Account/<acct>/SavedVariables after one session. The kills-per-hour input comes only from this source (own timestamps), nothing public gives it.

Baseline underneath all three: vmangos/CMaNGOS classic-db (GPL) for items nobody has sampled yet. Treat any row sourced from it as a prior, not a measurement. Weight: observed (kills >= ~30) over Forever-DB over Classic prior; shrink small samples toward the prior (Beta prior), because low-N percentages are noisy (TheWoWDB shows rows with 16-29 kills; one addon notes 10 kills gives an error bar the size of the number).

Cross-check with community farm reports (see validation section) and gate ranking on a minimum-sample flag.

## Per-source table

| Source | Covers | % and sample size | Collection method | Freshness | Bulk/local access | ToS on automated access |
|---|---|---|---|---|---|---|
| Forever Drop Tables Data (curseforge.com/wow/addons/forever-drop-tables-data) | Mob drops (about 2,400 mobs), trash and bosses; skinning icons in main addon; gathering not mentioned | Raw counts, GetChance returns % plus corpse count | Crowd-sourced `/dt export` pasted to a share page, bot merges; also merges EG Link and Everloot counts | Updated 2026-12-08, game 1.60.1 | Data.lua in addon zip (Lua), API in Api.lua; 1,460 downloads | Data CC BY-SA 4.0 (also CC BY 4.0 EG Link, MIT Blackthornes Farmer); addon page lists "Custom License" too (UNVERIFIED what it says) |
| ForeverDB (curseforge.com/wow/addons/forever-db) | Creatures, objects, containers, world drops, vendors, spawns, new Forever NPCs | Chance per 10000, 0 = unknown; no counts stated | Merge: client tables, QuestieDB, vmangos, cmangos, pfQuest, Drop Tables loot counts, player recordings (win over all). "Wowhead is not scraped" | 2026-12-08, twice-daily builds | Global `ForeverDB` Lua tables in 3 LoadOnDemand folders; GitHub repo builds slices | Merged data GPL-3.0; Drop Tables part CC BY-SA 4.0; LICENSE files ship in zip |
| Forever Wiki (foreverwiki.net) | 21,094 items, 11,138 NPCs, every zone, some dungeons tagged new | Unmeasured = "Unknown"; Classic-derived rows badged "Classic data"; no counts seen | Client tables, QuestieDB, CMaNGOS Classic DB for loot | Build 1.60.1.71139, DB stamp 2026-12-01 | No API/export seen | Only a fan-site disclaimer; no clause found |
| TheWoWDB (thewowdb.com/wow-forever/drop-rates/) | 731 creatures, 1,010 items; creature gets a table at 5 kills | % of looted corpses incl. empty; kill counts shown; some rows 16-29 kills | In-game "TheWoWDB Companion" addon, player-recorded; says nothing copied from other versions | No date given | Page is 342k chars; no API/export seen | No terms found in content read (UNVERIFIED, read their ToS/robots before any fetch) |
| foreverdroprate.com | About 46,000 looted corpses, 101 zones (per search snippet) | Kill-count based | Player-counted | Unknown | UNVERIFIED: site returned 403 to my fetch | UNVERIFIED (blocks automated fetch; assume no scraping) |
| gBlaku/wow-forever-kb (github.com/gBlaku/wow-forever-kb) | About 23k items, quests, vendors, loot | Drop % from vmangos Classic; no sample counts; about 7,500 hidden Forever items have no data | Client DB2 via wago.tools, Questie, vmangos | Daily GitHub Action | api/item_sources.json/.csv, items, quests, wow_forever.db (22 MB SQLite), CORS, no key | No license stated for its own data; sources GPLv3/GPLv2; not Blizzard-affiliated |
| EzWoW Data (curseforge ezwow-data) | Items, drop chances, boss drops, rares, spots incl. Forever-new NPCs | Chance from CMaNGOS Classic-DB (a Classic prior, not Forever-measured) | CMaNGOS copy plus Forever boss drops | v1.0.32-forever, 2026-12-05 | Lua addon data, format unstated | GPLv3, LICENSE-DATA.md ships |
| WhatItDrops 1.7.0 (curseforge whatitdrops) | Mobs, bosses, quest-item flags from CMaNGOS vanilla 1.12 | Chance only, no counts | Copied from cmangos classic-db; page says "Forever is Vanilla-based but not identical to the 1.12 server data" | 2026-12-06 | Lua data packs | GPLv3 data |
| Wowhead Forever (wowhead.com/forever/...) | Items, NPCs (e.g. /forever/npc=6 "Kobold Vermin - NPC - WoW Forever"), item-finder; Wowhead Client added Forever support 2026-09-17, loot tracking update 2026-09-30 | I fetched one NPC page: no Drops tab visible via my fetch tool. UNVERIFIED whether drop % "count" shows in browser; Questionable Drops addon claims its Forever drop chances come from "Wowhead Forever" | Crowd-sourced via Wowhead Client uploader | Live | None official; Wowhead has historically declined to offer an API | Could not retrieve Wowhead's ToS (404 on /terms-of-use). UNVERIFIED. A Wowhead forum thread says staff avoid an API because it would ease scraping. Treat as no-scrape |
| WarcraftDB / Lexicon Client (forever.warcraftdb.com, warcraftdb.com/client) | Hidden/unlisted entities found by players; launched with Forever; filters, comments | Drop rates not mentioned | Crowd-sourced client (Windows/Linux) | Article 2026-11-05 | Export not mentioned | License not mentioned; UNVERIFIED |
| Everloot (everloot.app) | Open DB and addon, census, AH scans | Facts public after 3 installs agree (per Brandfetch, third party); counts feed Drop Tables | Crowd-sourced addon | Unknown | Unknown | Data CC BY-SA 4.0 per Drop Tables notice and Brandfetch; UNVERIFIED on its own site |
| BrokenCodex (curseforge brokencodex, brokenmeta.gg) | Every Forever dungeon/raid/boss and drop, item-source tooltips; needs Broken Meta HUB | Unknown, likely boss-table not % (UNVERIFIED) | Unknown (likely datamined/curated) | Unknown | In-addon only | Not read; UNVERIFIED |
| metaforge.app/wow-forever/database | Forever item DB with stats pages | UNVERIFIED | UNVERIFIED | Live | My fetch returned 403 | UNVERIFIED (blocks fetch) |
| warcraft.wiki.gg Forever NPCs/items categories | About 195 new NPCs, Forever items | Wiki prose, no rates expected | Hand-edited | Live | MediaWiki API exists, so categories are listable with a few calls | Not read; wiki.gg content is normally CC BY-SA (UNVERIFIED), check API etiquette |
| ForeverChanges addon (curseforge foreverchanges) | Flags Forever vs Classic differences, teal glow for non-vanilla items; item pages show drop figures | Its source for percentages is unstated (a blogger found 53% vs 15% for Gold Dust, so it is wrong or Classic-derived in places) | Fork of Forever Quest Tint | Beta-era | In-addon | Unread |
| Quest Luck / QuestDropRates 1.5.3 | Quest-item drops only | Personal drops/kills; QuestLuck players send kill/loot records merged into QuestDropRates data | Crowd-sourced plus local | 2026-11-15 | In-addon; SavedVariables name unstated | Unread |
| Blizzard Game Data API (your price source) | Prices only, no loot | n/a | Official | Live | Official API | Developer API terms (as quoted in a forum post, UNVERIFIED against the live ToU): "Except as permitted through authorized use of the Blizzard Developer APIs, You will not perform any data-mining, scraping, crawling, or use any processes that sends automated queries to Blizzard or any Blizzard game, service, or website." Also "You are not allowed to sell, license or otherwise transfer the Data to any third party." Irrelevant to community datasets but binds your AH side |

## Notes on Forever vs vanilla drops

- Treat any row from CMaNGOS/vmangos as Classic prior. WhatItDrops, EzWoW, gBlaku KB and Forever Wiki all say so. Forever added about 5,212 new items and changed 2,484 original ones (Rankedboost, UNVERIFIED), and adds hundreds of new drops (Icy Veins), plus about 7,500 client-hidden items with no data anywhere (gBlaku KB).
- Quest-item drops: GamesRadar quotes a dev saying quest drops are not changing, with fairness logic under the hood; PCGames reports bad-luck protection (UNVERIFIED in English). A player log of 4,065 kills (gitm.gg, 2026-12-02) found rates at or above the ForeverChanges figures, no sign of reductions, but samples of 14-41 kills per item.
- Gold farming only cares mainly about non-quest drops (cloth, greens, vendor trash, chests, world drops), which the Quest-focused addons (QuestLuck, QuestDropRates) do not cover. Drop Tables and LootInsight are the ones that do.

## Validation for rankings (community gold/hour)

- MeinMMO 2026-12-04, YouTuber Frostadamus: Zul'Mashar (Eastern Plaguelands) about 50 gold/hour first try, about 100 with world buffs, about 150 with an epic drop; prices sampled 2026-12-03 under PvE ruleset. One player, self-reported, treat as a sanity band only.
- Boosting-site guides (rankedboost, skycoach, gameboost, expcarry etc.) cite 45-55 gold/hour and name Felwood, Un'Goro, Plaguelands, Blasted Lands. Conflict of interest; use as weak evidence.
- No Discord dataset or spreadsheet with measured Forever gold/hour found. Forever Drop Tables' Loot Finder sorts by gold per hour, which could be used as a competing reference ranking to diff against yours.

## Gaps and risks

- None of the aggregate sites offers a documented public API except gBlaku KB (static JSON). Plan on addon zips as the data transport, not scraping.
- Wowhead, metaforge, foreverdroprate and TheWoWDB: no machine-access permission found; do not scrape. Ask owners if wanted.
- Corpse sample counts are the quality gate. Mobs outside the 2,400 covered will fall back to Classic priors.
- Kills per hour and respawn/competition effects are not in any dataset.

## Sources

- https://www.curseforge.com/wow/addons/forever-drop-tables-data
- https://www.curseforge.com/wow/addons/forever-drop-tables
- https://github.com/valcheffnet/DropTables
- https://www.curseforge.com/wow/addons/forever-db
- https://www.curseforge.com/wow/addons/lootinsight-forever
- https://www.curseforge.com/wow/addons/quest-drop-rates
- https://www.curseforge.com/wow/addons/questluck
- https://www.curseforge.com/wow/addons/whatitdrops
- https://www.curseforge.com/wow/addons/ezwow-data
- https://www.curseforge.com/wow/addons/foreverchanges
- https://www.curseforge.com/wow/addons/brokencodex
- https://github.com/gBlaku/wow-forever-kb
- https://www.foreverwiki.net/
- https://thewowdb.com/wow-forever/drop-rates/
- https://foreverdroprate.com/
- https://ahledger.com/data (429 to my fetch, content UNVERIFIED)
- https://www.wowhead.com/forever/client
- https://www.wowhead.com/forever/npc=6
- https://www.warcrafttavern.com/forever/news/help-build-a-better-database-for-wow-forever-with-the-lexicon-client/
- https://forever.warcraftdb.com
- https://metaforge.app/wow-forever/database
- https://warcraft.wiki.gg/wiki/Category:Forever_items
- https://gitm.gg/guides/wow-forever-drop-rates/
- https://mein-mmo.de/en/up-to-150-gold-per-hour-in-wow-forever-classic-pro-finds-currently-the-best-gold-farm,1598935/
- https://www.gamesradar.com/games/world-of-warcraft/wow-forever-dev-says-quest-drops-arent-changing-in-the-mmo-but-blizzard-has-added-a-bit-of-under-the-hood-functionality-that-makes-them-fairer/
- https://us.forums.blizzard.com/en/blizzard/t/questions-about-blizzard-developer-api-terms-of-use/57897
- https://rankedboost.com/world-of-warcraft/forever/gold-farming/
