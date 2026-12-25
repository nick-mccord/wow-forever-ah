// Where retention.ts puts archived raw rows: monthly standalone SQLite files raw-YYYY-MM.sqlite, either on a
// remote host over ssh ("host:/absolute/dir", the normal setup) or in a local directory (tests, and a
// manual dry run of the whole path). Every write goes to <name>.part first; retention.ts verifies the .part
// (sha256, sqlite quick_check, row counts read by sqlite on the far side) and only then promotes it, so a
// half-copied file never replaces a good month. No shell interpolation of untrusted values: argv arrays, and
// the only strings that reach the remote shell are validated against fixed patterns.
import { Database } from "bun:sqlite";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readSync, renameSync } from "node:fs";
import { join } from "node:path";

export interface ArchiveTarget {
  label: string;
  /** Copy the archived file `name` to `local`; false when it does not exist yet. */
  fetch(name: string, local: string): boolean;
  /** Upload `local` as `<name>.part`. */
  upload(name: string, local: string): void;
  /** sha256 hex of `file` (a name or `<name>.part`) on the target. */
  sha256(file: string): string;
  /** Run read-only SQL on `file` with sqlite on the target; rows as "a|b" lines, like the sqlite3 CLI. */
  query(file: string, sql: string): string;
  /** Atomically replace `name` with `<name>.part`. */
  promote(name: string): void;
}

const NAME_RE = /^raw-\d{4}-\d{2}\.sqlite(\.part)?$/;
const SQL_RE = /^[A-Za-z0-9_ ,()*=<>.|-]+$/; // no quotes, no shell metacharacters beyond what single quotes neutralise
const checkName = (f: string) => { if (!NAME_RE.test(f)) throw new Error(`archive: bad file name ${f}`); return f; };

export function sha256File(path: string): string {
  const h = new Bun.CryptoHasher("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n));
  } finally { closeSync(fd); }
  return h.digest("hex");
}

export function queryFile(path: string, sql: string): string {
  const db = new Database(path, { readonly: true });
  try {
    return (db.query(sql).values() as unknown[][]).map((r) => r.map((v) => (v == null ? "" : String(v))).join("|")).join("\n");
  } finally { db.close(); }
}

export function localTarget(dir: string): ArchiveTarget {
  mkdirSync(dir, { recursive: true });
  const p = (f: string) => join(dir, checkName(f));
  return {
    label: dir,
    fetch(name, local) { if (!existsSync(p(name))) return false; copyFileSync(p(name), local); return true; },
    upload(name, local) { copyFileSync(local, p(`${name}.part`)); },
    sha256: (file) => sha256File(p(file)),
    query: (file, sql) => queryFile(p(file), sql),
    promote(name) { renameSync(p(`${name}.part`), p(name)); },
  };
}

function run(argv: string[], what: string, okCodes = [0]): { code: number; out: string } {
  const r = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
  if (!okCodes.includes(r.exitCode)) throw new Error(`${what} failed (exit ${r.exitCode}): ${r.stderr.toString().trim().slice(0, 300)}`);
  return { code: r.exitCode, out: r.stdout.toString() };
}

export function sshTarget(host: string, dir: string): ArchiveTarget {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/.test(host) || !/^\/[A-Za-z0-9_.\/-]+$/.test(dir)) throw new Error(`archive: bad target ${host}:${dir}`);
  const SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", host];
  const RSH = "ssh -o BatchMode=yes -o ConnectTimeout=15";
  const p = (f: string) => `${dir}/${checkName(f)}`;
  return {
    label: `${host}:${dir}`,
    fetch(name, local) {
      if (run([...SSH, "test", "-f", p(name)], "ssh test", [0, 1]).code === 1) return false;
      run(["rsync", "-a", "-e", RSH, `${host}:${p(name)}`, local], `rsync fetch ${name}`);
      return true;
    },
    upload(name, local) {
      run([...SSH, "mkdir", "-p", "--", dir], "ssh mkdir");
      run(["rsync", "-a", "--inplace", "-e", RSH, local, `${host}:${p(`${name}.part`)}`], `rsync upload ${name}`);
    },
    sha256: (file) => run([...SSH, "sha256sum", "--", p(file)], "ssh sha256sum").out.trim().split(/\s+/)[0],
    query(file, sql) {
      if (!SQL_RE.test(sql)) throw new Error(`archive: refusing remote SQL ${sql}`);
      return run([...SSH, "sqlite3", "-readonly", p(file), `'${sql}'`], "ssh sqlite3").out.trim();
    },
    promote(name) { run([...SSH, "mv", "-f", "--", p(`${name}.part`), p(name)], "ssh mv"); },
  };
}

/** "host:/abs/dir" -> ssh target, "/abs/dir" -> local directory target. */
export function parseTarget(spec: string): ArchiveTarget {
  const m = spec.match(/^([A-Za-z0-9_.@-]+):(\/.+)$/);
  if (m) return sshTarget(m[1], m[2]);
  if (spec.startsWith("/")) return localTarget(spec);
  throw new Error(`archive target "${spec}" is neither host:/absolute/dir nor /absolute/dir`);
}
