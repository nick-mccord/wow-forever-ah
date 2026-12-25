#!/usr/bin/env bun
// Log one farming session so your own numbers replace database estimates.
//   bun log-run.ts --source "Scarlet Monastery: Cathedral" --zone Tirisfal --minutes 25 --kills 1 --kind dungeon --loot 14047:12,4338:3
// --kills is kills (mobs) or clears (dungeons). Loot is itemId:count pairs.
// Each run goes in the runs table and is appended to data/runs.jsonl; own-log drop rates and pace are recomputed from all runs for that source.
import { parseArgs } from "node:util";
import { dirname, join } from "node:path";
import { DATA_DIR, openDb } from "./lib/db";
import { logRun } from "./lib/runs";

const { values } = parseArgs({ options: {
  source: { type: "string" }, zone: { type: "string" }, minutes: { type: "string" }, kills: { type: "string" },
  kind: { type: "string", default: "mob" }, loot: { type: "string", default: "" }, help: { type: "boolean" },
} });
if (values.help || !values.source || !values.minutes || !values.kills) {
  console.log('usage: bun log-run.ts --source "<mob or dungeon>" --minutes N --kills N [--zone Z] [--kind mob|dungeon|node] [--loot id:count,...]');
  process.exit(values.help ? 0 : 1);
}
const loot: { item_id: number; count: number }[] = [];
for (const pair of values.loot!.split(",").filter(Boolean)) {
  const [id, n] = pair.split(":").map(Number);
  if (!id || !n) throw new Error(`bad loot pair: ${pair}`);
  loot.push({ item_id: id, count: n });
}
// AH_DB points the CLI at another database (tests); the compatibility jsonl then lives beside it.
const dbPath = process.env.AH_DB;
const r = logRun(dbPath ? openDb(dbPath) : openDb(), { source: values.source, zone: values.zone ?? null, kind: values.kind, minutes: Number(values.minutes), kills: Number(values.kills), loot }, { jsonl: join(dbPath ? dirname(dbPath) : DATA_DIR, "runs.jsonl") });
console.log(`${r.source}: ${r.runs} run(s), ${r.kills} kills in ${r.minutes} min, ${r.items} distinct items logged`);
