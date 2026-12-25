#!/usr/bin/env bun
// Observed Blizzard publish cadence: intervals between distinct Last-Modified values.
//   bun cadence.ts [--house 113] [--all-houses] [--db path]
import { parseArgs } from "node:util";
import { openDb } from "./lib/db";
import { cadence } from "./lib/cadence";
import { loadConfig } from "./lib/config";

const { values } = parseArgs({ options: { house: { type: "string" }, "all-houses": { type: "boolean" }, db: { type: "string" } } });
const cfg = loadConfig();
const db = openDb(values.db);
const house = values["all-houses"] ? undefined : Number(values.house ?? cfg.houseIds[0]);
const t = (iso: string) => iso.replace("T", " ").slice(0, 19) + "Z";

for (const c of cadence(db, house)) {
  console.log(`House ${c.houseId} ${c.kind}: ${c.publishes.length} distinct publish(es) | ${c.polls} logged poll(s) ${JSON.stringify(c.byStatus)}`);
  if (c.intervalsMin.length) {
    console.log(`  interval min ${c.minMin!.toFixed(0)} / median ${c.medianMin!.toFixed(0)} / max ${c.maxMin!.toFixed(0)} minutes | median lag publish -> our fetch ${c.lagMin?.toFixed(0)} min`);
  } else {
    console.log("  need 2+ distinct publishes to measure an interval");
  }
  c.publishes.forEach((p, i) => console.log(`  ${t(p)}${i ? `  +${c.intervalsMin[i - 1].toFixed(0)} min` : ""}`));
}
