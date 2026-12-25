#!/usr/bin/env bun
// Rank farm sources by expected gold per hour. Scoring lives in lib/rank.ts (shared with serve.ts):
//   per kill = sum over drops (expected qty per kill x value), gold/hour = per kill x kills per hour
// Value of an item = max(vendor sell price, AH price x liquidity), where AH price (only with 3+
// listings) is the lower of p20 and median in the latest snapshot of the house (gear + commodities), held at the 7-day
// median only for anomalies (lib/anomaly.ts), and liquidity halves an
// item with no estimated sales in 7 days. Coin (item 0) is worth face value.
// Your own logged runs (origin own-log) override database rates and the pace estimate.
//   bun rank.ts [--house 113] [--top 25] [--zone "Eastern Plaguelands"] [--min-kills 30] [--skin] [--all] [--grey] [--suspect]
// --grey / --suspect value grey items / suspected gold-selling listings at their AH price (default: vendor only).
// --all also lists sources with no pace (dungeons, Forever-only maps) and ranks everything by gold per kill.
// Level 55-60 dungeons appear as whole clears ("per kill" = per clear, lib/dungeons.ts), 5-man unless --solo; their
// mobs are hidden as single rows unless --dungeon-mobs.
import { parseArgs } from "node:util";
import { openDb } from "./lib/db";
import { MIN_SEEN, loadPricing, rank } from "./lib/rank";
import { loadConfig } from "./lib/config";

const { values } = parseArgs({ options: {
  house: { type: "string" }, top: { type: "string", default: "25" }, zone: { type: "string" },
  "min-kills": { type: "string", default: "30" }, skin: { type: "boolean" }, all: { type: "boolean" }, grey: { type: "boolean" }, suspect: { type: "boolean" },
  solo: { type: "boolean" }, "dungeon-mobs": { type: "boolean" },
} });
const cfg = loadConfig();
const houseId = Number(values.house ?? cfg.houseIds[0]);
const minKills = Number(values["min-kills"]);
const db = openDb();
const g = (c: number) => (c / 10000).toFixed(2) + "g";

const { pricing, rows, dropCount } = rank(db, { houseId, minKills, skin: values.skin, all: values.all, zone: values.zone, group: values.solo ? "solo" : "5man", dungeonMobs: values["dungeon-mobs"] },
  loadPricing(db, houseId, undefined, { includeGrey: values.grey, includeSuspect: values.suspect }));
if (!dropCount) { console.log("No drop data. Run: bun import-drops.ts"); process.exit(0); }
const snaps = pricing.snaps;

console.log(`House ${houseId} | ${pricing.ah.size} AH-priced items | ${snaps} snapshots${snaps < 8 ? " (liquidity check starts after 4 runs)" : ""} | min ${minKills} kills${values.skin ? " | incl. skinning" : ""}${values.grey ? " | incl. grey" : ""}${values.suspect ? " | incl. suspected gold-selling" : ""}`);
console.log(`Pace 'est' = flat 60 kills/h guess; log real runs with log-run.ts to replace it. Gold/h counts drops seen on ${MIN_SEEN}+ corpses; rarer drops show as Luck/kill.\n`);
console.log(["#".padEnd(4), "Source".padEnd(34), "Zone".padEnd(20), "Gold/h".padStart(8), "Per kill".padStart(10), "Kills".padStart(7), "Luck/kill".padStart(10), "  Top reliable drop"].join(""));
rows.slice(0, Number(values.top)).forEach((r, i) => {
  console.log([String(i + 1).padEnd(4), r.source.slice(0, 33).padEnd(34), (r.zone ?? "?").slice(0, 19).padEnd(20), (r.perHour == null ? "-" : g(r.perHour)).padStart(8), g(r.perKill).padStart(10), String(r.kills).padStart(7), g(r.luck).padStart(10), "  " + r.best.name + ` (${g(r.best.v)})`].join(""));
});
