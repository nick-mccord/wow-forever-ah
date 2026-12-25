// One update pass (--once): ask the server what's current, compare with the player's AddOns/ForeverAH/, download only
// what changed. Network: every request has a timeout; a failed pass logs one line and may retry once after
// RETRY_MS (5 minutes) in the same run; nothing else. Auth: the guild site's own passphrase login (POST /login, keep
// the session cookie, send it as a Cookie header). The cookie lasts 30 days; the passphrase is only used to get a new
// one, and after a refused login the updater waits AUTH_BACKOFF_MS before trying again.
import { join } from "node:path";
import { verifyVersion, type SignedVersion } from "../lib/addon-sign";
import { ADDON, applyZip, cleanupTracked, decide, isWriteDenied, logLine, scanLocal, sha256, sweepTemps, validFileKey, writeVerified } from "./core";
import { IS_WIN, protect, unprotect, writeJson, type Config, type State } from "./platform";
import { siteUrlOk } from "./setup";

export const VERSION = "2.3.0";
export const TIMEOUT_MS = 30_000;
export const RETRY_MS = 5 * 60_000;
export const AUTH_BACKOFF_MS = 6 * 60 * 60_000;
/** Hard cap on any one download (the zip is ~200 KB, Data.lua ~500 KB); each is also capped at its signed size. */
const MAX_DOWNLOAD = 20 * 1024 * 1024;
/** version.json is a few hundred bytes; anything past this is refused unread. */
const MAX_VERSION_JSON = 64 * 1024;
/** A signed version.json whose price data is older than this gets a warning in the log (a replayed or stalled feed). */
export const STALE_DATA_S = 48 * 3600;

// The public keys this build trusts for version.json signatures (lib/addon-sign.ts): injected by updater/build.ts
// (--define) from the build machine's signing key, comma-separated so a planned key rotation can ship both keys.
// A build without one refuses every update.
declare const __FOREVER_AH_PUBKEYS__: string | undefined;
export const PUBLIC_KEYS: string[] = (typeof __FOREVER_AH_PUBKEYS__ === "string" ? __FOREVER_AH_PUBKEYS__ : "").split(",").map((k) => k.trim()).filter(Boolean);
const UA = `ForeverAH-Updater/${VERSION}`;

export class AuthError extends Error {}
export class NetError extends Error {}

export type Ctx = {
  cfg: Config; state: State; paths: { dir: string; state: string; log: string }; log: (m: string) => void; now?: () => number;
  /** Trusted signing keys; default PUBLIC_KEYS (tests pass their own). */
  publicKeys?: string[];
};

const base = (u: string) => u.replace(/\/+$/, "");

async function get(ctx: Ctx, cookie: string | null, path: string, headers: Record<string, string> = {}): Promise<Response> {
  try {
    return await fetch(base(ctx.cfg.url) + path, {
      headers: { "User-Agent": UA, ...(cookie ? { Cookie: cookie } : {}), ...headers },
      redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) { throw new NetError(`GET ${path}: ${(e as Error).message ?? e}`); }
}

/** POST /login with the passphrase; the session cookie ("__Host-fah_session=...") on success. */
async function login(ctx: Ctx): Promise<string> {
  const now = ctx.now?.() ?? Date.now();
  if (ctx.state.authFailedAt && now - Date.parse(ctx.state.authFailedAt) < AUTH_BACKOFF_MS)
    throw new AuthError("login refused earlier; waiting before retrying (rerun setup if the guild passphrase changed)");
  const pass = unprotect(ctx.cfg.passphrase);
  if (!pass) throw new AuthError("the site wants a passphrase and none is saved (rerun setup)");
  let r: Response;
  try {
    r = await fetch(base(ctx.cfg.url) + "/login", {
      method: "POST", body: new URLSearchParams({ password: pass }), redirect: "manual",
      headers: { "User-Agent": UA }, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) { throw new NetError(`POST /login: ${(e as Error).message ?? e}`); }
  const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
  await r.body?.cancel();
  if (r.status !== 303 || !cookie.includes("=")) {
    if (r.status === 401 || r.status === 429) { ctx.state.authFailedAt = new Date(now).toISOString(); throw new AuthError(`login refused (HTTP ${r.status}); rerun setup if the guild passphrase changed`); }
    throw new NetError(`login: HTTP ${r.status}`);
  }
  delete ctx.state.authFailedAt;
  ctx.state.cookie = protect(cookie);
  if (IS_WIN && ctx.state.cookie.scheme === "plain") ctx.log("warning: Windows couldn't encrypt the session cookie (DPAPI failed); it is saved unencrypted");
  return cookie;
}

/** The body, refusing more than `max` bytes (checked against Content-Length first, then while reading). */
async function readCapped(res: Response, max: number, what: string): Promise<Uint8Array> {
  const len = Number(res.headers.get("content-length") ?? NaN);
  if (Number.isFinite(len) && len > max) { await res.body?.cancel(); throw new Error(`${what} is ${len} bytes, more than the ${max} expected`); }
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const c of res.body ?? []) {
    n += c.length;
    if (n > max) throw new Error(`${what} is more than the ${max} bytes expected`);
    chunks.push(c);
  }
  const out = new Uint8Array(n);
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

const capFor = (bytes: unknown) => (typeof bytes === "number" && bytes > 0 ? Math.min(bytes, MAX_DOWNLOAD) : MAX_DOWNLOAD);

/** Checks a parsed version.json: a valid signature from a trusted key, and only plain addon-relative file names.
 *  Throws (refusing the update) otherwise; the caller logs the reason. */
export function checkRemote(remote: SignedVersion, keys: string[]): void {
  if (!remote?.dataSha256 || !remote.version || !remote.zipSha256) throw new NetError("version.json: unexpected shape");
  if (!keys.length) throw new Error("this updater build has no signing key, so it refuses all updates (rebuild it with the site's key)");
  if (!remote.signature) throw new Error("version.json is not signed; refusing the update");
  if (!verifyVersion(remote, keys)) throw new Error("version.json signature check failed; refusing the update");
  const bad = Object.keys(remote.files ?? {}).filter((k) => !validFileKey(k));
  if (bad.length) throw new Error(`version.json names files outside the addon folder (${bad.slice(0, 2).join(", ")}); refusing the update`);
}

/** Dotted-number compare ("1.10.0" > "1.9.2"); non-numeric parts compare as text. <0, 0 or >0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split("."), pb = b.split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "0", y = pb[i] ?? "0";
    const nx = /^\d+$/.test(x) ? Number(x) : NaN, ny = /^\d+$/.test(y) ? Number(y) : NaN;
    const c = Number.isFinite(nx) && Number.isFinite(ny) ? nx - ny : x < y ? -1 : x > y ? 1 : 0;
    if (c) return c;
  }
  return 0;
}

/** Refuses a validly signed version.json that is older than what this PC already installed: a replay of an archived
 *  signature (rollback to old addon code or old prices). Uses the version and dataUpdated recorded in the state file. */
export function checkFresh(remote: SignedVersion, state: State): void {
  if (typeof remote.dataUpdated !== "number" || !Number.isFinite(remote.dataUpdated)) throw new NetError("version.json: unexpected shape");
  if (typeof state.dataUpdated === "number" && remote.dataUpdated < state.dataUpdated)
    throw new Error(`version.json is older than the installed data (${new Date(remote.dataUpdated * 1000).toISOString()} < ${new Date(state.dataUpdated * 1000).toISOString()}); refusing it as a possible replay`);
  if (state.version && compareVersions(remote.version, state.version) < 0)
    throw new Error(`version.json offers addon ${remote.version}, older than the installed ${state.version}; refusing it as a possible replay`);
}

/** Records the newest signed version and data time this PC has seen, so an older signature is refused next time. */
function recordSeen(state: State, remote: SignedVersion): void {
  if (!state.version || compareVersions(remote.version, state.version) > 0) state.version = remote.version;
  if (typeof state.dataUpdated !== "number" || remote.dataUpdated > state.dataUpdated) state.dataUpdated = remote.dataUpdated;
}

export type Result = { action: "none" | "data" | "zip"; downloads: number; bytes: number; detail: string };

/** One pass. Throws NetError / AuthError / Error; the caller logs and decides on the retry. */
export async function updateOnce(ctx: Ctx): Promise<Result> {
  const addonsDir = ctx.cfg.addonsDir, addonDir = join(addonsDir, ADDON);
  if (!siteUrlOk(base(ctx.cfg.url))) throw new Error(`the guild site must be https:// (got ${ctx.cfg.url}); rerun setup`);
  const track = new Set<string>();
  try {
    let cookie = unprotect(ctx.state.cookie);
    let r = await get(ctx, cookie, "/addon/version.json");
    if (r.status === 401) { await r.body?.cancel(); cookie = await login(ctx); r = await get(ctx, cookie, "/addon/version.json"); }
    if (r.status !== 200 || !(r.headers.get("content-type") ?? "").includes("json")) { await r.body?.cancel(); throw new NetError(`version.json: HTTP ${r.status}`); }
    let remote: SignedVersion;
    try { remote = JSON.parse(new TextDecoder().decode(await readCapped(r, MAX_VERSION_JSON, "version.json"))) as SignedVersion; }
    catch (e) { throw new NetError(`version.json: ${(e as Error).message ?? e}`); }
    checkRemote(remote, ctx.publicKeys ?? PUBLIC_KEYS);
    checkFresh(remote, ctx.state);
    const nowS = Math.floor((ctx.now?.() ?? Date.now()) / 1000);
    const stale = nowS - remote.dataUpdated > STALE_DATA_S ? `; warning: the signed price data is ${Math.floor((nowS - remote.dataUpdated) / 3600)} h old` : "";

    const d = decide(remote, scanLocal(addonDir, remote.files ?? {}));
    if (d.action === "none") { recordSeen(ctx.state, remote); return { action: "none", downloads: 0, bytes: 0, detail: `up to date (version ${remote.version}, data ${remote.dataSha256.slice(0, 8)})${stale}` }; }

    if (d.action === "data") {
      const local = scanLocal(addonDir, {}).dataSha;
      const res = await get(ctx, cookie, "/addon/Data.lua", local ? { "If-None-Match": `"${local}"` } : {});
      // We only ask because the local hash differs from the signed one, so a 304 contradicts the signed version.json:
      // retry with a fresh one rather than record success.
      if (res.status === 304) throw new NetError("Data.lua: server says not modified (304) but the signed hash differs");
      if (res.status !== 200) { await res.body?.cancel(); throw new NetError(`Data.lua: HTTP ${res.status}`); }
      const bytes = await readCapped(res, capFor(remote.dataBytes), "Data.lua");
      const got = sha256(bytes);
      // Only the signed hash counts. A mismatch is usually the hourly rebuild landing between the two requests, so
      // it's a network-class failure: the retry fetches a fresh version.json.
      if (got !== remote.dataSha256) throw new NetError(`Data.lua hash ${got.slice(0, 12)} doesn't match the signed version.json (it may have just been rebuilt)`);
      writeVerified(join(addonDir, "Data.lua"), bytes, got, addonDir, track);
      recordSeen(ctx.state, remote);
      return { action: "data", downloads: 1, bytes: bytes.length, detail: `Data.lua updated (${(bytes.length / 1024).toFixed(0)} KB)${stale}` };
    }

    const res = await get(ctx, cookie, "/addon/ForeverAH.zip");
    if (res.status !== 200 || (res.headers.get("content-type") ?? "") !== "application/zip") { await res.body?.cancel(); throw new NetError(`ForeverAH.zip: HTTP ${res.status}`); }
    const zip = await readCapped(res, capFor(remote.zipBytes), "ForeverAH.zip");
    const got = sha256(zip);
    if (got !== remote.zipSha256) throw new NetError(`zip hash ${got.slice(0, 12)} doesn't match the signed version.json (it may have just been rebuilt)`);
    const { written, removed } = applyZip(zip, addonsDir, ctx.state.files ?? [], track);
    ctx.state.files = written;
    recordSeen(ctx.state, remote);
    return { action: "zip", downloads: 1, bytes: zip.length, detail: `addon installed (${d.reason}): ${written.length} files${removed.length ? `, removed ${removed.join(", ")}` : ""} (${(zip.length / 1024).toFixed(0)} KB)${stale}` };
  } finally {
    cleanupTracked(track);
    sweepTemps(addonDir);
    sweepTemps(addonsDir); // stragglers from versions before 2.1, which kept temp files in AddOns/ itself
    sweepTemps(ctx.paths.dir);
  }
}

/** --once: a pass, one retry after RETRY_MS on a network failure, a log line either way, state saved. Exit code. */
export async function runOnce(ctx: Ctx, opts: { retryMs?: number } = {}): Promise<number> {
  const retryMs = opts.retryMs ?? RETRY_MS;
  let code = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await updateOnce(ctx);
      ctx.log(`ok: ${r.detail} [downloads ${r.downloads}]`);
      ctx.state.lastOk = new Date().toISOString();
      ctx.state.lastResult = r.detail;
      ctx.state.downloads = r.downloads;
      code = 0;
      break;
    } catch (e) {
      const msg = failureText(e, ctx.cfg.addonsDir);
      ctx.state.lastResult = `failed: ${msg}`;
      code = 1;
      if (e instanceof NetError && attempt === 0 && retryMs > 0) {
        ctx.log(`failed: ${msg}; retrying once in ${Math.round(retryMs / 60_000)} min`);
        await Bun.sleep(retryMs);
        continue;
      }
      ctx.log(`failed: ${msg}`);
      break;
    }
  }
  ctx.state.lastRun = new Date().toISOString();
  writeJson(ctx.paths.state, ctx.state, ctx.paths.dir);
  return code;
}

/** The one-line reason for a failed pass. A write-protected AddOns folder gets a line that says what to do, not a raw
 *  EPERM: retrying can never fix it, only the settings dialog's permission fix (or the player) can. */
export function failureText(e: unknown, addonsDir: string): string {
  if (isWriteDenied(e)) return `AddOns folder is write-protected (${join(addonsDir, ADDON)}); open ForeverAH settings to fix`;
  return (e as Error)?.message ?? String(e);
}

export const makeLogger = (path: string, echo: boolean) => (m: string) => { logLine(path, m); if (echo) console.log(m); };

export type Access = { ok: true; cookie: string | null } | { ok: false; error: string; field: "url" | "pass" };

/** Setup's check before saving: can these settings read /addon/version.json? Tries without a session first (the open
 *  copy needs none), then logs in with `pass`. Returns the session cookie when it logged in, so the first update
 *  doesn't log in again. `fetchFn` is injectable for tests. */
export async function checkAccess(url: string, pass: string | null, fetchFn: typeof fetch = fetch): Promise<Access> {
  const u = base(url);
  if (!siteUrlOk(u)) return { ok: false, field: "url", error: "The guild site must start with https://" };
  const opts = { headers: { "User-Agent": UA }, redirect: "manual" as const, signal: AbortSignal.timeout(TIMEOUT_MS) };
  let r: Response;
  try { r = await fetchFn(`${u}/addon/version.json`, opts); } catch (e) { return { ok: false, field: "url", error: `Couldn't reach ${u}: ${(e as Error).message ?? e}` }; }
  await r.body?.cancel();
  if (r.status === 200) return { ok: true, cookie: null };
  if (r.status !== 401) return { ok: false, field: "url", error: `${u} doesn't look like the ForeverAH site (HTTP ${r.status} for /addon/version.json).` };
  if (!pass) return { ok: false, field: "pass", error: "This site needs the guild passphrase." };
  try {
    r = await fetchFn(`${u}/login`, { ...opts, method: "POST", body: new URLSearchParams({ password: pass }) });
  } catch (e) { return { ok: false, field: "url", error: `Couldn't reach ${u}: ${(e as Error).message ?? e}` }; }
  await r.body?.cancel();
  const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
  if (r.status === 303 && cookie.includes("=")) return { ok: true, cookie };
  if (r.status === 429) return { ok: false, field: "pass", error: "Too many tries. Wait a few minutes, then try again." };
  if (r.status === 401) return { ok: false, field: "pass", error: "That passphrase didn't work. Check it in the guild Discord and try again." };
  return { ok: false, field: "url", error: `Login failed (HTTP ${r.status}).` };
}
