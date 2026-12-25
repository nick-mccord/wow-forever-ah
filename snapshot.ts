#!/usr/bin/env bun
// Hourly snapshot job: bun snapshot.ts [--verbose]. Schedule it a few minutes after Blizzard's usual publish (e.g. cron 35,55 * * * *, and set config pollMinutes to match). Pulls the configured house(s), both gear auctions and
// stackable commodities, stores per-item aggregates, estimates sales from auctions that vanished,
// and prints NO_ACTION when healthy. Per run: 1 token call + 2 calls per house, each with
// If-Modified-Since so an unchanged house costs a 304. Every request (200, 304, error) is written to
// fetch_log so Blizzard's publish cadence can be measured (bun cadence.ts). Rollups (item_daily,
// item_how) are refreshed at the end of each run.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { apiGet, NS_DYNAMIC, type Auction } from "./lib/api";
import { DATA_DIR, openDb } from "./lib/db";
import { rollup } from "./lib/rollup";
import { snapshotMarketHook } from "./lib/market";
import { staleFeeds, storeSnapshot } from "./lib/store";
import { parseLastModified } from "./lib/time";
import { fillTooltips, openTooltipDb } from "./tooltips";
import { loadConfig } from "./lib/config";

const cfg = loadConfig();
// Kill switch: while this file exists every run is a no-op (config snapshotKillSwitch, default data/.snapshot-disabled).
const KILL_SWITCH = cfg.snapshotKillSwitch ?? join(DATA_DIR, ".snapshot-disabled");
if (existsSync(KILL_SWITCH)) { console.log("NO_ACTION (wow-ah-snapshot disabled by kill switch)"); process.exit(0); }
mkdirSync(DATA_DIR, { recursive: true });
const db = openDb();

const KINDS = [
  { kind: "items", suffix: "" },
  { kind: "commodities", suffix: "/commodities" },
] as const;

const problems: string[] = [];
const lines: string[] = [];
// A store failure loses that market hour for good (the next run may fetch a newer one), so it alerts on
// the first occurrence instead of waiting out the ALERT_AFTER streak that fetch errors get.
const storeFailures: string[] = [];
// Test hook: SNAPSHOT_FORCE_FAIL=1 records a failure without calling the API (exercises the alert policy).
const forceFail = !!process.env.SNAPSHOT_FORCE_FAIL;
if (forceFail) problems.push("forced failure (SNAPSHOT_FORCE_FAIL test)");

for (const houseId of forceFail ? [] : cfg.houseIds) {
  for (const { kind, suffix } of KINDS) {
    const tag = `house ${houseId} ${kind}`;
    const prev = db.query("SELECT last_modified FROM snapshots WHERE house_id = ? AND kind = ? ORDER BY id DESC LIMIT 1").get(houseId, kind) as { last_modified: string } | null;
    const requestedAt = new Date().toISOString();
    const t0 = performance.now();
    const logFetch = (status: number, lastModified: string | null, extra: { bytes?: number; n?: number; error?: string } = {}) =>
      db.query(`INSERT INTO fetch_log (house_id, kind, requested_at, status, if_modified_since, last_modified, market_at, bytes, n_auctions, duration_ms, error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(houseId, kind, requestedAt, status, prev?.last_modified ?? null, lastModified, parseLastModified(lastModified),
        extra.bytes ?? null, extra.n ?? null, Math.round(performance.now() - t0), extra.error ?? null);
    let res: Awaited<ReturnType<typeof apiGet<{ auctions?: Auction[] }>>>;
    try {
      res = await apiGet<{ auctions?: Auction[] }>(`/data/wow/ruleset/${cfg.rulesetId}/auctions/${houseId}${suffix}`, NS_DYNAMIC, prev?.last_modified);
    } catch (e) {
      logFetch(0, null, { error: String(e).slice(0, 200) });
      problems.push(`${tag}: ${String(e).slice(0, 200)}`);
      continue;
    }
    const logged = res.kind === "ok" ? logFetch(200, res.lastModified, { bytes: res.bytes, n: res.body.auctions?.length ?? 0 })
      : res.kind === "not-modified" ? logFetch(304, res.lastModified)
      : logFetch(res.status, null, { error: res.error });
    const fetchLogId = Number(logged.lastInsertRowid);
    if (res.kind === "not-modified") { lines.push(`${tag}: unchanged`); continue; }
    if (res.kind === "error") { problems.push(`${tag}: HTTP ${res.status} ${res.error}`); continue; }
    const auctions = res.body.auctions ?? [];
    if (auctions.length === 0) { problems.push(`${tag}: 0 auctions returned`); continue; }

    const setError = (msg: string) => db.query("UPDATE fetch_log SET error = ? WHERE id = ?").run(msg, fetchLogId);
    try {
      const r = storeSnapshot(db, houseId, kind, auctions, res.lastModified);
      const quirks = [r.duplicates && `${r.duplicates} duplicate auction ids dropped`, r.malformed && `${r.malformed} malformed auctions skipped`].filter(Boolean).join(", ");
      if (quirks) setError(`stored with quirks: ${quirks}`); // evidence, not a failure
      lines.push(`${tag}: ${r.auctions} auctions, ${r.items} items, ${r.soldItems} items with est. sales${quirks ? ` (${quirks})` : ""}`);
    } catch (e) {
      // Store failed (transaction rolled back). Persist the error on this fetch's fetch_log row so the
      // evidence survives the next success, and alert now: the snapshot for this market hour is lost.
      const msg = `store failed: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`.slice(0, 300);
      try { setError(msg); } catch (e2) { console.error(`could not record store failure in fetch_log: ${e2}`); }
      storeFailures.push(`${tag}: ${msg}`);
    }
  }
}

for (const houseId of cfg.houseIds) {
  try {
    const r = rollup(db, houseId);
    if (r.snapshots) lines.push(`house ${houseId} rollup: ${r.snapshots} snapshot(s), ${r.days} day(s), ${r.dailyRows} daily rows`);
  } catch (e) { problems.push(`house ${houseId} rollup: ${String(e).slice(0, 200)}`); }
}
// Market dashboard (market_hourly). Never throws: a failure is reported like the rollup's, the snapshot still counts.
snapshotMarketHook(db, cfg.houseIds, problems, lines);

// Hover tooltips for items new since the last run (capped, a few seconds at most). Cosmetic, so a
// failure here is logged but never counts toward the alert streak.
try {
  const tdb = openTooltipDb();
  const t = await fillTooltips(db, tdb, { limit: 150 });
  tdb.close();
  if (t.todo || t.named) lines.push(`tooltips: ${t.hit} new, ${t.miss} missing, ${t.named} names filled, ${t.errors} errors${t.firstError ? ` (${t.firstError})` : ""}`);
} catch (e) { lines.push(`tooltips: ${String(e).slice(0, 200)}`); }

// Alert policy for fetch errors: stay quiet until ALERT_AFTER failed runs in a row, alert then and every
// ALERT_AFTER failures after, and say once when it recovers. Store failures and a stale feed alert on
// their own terms (below). Always exit 0 so a scheduler that disables repeatedly failing jobs never disables this one; the streak
// lives in data/snapshot-state.json, and data/last-success.txt (touched only on success) is there for an
// external staleness check.
const ALERT_AFTER = 4;
const STALE_MAX_MS = Number(process.env.SNAPSHOT_STALE_HOURS ?? 3) * 3.6e6; // env override is for testing the alert
const STALE_REALERT_MS = 3 * 3.6e6;
type State = { streak: number; firstFailAt: string | null; lastErrors: string[]; staleAlertAt?: Record<string, string> };
const statePath = join(DATA_DIR, "snapshot-state.json");
const state: State = existsSync(statePath)
  ? (await Bun.file(statePath).json()) as State
  : { streak: 0, firstFailAt: null, lastErrors: [] };
if (process.argv.includes("--verbose")) console.error(lines.join("\n"));
const alerts: string[] = [];
problems.push(...storeFailures);
if (storeFailures.length) alerts.push(`wow-ah-snapshot: store failed, this market hour's snapshot is lost\n${storeFailures.join("\n")}`);

// Stale feed: a 304 counts as a successful fetch, so a feed Blizzard stopped publishing (or one we keep
// failing to store) looks healthy. Alert when the newest stored market time is over 3h old, then every 3h
// while it stays stale, and once on recovery.
const nowMs = Date.now();
const staleAlertAt = state.staleAlertAt ?? {};
const stale = forceFail ? [] : staleFeeds(db, cfg.houseIds, KINDS.map((k) => k.kind), nowMs, STALE_MAX_MS);
for (const f of stale) {
  const key = `${f.houseId}:${f.kind}`;
  const last = staleAlertAt[key] ? Date.parse(staleAlertAt[key]) : 0;
  if (nowMs - last >= STALE_REALERT_MS) {
    alerts.push(`wow-ah-snapshot: house ${f.houseId} ${f.kind} feed stale, newest market data ${f.marketAt ?? "never"}${Number.isFinite(f.ageH) ? ` (${f.ageH}h old)` : ""}`);
    staleAlertAt[key] = new Date(nowMs).toISOString();
  }
}
if (!forceFail) for (const key of Object.keys(staleAlertAt)) {
  if (stale.some((f) => `${f.houseId}:${f.kind}` === key)) continue;
  alerts.push(`wow-ah-snapshot: house ${key.replace(":", " ")} feed fresh again`);
  delete staleAlertAt[key];
}

if (problems.length) {
  state.streak += 1;
  state.firstFailAt ??= new Date().toISOString();
  state.lastErrors = problems;
  console.error(`failure ${state.streak} in a row:\n${problems.join("\n")}`);
  if (state.streak % ALERT_AFTER === 0) {
    alerts.push(`wow-ah-snapshot: ${state.streak} failed runs in a row since ${state.firstFailAt}\n${problems.join("\n")}`);
  }
  await Bun.write(statePath, JSON.stringify({ ...state, staleAlertAt }, null, 2));
} else {
  if (state.streak >= ALERT_AFTER) alerts.push(`wow-ah-snapshot: recovered after ${state.streak} failed runs (since ${state.firstFailAt})`);
  await Bun.write(statePath, JSON.stringify({ streak: 0, firstFailAt: null, lastErrors: [], staleAlertAt }, null, 2));
  await Bun.write(join(DATA_DIR, "last-success.txt"), new Date().toISOString() + "\n");
}
console.log(alerts.length ? alerts.join("\n") : "NO_ACTION");
