#!/usr/bin/env bun
// Market events (raid launches, patches, maintenance, holidays) shown on charts and in sell verdicts.
//   bun event.ts list
//   bun event.ts add --kind raid --title "Blackwing Lair" --at 2026-12-09T19:00 [--ends 2026-12-10] [--approx] [--notes "..."]
//   bun event.ts remove <id>
// Times without a zone are wall clock in the configured zone (config `timeZone`); "2026-12-09T19:00:00Z" style is UTC.
import { parseArgs } from "node:util";
import { openDb } from "./lib/db";
import { addEvent, EVENT_KINDS, removeEvent } from "./lib/events";
import { loadEvents } from "./lib/signals";
import { zone, zoneName } from "./lib/time";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  kind: { type: "string" }, title: { type: "string" }, at: { type: "string" }, ends: { type: "string" },
  approx: { type: "boolean" }, notes: { type: "string" }, db: { type: "string" },
} });
const db = openDb(values.db);
const cmd = positionals[0] ?? "list";
const local = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: zone(), dateStyle: "medium", timeStyle: "short" }) + ` ${zoneName(Date.parse(iso))}`;

if (cmd === "list") {
  const evs = loadEvents(db);
  if (!evs.length) console.log("No events.");
  for (const e of evs) console.log(`#${e.id}  ${e.kind.padEnd(11)} ${local(e.starts_at)}${e.approximate ? " (approx)" : ""}${e.ends_at ? ` -> ${local(e.ends_at)}` : ""}  ${e.title}${e.notes ? `  | ${e.notes}` : ""}`);
} else if (cmd === "add") {
  if (!values.kind || !values.title || !values.at) { console.error(`add needs --kind (${EVENT_KINDS.join("|")}) --title --at`); process.exit(2); }
  const id = addEvent(db, { kind: values.kind, title: values.title, at: values.at, ends: values.ends, approximate: !!values.approx, notes: values.notes });
  console.log(`added #${id}`);
} else if (cmd === "remove") {
  const id = Number(positionals[1]);
  if (!Number.isInteger(id)) { console.error("usage: bun event.ts remove <id>"); process.exit(2); }
  console.log(removeEvent(db, id) ? `removed #${id}` : `no event #${id}`);
} else {
  console.error("usage: bun event.ts list | add ... | remove <id>");
  process.exit(2);
}
