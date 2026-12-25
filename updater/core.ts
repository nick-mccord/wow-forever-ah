// ForeverAH desktop updater: the parts that touch files, kept free of network and platform code so tests drive them
// against a temp dir standing in for Interface/AddOns.
//
// No-bloat rules this file enforces:
// - Downloads never land in a file of their own: they are held in memory (Data.lua ~500 KB, the zip ~200 KB), then
//   written to ONE temp file per target, named TMP_PREFIX..., inside AddOns/ForeverAH/ (same folder tree as the
//   target, so the rename is atomic, and the only folder ForeverAH needs write access to: see probeWrite), hash-checked, and renamed over the target. Every temp file this run creates is tracked and
//   deleted in a finally; sweepTemps() also removes any straggler older than an hour (a run killed mid-write).
// - No backups, no old versions: the rename replaces the file in place.
// - Writes go only to AddOns/ForeverAH/ (temp files included); deletes only to files the addon shipped.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { AddonVersion } from "../lib/addon-package";
import { readZip } from "../lib/zip";

export const ADDON = "ForeverAH";
export const TMP_PREFIX = ".ForeverAH-tmp-";
const TMP_MAX_AGE_MS = 60 * 60_000;
const LOG_CAP = 64 * 1024;

export const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

// ---------- Update decision ----------

export type Local = { version: string | null; dataSha: string | null; files: Record<string, string | null> };
export type Decision = { action: "none" } | { action: "data" } | { action: "zip"; reason: string };

/** What the player's copy is: TOC version, Data.lua hash, and the hash of each file the server lists (null = missing). */
export function scanLocal(addonDir: string, remoteFiles: Record<string, string>): Local {
  const read = (rel: string) => { try { return readFileSync(join(addonDir, rel)); } catch { return null; } };
  const toc = read(`${ADDON}.toc`);
  const version = toc ? (toc.toString("utf8").match(/^##\s*Version:\s*(\S+)/m)?.[1] ?? "") : null;
  const data = read("Data.lua");
  const files: Record<string, string | null> = {};
  for (const rel of Object.keys(remoteFiles)) { if (!validFileKey(rel)) continue; const b = read(rel); files[rel] = b ? sha256(b) : null; }
  return { version, dataSha: data ? sha256(data) : null, files };
}

/** zip when the addon is missing or its code differs (version or any shipped file), data when only prices moved, else none. */
export function decide(remote: Pick<AddonVersion, "version" | "dataSha256" | "files">, local: Local): Decision {
  if (local.version == null) return { action: "zip", reason: "not installed" };
  if (local.version !== remote.version) return { action: "zip", reason: `version ${local.version} -> ${remote.version}` };
  const changed = Object.entries(remote.files ?? {}).filter(([rel, sha]) => local.files[rel] !== sha).map(([rel]) => rel);
  if (changed.length) return { action: "zip", reason: `changed: ${changed.slice(0, 3).join(", ")}${changed.length > 3 ? ", ..." : ""}` };
  if (local.dataSha !== remote.dataSha256) return { action: "data" };
  return { action: "none" };
}

// ---------- Temp files ----------

let tmpSeq = 0;
/** A fresh temp path in `dir`, recorded in `track` so the caller's finally can delete it. */
export function tmpPath(dir: string, track: Set<string>): string {
  const p = join(dir, `${TMP_PREFIX}${process.pid}-${Date.now().toString(36)}-${tmpSeq++}`);
  track.add(p);
  return p;
}

/** Deletes every tracked temp file that still exists. Never throws. */
export function cleanupTracked(track: Set<string>): number {
  let n = 0;
  for (const p of track) { try { unlinkSync(p); n++; } catch { /* already renamed or gone */ } }
  track.clear();
  return n;
}

/** Deletes TMP_PREFIX files in `dir` older than `maxAgeMs` (stragglers from a run that was killed). Never throws. */
export function sweepTemps(dir: string, maxAgeMs = TMP_MAX_AGE_MS, now = Date.now()): number {
  let n = 0, names: string[] = [];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!name.startsWith(TMP_PREFIX)) continue;
    const p = join(dir, name);
    try { if (maxAgeMs <= 0 || now - statSync(p).mtimeMs >= maxAgeMs) { unlinkSync(p); n++; } } catch { /* raced */ }
  }
  return n;
}

/** Writes `bytes` to a temp file in `tmpDir`, re-reads it and checks its sha256, then renames it over `target`. */
export function writeVerified(target: string, bytes: Uint8Array, expectSha: string, tmpDir: string, track: Set<string>): void {
  const tmp = tmpPath(tmpDir, track);
  writeFileSync(tmp, bytes);
  const got = sha256(readFileSync(tmp));
  if (got !== expectSha) throw new Error(`hash mismatch writing ${target}: ${got.slice(0, 12)} != ${expectSha.slice(0, 12)}`);
  renameSync(tmp, target); // atomic on the same volume; replaces the old file (MoveFileEx REPLACE_EXISTING on Windows)
  track.delete(tmp);
}

// ---------- Zip install ----------

/** A path segment Windows would read as something else: a device name (CON, NUL.lua, COM1), a trailing dot or space
 *  (dropped, so "Core.lua." aliases Core.lua), or an 8.3 short name (CORE~1.LUA). */
const WINDOWS_ALIAS = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$|[. ]$|~\d/i;

/** Path of a zip entry under ForeverAH/, or null for anything else (other folders, "..", absolute, backslashes,
 *  Windows device names and aliases). */
export function entryPath(name: string): string | null {
  if (!name.startsWith(`${ADDON}/`) || name.endsWith("/")) return null;
  const rel = name.slice(ADDON.length + 1);
  if (!rel || rel.includes("\\") || rel.includes(":") || rel.split("/").some((s) => s === "" || s === "." || s === ".." || WINDOWS_ALIAS.test(s))) return null;
  return rel;
}

/** A server-named file is a plain path inside ForeverAH/: no "..", no absolute path, drive letter or backslash. */
export const validFileKey = (rel: string) => typeof rel === "string" && entryPath(`${ADDON}/${rel}`) === rel;

const ADDON_OWNED = /\.(lua|toc|xml)$/i;

/** Installs the zip into addonsDir/ForeverAH/: writes each file it contains (verified, atomic), then removes files the
 *  previous install shipped (`prevFiles`, from the state file) or top-level .lua/.toc/.xml files that the new version
 *  no longer ships. Never touches anything outside ForeverAH/ (its temp files live inside it too). */
export function applyZip(zip: Uint8Array, addonsDir: string, prevFiles: string[], track: Set<string>): { written: string[]; removed: string[] } {
  const entries = readZip(zip);
  const files = new Map<string, Uint8Array>();
  for (const [name, data] of entries) { const rel = entryPath(name); if (rel) files.set(rel, data); }
  if (!files.has(`${ADDON}.toc`)) throw new Error("zip has no ForeverAH/ForeverAH.toc");
  const addonDir = join(addonsDir, ADDON);
  mkdirSync(addonDir, { recursive: true });
  const written: string[] = [];
  for (const [rel, data] of files) {
    const target = join(addonDir, ...rel.split("/"));
    if (!target.startsWith(addonDir + sep)) continue; // belt and braces after entryPath()
    mkdirSync(dirname(target), { recursive: true });
    writeVerified(target, data, sha256(data), addonDir, track);
    written.push(rel);
  }
  const keep = new Set(files.keys());
  const candidates = new Set(prevFiles.filter((f) => entryPath(`${ADDON}/${f}`) != null));
  try { for (const n of readdirSync(addonDir)) if (ADDON_OWNED.test(n)) candidates.add(n); } catch { /* fine */ }
  const removed: string[] = [];
  for (const rel of candidates) {
    if (keep.has(rel)) continue;
    try { rmSync(join(addonDir, ...rel.split("/")), { force: true }); removed.push(rel); } catch { /* leave it */ }
  }
  return { written: written.sort(), removed: removed.sort() };
}

// ---------- Write access ----------

/** True for the errors Windows gives when a folder is write-protected (Program Files without user rights). */
export const isWriteDenied = (e: unknown) => ["EPERM", "EACCES"].includes((e as NodeJS.ErrnoException)?.code ?? "");

export type Probe = { ok: true } | { ok: false; code: string; message: string };

/** Can this user write into AddOns/ForeverAH/? Creates the folder if missing, writes and deletes one temp file. */
export function probeWrite(addonsDir: string): Probe {
  const dir = join(addonsDir, ADDON), f = join(dir, `${TMP_PREFIX}probe-${process.pid}`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(f, "probe");
    unlinkSync(f);
    return { ok: true };
  } catch (e) {
    try { unlinkSync(f); } catch { /* never written */ }
    return { ok: false, code: (e as NodeJS.ErrnoException).code ?? "?", message: (e as Error).message ?? String(e) };
  }
}

// ---------- Log ----------

/** Appends one line to the log, trimming the oldest lines so the file stays under `cap` bytes (to ~3/4 of it). */
export function logLine(path: string, msg: string, cap = LOG_CAP, now = new Date()): void {
  const line = `${now.toISOString()} ${msg.replace(/[\r\n]+/g, " ")}\n`;
  try {
    let size = 0;
    try { size = statSync(path).size; } catch { /* new */ }
    if (size + line.length <= cap) { appendFileSync(path, line); return; }
    const lines = (readFileSync(path, "utf8") + line).split("\n").filter(Boolean);
    let total = lines.reduce((s, l) => s + Buffer.byteLength(l) + 1, 0);
    while (lines.length > 1 && total > cap * 0.75) total -= Buffer.byteLength(lines.shift()!) + 1;
    writeFileSync(path, lines.join("\n") + "\n");
  } catch { /* the log must never fail a run */ }
}
