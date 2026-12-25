#!/usr/bin/env bun
// Daily abuse check for the guild copy (serve.ts --public, at config publicUrl). Reads the last 24h of
// data/access-public.jsonl (written by serve.ts --public), flags wrong-passphrase guessing and lockouts,
// a possibly leaked passphrase (too many signed-in IPs, new countries), scrapers, scanner probes and
// server errors, checks the public services (config publicServices) and URL are up, appends a summary to
// data/abuse-daily.jsonl and prunes the access log to 14 days.
// Prints NO_ACTION when the day was clean, else a short report for the scheduler to forward.
//   bun abuse-watch.ts [--hours 24] [--dry-run]
import { parseArgs } from "node:util";
import { existsSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DATA_DIR } from "./lib/db";
import { analyze, type Hit } from "./lib/abuse";
import { loadConfig } from "./lib/config";
import { reportFailures } from "./lib/fail";

reportFailures("wow-abuse-watch");

const { values } = parseArgs({ options: { hours: { type: "string", default: "24" }, "dry-run": { type: "boolean" } } });
const LOG = join(DATA_DIR, "access-public.jsonl"), DAILY = join(DATA_DIR, "abuse-daily.jsonl");
const KEEP_MS = 14 * 86_400_000;
const to = new Date(), from = new Date(+to - Number(values.hours) * 3_600_000);

// Rotate before reading: serve.ts appends a line per request, so rewriting the file in place after the (slow) liveness
// check below would drop whatever it appended meanwhile. Renaming is atomic, serve.ts's next append creates a fresh
// file, and the kept lines are appended back at the end (analyze() goes by timestamp, so line order doesn't matter).
// Rotated files a crashed run left behind are picked up too. A dry run reads in place and changes nothing.
const ROT_PREFIX = `${basename(LOG)}.rot-`;
const rotated = (existsSync(dirname(LOG)) ? readdirSync(dirname(LOG)) : []).filter((f) => f.startsWith(ROT_PREFIX)).map((f) => join(dirname(LOG), f));
if (!values["dry-run"] && existsSync(LOG)) {
  const rot = join(dirname(LOG), `${ROT_PREFIX}${Date.now()}-${process.pid}`);
  renameSync(LOG, rot);
  rotated.push(rot);
}
const sources = values["dry-run"] ? [...rotated, ...(existsSync(LOG) ? [LOG] : [])] : rotated;
const hits: Hit[] = (await Promise.all(sources.map((f) => Bun.file(f).text())))
  .flatMap((t) => t.split("\n").flatMap((l) => { try { return l ? [JSON.parse(l) as Hit] : []; } catch { return []; } }));
// Countries seen signed-in before this window (last 14 days) -> "new country" alerts.
const prior = new Set(hits.filter((h) => h.a && h.cc && Date.parse(h.ts) < +from).map((h) => h.cc!));
const r = analyze(hits, from, to, prior);

// Liveness: the guild copy and its tunnel should be up.
const cfg = loadConfig();
const down: string[] = [];
if (cfg.publicServices?.length) {
  const svc = Bun.spawnSync(["launchctl", "list"]).stdout.toString();
  for (const label of cfg.publicServices) {
    const line = svc.split("\n").find((l) => l.endsWith(`\t${label}`));
    if (!line || line.startsWith("-\t")) down.push(`${label} not running`);
  }
}
if (cfg.publicUrl) {
  try {
    const res = await fetch(new URL("/login", cfg.publicUrl), { signal: AbortSignal.timeout(15_000) });
    if (res.status !== 200) down.push(`public login page HTTP ${res.status}`);
  } catch (e) { down.push(`public URL unreachable (${String(e).slice(0, 80)})`); }
}
r.alerts.push(...down);

if (values["dry-run"]) { console.log(JSON.stringify(r, null, 2)); process.exit(0); }

await appendFile(DAILY, JSON.stringify({ ...r, down }) + "\n");
// Prune: keep 14 days of access log (it holds guild members' IPs; no longer than needed), appended back to the live
// log, then drop the rotated files.
const keep = hits.filter((h) => Date.parse(h.ts) >= +to - KEEP_MS);
if (keep.length) await appendFile(LOG, keep.map((h) => JSON.stringify(h)).join("\n") + "\n");
for (const f of rotated) unlinkSync(f);

const cc = Object.entries(r.countries).sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ${n}`).join(", ") || "none";
if (!r.alerts.length) console.log("NO_ACTION");
else console.log(`forever-ah abuse watch (24h): ${r.alerts.length} flag(s)\n${r.alerts.map((a) => `• ${a}`).join("\n")}\n` +
  `${r.requests} requests, ${r.ips} IPs (${r.authedIps} signed in; ${cc}), ${r.okLogins} sign-ins, ${r.failedLogins} wrong passphrases.`);
