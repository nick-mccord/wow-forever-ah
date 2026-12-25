#!/usr/bin/env bun
// Rolling-window retention for raw price history (lib/retention.ts has the design, docs/data-model.md the
// audit and the restore path). Rolls up, archives to monthly files, verifies, and only then deletes.
//   bun retention.ts --dry-run                  what would roll up / archive / delete, projected sizes
//   bun retention.ts                            real run; one summary line (NO_ACTION when there was nothing to do)
//   bun retention.ts --days 45                  raw window (default: from the audit, 30)
//   bun retention.ts --compact                  then VACUUM in place under the snapshot kill switch
//   [--db path] [--archive-target host:/dir | /local/dir] [--bucket-days N] [--daily-days N] [--allow-short]
// Exit 1 on any verification failure; nothing is deleted in that case.
import { parseArgs } from "node:util";
import { join } from "node:path";
import { parseTarget } from "./lib/archive";
import { loadConfig } from "./lib/config";
import { DATA_DIR, openDb } from "./lib/db";
import { bucketWindowDays, compact, DEFAULT_DAILY_DAYS, plan, projection, rawWindowDays, runRetention, shortestSafeRawDays, sizes, VerifyError } from "./lib/retention";

const { values } = parseArgs({ options: {
  "dry-run": { type: "boolean" }, days: { type: "string" }, "bucket-days": { type: "string" }, "daily-days": { type: "string" },
  db: { type: "string" }, "archive-target": { type: "string" }, compact: { type: "boolean" }, "allow-short": { type: "boolean" },
} });
const cfg = loadConfig();
const mb = (b: number) => `${(b / 1e6).toFixed(1)} MB`;
const fail = (msg: string) => { console.error(msg); console.log(msg); process.exit(1); };

const rawDays = values.days ? Number(values.days) : rawWindowDays();
const safe = shortestSafeRawDays();
if (!Number.isInteger(rawDays) || rawDays < 1) fail(`wow-ah-retention FAILED: --days must be a positive integer`);
if (rawDays < safe && !values["allow-short"]) fail(`wow-ah-retention FAILED: --days ${rawDays} is shorter than the longest raw-only reader + margin (${safe} days); pass --allow-short to do it anyway`);
const bucketDays = values["bucket-days"] ? Number(values["bucket-days"]) : bucketWindowDays(rawDays);
const dailyDays = values["daily-days"] ? Number(values["daily-days"]) : DEFAULT_DAILY_DAYS;

const derived = cfg.backupTarget?.replace(/\/[^/]+\/?$/, "/archive");
const spec = values["archive-target"] ?? process.env.ARCHIVE_TARGET ?? cfg.archiveTarget ?? derived;
if (!spec) fail("wow-ah-retention FAILED: no archive target; set archiveTarget (or backupTarget) in config.local.json, ARCHIVE_TARGET, or --archive-target");
const target = parseTarget(spec!);
const dbPath = values.db ?? join(DATA_DIR, "ah.sqlite");
const db = openDb(dbPath);
const houseIds = cfg.houseIds;
const lines: string[] = [];
const log = (s: string) => { lines.push(s); console.error(s); };

const t0 = Date.now();
const before = sizes(db);
try {
  if (values["dry-run"]) {
    for (const houseId of houseIds) {
      const p = plan(db, { houseId, rawDays, bucketDays, dailyDays, target });
      const pr = projection(db, p, before, { rawDays, bucketDays, dailyDays });
      console.log([
        `house ${houseId} dry run | raw window ${rawDays} d (audit floor ${safe} d), item_2h ${bucketDays} d, item_daily ${dailyDays} d | archive ${target.label}`,
        `  raw floor now ${p.floorBefore || "(none)"} -> cutoff ${p.cutoff}`,
        `  roll up + archive + delete: ${p.candidates.length} snapshots, ${p.rawRows} item_prices rows` + (p.candidates.length ? ` (${p.candidates[0].t} .. ${p.candidates.at(-1)!.t})` : ""),
        `  archive files: ${p.months.map((m) => `raw-${m}.sqlite`).join(", ") || "none"}`,
        `  item_daily rows before ${p.dailyCutoff}: ${p.dailyRows} (archived, deleted) | item_2h rows before ${p.bucketCutoff}: ${p.bucketRowsToPrune} (deleted, derivable from the archive)`,
        `  file ${mb(before.file)} (${mb(before.free)} free pages) | frees ~${mb(pr.freed)}, item_2h adds ~${mb(pr.added)} -> ~${mb(pr.compacted)} after --compact (without it the file stays ${mb(before.file)} and new snapshots reuse the freed pages)`,
        `  steady state at these windows: ~${mb(pr.steady)} (raw ${mb(pr.rawPerDay)}/day x ${rawDays}, item_2h ~${mb(pr.rawPerDay * 0.45 / 2)}/day x ${bucketDays - rawDays}, item_daily ${mb(pr.dailyPerDay)}/day x ${dailyDays})`,
      ].join("\n"));
    }
    process.exit(0);
  }
  let did = 0;
  const parts: string[] = [];
  for (const houseId of houseIds) {
    const r = runRetention(db, { houseId, rawDays, bucketDays, dailyDays, target, log });
    did += r.deleted.raw + r.deleted.daily + r.deleted.buckets;
    parts.push(`house ${houseId}: ${r.candidates.length} snapshots / ${r.deleted.raw} raw rows archived+deleted (floor ${r.cutoff}), ${r.bucketRows} item_2h rows built, ${r.deleted.daily} daily archived+deleted, ${r.deleted.buckets} item_2h pruned, files ${r.archived.join(" ") || "none"}`);
  }
  // The snapshot kill switch only means something for the live database; a --db copy gets a private marker.
  const live = dbPath === join(DATA_DIR, "ah.sqlite");
  if (values.compact) compact(db, live ? cfg.snapshotKillSwitch ?? join(DATA_DIR, ".snapshot-disabled") : `${dbPath}.compacting`, log);
  const after = sizes(db);
  const summary = `wow-ah-retention: ${parts.join("; ")} | file ${mb(before.file)} -> ${mb(after.file)}, ${mb(after.free)} free pages | ${((Date.now() - t0) / 1000).toFixed(1)} s`;
  console.error(summary);
  console.log(did || values.compact ? summary : "NO_ACTION");
} catch (e) {
  const what = e instanceof VerifyError ? "verification failed, nothing deleted" : "FAILED";
  fail(`wow-ah-retention ${what}: ${e instanceof Error ? e.message : String(e)}`);
}
