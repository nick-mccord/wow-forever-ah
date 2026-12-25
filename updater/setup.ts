// ForeverAH updater: the pure parts of setup and the game launcher, kept free of PowerShell and the network so
// test/updater.test.ts drives them directly. Nothing here builds a command string from a user, server or path value:
// launch targets and task actions are argument arrays, and the shortcut is a plain record that the PowerShell
// script reads from the FAH_IN environment variable.
import { basename, dirname, join, win32 } from "node:path";

// The guild site the setup dialog pre-fills. Not in the source: updater/build.ts injects it at build time
// (--define) from env FOREVER_AH_SITE_URL or config publicUrl. Unset: empty, and the dialog asks.
declare const __FOREVER_AH_DEFAULT_URL__: string | undefined;
export const DEFAULT_URL: string = typeof __FOREVER_AH_DEFAULT_URL__ === "string" ? __FOREVER_AH_DEFAULT_URL__ : "";
const SHORTCUT_NAME = "ForeverAH";
export const EXE_NAME = "ForeverAH-Updater.exe";
const LAUNCH_TIMEOUT_MS = 15_000;

/** The guild site must be https; plain http only for this machine (dev runs and tests). */
export const siteUrlOk = (url: string) =>
  /^https:\/\/[^\s/?#]+(\/|$)/i.test(url) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url);

/** True when two site URLs have the same origin (scheme, host, port). A saved passphrase or session cookie is only
 *  ever sent to the origin it was saved for; a changed guild site needs the passphrase typed again. */
export function sameSite(a: string | undefined | null, b: string): boolean {
  if (!a) return false;
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

/** Absolute path of a Windows system program (System32\<rel>), from %SystemRoot%, so a same-named exe planted in the
 *  current folder (often Downloads, where the player double-clicked us) can never run in its place. */
export function systemExe(rel: string, env: Record<string, string | undefined> = process.env): string {
  const root = env.SystemRoot ?? env.windir ?? "";
  return win32.join(/^[A-Za-z]:\\[^"%<>|?*]*$/.test(root) ? root : "C:\\Windows", "System32", rel);
}
export const POWERSHELL_REL = "WindowsPowerShell\\v1.0\\powershell.exe";

// ---------- Folders ----------

/** win32-style join/dirname regardless of the host, so tests on macOS see Windows paths as Windows does. */
const wjoin = (...p: string[]) => p.join("\\").replace(/\\{2,}/g, "\\");
const wdir = (p: string) => p.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");
const wbase = (p: string) => p.replace(/[\\/]+$/, "").replace(/^.*[\\/]/, "");
const isWinPath = (p: string) => /^[A-Za-z]:[\\/]|^\\\\/.test(p);
const pjoin = (base: string, ...p: string[]) => (isWinPath(base) ? wjoin(base, ...p) : join(base, ...p));
const pdir = (p: string) => (isWinPath(p) ? wdir(p) : dirname(p));
const pbase = (p: string) => (isWinPath(p) ? wbase(p) : basename(p));

/** The game folder for a chosen folder: accepts the WoW folder itself, its Interface folder, or Interface\AddOns. */
export function wowRootOf(chosen: string): string {
  let p = chosen.trim().replace(/^"|"$/g, "").replace(/[\\/]+$/, "");
  if (/^addons$/i.test(pbase(p))) p = pdir(p);
  if (/^interface$/i.test(pbase(p))) p = pdir(p);
  return p;
}
export const addonsDirOf = (wowRoot: string) => pjoin(wowRoot, "Interface", "AddOns");

// ---------- Game exe detection ----------

export type ExeFile = { name: string; mtimeMs: number };

/** Not the game: launchers, crash reporters, uninstallers, Blizzard helpers. */
const NOT_GAME = /(launcher|crash|error|report|uninst|unins\d|repair|agent|setup|install|update|helper|battle\.net|foreverah)/i;

/** Game client candidates among a folder's .exe files: Wow*.exe (Wow.exe, WowClassic.exe, Wow-64.exe ...) or any
 *  *Forever*.exe, minus helpers. Newest first (a patched client is the newest file); on a tie, Forever-named first. */
export function rankGameExes(files: ExeFile[]): string[] {
  const score = (n: string) => (/forever/i.test(n) ? 2 : /^wow/i.test(n) ? 1 : 0);
  return files
    .filter((f) => /\.exe$/i.test(f.name) && score(f.name) > 0 && !NOT_GAME.test(f.name))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || score(b.name) - score(a.name) || a.name.localeCompare(b.name))
    .map((f) => f.name);
}

export type Fs = { list(dir: string): ExeFile[]; exists(path: string): boolean };

/** Battle.net's launcher in the usual Program Files folders. */
export function battleNetCandidates(env: Record<string, string | undefined>): string[] {
  const roots = [env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", env.ProgramFiles ?? "C:\\Program Files"];
  return roots.flatMap((r) => [wjoin(r, "Battle.net", "Battle.net Launcher.exe"), wjoin(r, "Battle.net", "Battle.net.exe")]);
}

/** What the WoW icon starts: the newest game client next to Interface\ in the WoW folder, else Battle.net, else null. */
export function detectLaunchTarget(wowRoot: string, fs: Fs, env: Record<string, string | undefined>): string | null {
  const best = rankGameExes(fs.list(wowRoot))[0];
  if (best) return pjoin(wowRoot, best);
  return battleNetCandidates(env).find((p) => fs.exists(p)) ?? null;
}

// ---------- Settings → actions ----------

export type Options = { hourly: boolean; launchIcon: boolean; desktopIcon: boolean; runNow: boolean };
export const DEFAULT_OPTIONS: Options = { hourly: true, launchIcon: true, desktopIcon: true, runNow: true };

export type Step =
  | { step: "install-exe" }
  | { step: "save" }
  | { step: "task"; on: boolean }
  | { step: "shortcut"; on: boolean; args: string[] }
  | { step: "update" };

/** What Save does, in order. The exe is copied to its stable home first (the task and the icon point at it), settings
 *  are saved, then the task and the icon are added or removed to match the boxes, and the update runs last so its
 *  result can go in the closing message. Unticking a box removes what an earlier Save added (only when it exists). */
export function planActions(o: Options, prev: { hourly?: boolean; desktopIcon?: boolean } = {}): Step[] {
  const steps: Step[] = [];
  if (o.hourly || o.desktopIcon) steps.push({ step: "install-exe" });
  steps.push({ step: "save" });
  if (o.hourly || prev.hourly) steps.push({ step: "task", on: o.hourly });
  if (o.desktopIcon || prev.desktopIcon) steps.push({ step: "shortcut", on: o.desktopIcon, args: shortcutArgs(o) });
  if (o.runNow) steps.push({ step: "update" });
  return steps;
}

/** The icon's arguments: constants only. Unticking "update when I start WoW" keeps the icon but skips the update. */
export const shortcutArgs = (o: Pick<Options, "launchIcon">) => (o.launchIcon ? ["--launch"] : ["--launch", "--no-update"]);

// ---------- Shortcut and task ----------

export type ShortcutSpec = { name: string; target: string; args: string; workdir: string; icon: string; description: string };

/** The record the shortcut script reads from the FAH_IN environment variable. `args` joins constant flags only (asserted), so no quoting is
 *  involved; the paths are set as COM properties, never parsed by a shell. */
export function shortcutSpec(exePath: string, args: string[]): ShortcutSpec {
  for (const a of args) if (!/^--[a-z-]+$/.test(a)) throw new Error(`unexpected shortcut argument ${JSON.stringify(a)}`);
  return { name: SHORTCUT_NAME, target: exePath, args: args.join(" "), workdir: pdir(exePath), icon: exePath, description: "Update ForeverAH prices, then start WoW" };
}

/** The Scheduled Task action as one /TR string: the exe (GUI subsystem, so no window) with --once. Task Scheduler
 *  splits it with CreateProcess rules (no shell: & | ^ < > are plain characters) but expands %VAR%, and a Windows
 *  path can't hold a double quote, so both are refused rather than escaped. */
export function taskCommand(exePath: string): string {
  if (exePath.includes('"')) throw new Error("exe path contains a double quote");
  if (exePath.includes("%")) throw new Error("exe path contains %, which Task Scheduler would expand");
  return `"${exePath}" --once`;
}
export const taskCreateArgs = (taskName: string, exePath: string) =>
  ["/Create", "/F", "/SC", "HOURLY", "/MO", "1", "/TN", taskName, "/TR", taskCommand(exePath)];

// ---------- --launch ----------

/** What starting the game did: its pid, and if it ended within the watch window (LAUNCH_WATCH_MS), how. */
export type LaunchResult = { pid: number; exit?: { code: number; afterMs: number } };
/** How long --launch watches the game after starting it, to catch a program that dies at once. */
export const LAUNCH_WATCH_MS = 3_000;

/** The log line for a launch attempt, and whether it counts as started. A program that ends at once with an error
 *  code failed; one that ends at once with 0 may have handed off (a launcher), so it counts but the line says so. */
export function launchOutcome(target: string | null, r: LaunchResult | Error): { line: string; started: boolean } {
  if (r instanceof Error) return { line: `launch: failed: ${r.message}`, started: false };
  if (!target) return { line: "launch: failed: no game program found", started: false };
  if (!r.exit) return { line: `launch: started ${target} (pid ${r.pid})`, started: true };
  const s = (r.exit.afterMs / 1000).toFixed(1);
  if (r.exit.code !== 0) return { line: `launch: failed: ${target} exited after ${s}s with code ${r.exit.code}`, started: false };
  return { line: `launch: started ${target} (pid ${r.pid}), but it closed after ${s}s (code 0); if the game didn't open, pick it under "Game to start" in ForeverAH settings`, started: true };
}

export type LaunchDeps = {
  update: () => Promise<string>;
  /** The program the icon starts (null: none found). */
  target: string | null;
  launch: (target: string) => Promise<LaunchResult> | LaunchResult;
  log: (m: string) => void;
  timeoutMs?: number;
};

/** The WoW icon: update first, but never hold the game up for more than timeoutMs; start the game whatever the update
 *  did (failed, timed out, or fine), log the outcome of both, and let a slow update finish in the background (writes
 *  are atomic). */
export async function launchFlow(d: LaunchDeps): Promise<{ outcome: "ok" | "failed" | "timeout"; launched: boolean; line: string }> {
  const timeoutMs = d.timeoutMs ?? LAUNCH_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const upd = d.update().then((detail) => ({ ok: true as const, detail }), (e) => ({ ok: false as const, detail: (e as Error)?.message ?? String(e) }));
  const first = await Promise.race([upd, new Promise<null>((r) => { timer = setTimeout(() => r(null), timeoutMs); })]);
  clearTimeout(timer);
  const outcome = first == null ? "timeout" : first.ok ? "ok" : "failed";
  if (first == null) d.log(`launch: update still running after ${Math.round(timeoutMs / 1000)}s; starting the game anyway`);
  else d.log(`launch: update ${first.ok ? "ok" : "failed"}: ${first.detail}`);
  let res: LaunchResult | Error;
  if (!d.target) res = { pid: 0 };
  else { try { res = await d.launch(d.target); } catch (e) { res = e instanceof Error ? e : new Error(String(e)); } }
  const o = launchOutcome(d.target, res);
  d.log(o.line);
  if (first == null) { const late = await upd; d.log(`launch: background update ${late.ok ? "ok" : "failed"}: ${late.detail}`); }
  return { outcome, launched: o.started, line: o.line };
}

// ---------- Write access to AddOns/ForeverAH ----------

export type ProbeDecision = "ok" | "offer-fix" | "fail";

/** Setup's answer to a write probe of AddOns/ForeverAH: fine; denied on Windows (Program Files without user rights),
 *  so offer the one-time elevated fix; or some other failure (disk, path), which a permission fix wouldn't cure. */
export function writeProbeDecision(p: { ok: boolean; code?: string }, isWin: boolean): ProbeDecision {
  if (p.ok) return "ok";
  return isWin && (p.code === "EPERM" || p.code === "EACCES") ? "offer-fix" : "fail";
}

export const fixQuestion = (addonsDir: string) =>
  `Windows protects this folder:\n${addonsDir}\n\nAllow ForeverAH to fix the permissions? (needs admin)\n\n`
  + `Windows will ask for permission once (the prompt names Windows PowerShell, which does the fix). ForeverAH then lets your own Windows account (no other user) write to the ForeverAH addon folder only, nothing else in the game folder.`;

/** What to do by hand when the fix was declined or didn't work. */
export const manualFixText = (addonDir: string) =>
  `Windows doesn't let ForeverAH write to ${addonDir}, so prices can't update yet. To fix it, run ForeverAH-Updater.exe again and answer Yes when it offers to fix the permissions. `
  + `Or by hand: create that ForeverAH folder if it's missing, right-click it > Properties > Security > Edit... > Add..., enter your Windows user name, tick Modify, OK.`;

// ---------- Messages ----------

/** "12 min" / "3.4 h" / "2 days" for an age in ms. */
export function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = ms / 3_600_000;
  return h < 48 ? `${h.toFixed(1)} h` : `${Math.round(h / 24)} days`;
}

/** The line about price age for the closing message, from the market time of the installed data. */
export function pricesLine(dataUpdated: number | undefined, nowMs: number): string {
  return dataUpdated ? `Prices are from ${ago(nowMs - dataUpdated * 1000)} ago.` : "Prices haven't been downloaded yet.";
}
