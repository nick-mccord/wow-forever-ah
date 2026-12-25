#!/usr/bin/env bun
// Forwards unsent feedback (header Feedback button, lib/feedback.ts) for a scheduler to forward (e.g. to a chat): prints one message
// with every new row and marks them sent, or NO_ACTION when there's nothing new. Run it every 15 minutes or so.
//   bun feedback-notify.ts [--db path] [--dry-run]
import { parseArgs } from "node:util";
import { openDb } from "./lib/db";
import { formatDigest, markSent, unsent } from "./lib/feedback";

const { values } = parseArgs({ options: { db: { type: "string" }, "dry-run": { type: "boolean" } } });
try {
  const db = openDb(values.db);
  const rows = unsent(db);
  if (!rows.length) { console.log("NO_ACTION"); process.exit(0); }
  console.log(formatDigest(rows));
  if (!values["dry-run"]) markSent(db, rows.map((r) => r.id));
  process.exit(0);
} catch (e) {
  console.log(`feedback-notify: FAILED (${String((e as Error).message ?? e).slice(0, 160)})`);
  process.exit(1);
}
