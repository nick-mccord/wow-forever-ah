#!/usr/bin/env bun
// Builds the ForeverAH desktop updater: dist/ForeverAH-Updater.exe (bun-windows-x64), plus on the local path
// dist/ForeverAH-Updater.exe.gz, which serve.ts sends (Content-Encoding: gzip) to browsers that accept it.
//   bun updater/build.ts          local build: Windows exe + .gz
//   bun updater/build.ts --mac    also dist/ForeverAH-Updater-macos (bun-darwin-arm64), not served
//   bun updater/build.ts --ci     CI build on Windows (.github/workflows/release-updater.yml): the exe SignPath signs
// The two paths differ only in updater/build-config.ts: where the trusted keys and the default site come from, and
// whether Bun's native --windows-* flags or updater/pe-resources.ts set the icon and version info (Bun refuses the
// flags off Windows). No terminal: --windows-hide-console makes the exe a GUI-subsystem program, so neither a
// double-click nor the hourly task opens a console window. Either way the result is checked: GUI subsystem, every ICO
// image present, version strings.
import { gzipSync } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readIco } from "./icon/ico";
import { peSubsystem, readResources, readVersionStrings, RT_GROUP_ICON, RT_ICON, RT_VERSION, stampExe } from "./pe-resources";
import { VERSION } from "./run";
import { buildMode, defines, parseKeyFile, resolveBuild, windowsCompileArgs } from "./build-config";

const ROOT = join(import.meta.dir, "..");
const DIST = join(ROOT, "dist");
const entry = join(import.meta.dir, "main.ts");
const ICO = join(import.meta.dir, "icon", "forever-f.ico");
const KEY_FILE = join(import.meta.dir, "keys", "update-signing.pub");

const mode = buildMode(process.argv, process.env);
const committedKeys = existsSync(KEY_FILE) ? readFileSync(KEY_FILE, "utf8") : undefined;
let signerKey: string | undefined, configUrl: string | undefined;
if (mode === "local") {
  // Local only: the build machine's signing key (Keychain, or env FOREVER_AH_SIGNING_KEY) and config publicUrl
  // (config.local.json) as the setup dialog's pre-filled guild site. Only public keys go into the exe.
  const { loadSigningKey, publicKeyOf } = await import("../lib/addon-sign");
  const { loadConfig } = await import("../lib/config");
  const signer = loadSigningKey();
  signerKey = signer ? publicKeyOf(signer) : undefined;
  configUrl = loadConfig().publicUrl;
}
const cfg = resolveBuild({ mode, platform: process.platform, env: process.env, version: VERSION, committedKeys, signerKey, configUrl });
if (mode === "local" && committedKeys !== undefined && signerKey && !parseKeyFile(committedKeys).includes(signerKey)) {
  console.warn(`warning: the local signing key isn't in updater/keys/update-signing.pub, so CI-built exes won't trust what this machine signs`);
}

mkdirSync(DIST, { recursive: true });
const exe = join(DIST, "ForeverAH-Updater.exe");
const r = Bun.spawnSync([process.execPath, "build", ...windowsCompileArgs(cfg, { entry, out: exe, ico: ICO })], { stdout: "pipe", stderr: "pipe", cwd: ROOT });
if (r.exitCode !== 0) throw new Error(`bun build bun-windows-x64 failed: ${r.stderr.toString()}`);
let bytes: Uint8Array = new Uint8Array(readFileSync(exe));
if (cfg.patchPe) {
  bytes = stampExe(bytes, new Uint8Array(readFileSync(ICO)), cfg.meta);
  writeFileSync(`${exe}.tmp`, bytes);
  renameSync(`${exe}.tmp`, exe);
}

// Check what was built.
const res = readResources(bytes);
const icons = res.filter((x) => x.type === RT_ICON);
const want = readIco(new Uint8Array(readFileSync(ICO)));
const missing = want.filter((w) => !icons.some((i) => Buffer.from(i.data).equals(Buffer.from(w.png))));
const ver = readVersionStrings(res.find((x) => x.type === RT_VERSION)?.data ?? new Uint8Array());
if (peSubsystem(bytes) !== 2) throw new Error("exe is not GUI-subsystem: --windows-hide-console didn't apply");
if (missing.length || !res.some((x) => x.type === RT_GROUP_ICON)) throw new Error(`icon not embedded (${missing.length} of ${want.length} images missing)`);
if (ver.ProductName !== cfg.meta.title || ver.CompanyName !== cfg.meta.publisher) throw new Error(`version info not stamped: ${JSON.stringify(ver)}`);
console.log(`${mode} build; default guild site: ${cfg.siteUrl ? "set at build time" : "none (the dialog asks)"}; trusts ${cfg.pubkeys.length} signing key(s): ${cfg.pubkeys.join(", ")}`);
console.log(`${exe}: ${(statSync(exe).size / 1048576).toFixed(1)} MB, GUI subsystem, icon ${want.length} sizes embedded, ${ver.ProductName} ${ver.FileVersion} by ${ver.CompanyName}`);

if (cfg.gzip) {
  const gz = gzipSync(bytes, { level: 9 });
  writeFileSync(`${exe}.gz.tmp`, gz);
  renameSync(`${exe}.gz.tmp`, `${exe}.gz`);
  console.log(`${exe}.gz: ${(gz.length / 1048576).toFixed(1)} MB`);
}
if (process.argv.includes("--mac")) {
  const m = Bun.spawnSync([process.execPath, "build", entry, "--compile", "--minify", "--target=bun-darwin-arm64", `--outfile=${join(DIST, "ForeverAH-Updater-macos")}`, ...defines(cfg)], { stdout: "pipe", stderr: "pipe", cwd: ROOT });
  if (m.exitCode !== 0) throw new Error(`bun build bun-darwin-arm64 failed: ${m.stderr.toString()}`);
}
