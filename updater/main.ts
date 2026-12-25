#!/usr/bin/env bun
// ForeverAH desktop updater (docs/addon.md#desktop-updater-windows). Keeps Interface/AddOns/ForeverAH/ fresh from the
// guild site, so prices update on the next /reload or login. On Windows it is a windowless program (built with
// --windows-hide-console): double-clicking it opens a setup dialog, and nobody needs a terminal.
//   ForeverAH-Updater.exe              Windows: the setup dialog (first run) or the settings dialog (later)
//   ForeverAH-Updater.exe --launch     the desktop icon: update (at most ~15s), then start the game
//            [--no-update]             start the game without updating
//   ForeverAH-Updater.exe --once       one update pass (what the hourly task runs; never shows anything)
// Power-user / test commands (output goes to stdout, which a windowless exe only shows when redirected, e.g. `| more`):
//   setup [--url URL --addons DIR]     non-interactive with both flags; passphrase from FOREVERAH_PASSPHRASE (optional)
//   settings                           the dialog (Windows)
//   install | uninstall [--purge] | status
import { appendFileSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ADDON, probeWrite, sweepTemps, TMP_PREFIX } from "./core";
import { createShortcut, deleteAfterExit, message, offerPermissionFix, showSetup, type DialogIn, type DialogOut } from "./gui";
import {
  configDir, detectAddonsDirs, exeHome, installedExePath, installTask, IS_WIN, paths, protect, readJson, realFs, TASK_NAME, taskStatus,
  uninstallTask, unprotect, writeJson, type Config, type State,
} from "./platform";
import { checkAccess, makeLogger, runOnce, VERSION, type Ctx } from "./run";
import {
  ago, addonsDirOf, DEFAULT_OPTIONS, DEFAULT_URL, detectLaunchTarget, fixQuestion, LAUNCH_WATCH_MS, launchFlow, manualFixText, planActions,
  pricesLine, rankGameExes, sameSite, shortcutSpec, siteUrlOk, wowRootOf, writeProbeDecision, type LaunchResult,
} from "./setup";

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const opt = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const VALUED = new Set(["--url", "--addons"]);
const cmd = argv.find((a, i) => !a.startsWith("-") && !VALUED.has(argv[i - 1]))
  ?? (flag("--once") ? "once" : flag("--launch") ? "launch" : "");

const P = paths();
const loadConfig = () => readJson<Config>(P.config);
const loadState = () => readJson<State>(P.state) ?? {};
const TITLE = "ForeverAH";

// ---------- Update ----------

function ctxFor(cfg: Config, echo: boolean): Ctx {
  return { cfg, state: loadState(), paths: P, log: makeLogger(P.log, echo) };
}

async function once(echo: boolean, retryMs?: number): Promise<{ code: number; state: State }> {
  const cfg = loadConfig();
  if (!cfg) { console.error("not set up yet: double-click ForeverAH-Updater.exe first"); return { code: 2, state: {} }; }
  const ctx = ctxFor(cfg, echo);
  const envRetry = process.env.FOREVERAH_RETRY_MS != null ? Number(process.env.FOREVERAH_RETRY_MS) : undefined;
  const code = await runOnce(ctx, { retryMs: retryMs ?? envRetry });
  return { code, state: ctx.state };
}

function statusText(s: State, now = Date.now()): string {
  if (!s.lastRun) return "No update has run yet.";
  const last = `Last update ${ago(now - Date.parse(s.lastRun))} ago: ${s.lastResult ?? "?"}`;
  return `${last}. ${pricesLine(s.dataUpdated, now)}`;
}

// ---------- --launch (the desktop icon) ----------

/** Starts the game detached, as its own process with its own window (no windowsHide), in its own folder, then watches
 *  it for LAUNCH_WATCH_MS so a program that dies at once is reported (a game exe that can't run otherwise exits
 *  silently with nothing in the log). The game outlives this process: Bun's detached spawn on Windows keeps it out of
 *  our job object (verified on Windows 11). */
async function startDetached(target: string): Promise<LaunchResult> {
  if (!existsSync(target)) throw new Error(`${target} doesn't exist`);
  const t0 = Date.now();
  const p = Bun.spawn([target], { cwd: dirname(target), detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const code = await Promise.race([p.exited, new Promise<null>((r) => { timer = setTimeout(() => r(null), LAUNCH_WATCH_MS); })]);
  clearTimeout(timer);
  p.unref();
  return code == null ? { pid: p.pid } : { pid: p.pid, exit: { code, afterMs: Date.now() - t0 } };
}

async function launch(): Promise<number> {
  const cfg = loadConfig();
  if (!cfg) return IS_WIN ? gui() : (console.error("not set up yet"), 2);
  const log = makeLogger(P.log, false);
  const wowDir = cfg.wowDir || wowRootOf(cfg.addonsDir);
  const target = cfg.launchTarget || detectLaunchTarget(wowDir, realFs, process.env);
  const r = await launchFlow({
    log, target, launch: startDetached,
    update: flag("--no-update") ? async () => "skipped (--no-update)" : async () => {
      const { code, state } = await once(false, 0);
      if (code !== 0) throw new Error((state.lastResult ?? "update failed").replace(/^failed: /, ""));
      return state.lastResult ?? "ok";
    },
  });
  if (!r.launched) {
    const why = target ? `ForeverAH couldn't start the game:\n${r.line.replace(/^launch: failed: /, "")}` : "ForeverAH couldn't find the game to start.";
    await message(process.execPath, TITLE, `${why}\n\nDouble-click ForeverAH-Updater.exe and use Browse... next to "Game to start".`, "warning");
  }
  return r.launched ? 0 : 1;
}

// ---------- Install / uninstall pieces ----------

/** Copies the running exe to %LOCALAPPDATA%\ForeverAH (via a temp file and a rename), unless it already runs from
 *  there. Returns the path the task and the icon should use, and a warning if the copy failed. */
function installExe(): { path: string; warning?: string } {
  const target = installedExePath(), self = process.execPath;
  if (resolve(self).toLowerCase() === resolve(target).toLowerCase()) return { path: target };
  const tmp = join(exeHome(), `${TMP_PREFIX}exe-${process.pid}`);
  try {
    mkdirSync(exeHome(), { recursive: true });
    copyFileSync(self, tmp);
    renameSync(tmp, target);
    return { path: target };
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* gone */ }
    if (existsSync(target)) return { path: target, warning: `Couldn't refresh ${target} (it may be running an update); try again in a minute.` };
    return { path: self, warning: `Couldn't copy the program to ${target} (${(e as Error).message}); the task and icon point at this copy, so keep it where it is.` };
  }
}

function removeShortcut(path: string | undefined): void {
  if (path && /\.lnk$/i.test(path)) try { unlinkSync(path); } catch { /* already gone */ }
}

/** Removes the task, the icon, %APPDATA%\ForeverAH and the exe copy. The addon stays unless `purge`. */
async function uninstallAll(purge: boolean): Promise<string[]> {
  const cfg = loadConfig();
  const done: string[] = [];
  if (IS_WIN) { const r = uninstallTask(); done.push(r.ok ? "removed the hourly task" : "no hourly task to remove"); }
  removeShortcut(cfg?.shortcutPath);
  if (cfg?.shortcutPath) done.push("removed the desktop icon");
  if (cfg) sweepTemps(cfg.addonsDir, 0);
  rmSync(configDir(), { recursive: true, force: true });
  done.push(`removed ${configDir()}`);
  const home = exeHome();
  if (existsSync(home)) {
    const runningFromHome = resolve(process.execPath).toLowerCase().startsWith(resolve(home).toLowerCase());
    if (runningFromHome && IS_WIN) done.push(await deleteAfterExit([home]) ? `${home} will be removed in a few seconds` : `couldn't remove ${home}; delete it by hand`);
    else { rmSync(home, { recursive: true, force: true }); done.push(`removed ${home}`); }
  }
  if (purge && cfg) {
    const dir = join(cfg.addonsDir, ADDON);
    if (existsSync(join(dir, `${ADDON}.toc`))) { rmSync(dir, { recursive: true, force: true }); done.push(`removed ${dir}`); }
  }
  return done;
}

// ---------- The dialog ----------

type Applied = { error: string; field?: "url" | "pass" | "wow" | "game" } | { error: null; summary: string; warn: boolean };

/** Save: validate (including a real login), then run planActions() in order. */
async function applySettings(r: DialogOut, old: Config | null): Promise<Applied> {
  const url = r.url.trim().replace(/\/+$/, "");
  if (!siteUrlOk(url)) return { error: "The guild site should look like https://ah.example.com (https only)", field: "url" };
  const wowDir = wowRootOf(r.wowDir);
  if (!wowDir) return { error: "Pick your WoW folder (Browse...).", field: "wow" };
  try { if (!statSync(wowDir).isDirectory()) throw 0; } catch { return { error: `Folder not found: ${wowDir}`, field: "wow" }; }
  const addonsDir = addonsDirOf(wowDir);
  if (!existsSync(addonsDir)) {
    if (!existsSync(join(wowDir, "Interface")) && !rankGameExes(realFs.list(wowDir)).length)
      return { error: `${wowDir} doesn't look like a WoW folder (no Interface folder or game program in it).`, field: "wow" };
    mkdirSync(addonsDir, { recursive: true });
  }
  const launchTarget = r.launchTarget.trim().replace(/^"|"$/g, "");
  if (launchTarget && (!/\.exe$/i.test(launchTarget) || !existsSync(launchTarget))) return { error: `Game to start: ${launchTarget} isn't a program on this PC.`, field: "game" };
  if (r.desktopIcon && !launchTarget && !detectLaunchTarget(wowDir, realFs, process.env))
    return { error: "Couldn't find the game in that folder. Use Browse... next to \"Game to start\" to pick it.", field: "game" };

  const typed = r.pass.length ? r.pass : null;
  const savedState = loadState();
  // The saved passphrase and session cookie belong to the old site: a changed site never receives them.
  const siteKept = sameSite(old?.url, url);
  const savedPass = siteKept ? old?.passphrase ?? null : null;
  const access = await checkAccess(url, typed ?? unprotect(savedPass), fetch);
  if (!access.ok) {
    if (access.field === "pass" && !typed && old?.passphrase && !siteKept) return { error: "The guild site changed, so type the guild passphrase again.", field: "pass" };
    return { error: access.error, field: access.field };
  }

  const options = { hourly: r.hourly, launchIcon: r.launchIcon, desktopIcon: r.desktopIcon, runNow: r.runNow };
  const notes: string[] = [];
  let warn = false;

  // Can we write AddOns\ForeverAH? Under Program Files often not; then offer the one-time elevated fix (gui.ts).
  const addonDir = join(addonsDir, ADDON);
  const probe = probeWrite(addonsDir);
  const decision = writeProbeDecision(probe, IS_WIN);
  let writable = decision === "ok";
  if (decision === "offer-fix") {
    const fix = await offerPermissionFix(process.execPath, TITLE, fixQuestion(addonsDir), addonDir);
    writable = fix.ok && probeWrite(addonsDir).ok;
    setupFailLog(`permission fix: answer ${fix.answer}, ok ${fix.ok}, code ${fix.code}${fix.error ? `, ${fix.error}` : ""}, writable now ${writable}`);
    if (writable) notes.push(`Fixed: ForeverAH can now write to ${addonDir}.`);
    else if (fix.answer === "yes") notes.push(`The permission fix didn't work${fix.error ? ` (${fix.error})` : fix.code > 0 ? ` (code ${fix.code})` : ""}.`);
  } else if (decision === "fail") {
    notes.push(`ForeverAH can't write to ${addonDir}: ${probe.ok ? "" : probe.message}`);
  }
  if (!writable) { if (decision === "offer-fix") notes.push(manualFixText(addonDir)); warn = true; }
  // A first update into a folder we can't write would only fail; skip it until the folder is fixed.
  const steps = planActions(options, old?.options ?? {}).filter((s) => writable || s.step !== "update");
  let exePath = old?.exePath ?? process.execPath;
  const cfg: Config = {
    url, addonsDir, wowDir, launchTarget,
    passphrase: typed ? protect(typed) : savedPass,
    options: { hourly: r.hourly, launchIcon: r.launchIcon, desktopIcon: r.desktopIcon },
    exePath, shortcutPath: old?.shortcutPath,
  };
  if (IS_WIN && typed && cfg.passphrase?.scheme === "plain") {
    notes.push("Windows couldn't encrypt the passphrase (DPAPI failed), so it is saved unencrypted in your ForeverAH settings folder.");
    setupFailLog("DPAPI failed: passphrase saved unencrypted");
    warn = true;
  }
  let updated: State | null = null;
  for (const s of steps) {
    if (s.step === "install-exe") {
      const x = installExe();
      exePath = cfg.exePath = x.path;
      if (x.warning) { notes.push(x.warning); warn = true; }
    } else if (s.step === "save") {
      mkdirSync(P.dir, { recursive: true });
      writeJson(P.config, cfg, P.dir);
      if (typed || access.cookie || !siteKept) {
        delete savedState.authFailedAt;
        if (access.cookie) savedState.cookie = protect(access.cookie); else delete savedState.cookie;
        writeJson(P.state, savedState, P.dir);
      }
    } else if (s.step === "task") {
      if (s.on) {
        const t = installTask(exePath);
        if (t.ok) notes.push("Prices refresh every hour in the background.");
        else { notes.push(`Couldn't set up the hourly update: ${t.out.split("\n")[0]}`); warn = true; }
      } else { uninstallTask(); notes.push("Hourly updates are off."); }
    } else if (s.step === "shortcut") {
      if (s.on) {
        try {
          cfg.shortcutPath = await createShortcut(shortcutSpec(exePath, s.args));
          notes.push(options.launchIcon ? "Start WoW from the ForeverAH icon on your desktop to update first." : "The ForeverAH desktop icon starts WoW.");
        } catch (e) { notes.push(`Couldn't create the desktop icon: ${(e as Error).message.slice(0, 160)}`); warn = true; }
      } else { removeShortcut(cfg.shortcutPath); cfg.shortcutPath = undefined; }
      writeJson(P.config, cfg, P.dir);
    } else if (s.step === "update") {
      const u = await once(false, 0);
      updated = u.state;
      if (u.code !== 0) { notes.unshift(`The first update failed: ${(u.state.lastResult ?? "unknown error").replace(/^failed: /, "")}. It will try again on its own.`); warn = true; }
    }
  }
  const st = updated ?? loadState();
  const head = old ? "Settings saved." : "ForeverAH is set up.";
  const prices = updated ? pricesLine(st.dataUpdated, Date.now()).replace("Prices are from", "Prices updated, from") : "";
  if (resolve(exePath).toLowerCase() !== resolve(process.execPath).toLowerCase() && exePath === installedExePath())
    notes.push("You can delete the file you downloaded; ForeverAH now runs from its own copy.");
  return { error: null, summary: [`${head}${prices ? ` ${prices}` : ""}`, "", ...notes].join("\n"), warn };
}

/** Setup can fail before %APPDATA%\ForeverAH exists, so its failures go to one file in %TEMP%,
 *  %TEMP%\ForeverAH-setup.log. It is appended to; interactive runs (double-click, settings) start it fresh. */
function setupFailLog(msg: string): void {
  try { appendFileSync(join(tmpdir(), "ForeverAH-setup.log"), `${new Date().toISOString()} ${VERSION} ${msg}\r\n`); } catch { /* nowhere else to write */ }
}

async function gui(): Promise<number> {
  const old = loadConfig();
  const exe = process.execPath;
  const detected = old ? null : detectAddonsDirs()[0];
  let form: DialogIn = {
    exe, settingsMode: !!old, url: old?.url ?? DEFAULT_URL, hasPass: !!old?.passphrase, pass: "",
    wowDir: old?.wowDir ?? (old ? wowRootOf(old.addonsDir) : detected ? wowRootOf(detected) : ""),
    launchTarget: old?.launchTarget ?? "",
    ...DEFAULT_OPTIONS, ...(old?.options ?? {}), runNow: true,
    error: "", status: old ? statusText(loadState()) : "",
  };
  // A passphrase typed before a failed save stays in this process's memory only: it never goes back into the next
  // dialog's FAH_IN environment variable (the box comes back empty with a "kept" hint).
  let keptPass = "";
  for (;;) {
    let r: DialogOut;
    try { r = await showSetup(form); } catch (e) { setupFailLog(`dialog failed: ${(e as Error).message}`); return 1; }
    if (r.action === "cancel") return 0;
    if (!r.pass && keptPass) r = { ...r, pass: keptPass };
    if (r.action === "uninstall") {
      const done = await uninstallAll(false);
      await message(exe, TITLE, `ForeverAH is uninstalled.\n\n${done.map((d) => `- ${d}`).join("\n")}\n\nThe addon is still in your AddOns folder; delete Interface\\AddOns\\ForeverAH if you don't want it.`);
      return 0;
    }
    const res = await applySettings(r, old);
    if (res.error !== null) {
      keptPass = res.field === "pass" ? "" : r.pass;
      form = { ...form, ...r, error: res.error, focusPass: res.field === "pass", pass: "", hasPass: !!keptPass || form.hasPass };
      continue;
    }
    await message(exe, TITLE, res.summary, res.warn ? "warning" : "info");
    return 0;
  }
}

// ---------- Console setup (macOS/Linux dev runs, and `setup --url --addons` anywhere) ----------

function ask(q: string, def = ""): string {
  const a = prompt(def ? `${q} [${def}]` : q);
  return (a ?? "").trim() || def;
}

function validAddons(dir: string): string | null {
  try { if (!statSync(dir).isDirectory()) return "not a folder"; } catch { return "doesn't exist"; }
  if (!/addons$/i.test(dir.replace(/[\\/]+$/, ""))) return "should be the Interface\\AddOns folder itself";
  return null;
}

async function consoleSetup(): Promise<number> {
  const old = loadConfig();
  let url = opt("--url"), addons = opt("--addons");
  const pass = process.env.FOREVERAH_PASSPHRASE ?? null;
  if (!url || !addons) {
    if (IS_WIN) return gui();
    console.log(`ForeverAH updater ${VERSION} setup. Settings go to ${P.dir}`);
    url = ask("Guild site URL", old?.url ?? DEFAULT_URL);
    addons = ask("Your WoW Forever Interface/AddOns folder (full path)", old?.addonsDir ?? "");
  }
  if (!siteUrlOk(url.replace(/\/+$/, ""))) { console.error(`${url}: the guild site must be https:// (http:// only for 127.0.0.1 or localhost)`); return 2; }
  const bad = validAddons(addons);
  if (bad) { console.error(`${addons}: ${bad}`); return 2; }
  const siteKept = sameSite(old?.url, url.replace(/\/+$/, ""));
  const cfg: Config = { ...(old ?? {}), url: url.replace(/\/+$/, ""), addonsDir: resolve(addons), wowDir: wowRootOf(resolve(addons)), passphrase: pass ? protect(pass) : siteKept ? old?.passphrase ?? null : null };
  mkdirSync(P.dir, { recursive: true });
  writeJson(P.config, cfg, P.dir);
  if (pass || !siteKept) { const s = loadState(); delete s.cookie; delete s.authFailedAt; writeJson(P.state, s, P.dir); }
  console.log(`saved. Addon goes to ${join(cfg.addonsDir, ADDON)}`);
  return 0;
}

function status(): void {
  const cfg = loadConfig(), s = loadState();
  console.log(`ForeverAH updater ${VERSION}`);
  console.log(`  settings:  ${P.dir}${cfg ? "" : " (not set up)"}`);
  if (cfg) console.log(`  site:      ${cfg.url}\n  addon:     ${join(cfg.addonsDir, ADDON)}\n  program:   ${cfg.exePath ?? process.execPath}\n  icon:      ${cfg.shortcutPath ?? "none"}`);
  console.log(`  last run:  ${s.lastRun ?? "never"}${s.lastResult ? ` - ${s.lastResult}` : ""}`);
  if (s.dataUpdated) console.log(`  prices:    ${pricesLine(s.dataUpdated, Date.now())}`);
  console.log(`  task:      ${taskStatus()}`);
}

function install(): number {
  if (!IS_WIN) { console.log("install registers a Windows Scheduled Task. On macOS, run `--once` hourly from launchd or cron."); return 1; }
  const cfg = loadConfig();
  if (!cfg) { console.error("run setup first"); return 2; }
  const exe = installExe();
  const r = installTask(exe.path);
  if (exe.path !== cfg.exePath) writeJson(P.config, { ...cfg, exePath: exe.path }, P.dir);
  console.log(r.ok ? `hourly task "${TASK_NAME}" installed for ${exe.path}` : `couldn't install the task: ${r.out}`);
  return r.ok ? 0 : 1;
}

async function main(): Promise<number> {
  switch (cmd) {
    case "once": return (await once(!!process.stdout.isTTY || flag("--verbose"))).code;
    case "launch": return launch();
    case "setup": return consoleSetup();
    case "settings": return IS_WIN ? gui() : consoleSetup();
    case "install": return install();
    case "uninstall": { for (const d of await uninstallAll(flag("--purge"))) console.log(d); return 0; }
    case "status": status(); return 0;
    case "": {
      if (IS_WIN) return gui();
      // Dev runs on macOS/Linux: console setup if needed, then one update.
      if (!loadConfig()) { const c = await consoleSetup(); if (c) return c; } else status();
      return (await once(true)).code;
    }
    default:
      console.log("usage: ForeverAH-Updater [--launch [--no-update] | --once | setup [--url URL --addons DIR] | settings | install | uninstall [--purge] | status]");
      return 2;
  }
}

// Interactive runs (double-click, settings) start the %TEMP% setup log fresh, so it holds one run, never a pile-up.
if (IS_WIN && (cmd === "" || cmd === "settings")) { try { writeFileSync(join(tmpdir(), "ForeverAH-setup.log"), ""); } catch { /* ignore */ } setupFailLog(`start ${cmd || "(double-click)"}`); }
let code = 1;
try { code = await main(); } catch (e) { setupFailLog(`crashed: ${(e as Error)?.stack ?? String(e)}`); }
process.exit(code);
