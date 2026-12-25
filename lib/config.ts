// Project configuration: config.json (committed, shared settings) overlaid by config.local.json
// (gitignored, machine-specific values such as hostnames, service labels and secrets locations).
// Keys in config.local.json replace the same keys in config.json; `keychain` is merged key by key.
// Values starting with "~/" are expanded to $HOME.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Config = {
  /** Battle.net ruleset (WoW: Forever realm group) and auction houses to snapshot. */
  rulesetId: number;
  rulesetName?: string;
  faction?: string;
  houseIds: number[];
  houseConfirmed?: boolean;
  note?: string;
  /** IANA time zone for displayed times, event input without a zone, and the hour-of-week and 2-hour history
   *  buckets. Default "UTC". Buckets already stored keep the zone they were built with. */
  timeZone?: string;
  /** Public URL of the guild copy (serve.ts --public); abuse-watch.ts probes <publicUrl>/login. Unset: no probe. */
  publicUrl?: string;
  /** Public hostname of the guild copy: the Host header serve.ts --public accepts (besides its 127.0.0.1/localhost
   *  port) and the Origin allowed for its feedback write. Env WOW_AH_PUBLIC_HOST wins. Unset: the host of publicUrl.
   *  Also the updater's build-time default site (updater/build.ts) uses publicUrl. */
  publicHost?: string;
  /** Extra Host values ("host" or "host:port", as the browser sends them) serve.ts accepts on either copy, for a local
   *  reverse proxy that keeps the browser's Host (e.g. one adding HTTPS). Anything else gets 421 (DNS-rebinding guard). */
  allowedHosts?: string[];
  /** launchd labels abuse-watch.ts expects to be running (public server, tunnel). Unset: no check. */
  publicServices?: string[];
  /** Warcraft Logs lookup for the candidate page. serverSlug: what WCL calls a realmless Forever character's
   *  server (unverified; default is the character's ruleset name slugged, e.g. "pvp"). region default "us". */
  wcl?: { serverSlug?: string; region?: string };
  /** macOS Keychain generic-password names. Defaults are neutral and match the README setup. */
  keychain?: {
    /** Account (-a) holding battlenet-client-id / battlenet-client-secret. Env BNET_KEYCHAIN_ACCOUNT wins. */
    bnetAccount?: string;
    guildPassphrase?: string;
    cookieSecret?: string;
  };
  /** argv prefix patch-watch.ts runs (no shell) to judge a section; the system prompt and the section text
   *  are appended as the last two arguments and the command must print JSON. Env PATCH_JUDGE_CMD (a JSON
   *  array) wins. Unset: sections are recorded unjudged. */
  judgeCommand?: string[];
  /** Minutes past each hour the scheduler runs snapshot.ts (0-59). Only drives serve.ts's "next update" estimate.
   *  Default [35, 55]. */
  pollMinutes?: number[];
  /** File whose existence makes snapshot.ts skip its run. Default data/.snapshot-disabled. */
  snapshotKillSwitch?: string;
  /** Backup destination for deploy/backup.ts as "ssh-host:/absolute/dir". Env BACKUP_TARGET wins. */
  backupTarget?: string;
  /** Raw-history archive for retention.ts as "ssh-host:/absolute/dir" (or a local /absolute/dir). Env ARCHIVE_TARGET
   *  wins. Unset: backupTarget with its last path segment replaced by "archive". */
  archiveTarget?: string;
};

export const ROOT = join(import.meta.dir, "..");

const expandHome = (v: unknown): unknown =>
  typeof v === "string" && v.startsWith("~/") ? join(homedir(), v.slice(2))
  : Array.isArray(v) ? v.map(expandHome)
  : v;

function readJson(path: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`config: cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Load config.json, then config.local.json over it if present. */
export function loadConfig(dir = ROOT): Config {
  const base = readJson(join(dir, "config.json"));
  const localPath = join(dir, "config.local.json");
  const local = existsSync(localPath) ? readJson(localPath) : {};
  const merged: Record<string, unknown> = { ...base, ...local };
  if (base.keychain || local.keychain) merged.keychain = { ...(base.keychain as object), ...(local.keychain as object) };
  for (const k of Object.keys(merged)) merged[k] = expandHome(merged[k]);
  return merged as Config;
}
