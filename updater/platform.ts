// ForeverAH updater: config/state files, secret protection, Windows Scheduled Task, AddOns folder detection.
// Every subprocess is spawned with an argument array (no shell), and nothing from the user or the server is ever
// spliced into a command string: secrets reach PowerShell on stdin, base64-encoded.
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { TMP_PREFIX } from "./core";
import { EXE_NAME, POWERSHELL_REL, systemExe, taskCreateArgs, type ExeFile, type Fs, type Options } from "./setup";

export const IS_WIN = process.platform === "win32";
export const TASK_NAME = "ForeverAH-Updater";

/** %APPDATA%\ForeverAH on Windows, ~/Library/Application Support/ForeverAH on macOS, ~/.config/ForeverAH elsewhere.
 *  FOREVERAH_HOME overrides it (tests, the end-to-end run). */
export function configDir(): string {
  if (process.env.FOREVERAH_HOME) return process.env.FOREVERAH_HOME;
  if (IS_WIN) return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "ForeverAH");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "ForeverAH");
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "ForeverAH");
}
/** Where setup keeps its own copy of the exe, so the task and the icon survive the download being deleted:
 *  %LOCALAPPDATA%\\ForeverAH on Windows (machine-local, not roamed). FOREVERAH_EXE_HOME overrides it. */
export function exeHome(): string {
  if (process.env.FOREVERAH_EXE_HOME) return process.env.FOREVERAH_EXE_HOME;
  if (IS_WIN) return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "ForeverAH");
  return join(configDir(), "bin");
}
export const installedExePath = () => join(exeHome(), EXE_NAME);

/** The real filesystem for setup.ts's detection. */
export const realFs: Fs = {
  list(dir: string): ExeFile[] {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { return []; }
    const out: ExeFile[] = [];
    for (const name of names) {
      if (!/\.exe$/i.test(name)) continue;
      try { const st = statSync(join(dir, name)); if (st.isFile()) out.push({ name, mtimeMs: st.mtimeMs }); } catch { /* raced */ }
    }
    return out;
  },
  exists: (p: string) => existsSync(p),
};

export const paths = () => { const d = configDir(); return { dir: d, config: join(d, "config.json"), state: join(d, "state.json"), log: join(d, "updater.log") }; };

export type Secret = { scheme: "dpapi" | "plain"; value: string };
export type Config = {
  url: string; addonsDir: string; passphrase: Secret | null;
  /** The game folder (holds Interface\\), the program the icon starts ("" = detect each time), the setup boxes. */
  wowDir?: string; launchTarget?: string; options?: Omit<Options, "runNow">;
  /** Where setup put the exe copy and the desktop shortcut, so settings and uninstall find them again. */
  exePath?: string; shortcutPath?: string;
};
export type State = {
  lastRun?: string; lastOk?: string; lastResult?: string; downloads?: number;
  version?: string; dataUpdated?: number; files?: string[];
  cookie?: Secret; authFailedAt?: string;
};

export function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; }
}
/** Writes JSON through a temp file in the same folder (TMP_PREFIX, swept like the others) and renames it into place. */
export function writeJson(path: string, value: unknown, dir: string): void {
  const tmp = join(dir, `${TMP_PREFIX}${process.pid}-${Date.now().toString(36)}.json`);
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
    if (!IS_WIN) try { chmodSync(path, 0o600); } catch { /* best effort */ }
  } finally {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* gone */ }
  }
}

// ---------- Secrets ----------
// Windows: DPAPI (CurrentUser) through PowerShell's ConvertTo/ConvertFrom-SecureString, so the passphrase and the session
// cookie on disk are readable only by this Windows user on this PC. The PowerShell script is a constant; the secret
// goes in on stdin and comes out on stdout, base64 both ways (no codepage surprises, no interpolation).
// Elsewhere (macOS/Linux dev runs): stored plainly in a 0600 file.
const PS_PROTECT = "$ErrorActionPreference='Stop';$b=[Console]::In.ReadToEnd().Trim();$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b));"
  + "[Console]::Out.Write((ConvertTo-SecureString -String $p -AsPlainText -Force | ConvertFrom-SecureString))";
const PS_UNPROTECT = "$ErrorActionPreference='Stop';$e=[Console]::In.ReadToEnd().Trim();$s=ConvertTo-SecureString -String $e;"
  + "$p=[Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s));"
  + "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p)))";

function powershell(script: string, input: string): string {
  const r = Bun.spawnSync([systemExe(POWERSHELL_REL), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe", windowsHide: true, cwd: systemExe(""),
  });
  if (r.exitCode !== 0) throw new Error(`powershell failed (${r.exitCode}): ${r.stderr.toString().slice(0, 200)}`);
  return r.stdout.toString().trim();
}

export function protect(plain: string): Secret {
  if (IS_WIN) {
    try { return { scheme: "dpapi", value: powershell(PS_PROTECT, Buffer.from(plain, "utf8").toString("base64")) }; }
    catch { /* fall through: stored plainly; callers check scheme and warn (setup's summary, the update log) */ }
  }
  return { scheme: "plain", value: plain };
}
export function unprotect(s: Secret | null | undefined): string | null {
  if (!s) return null;
  if (s.scheme === "plain") return s.value;
  if (!IS_WIN) return null;
  try { return Buffer.from(powershell(PS_UNPROTECT, s.value), "base64").toString("utf8"); } catch { return null; }
}

// ---------- Scheduled task (Windows) ----------

/** schtasks with an argument array. Returns exit code and output; never throws. */
function schtasks(args: string[]): { code: number; out: string } {
  try {
    const r = Bun.spawnSync([systemExe("schtasks.exe"), ...args], { stdout: "pipe", stderr: "pipe", windowsHide: true, cwd: systemExe("") });
    return { code: r.exitCode ?? 1, out: (r.stdout.toString() + r.stderr.toString()).trim() };
  } catch (e) { return { code: 1, out: String(e) }; }
}

export function installTask(exePath: string): { ok: boolean; out: string } {
  // Per-user (no /RU, no stored password, no admin), hourly, starting now. /F replaces an older registration. The exe
  // is a GUI-subsystem program (--windows-hide-console), so the task runs it directly and no window appears.
  let args: string[];
  try { args = taskCreateArgs(TASK_NAME, exePath); } catch (e) { return { ok: false, out: (e as Error).message }; }
  const r = schtasks(args);
  return { ok: r.code === 0, out: r.out };
}
export function uninstallTask(): { ok: boolean; out: string } {
  const r = schtasks(["/Delete", "/F", "/TN", TASK_NAME]);
  return { ok: r.code === 0, out: r.out };
}
export function taskStatus(): string {
  if (!IS_WIN) return "no scheduled task (Windows only; on macOS run --once from cron or launchd)";
  const r = schtasks(["/Query", "/TN", TASK_NAME, "/FO", "LIST", "/V"]);
  if (r.code !== 0) return "not installed";
  const pick = (k: string) => r.out.match(new RegExp(`^${k}:\\s*(.*)$`, "mi"))?.[1]?.trim() ?? "?";
  return `${pick("Status")}, next run ${pick("Next Run Time")}, last run ${pick("Last Run Time")} (result ${pick("Last Result")})`;
}

// ---------- AddOns folder detection ----------

/** Likely Interface\AddOns folders on this PC: under each "World of Warcraft"-style install root, every _flavor_
 *  folder (_retail_, _classic_era_, and whatever Forever's client uses; folders naming "forever" sort first) that has
 *  Interface\AddOns. Forever's product code is "wowf" (wago.tools build data), its folder name is not confirmed. */
export function detectAddonsDirs(): string[] {
  if (!IS_WIN) return [];
  const roots: string[] = [];
  for (const d of "CDEFGH") {
    for (const r of ["Program Files (x86)\\World of Warcraft", "Program Files\\World of Warcraft", "World of Warcraft", "Games\\World of Warcraft",
      "Program Files (x86)\\WoW Forever", "Program Files\\WoW Forever", "WoW Forever", "Games\\WoW Forever", "Games\\WoWForever"]) roots.push(`${d}:\\${r}`);
  }
  const out: string[] = [];
  for (const root of roots) {
    let subs: string[];
    try { if (!statSync(root).isDirectory()) continue; subs = readdirSync(root); } catch { continue; }
    if (existsSync(join(root, "Interface", "AddOns"))) out.push(join(root, "Interface", "AddOns"));
    for (const s of subs) {
      if (!/^_.+_$/.test(s)) continue;
      const a = join(root, s, "Interface", "AddOns");
      if (existsSync(a)) out.push(a);
    }
  }
  return out.sort((a, b) => Number(/forever/i.test(b)) - Number(/forever/i.test(a)));
}
