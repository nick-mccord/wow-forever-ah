// Desktop updater (updater/): the update decision, temp-file cleanup, the log cap, zip install against a fake AddOns
// folder, and the addon-serve ETag/304 helper.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { addonVersion, buildAddonZip } from "../lib/addon-package";
import { etagMatches, sendCached } from "../lib/addon-serve";
import { makeZip } from "../lib/zip";
import { applyZip, cleanupTracked, decide, entryPath, logLine, probeWrite, scanLocal, sha256, sweepTemps, TMP_PREFIX, tmpPath, writeVerified } from "../updater/core";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "fah-upd-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const zipOf = (files: Record<string, string>) => makeZip(Object.entries(files).map(([name, data]) => ({ name, data })));

describe("update decision", () => {
  const remote = { version: "0.2.0", dataSha256: "d1", files: { "ForeverAH.toc": "t1", "Core.lua": "c1" } };
  const local = { version: "0.2.0", dataSha: "d1", files: { "ForeverAH.toc": "t1", "Core.lua": "c1" } };
  test("same hashes: nothing to download", () => expect(decide(remote, local)).toEqual({ action: "none" }));
  test("only the data changed: Data.lua alone", () => expect(decide(remote, { ...local, dataSha: "d0" })).toEqual({ action: "data" }));
  test("missing Data.lua: Data.lua alone", () => expect(decide(remote, { ...local, dataSha: null }).action).toBe("data"));
  test("version changed: the zip", () => expect(decide(remote, { ...local, version: "0.1.0" })).toEqual({ action: "zip", reason: "version 0.1.0 -> 0.2.0" }));
  test("code changed without a version bump: the zip", () => expect(decide(remote, { ...local, files: { ...local.files, "Core.lua": "c0" } }).action).toBe("zip"));
  test("not installed: the zip", () => expect(decide(remote, { version: null, dataSha: null, files: {} }).action).toBe("zip"));
});

describe("temp files", () => {
  test("tracked temps are deleted; stragglers older than an hour are swept, young ones and other files kept", () => {
    const track = new Set<string>();
    const a = tmpPath(dir, track); writeFileSync(a, "x");
    expect(cleanupTracked(track)).toBe(1);
    expect(existsSync(a)).toBe(false);
    const old = join(dir, `${TMP_PREFIX}old`), young = join(dir, `${TMP_PREFIX}young`), other = join(dir, "SomeOtherAddon.lua");
    for (const p of [old, young, other]) writeFileSync(p, "x");
    const t = (Date.now() - 2 * 3600_000) / 1000;
    utimesSync(old, t, t); utimesSync(other, t, t);
    expect(sweepTemps(dir)).toBe(1);
    expect(readdirSync(dir).sort()).toEqual([`${TMP_PREFIX}young`, "SomeOtherAddon.lua"].sort());
    expect(sweepTemps(dir, 0)).toBe(1); // uninstall sweeps every age
  });
  test("writeVerified renames into place and leaves no temp; a hash mismatch leaves the target alone and the temp is cleaned", () => {
    const track = new Set<string>();
    const target = join(dir, "t.lua");
    writeFileSync(target, "old");
    writeVerified(target, new TextEncoder().encode("new"), sha256("new"), dir, track);
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(() => writeVerified(target, new TextEncoder().encode("bad"), sha256("other"), dir, track)).toThrow(/hash mismatch/);
    expect(readFileSync(target, "utf8")).toBe("new");
    cleanupTracked(track);
    expect(readdirSync(dir)).toEqual(["t.lua"]);
  });
});

describe("log cap", () => {
  test("stays under the cap, drops the oldest lines, keeps the newest", () => {
    const log = join(dir, "updater.log");
    for (let i = 0; i < 2000; i++) logLine(log, `line ${i} ${"x".repeat(60)}`, 8192);
    const text = readFileSync(log, "utf8");
    expect(statSync(log).size).toBeLessThanOrEqual(8192);
    expect(text).toContain("line 1999 ");
    expect(text).not.toContain("line 0 ");
    expect(text.endsWith("\n")).toBe(true);
    expect(readdirSync(dir)).toEqual(["updater.log"]);
  });
  test("one line per message, newlines flattened", () => {
    const log = join(dir, "l");
    logLine(log, "a\nb");
    expect(readFileSync(log, "utf8").trim().split("\n").length).toBe(1);
  });
});

describe("zip install into a fake AddOns folder", () => {
  test("replaces only ForeverAH files, removes files the new version dropped, leaves other addons and stray paths alone", () => {
    const other = join(dir, "OtherAddon");
    mkdirSync(other); writeFileSync(join(other, "Other.lua"), "keep me");
    writeFileSync(join(dir, "loose.txt"), "keep me too");
    const v1 = zipOf({ "ForeverAH/": "", "ForeverAH/ForeverAH.toc": "## Version: 1\n", "ForeverAH/Core.lua": "v1", "ForeverAH/Old.lua": "gone soon", "ForeverAH/Data.lua": "d1" });
    const track = new Set<string>();
    const r1 = applyZip(v1, dir, [], track);
    expect(r1.written).toEqual(["Core.lua", "Data.lua", "ForeverAH.toc", "Old.lua"]);
    writeFileSync(join(dir, "ForeverAH", "notes.txt"), "user file"); // not addon-owned, not shipped before: kept
    const v2 = zipOf({ "ForeverAH/ForeverAH.toc": "## Version: 2\n", "ForeverAH/Core.lua": "v2", "ForeverAH/Data.lua": "d2", "Evil/x.lua": "no", "ForeverAH/../escape.lua": "no" });
    const r2 = applyZip(v2, dir, r1.written, track);
    expect(r2.removed).toEqual(["Old.lua"]);
    expect(readdirSync(join(dir, "ForeverAH")).sort()).toEqual(["Core.lua", "Data.lua", "ForeverAH.toc", "notes.txt"]);
    expect(readFileSync(join(dir, "ForeverAH", "Core.lua"), "utf8")).toBe("v2");
    expect(readFileSync(join(other, "Other.lua"), "utf8")).toBe("keep me");
    expect(readdirSync(dir).sort()).toEqual(["ForeverAH", "OtherAddon", "loose.txt"]); // no temp files, no Evil/, no escape.lua
    expect(track.size).toBe(0);
  });
  test("a zip without the TOC is refused before anything is written", () => {
    expect(() => applyZip(zipOf({ "ForeverAH/Core.lua": "x" }), dir, [], new Set())).toThrow(/no ForeverAH/);
    expect(readdirSync(dir)).toEqual([]);
  });
  test("entry names outside ForeverAH/ or with .. are rejected", () => {
    expect(entryPath("ForeverAH/Core.lua")).toBe("Core.lua");
    expect(entryPath("ForeverAH/sub/a.lua")).toBe("sub/a.lua");
    for (const bad of ["Other/x.lua", "ForeverAH/../x", "ForeverAH/a\\b", "ForeverAH/C:x", "ForeverAH/", "ForeverAH//x"]) expect(entryPath(bad)).toBeNull();
  });
  test("the real addon zip installs and then matches its version.json (decision: none)", () => {
    const { zip, entries } = buildAddonZip("-- data A\n", { mtime: new Date(0) });
    const toc = new TextDecoder().decode(entries.find((e) => e.name === "ForeverAH/ForeverAH.toc")!.data as Uint8Array);
    const v = addonVersion(toc.match(/^##\s*Version:\s*(\S+)/m)![1], 1, zip, "-- data A\n", entries);
    applyZip(zip, dir, [], new Set());
    const addon = join(dir, "ForeverAH");
    expect(decide(v, scanLocal(addon, v.files))).toEqual({ action: "none" });
    const v2 = addonVersion(v.version, 2, zip, "-- data B\n", entries);
    expect(decide(v2, scanLocal(addon, v2.files))).toEqual({ action: "data" });
  });
});

describe("addon-serve ETags", () => {
  const f = { sha: "abc123", size: 5000, bytes: new TextEncoder().encode("x".repeat(5000)) };
  const req = (h: Record<string, string> = {}) => new Request("http://x/addon/Data.lua", { headers: h });
  test("200 with a strong ETag; If-None-Match with that tag (or its -gz form, or W/) answers 304 with no body", async () => {
    const r = sendCached(req(), f, { "Content-Type": "text/plain" }, { gzip: true });
    expect(r.status).toBe(200);
    expect(r.headers.get("etag")).toBe('"abc123"');
    for (const inm of ['"abc123"', '"abc123-gz"', 'W/"abc123"', '"zzz", "abc123"']) {
      const n = sendCached(req({ "if-none-match": inm }), f, {}, { gzip: true });
      expect(n.status).toBe(304);
      expect(await n.text()).toBe("");
    }
    expect(sendCached(req({ "if-none-match": '"other"' }), f, {}).status).toBe(200);
  });
  test("gzip when accepted, with a distinct ETag and Vary", async () => {
    const r = sendCached(req({ "accept-encoding": "gzip" }), { ...f }, {}, { gzip: true });
    expect(r.headers.get("content-encoding")).toBe("gzip");
    expect(r.headers.get("etag")).toBe('"abc123-gz"');
    expect(r.headers.get("vary")).toBe("Accept-Encoding");
    expect(Bun.gunzipSync(new Uint8Array(await r.arrayBuffer())).length).toBe(5000);
  });
  test("etagMatches ignores absent headers", () => expect(etagMatches(req(), "abc123")).toBe(false));
});

// ---------- No-terminal setup, the WoW icon, the exe icon (updater/setup.ts, gui.ts, pe-resources.ts, icon/ico.ts) ----------
import { ALL_SCRIPTS, ELEVATION_SCRIPTS } from "../updater/gui";
import { packIco, readIco } from "../updater/icon/ico";
import { buildResourceSection, iconResources, readVersionStrings, versionResource, RT_GROUP_ICON, RT_ICON } from "../updater/pe-resources";
import { checkAccess, failureText } from "../updater/run";
import {
  addonsDirOf, ago, battleNetCandidates, DEFAULT_OPTIONS, detectLaunchTarget, launchFlow, launchOutcome, writeProbeDecision, type LaunchResult, planActions, pricesLine, rankGameExes,
  shortcutArgs, shortcutSpec, taskCommand, taskCreateArgs, wowRootOf, type Fs,
} from "../updater/setup";

const NASTY = [
  "C:\\Program Files (x86)\\World of Warcraft\\_classic_\\Wow.exe",
  "C:\\Users\\Zoë & Jürgen\\AppData\\Local\\ForeverAH\\ForeverAH-Updater.exe",
  "D:\\Games\\WoW 'Forever' (test) & co\\Wow.exe",
  "C:\\Users\\李雷\\Desktop\\ForeverAH-Updater.exe",
  "E:\\a;b^c|d<e>f!g\\x.exe",
];

describe("game exe detection", () => {
  const f = (name: string, mtimeMs: number) => ({ name, mtimeMs });
  test("Wow*.exe and *Forever*.exe only, helpers dropped, newest first", () => {
    expect(rankGameExes([f("Wow.exe", 100), f("WowClassic.exe", 300), f("Battle.net Launcher.exe", 900), f("BlizzardError.exe", 999),
      f("WowForever.exe", 200), f("Wow-Uninstall.exe", 950), f("ForeverAH-Updater.exe", 990), f("readme.txt", 999), f("notes.exe", 999)]))
      .toEqual(["WowClassic.exe", "WowForever.exe", "Wow.exe"]);
  });
  test("same age: a Forever-named client beats plain Wow.exe", () => expect(rankGameExes([f("Wow.exe", 5), f("ForeverClient.exe", 5)])[0]).toBe("ForeverClient.exe"));
  test("case-insensitive extension, nothing found is empty", () => {
    expect(rankGameExes([f("WOW.EXE", 1)])).toEqual(["WOW.EXE"]);
    expect(rankGameExes([f("Launcher.exe", 1)])).toEqual([]);
  });
  const fakeFs = (files: Record<string, { name: string; mtimeMs: number }[]>, existing: string[] = []): Fs =>
    ({ list: (d) => files[d] ?? [], exists: (p) => existing.includes(p) });
  test("detectLaunchTarget: client next to Interface, else Battle.net, else null", () => {
    const root = "C:\\Games\\World of Warcraft\\_classic_era_";
    expect(detectLaunchTarget(root, fakeFs({ [root]: [f("WowClassic.exe", 1)] }), {})).toBe(`${root}\\WowClassic.exe`);
    const env = { "ProgramFiles(x86)": "C:\\Program Files (x86)", ProgramFiles: "C:\\Program Files" };
    expect(battleNetCandidates(env)[0]).toBe("C:\\Program Files (x86)\\Battle.net\\Battle.net Launcher.exe");
    expect(detectLaunchTarget(root, fakeFs({}, ["C:\\Program Files (x86)\\Battle.net\\Battle.net.exe"]), env)).toBe("C:\\Program Files (x86)\\Battle.net\\Battle.net.exe");
    expect(detectLaunchTarget(root, fakeFs({}), env)).toBeNull();
  });
  test("the WoW folder from whatever was picked: the folder, Interface, or Interface\\AddOns", () => {
    const root = "C:\\Games\\WoW Forever";
    for (const pick of [root, `${root}\\`, `${root}\\Interface`, `${root}\\Interface\\AddOns`, `"${root}\\Interface\\AddOns\\"`]) expect(wowRootOf(pick)).toBe(root);
    expect(addonsDirOf(root)).toBe(`${root}\\Interface\\AddOns`);
    expect(wowRootOf("/games/wow/Interface/AddOns")).toBe("/games/wow");
  });
});

describe("shortcut and task arguments (no injection)", () => {
  test("the task's /TR quotes the path once and passes & ; ^ | < > ! ' and unicode through untouched", () => {
    for (const p of NASTY) {
      expect(taskCommand(p)).toBe(`"${p}" --once`);
      const args = taskCreateArgs("ForeverAH-Updater", p);
      expect(args[args.indexOf("/TR") + 1]).toBe(`"${p}" --once`);
      expect(args.length).toBe(10); // one argv element per value: nothing split or joined by a shell
    }
  });
  test("a double quote or % in the exe path is refused, not escaped", () => {
    expect(() => taskCommand('C:\\a"b\\x.exe')).toThrow(/double quote/);
    expect(() => taskCommand("C:\\Users\\100%\\x.exe")).toThrow(/%/);
  });
  test("shortcut: paths verbatim as properties, working dir is the exe's folder, args only constant flags", () => {
    for (const p of [...NASTY, "C:\\Users\\a%USERNAME%b\\ForeverAH-Updater.exe"]) {
      const s = shortcutSpec(p, ["--launch"]);
      expect(s).toEqual({ name: "ForeverAH", target: p, args: "--launch", workdir: p.slice(0, p.lastIndexOf("\\")), icon: p, description: expect.any(String) });
    }
    expect(shortcutSpec("C:\\x\\a.exe", shortcutArgs({ launchIcon: false })).args).toBe("--launch --no-update");
    expect(() => shortcutSpec("C:\\x\\a.exe", ['"; calc; "'])).toThrow(/unexpected/);
    expect(() => shortcutSpec("C:\\x\\a.exe", ["--launch & del"])).toThrow(/unexpected/);
  });
  test("every PowerShell script is a constant: no ${, no backtick, input only from FAH_IN (or FAH_DELETE)", () => {
    for (const [name, s] of Object.entries(ALL_SCRIPTS)) {
      expect({ name, hit: s.includes("${") }).toEqual({ name, hit: false });
      expect({ name, hit: s.includes("`") }).toEqual({ name, hit: false });
      const reads = s.includes("$env:FAH_IN") || s.includes("$env:FAH_DELETE");
      expect({ name, stdin: s.includes("[Console]::In") }).toEqual({ name, stdin: false });
      expect({ name, reads }).toEqual({ name, reads: true });
      expect(s).not.toMatch(/\$args|Invoke-Expression|iex\b|cmd(\.exe)?\s*\/c/i);
      // Start-Process only where a process must outlive us: the hidden delayed delete, its script passed encoded.
      if (name !== "PS_DETACH_DELETE") expect({ name, hit: s.includes("Start-Process") }).toEqual({ name, hit: false });
    }
    expect(ALL_SCRIPTS.PS_SETUP).toContain("UseSystemPasswordChar = $true"); // masked passphrase
    expect(ALL_SCRIPTS.PS_SETUP).toContain("FolderBrowserDialog");
    expect(ALL_SCRIPTS.PS_SHORTCUT).toContain("GetFolderPath('Desktop')"); // follows OneDrive's redirected Desktop
    expect(ALL_SCRIPTS.PS_DETACH_DELETE.match(/Start-Process/g)).toEqual(["Start-Process"]);
    expect(ALL_SCRIPTS.PS_DETACH_DELETE).toContain("-WindowStyle Hidden");
    expect(ALL_SCRIPTS.PS_DETACH_DELETE).toContain("'-EncodedCommand', $enc)");
    expect(ALL_SCRIPTS.PS_DETACH_DELETE).toContain(ALL_SCRIPTS.PS_DELAYED_DELETE);
  });
});

describe("settings -> actions", () => {
  const steps = (o: Partial<typeof DEFAULT_OPTIONS>, prev = {}) => planActions({ ...DEFAULT_OPTIONS, ...o }, prev).map((s) => s.step + ("on" in s ? `:${s.on}` : ""));
  test("all boxes on (the default): copy exe, save, task, icon, update, in that order", () =>
    expect(steps({})).toEqual(["install-exe", "save", "task:true", "shortcut:true", "update"]));
  test("all off on a first run: just save", () => expect(steps({ hourly: false, desktopIcon: false, launchIcon: false, runNow: false })).toEqual(["save"]));
  test("unticking removes what an earlier save added, and only that", () => {
    expect(steps({ hourly: false, desktopIcon: false, runNow: false }, { hourly: true, desktopIcon: true })).toEqual(["save", "task:false", "shortcut:false"]);
    expect(steps({ hourly: false, runNow: false }, { hourly: true })).toEqual(["install-exe", "save", "task:false", "shortcut:true"]);
  });
  test("the icon's arguments follow the 'update when I start WoW' box", () => {
    const sc = (launchIcon: boolean) => planActions({ ...DEFAULT_OPTIONS, launchIcon }).find((s) => s.step === "shortcut");
    expect(sc(true)).toEqual({ step: "shortcut", on: true, args: ["--launch"] });
    expect(sc(false)).toEqual({ step: "shortcut", on: true, args: ["--launch", "--no-update"] });
  });
});

describe("--launch: update briefly, then always start the game", () => {
  const T = "C:\\Games\\WoW Forever\\WowClassic.exe";
  const run = (update: () => Promise<string>, opts: { timeoutMs?: number; launch?: () => LaunchResult; target?: string | null } = {}) => {
    const events: string[] = [];
    const p = launchFlow({
      update, timeoutMs: opts.timeoutMs ?? 50, log: (m) => events.push(`log ${m}`), target: opts.target === undefined ? T : opts.target,
      launch: (t) => { events.push(`launch ${t}`); return opts.launch ? opts.launch() : { pid: 42 }; },
    });
    return p.then((r) => ({ r, events }));
  };
  test("update ok: logged, then launched, then the launch outcome logged", async () => {
    const { r, events } = await run(async () => "Data.lua updated");
    expect(r).toMatchObject({ outcome: "ok", launched: true });
    expect(events).toEqual(["log launch: update ok: Data.lua updated", `launch ${T}`, `log launch: started ${T} (pid 42)`]);
  });
  test("update fails: the game still starts, the failure is logged", async () => {
    const { r, events } = await run(async () => { throw new Error("HTTP 502"); });
    expect(r).toMatchObject({ outcome: "failed", launched: true });
    expect(events).toEqual(["log launch: update failed: HTTP 502", `launch ${T}`, `log launch: started ${T} (pid 42)`]);
  });
  test("slow update: the game starts at the timeout, the update finishes afterwards", async () => {
    const t0 = Date.now();
    let launchedAt = 0;
    const events: string[] = [];
    const r = await launchFlow({
      timeoutMs: 40, log: (m) => events.push(m), target: T,
      update: () => new Promise((res) => setTimeout(() => { events.push("update done"); res("late ok"); }, 150)),
      launch: () => { launchedAt = Date.now() - t0; events.push("launch"); return { pid: 7 }; },
    });
    expect(r).toMatchObject({ outcome: "timeout", launched: true });
    expect(launchedAt).toBeLessThan(140);
    expect(events.indexOf("launch")).toBeLessThan(events.indexOf("update done"));
    expect(events.at(-1)).toBe("launch: background update ok: late ok");
  });
  test("a launch that throws is logged as failed, not thrown", async () => {
    const { r, events } = await run(async () => "ok", { launch: () => { throw new Error(`${T} doesn't exist`); } });
    expect(r.launched).toBe(false);
    expect(events.at(-1)).toBe(`log launch: failed: ${T} doesn't exist`);
  });
  test("no game found: logged as failed, launch never called", async () => {
    const { r, events } = await run(async () => "ok", { target: null });
    expect(r.launched).toBe(false);
    expect(events).toEqual(["log launch: update ok: ok", "log launch: failed: no game program found"]);
  });
  test("a game that dies at once is a failure; one that hands off with code 0 counts but says so", async () => {
    const dead = await run(async () => "ok", { launch: () => ({ pid: 9, exit: { code: -1073741515, afterMs: 400 } }) });
    expect(dead.r.launched).toBe(false);
    expect(dead.events.at(-1)).toBe(`log launch: failed: ${T} exited after 0.4s with code -1073741515`);
    const handoff = await run(async () => "ok", { launch: () => ({ pid: 9, exit: { code: 0, afterMs: 1200 } }) });
    expect(handoff.r.launched).toBe(true);
    expect(handoff.events.at(-1)).toMatch(/^log launch: started .* \(pid 9\), but it closed after 1\.2s \(code 0\)/);
  });
  test("launchOutcome lines", () => {
    expect(launchOutcome(T, { pid: 1 })).toEqual({ line: `launch: started ${T} (pid 1)`, started: true });
    expect(launchOutcome(T, new Error("boom"))).toEqual({ line: "launch: failed: boom", started: false });
    expect(launchOutcome(null, { pid: 0 }).started).toBe(false);
  });
});

describe("write access to AddOns/ForeverAH", () => {
  test("the probe decision: ok, offer the fix only for a denied write on Windows, else a plain failure", () => {
    expect(writeProbeDecision({ ok: true }, true)).toBe("ok");
    expect(writeProbeDecision({ ok: false, code: "EPERM" }, true)).toBe("offer-fix");
    expect(writeProbeDecision({ ok: false, code: "EACCES" }, true)).toBe("offer-fix");
    expect(writeProbeDecision({ ok: false, code: "EPERM" }, false)).toBe("fail");
    expect(writeProbeDecision({ ok: false, code: "ENOSPC" }, true)).toBe("fail");
    expect(writeProbeDecision({ ok: false, code: "ENOENT" }, true)).toBe("fail");
  });
  test("probeWrite creates ForeverAH/, leaves no probe file, and reports a read-only folder", () => {
    expect(probeWrite(dir)).toEqual({ ok: true });
    expect(readdirSync(dir)).toEqual(["ForeverAH"]);
    expect(readdirSync(join(dir, "ForeverAH"))).toEqual([]);
    if (process.getuid?.() === 0 || process.platform === "win32") return; // root ignores permissions; chmod is a no-op on Windows folders
    const ro = join(dir, "ro"); mkdirSync(ro); chmodSync(ro, 0o555);
    try {
      const p = probeWrite(ro);
      expect(p.ok).toBe(false);
      expect(p.ok ? "" : p.code).toMatch(/^(EACCES|EPERM)$/);
    } finally { chmodSync(ro, 0o755); }
  });
  test("a denied write in an update pass logs the fix-it line, not a raw EPERM", () => {
    const e = Object.assign(new Error("EPERM: operation not permitted, mkdir 'C:\\x\\AddOns\\ForeverAH'"), { code: "EPERM" });
    expect(failureText(e, "C:\\x\\AddOns")).toBe(`AddOns folder is write-protected (${join("C:\\x\\AddOns", "ForeverAH")}); open ForeverAH settings to fix`);
    expect(failureText(Object.assign(new Error("x"), { code: "EACCES" }), "/a")).toMatch(/^AddOns folder is write-protected/);
    expect(failureText(new Error("version.json: HTTP 502"), "/a")).toBe("version.json: HTTP 502");
  });
  test("zip temp files live inside ForeverAH/, so write access to that folder alone is enough", () => {
    const track = new Set<string>();
    const seen: string[] = [];
    const zip = zipOf({ "ForeverAH/ForeverAH.toc": "## Version: 1\n", "ForeverAH/Core.lua": "v1" });
    const orig = track.add.bind(track);
    track.add = (p: string) => { seen.push(p); return orig(p); };
    applyZip(zip, dir, [], track);
    expect(seen.length).toBe(2);
    for (const p of seen) expect(p.startsWith(join(dir, "ForeverAH") + sep)).toBe(true);
  });
  test("the elevated script is a constant: no ${, no backtick, no double quote, two base64 inputs (path, caller SID), that SID only on one folder", () => {
    const { PS_FIX_ADDON_ACL: fix, PS_FIX_PERMS: outer } = ELEVATION_SCRIPTS;
    for (const [name, s] of Object.entries(ELEVATION_SCRIPTS)) {
      expect({ name, hit: s.includes("${") }).toEqual({ name, hit: false });
      expect({ name, hit: s.includes("`") }).toEqual({ name, hit: false });
      expect({ name, hit: s.includes('"') }).toEqual({ name, hit: false });
      expect(s).not.toMatch(/Invoke-Expression|iex\b|cmd(\.exe)?\s*\/c|\[Console\]::In/i);
    }
    expect(fix.match(/\$args\[\d\]/g)).toEqual(["$args[0]", "$args[1]"]);
    expect(fix).toContain("FromBase64String([string]$args[0])");
    expect(fix).toContain("FromBase64String([string]$args[1])");
    expect(fix).not.toContain("S-1-5-32-545"); // never the whole Users group: only the SID passed in
    expect(fix).toContain("SecurityIdentifier($sidv)");
    expect(fix).toContain(String.raw`'^S-1-(5-21|12-1)(-\d+){1,6}$'`); // a user account SID, never a well-known group
    expect(fix).toMatch(/while \(\$a\)[\s\S]*ReparsePoint/); // every parent folder checked for a junction too
    expect(fix).toContain("'Modify'");
    expect(fix).not.toMatch(/FullControl|icacls|takeown|Set-Acl/i);
    expect(fix).toContain(String.raw`\\Interface\\AddOns\\ForeverAH$`); // only that folder (regex-escaped backslashes)
    expect(fix).toContain("ReparsePoint"); // refuses a junction planted in its place
    expect(fix).not.toMatch(/^'@/m); // can't end the here-string it's embedded in
    expect(fix).toContain("GetFullPath($p) -ne $p"); // no "/" or ".." tricks that .NET would normalise
    expect(fix).toContain("CreateFileW($p, 0x81, 3,"); // holds the folder open without FILE_SHARE_DELETE: no rename race
    expect(fix).toContain("0x02200000"); // BACKUP_SEMANTICS + OPEN_REPARSE_POINT: the handle is the folder, not a link target
    expect(fix).toMatch(/SetAccessControl\(\$acl\)\s+if \(\(Id-ByName\) -ne \$held\)/); // re-checked after the grant
    // The outer script reads its data only from FAH_IN; the path reaches the elevated one only as base64 in -EncodedArguments.
    expect(outer).toContain("$env:FAH_IN");
    expect(outer.match(/Start-Process/g)).toEqual(["Start-Process"]);
    expect(outer).toContain("-Verb RunAs");
    expect(outer).toContain("'-EncodedCommand', $enc, '-EncodedArguments', $encArgs");
    expect(outer).toContain("GetBytes([string]$d.dir)");
    expect(outer).toContain("WindowsIdentity]::GetCurrent().User.Value");
    expect(outer).toContain(fix);
  });
});

describe("setup's login check", () => {
  const fake = (routes: Record<string, () => Response>) => (async (u: string | URL | Request) => {
    const path = new URL(String(u)).pathname;
    if (!routes[path]) throw new Error("ECONNREFUSED");
    return routes[path]();
  }) as unknown as typeof fetch;
  test("open site: ok without a passphrase", async () =>
    expect(await checkAccess("https://x/", null, fake({ "/addon/version.json": () => Response.json({}) }))).toEqual({ ok: true, cookie: null }));
  test("gated site: logs in and returns the session cookie", async () => {
    const r = await checkAccess("https://x", "pw", fake({
      "/addon/version.json": () => new Response("", { status: 401 }),
      "/login": () => new Response(null, { status: 303, headers: { "Set-Cookie": "fah_session=abc; HttpOnly; Path=/" } }),
    }));
    expect(r).toEqual({ ok: true, cookie: "fah_session=abc" });
  });
  test("wrong passphrase, missing passphrase and an unreachable site are dialog errors", async () => {
    const gated = { "/addon/version.json": () => new Response("", { status: 401 }), "/login": () => new Response("", { status: 401 }) };
    expect(await checkAccess("https://x", "bad", fake(gated))).toMatchObject({ ok: false, field: "pass", error: expect.stringContaining("didn't work") });
    expect(await checkAccess("https://x", null, fake(gated))).toMatchObject({ ok: false, field: "pass" });
    expect(await checkAccess("https://x", "pw", fake({}))).toMatchObject({ ok: false, field: "url", error: expect.stringContaining("Couldn't reach") });
  });
});

describe("exe icon and version resources", () => {
  const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n, n, n]);
  test("ICO round trip, 256 stored as 0", () => {
    const ico = packIco([{ size: 16, png: png(1) }, { size: 256, png: png(2) }]);
    expect(ico[6 + 16]).toBe(0);
    expect(readIco(ico).map((i) => [i.size, [...i.png]])).toEqual([[16, [...png(1)]], [256, [...png(2)]]]);
  });
  test("the committed icon has the 7 sizes, each a PNG", () => {
    const imgs = readIco(new Uint8Array(readFileSync(join(import.meta.dir, "..", "updater", "icon", "forever-f.ico"))));
    expect(imgs.map((i) => i.size)).toEqual([16, 24, 32, 48, 64, 128, 256]);
    for (const i of imgs) expect([...i.png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
  test("icon group lists every image by id; version strings read back; section data RVAs point inside it", () => {
    const res = [...iconResources(packIco([{ size: 16, png: png(1) }, { size: 32, png: png(2) }])),
      versionResource({ version: "2.0.0.0", title: "ForeverAH", description: "Keeps ForeverAH addon prices fresh", publisher: "ForeverAH", originalFilename: "ForeverAH-Updater.exe" })];
    const group = res.find((r) => r.type === RT_GROUP_ICON)!.data;
    expect(new DataView(group.buffer).getUint16(4, true)).toBe(2);
    expect(res.filter((r) => r.type === RT_ICON).map((r) => r.id)).toEqual([1, 2]);
    expect(readVersionStrings(res.at(-1)!.data)).toMatchObject({ ProductName: "ForeverAH", CompanyName: "ForeverAH", FileVersion: "2.0.0.0", FileDescription: "Keeps ForeverAH addon prices fresh" });
    const rva = 0x1000, sec = buildResourceSection(res, rva);
    const v = new DataView(sec.buffer);
    expect(v.getUint16(14, true)).toBe(3); // three types: icon, group icon, version
    const blob = sec.indexOf(0x89);
    expect(blob).toBeGreaterThan(0);
    expect(blob % 8).toBe(0);
  });
});

describe("closing message", () => {
  test("ages read naturally", () => {
    expect(ago(12 * 60_000)).toBe("12 min");
    expect(ago(3.4 * 3600_000)).toBe("3.4 h");
    expect(ago(5 * 86400_000)).toBe("5 days");
    expect(pricesLine(1000, 1000_000 + 12 * 60_000)).toBe("Prices are from 12 min ago.");
    expect(pricesLine(undefined, 0)).toContain("haven't");
  });
});
