// ForeverAH updater: the Windows UI, as PowerShell WinForms scripts. The exe is built with --windows-hide-console, so
// it never has a terminal; every dialog is a constant script run as
//   conhost.exe --headless powershell.exe -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -Command <SCRIPT>
// with its data as base64 JSON in the FAH_IN environment variable and its answer as base64 JSON written to the file
// named by FAH_OUT (a temp file runPs deletes at once). No value from the user, the server or the filesystem is ever
// spliced into a script (test/updater.test.ts asserts the scripts contain no "${" and read input only from FAH_IN).
//
// Why conhost --headless and not windowsHide: windowsHide passes "start hidden" (SW_HIDE) to PowerShell, and Windows
// applies it to the process's first top-level window: our setup form. That was the "double-click does nothing" bug,
// reproduced on a Windows 11 test machine. A throwaway "burn" window didn't absorb it. conhost --headless gives
// PowerShell a console with no window and no SW_HIDE, so the form shows normally (verified on Windows 11). The headless
// console owns PowerShell's stdin/stdout, hence the env-in / file-out data channel.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POWERSHELL_REL, systemExe } from "./setup";

const PRELUDE = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$raw = ([string]$env:FAH_IN).Trim()
$d = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($raw)) | ConvertFrom-Json
function Reply($obj) { [IO.File]::WriteAllText([string]$env:FAH_OUT, [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($obj | ConvertTo-Json -Compress)))) }
Add-Type -Namespace FahWin -Name U -MemberDefinition ('[DllImport({0}user32.dll{0})] public static extern bool SetForegroundWindow(IntPtr h); [DllImport({0}user32.dll{0})] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);' -f [char]34)
# Windows' focus-stealing guard leaves a window opened by a background process inactive (its keys go elsewhere). A
# synthetic Alt press first lets SetForegroundWindow succeed: the standard workaround. Verified on Windows 11.
function Focus-Form($form) { [FahWin.U]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [FahWin.U]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero); $null = [FahWin.U]::SetForegroundWindow($form.Handle); $form.Activate() }
function AppIcon() { try { return [System.Drawing.Icon]::ExtractAssociatedIcon([string]$d.exe) } catch { return $null } }
`;

/** The setup / settings dialog. In: { exe, settingsMode, url, hasPass, pass, wowDir, launchTarget, hourly, launchIcon,
 *  desktopIcon, runNow, error, status }. Out: { action: save|cancel|uninstall, url, pass, wowDir, launchTarget, hourly,
 *  launchIcon, desktopIcon, runNow }. */
export const PS_SETUP = PRELUDE + String.raw`
$f = New-Object System.Windows.Forms.Form
$f.Text = $(if ($d.settingsMode) { 'ForeverAH settings' } else { 'ForeverAH setup' })
$f.FormBorderStyle = 'FixedDialog'; $f.MaximizeBox = $false; $f.MinimizeBox = $false
$f.StartPosition = 'CenterScreen'; $f.ClientSize = New-Object System.Drawing.Size(560, 470); $f.TopMost = $true
$f.Font = New-Object System.Drawing.Font('Segoe UI', 9)
$ico = AppIcon; if ($ico) { $f.Icon = $ico }

function Lbl($text, $x, $y, $w, $h) { $l = New-Object System.Windows.Forms.Label; $l.Text = $text; $l.Location = New-Object System.Drawing.Point($x, $y); $l.Size = New-Object System.Drawing.Size($w, $h); $f.Controls.Add($l); return $l }
function Box($text, $x, $y, $w) { $t = New-Object System.Windows.Forms.TextBox; $t.Text = [string]$text; $t.Location = New-Object System.Drawing.Point($x, $y); $t.Size = New-Object System.Drawing.Size($w, 24); $f.Controls.Add($t); return $t }
function Btn($text, $x, $y, $w) { $b = New-Object System.Windows.Forms.Button; $b.Text = $text; $b.Location = New-Object System.Drawing.Point($x, $y); $b.Size = New-Object System.Drawing.Size($w, 28); $f.Controls.Add($b); return $b }
function Chk($text, $x, $y, $on) { $c = New-Object System.Windows.Forms.CheckBox; $c.Text = $text; $c.Location = New-Object System.Drawing.Point($x, $y); $c.Size = New-Object System.Drawing.Size(500, 22); $c.Checked = [bool]$on; $f.Controls.Add($c); return $c }

$intro = Lbl 'ForeverAH keeps the prices in your ForeverAH addon fresh. Fill this in once and press Save.' 16 12 528 20
$null = Lbl 'Guild site' 16 44 120 20
$url = Box $d.url 150 41 394
$null = Lbl 'Guild passphrase' 16 78 130 20
$pass = Box $d.pass 150 75 394; $pass.UseSystemPasswordChar = $true
$passHint = Lbl $(if ($d.hasPass) { 'Saved. Leave blank to keep it; type a new one to change it.' } else { 'The passphrase from the guild Discord.' }) 150 101 394 18
$passHint.ForeColor = [System.Drawing.Color]::DimGray
$null = Lbl 'WoW folder' 16 128 130 20
$wow = Box $d.wowDir 150 125 300
$wowBrowse = Btn 'Browse...' 456 123 88
$null = Lbl 'Game to start' 16 162 130 20
$game = Box $d.launchTarget 150 159 300
$gameBrowse = Btn 'Browse...' 456 157 88
$gameHint = Lbl 'Leave blank to find it automatically in the WoW folder (or Battle.net).' 150 185 394 18
$gameHint.ForeColor = [System.Drawing.Color]::DimGray

$hourly = Chk 'Keep prices fresh every hour' 16 216 $d.hourly
$desktop = Chk 'Create desktop icon' 16 242 $d.desktopIcon
$launch = Chk 'Update when I start WoW from the ForeverAH icon' 36 268 $d.launchIcon
$runNow = Chk 'Run an update now' 16 294 $d.runNow
$launch.Enabled = $desktop.Checked
$desktop.Add_CheckedChanged({ $launch.Enabled = $desktop.Checked })

$status = Lbl ([string]$d.status) 16 326 528 36
$status.ForeColor = [System.Drawing.Color]::DimGray
$err = Lbl ([string]$d.error) 16 364 528 50
$err.ForeColor = [System.Drawing.Color]::Firebrick

$save = Btn 'Save' 352 428 92
$cancel = Btn 'Cancel' 452 428 92
$f.AcceptButton = $save; $f.CancelButton = $cancel
$uninstall = $null
if ($d.settingsMode) { $uninstall = Btn 'Uninstall' 16 428 92 }

$wowBrowse.Add_Click({
  $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
  $dlg.Description = 'Pick your WoW Forever folder (the one with Interface inside)'
  if ($wow.Text -and (Test-Path -LiteralPath $wow.Text)) { $dlg.SelectedPath = $wow.Text }
  if ($dlg.ShowDialog($f) -eq 'OK') { $wow.Text = $dlg.SelectedPath }
})
$gameBrowse.Add_Click({
  $dlg = New-Object System.Windows.Forms.OpenFileDialog
  $dlg.Filter = 'Programs (*.exe)|*.exe'; $dlg.Title = 'Pick the program the ForeverAH icon should start'
  if ($wow.Text -and (Test-Path -LiteralPath $wow.Text)) { $dlg.InitialDirectory = $wow.Text }
  if ($dlg.ShowDialog($f) -eq 'OK') { $game.Text = $dlg.FileName }
})

$script:action = 'cancel'
$save.Add_Click({ $script:action = 'save'; $f.Close() })
$cancel.Add_Click({ $script:action = 'cancel'; $f.Close() })
if ($uninstall) {
  $uninstall.Add_Click({
    $msg = 'Remove the ForeverAH hourly task, desktop icon and settings from this PC?' + [Environment]::NewLine + [Environment]::NewLine + 'The addon itself stays in your AddOns folder.'
    $ans = [System.Windows.Forms.MessageBox]::Show($f, $msg, 'Uninstall ForeverAH', 'YesNo', 'Question', 'Button2')
    if ($ans -eq 'Yes') { $script:action = 'uninstall'; $f.Close() }
  })
}
$f.Add_Shown({ Focus-Form $f; $f.TopMost = $false; if ($d.error -and $d.focusPass) { $pass.Focus() } else { $url.Focus() } })
[void]$f.ShowDialog()

Reply @{ action = $script:action; url = $url.Text; pass = $pass.Text; wowDir = $wow.Text; launchTarget = $game.Text;
  hourly = $hourly.Checked; launchIcon = $launch.Checked; desktopIcon = $desktop.Checked; runNow = $runNow.Checked }
`;

/** A message box. In: { exe, title, text, kind: info|warning|error }. Out: { ok: true }. */
export const PS_MESSAGE = PRELUDE + String.raw`
$kind = switch ([string]$d.kind) { 'error' { 'Error' } 'warning' { 'Warning' } default { 'Information' } }
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0; $owner.StartPosition = 'CenterScreen'
$owner.Show(); Focus-Form $owner
[void][System.Windows.Forms.MessageBox]::Show($owner, [string]$d.text, [string]$d.title, 'OK', $kind)
$owner.Close()
Reply @{ ok = $true }
`;

/** Creates (or replaces) <Desktop>\<name>.lnk through WScript.Shell. The Desktop comes from GetFolderPath, which
 *  follows OneDrive's folder redirection. In: ShortcutSpec. Out: { path }. No UI, so no PRELUDE window. */
export const PS_SHORTCUT = String.raw`$ErrorActionPreference = 'Stop'
$raw = ([string]$env:FAH_IN).Trim()
$d = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($raw)) | ConvertFrom-Json
$desk = [Environment]::GetFolderPath('Desktop')
$path = Join-Path -Path $desk -ChildPath ([string]$d.name + '.lnk')
$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut($path)
$lnk.TargetPath = [string]$d.target
$lnk.Arguments = [string]$d.args
$lnk.WorkingDirectory = [string]$d.workdir
$lnk.IconLocation = [string]$d.icon + ',0'
$lnk.Description = [string]$d.description
$lnk.Save()
[IO.File]::WriteAllText([string]$env:FAH_OUT, [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((@{ path = $path } | ConvertTo-Json -Compress))))
`;

/** Deletes files once this process has exited (uninstall run from the installed exe, which Windows won't let a running
 *  program delete; the uninstall message box may keep it open for a while). Waits for the pid in FAH_WAIT_PID (at most
 *  15 minutes), then deletes, retrying briefly. The paths come in through the FAH_DELETE environment variable, a JSON
 *  array, never the script text. */
export const PS_DELAYED_DELETE = String.raw`$w = 0; [void][int]::TryParse([string]$env:FAH_WAIT_PID, [ref]$w)
if ($w -gt 0) { try { Wait-Process -Id $w -Timeout 900 -ErrorAction Stop } catch { } }
Start-Sleep -Seconds 1
$paths = $env:FAH_DELETE | ConvertFrom-Json
foreach ($p in $paths) {
  for ($i = 0; $i -lt 5; $i++) {
    try { Remove-Item -LiteralPath ([string]$p) -Recurse -Force -ErrorAction Stop; break } catch { Start-Sleep -Seconds 2 }
  }
}
`;

/** Starts PS_DELAYED_DELETE so that it outlives this process. Bun can't do that directly on Windows (verified on
 *  Windows 11): a `detached` powershell.exe has no console and exits at once without running anything,
 *  and a non-detached child sits in Bun's (libuv's) job object, which kills it when we exit. libuv's job allows silent
 *  breakaway, so a grandchild is outside it: this short-lived child starts the real delete as that grandchild
 *  (hidden window, FAH_DELETE inherited through the environment) and returns. */
export const PS_DETACH_DELETE = String.raw`$ErrorActionPreference = 'Stop'
$s = @'
` + PS_DELAYED_DELETE + String.raw`
'@
$enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($s))
$ps = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
Start-Process -FilePath $ps -WindowStyle Hidden -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $enc)
`;

export const ALL_SCRIPTS = { PS_SETUP, PS_MESSAGE, PS_SHORTCUT, PS_DELAYED_DELETE, PS_DETACH_DELETE };

// ---------- The one elevated action: make AddOns\ForeverAH writable ----------
// When the WoW folder sits under Program Files without user write access, setup offers this once. The elevated
// script is a constant too. It can't read FAH_IN (an elevated process started through UAC gets a fresh environment,
// and its stdin can't be redirected), so its one input, the folder path, crosses as data in an argument: base64 of
// the UTF-8 path, wrapped in the CLIXML list that powershell.exe's -EncodedArguments takes (the mechanism PowerShell's
// own Start-Job uses). Base64's alphabet can't break out of the <S> element, and the script reads it only as
// $args[0], decodes it, and refuses anything but an existing ...\Interface\AddOns folder's ForeverAH child with no
// link (junction or symlink) anywhere on its path. Its second input, $args[1], is the SID of the user who answered
// Yes (read by the non-elevated script, so it stays right when an admin elevates over the shoulder), passed the same
// way. It grants that one account Modify on that one folder and nothing else.

/** Runs elevated. In: $args[0] = base64(UTF-8 path of AddOns\ForeverAH), $args[1] = base64(the user's SID). Exit 0 =
 *  done; 3 bad path or SID; 4 no AddOns folder; 5 the target is a file, or it or a parent folder is a link, or the
 *  path stopped naming the folder it checked; 1 anything else.
 *
 *  Race (a same-user process swapping ForeverAH for a junction to, say, System32 between the check and the grant):
 *  the script opens ForeverAH itself with FILE_FLAG_OPEN_REPARSE_POINT and WITHOUT FILE_SHARE_DELETE, so while that
 *  handle is held the folder can't be renamed, deleted or replaced, and neither can any parent (Windows refuses to
 *  rename a folder with an open handle beneath it). Through that handle it checks the folder is a real directory, not
 *  a link; it checks the name, followed normally, still reaches the same file id; it re-walks the parents; then it
 *  grants, then checks the file id again and takes the grant back on a mismatch. Residual risk: the grant itself is
 *  applied by name (.NET Framework has no handle-based SetAccessControl), so the protection rests on Windows refusing
 *  the rename while the handle is open; and an attacker who already runs as the player can of course still write to
 *  whatever the player can. */
export const PS_FIX_ADDON_ACL = String.raw`$ErrorActionPreference = 'Stop'
try {
  $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$args[0]))
  if ($p -notmatch '^[A-Za-z]:\\[^<>\x22|?*/\r\n]+\\Interface\\AddOns\\ForeverAH$' -or $p -match '\\\.\.?\\') { exit 3 }
  if ([IO.Path]::GetFullPath($p) -ne $p) { exit 3 }
  $sidv = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$args[1]))
  if ($sidv -notmatch '^S-1-(5-21|12-1)(-\d+){1,6}$') { exit 3 }
  $parent = [IO.Path]::GetDirectoryName($p)
  if (-not [IO.Directory]::Exists($parent)) { exit 4 }
  function Test-Parents {
    $a = $parent
    while ($a) {
      if (([IO.File]::GetAttributes($a) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
      $a = [IO.Path]::GetDirectoryName($a)
    }
    return $true
  }
  if (-not (Test-Parents)) { exit 5 }
  if ([IO.File]::Exists($p)) { exit 5 }
  if ([IO.Directory]::Exists($p)) {
    if (([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { exit 5 }
  } else { $null = [IO.Directory]::CreateDirectory($p) }
  Add-Type -Namespace FahAcl -Name N -MemberDefinition ('[DllImport(#kernel32.dll#, SetLastError = true, CharSet = CharSet.Unicode)] public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t); [StructLayout(LayoutKind.Sequential)] public struct Info { public uint Attr, C1, C2, A1, A2, W1, W2, Vol, SizeHi, SizeLo, Links, IdxHi, IdxLo; } [DllImport(#kernel32.dll#, SetLastError = true)] public static extern bool GetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle h, out Info i);' -replace '#', [char]34)
  function Get-Id($h) {
    $i = New-Object FahAcl.N+Info
    if ($h.IsInvalid -or -not [FahAcl.N]::GetFileInformationByHandle($h, [ref]$i)) { throw 'no file info' }
    return $i
  }
  function Id-ByName {
    $h2 = [FahAcl.N]::CreateFileW($p, 0x80, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
    try { $j = Get-Id $h2; return ('{0}:{1}:{2}' -f $j.Vol, $j.IdxHi, $j.IdxLo) } finally { $h2.Dispose() }
  }
  # FILE_LIST_DIRECTORY + FILE_READ_ATTRIBUTES (data access, so Windows records the share mode); share read+write but not delete; OPEN_EXISTING; BACKUP_SEMANTICS + OPEN_REPARSE_POINT.
  $h = [FahAcl.N]::CreateFileW($p, 0x81, 3, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
  try {
    $i = Get-Id $h
    if (($i.Attr -band 0x400) -ne 0 -or ($i.Attr -band 0x10) -eq 0) { exit 5 }
    $held = '{0}:{1}:{2}' -f $i.Vol, $i.IdxHi, $i.IdxLo
    if ((Id-ByName) -ne $held -or -not (Test-Parents)) { exit 5 }
    $di = New-Object System.IO.DirectoryInfo($p)
    $acl = $di.GetAccessControl()
    $sid = New-Object System.Security.Principal.SecurityIdentifier($sidv)
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'Modify', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    $di.SetAccessControl($acl)
    if ((Id-ByName) -ne $held) {
      $acl = $di.GetAccessControl(); $null = $acl.RemoveAccessRule($rule); $di.SetAccessControl($acl)
      exit 5
    }
  } finally { $h.Dispose() }
  exit 0
} catch { exit 1 }`;

/** Not elevated. Asks the Yes/No question (owned by a focused, invisible form, so the box and then the UAC prompt
 *  come up in front, not as a flashing taskbar button), and on Yes starts PS_FIX_ADDON_ACL through UAC and waits.
 *  In: { exe, title, text, dir }. Out: { answer: yes|no, ok, code, error }. */
export const PS_FIX_PERMS = PRELUDE + String.raw`
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0; $owner.StartPosition = 'CenterScreen'
$owner.Show(); Focus-Form $owner
$ans = [System.Windows.Forms.MessageBox]::Show($owner, [string]$d.text, [string]$d.title, 'YesNo', 'Warning', 'Button1')
if ($ans -ne 'Yes') { $owner.Close(); Reply @{ answer = 'no'; ok = $false; code = -1; error = '' }; return }
$fix = @'
` + PS_FIX_ADDON_ACL + String.raw`
'@
$enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($fix))
$data = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$d.dir))
$who = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Security.Principal.WindowsIdentity]::GetCurrent().User.Value))
$xml = ('<Objs Version=#1.1.0.1# xmlns=#http://schemas.microsoft.com/powershell/2004/04#><Obj RefId=#0#><TN RefId=#0#><T>System.Collections.ArrayList</T><T>System.Object</T></TN><LST><S>' -replace '#', [char]34) + $data + '</S><S>' + $who + '</S></LST></Obj></Objs>'
$encArgs = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($xml))
$ps = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
try {
  $p = Start-Process -FilePath $ps -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $enc, '-EncodedArguments', $encArgs)
  $owner.Close()
  Reply @{ answer = 'yes'; ok = ($p.ExitCode -eq 0); code = $p.ExitCode; error = '' }
} catch {
  $owner.Close()
  Reply @{ answer = 'yes'; ok = $false; code = -1; error = [string]$_.Exception.Message }
}
`;

export const ELEVATION_SCRIPTS = { PS_FIX_PERMS, PS_FIX_ADDON_ACL };

const PS_ARGS = ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-Command"];

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8").toString("base64");

/** Runs a script under a headless console with `input` as base64 JSON in FAH_IN; parses the base64 JSON it writes to
 *  FAH_OUT (a temp file, always deleted). Throws on failure. */
export async function runPs<T>(script: string, input: unknown): Promise<T> {
  const out = join(tmpdir(), `fah-ps-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.out`);
  try {
    // stdin stays an OPEN pipe until PowerShell exits: a headless conhost that reads end-of-input on its stdin shuts
    // down at once and takes PowerShell with it (reproduced on Windows 11: exit 0 after 0.7 s, no window).
    // Absolute System32 paths for both programs, and System32 as the working folder: nothing in Downloads can stand in.
    const p = Bun.spawn([systemExe("conhost.exe"), "--headless", systemExe(POWERSHELL_REL), ...PS_ARGS, script], {
      env: { ...process.env, FAH_IN: b64(input), FAH_OUT: out }, cwd: systemExe(""), stdin: "pipe", stdout: "ignore", stderr: "ignore",
    });
    const code = await p.exited;
    try { p.stdin.end(); } catch { /* already closed */ }
    if (!existsSync(out)) throw new Error(`powershell gave no answer (exit ${code})`);
    return JSON.parse(Buffer.from(readFileSync(out, "utf8").trim(), "base64").toString("utf8")) as T;
  } finally {
    try { rmSync(out, { force: true }); } catch { /* best effort */ }
  }
}

/** Schedules PS_DELAYED_DELETE for `paths` through PS_DETACH_DELETE, and waits (at most 20 s) until the detached
 *  delete has been started. Returns false if that didn't happen in time. */
export async function deleteAfterExit(paths: string[]): Promise<boolean> {
  const p = Bun.spawn([systemExe(POWERSHELL_REL), ...PS_ARGS, PS_DETACH_DELETE], {
    env: { ...process.env, FAH_DELETE: JSON.stringify(paths), FAH_WAIT_PID: String(process.pid) }, cwd: systemExe(""), stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const code = await Promise.race([p.exited, new Promise<null>((r) => { timer = setTimeout(() => r(null), 20_000); })]);
  clearTimeout(timer);
  return code === 0;
}

export type DialogIn = {
  exe: string; settingsMode: boolean; url: string; hasPass: boolean; pass: string; wowDir: string; launchTarget: string;
  hourly: boolean; launchIcon: boolean; desktopIcon: boolean; runNow: boolean; error: string; status: string; focusPass?: boolean;
};
export type DialogOut = {
  action: "save" | "cancel" | "uninstall"; url: string; pass: string; wowDir: string; launchTarget: string;
  hourly: boolean; launchIcon: boolean; desktopIcon: boolean; runNow: boolean;
};

export const showSetup = (d: DialogIn) => runPs<DialogOut>(PS_SETUP, d);
export async function message(exe: string, title: string, text: string, kind: "info" | "warning" | "error" = "info"): Promise<void> {
  try { await runPs(PS_MESSAGE, { exe, title, text, kind }); } catch { /* nothing more we can show */ }
}
export type FixResult = { answer: "yes" | "no"; ok: boolean; code: number; error: string };
/** The Yes/No question and, on Yes, the elevated permission fix for `addonDir` (…\Interface\AddOns\ForeverAH). */
export async function offerPermissionFix(exe: string, title: string, text: string, addonDir: string): Promise<FixResult> {
  try { return await runPs<FixResult>(PS_FIX_PERMS, { exe, title, text, dir: addonDir }); }
  catch (e) { return { answer: "yes", ok: false, code: -1, error: (e as Error).message }; }
}
export const createShortcut = async (spec: unknown) => (await runPs<{ path: string }>(PS_SHORTCUT, spec)).path;
