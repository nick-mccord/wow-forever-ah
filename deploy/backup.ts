#!/usr/bin/env bun
// Backup of data/*.sqlite to a remote host over ssh: bun deploy/backup.ts
// Destination: env BACKUP_TARGET or config backupTarget, as "ssh-host:/absolute/dir" (required; there is
// no default host). The ssh host must accept BatchMode (key) logins.
// 1. Online copy with SQLite's VACUUM INTO (consistent even while snapshot.ts / serve.ts are writing),
//    from a read-only connection, into a temp dir; quick_check the copy.
// 2. gzip each copy.
// 3. rsync over ssh into <dir>/<stamp>/, then prune to the newest KEEP stamps.
// Skips frozen one-off copies (*.pre-*.sqlite). Success: stdout NO_ACTION (an all-clear line for
// schedulers that only report output that needs attention), the summary line on stderr, and data/last-backup.txt touched (for a staleness check). Failure: message on stdout and
// stderr, exit 1. No shell interpolation anywhere: every command is an argv array, and the only value
// that reaches the remote shell (the stamp) is validated against a fixed pattern.
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../lib/config";

// AH_BACKUP_SRC: back up another data dir read-only (testing); the artifact is then not written.
const SRC_OVERRIDE = process.env.AH_BACKUP_SRC;
const DATA_DIR = SRC_OVERRIDE ?? join(import.meta.dir, "..", "data");
const TARGET = process.env.BACKUP_TARGET ?? loadConfig().backupTarget;
const target = TARGET?.match(/^([A-Za-z0-9_.@][A-Za-z0-9_.@-]*):(\/[A-Za-z0-9_.\/-]+)$/);
if (!target) {
  const msg = TARGET ? `wow-ah-backup FAILED: BACKUP_TARGET "${TARGET}" is not ssh-host:/absolute/dir`
    : "wow-ah-backup FAILED: no backup destination; set BACKUP_TARGET=ssh-host:/absolute/dir or backupTarget in config.local.json";
  console.error(msg);
  console.log(msg);
  process.exit(1);
}
const [, HOST, REMOTE] = target as [string, string, string];
const KEEP = 14;
const STAMP_RE = /^\d{8}-\d{6}Z$/;

function run(argv: string[], what: string): string {
  const p = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${what} failed (exit ${p.exitCode}): ${p.stderr.toString().trim().slice(0, 300)}`);
  return p.stdout.toString();
}
const ssh = (remoteArgs: string[], what: string) => run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", HOST, ...remoteArgs], what);

const work = mkdtempSync(join(tmpdir(), "ah-backup-"));
try {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").replace(/\.\d+Z$/, "Z");
  if (!STAMP_RE.test(stamp)) throw new Error(`bad stamp ${stamp}`);
  const dbs = readdirSync(DATA_DIR).filter((f) => f.endsWith(".sqlite") && !f.includes(".pre-")).sort();
  if (!dbs.length) throw new Error(`no *.sqlite in ${DATA_DIR}`);

  let rawBytes = 0, gzBytes = 0;
  for (const name of dbs) {
    const out = join(work, name);
    const src = new Database(join(DATA_DIR, name), { readonly: true });
    try { src.run("VACUUM INTO ?", [out]); } finally { src.close(); }
    const copy = new Database(out, { readonly: true });
    const ok = (copy.query("PRAGMA quick_check").get() as { quick_check: string }).quick_check;
    copy.close();
    if (ok !== "ok") throw new Error(`${name}: quick_check on the copy said ${ok}`);
    rawBytes += statSync(out).size;
    run(["gzip", "-6", out], `gzip ${name}`);
    gzBytes += statSync(`${out}.gz`).size;
  }

  const dest = `${REMOTE}/${stamp}`;
  ssh(["mkdir", "-p", "--", dest], "ssh mkdir");
  run(["rsync", "-a", "--partial", "-e", "ssh -o BatchMode=yes -o ConnectTimeout=15", `${work}/`, `${HOST}:${dest}/`], "rsync");

  // Verify the upload landed with the right sizes before pruning anything.
  const listed = ssh(["ls", "-l", "--", dest], "ssh ls");
  for (const name of dbs) {
    const size = statSync(join(work, `${name}.gz`)).size;
    if (!new RegExp(`\\s${size}\\s.*\\s${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.gz$`, "m").test(listed)) throw new Error(`upload check: ${name}.gz (${size} bytes) not found in ${dest}`);
  }

  const stamps = ssh(["ls", "-1", "--", REMOTE], "ssh ls backups").split("\n").filter((s) => STAMP_RE.test(s)).sort();
  const old = stamps.slice(0, Math.max(0, stamps.length - KEEP));
  if (old.length) ssh(["rm", "-rf", "--", ...old.map((s) => `${REMOTE}/${s}`)], "ssh prune");

  const mb = (b: number) => (b / 1e6).toFixed(1);
  console.error(`wow-ah-backup: ${dbs.join(", ")} ${mb(rawBytes)} MB -> ${mb(gzBytes)} MB gz at ${HOST}:${dest}; ${Math.min(stamps.length, KEEP)} kept, ${old.length} pruned`);
  if (!SRC_OVERRIDE) await Bun.write(join(DATA_DIR, "last-backup.txt"), new Date().toISOString() + "\n");
  console.log("NO_ACTION");
} catch (e) {
  const msg = `wow-ah-backup FAILED: ${e instanceof Error ? e.message : String(e)}`;
  console.error(msg);
  console.log(msg);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
