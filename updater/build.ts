#!/usr/bin/env bun
// Builds the ForeverAH desktop updater: dist/ForeverAH-Updater.exe (bun-windows-x64) plus dist/ForeverAH-Updater.exe.gz,
// which serve.ts sends (Content-Encoding: gzip) to browsers that accept it: about half the bytes over the tunnel.
//   bun updater/build.ts          Windows exe + .gz
//   bun updater/build.ts --mac    also dist/ForeverAH-Updater-macos (bun-darwin-arm64), not served
// No terminal: --windows-hide-console makes the exe a GUI-subsystem program, so neither a double-click nor the hourly
// task opens a console window; setup is a WinForms dialog (updater/gui.ts).
// Icon and metadata: on Windows, Bun's own --windows-icon/--windows-title/... flags. Elsewhere Bun refuses them, so the
// same icon (updater/icon/forever-f.ico) and version info are stamped into the exe's resources afterwards by
// updater/pe-resources.ts. Either way the result is checked: GUI subsystem, every ICO image present, version strings.
import { gzipSync } from "node:zlib";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readIco } from "./icon/ico";
import { peSubsystem, readResources, readVersionStrings, RT_GROUP_ICON, RT_ICON, RT_VERSION, stampExe } from "./pe-resources";
import { VERSION } from "./run";
import { loadConfig } from "../lib/config";
import { loadSigningKey, publicKeyOf } from "../lib/addon-sign";
import { siteUrlOk } from "./setup";

const ROOT = join(import.meta.dir, "..");
const DIST = join(ROOT, "dist");
mkdirSync(DIST, { recursive: true });
const entry = join(import.meta.dir, "main.ts");
const ICO = join(import.meta.dir, "icon", "forever-f.ico");
const META = { version: `${VERSION}.0`, title: "ForeverAH", description: "Keeps ForeverAH addon prices fresh", publisher: "ForeverAH", originalFilename: "ForeverAH-Updater.exe" };

// The setup dialog's pre-filled guild site is injected here, not written in the source: env FOREVER_AH_SITE_URL,
// else config publicUrl (config.local.json). Unset: the dialog starts empty and asks.
const SITE_URL = process.env.FOREVER_AH_SITE_URL ?? loadConfig().publicUrl ?? "";
if (SITE_URL && !siteUrlOk(SITE_URL)) throw new Error(`site URL should look like https://ah.example.com, got ${SITE_URL}`);
// The public key(s) the exe trusts for version.json signatures (lib/addon-sign.ts): the build machine's signing key
// (Keychain, or env FOREVER_AH_SIGNING_KEY), plus any in env FOREVER_AH_EXTRA_PUBKEYS (comma-separated; a planned key
// rotation, docs/addon.md#signed-updates). Only public keys go into the exe. No key: refuse to build an exe that
// could never install an update.
const signer = loadSigningKey();
const PUBKEYS = [...(signer ? [publicKeyOf(signer)] : []), ...(process.env.FOREVER_AH_EXTRA_PUBKEYS ?? "").split(",").map((k) => k.trim()).filter(Boolean)];
const badKey = PUBKEYS.find((k) => Buffer.from(k, "base64").length !== 32 || !/^[A-Za-z0-9+/]+=*$/.test(k));
if (badKey) throw new Error(`FOREVER_AH_EXTRA_PUBKEYS: "${badKey.slice(0, 12)}..." is not a raw 32-byte Ed25519 public key in base64`);
if (!PUBKEYS.length) throw new Error("no signing key: run `bun updater/keygen.ts` (or set FOREVER_AH_SIGNING_KEY) first");
const DEFINES = [`--define=__FOREVER_AH_DEFAULT_URL__=${JSON.stringify(SITE_URL)}`, `--define=__FOREVER_AH_PUBKEYS__=${JSON.stringify(PUBKEYS.join(","))}`];

function compile(target: string, out: string, extra: string[] = []) {
  const r = Bun.spawnSync([process.execPath, "build", entry, "--compile", "--minify", `--target=${target}`, `--outfile=${out}`, ...DEFINES, ...extra], { stdout: "pipe", stderr: "pipe", cwd: ROOT });
  if (r.exitCode !== 0) throw new Error(`bun build ${target} failed: ${r.stderr.toString()}`);
}

const exe = join(DIST, "ForeverAH-Updater.exe");
const onWindows = process.platform === "win32";
compile("bun-windows-x64", exe, ["--windows-hide-console", ...(onWindows ? [
  `--windows-icon=${ICO}`, `--windows-title=${META.title}`, `--windows-publisher=${META.publisher}`,
  `--windows-description=${META.description}`, `--windows-version=${META.version}`,
] : [])]);
let bytes: Uint8Array = new Uint8Array(readFileSync(exe));
if (!onWindows) {
  bytes = stampExe(bytes, new Uint8Array(readFileSync(ICO)), META);
  writeFileSync(`${exe}.tmp`, bytes);
  renameSync(`${exe}.tmp`, exe);
}

// Check what was built.
const res = readResources(bytes);
const icons = res.filter((r) => r.type === RT_ICON);
const want = readIco(new Uint8Array(readFileSync(ICO)));
const missing = want.filter((w) => !icons.some((i) => Buffer.from(i.data).equals(Buffer.from(w.png))));
const ver = readVersionStrings(res.find((r) => r.type === RT_VERSION)?.data ?? new Uint8Array());
if (peSubsystem(bytes) !== 2) throw new Error("exe is not GUI-subsystem: --windows-hide-console didn't apply");
if (missing.length || !res.some((r) => r.type === RT_GROUP_ICON)) throw new Error(`icon not embedded (${missing.length} of ${want.length} images missing)`);
if (ver.ProductName !== META.title || ver.CompanyName !== META.publisher) throw new Error(`version info not stamped: ${JSON.stringify(ver)}`);
console.log(`default guild site: ${SITE_URL ? "set at build time" : "none (the dialog asks)"}; trusts ${PUBKEYS.length} signing key(s): ${PUBKEYS.join(", ")}`);
console.log(`${exe}: ${(statSync(exe).size / 1048576).toFixed(1)} MB, GUI subsystem, icon ${want.length} sizes embedded, ${ver.ProductName} ${ver.FileVersion} by ${ver.CompanyName}`);

const gz = gzipSync(bytes, { level: 9 });
writeFileSync(`${exe}.gz.tmp`, gz);
renameSync(`${exe}.gz.tmp`, `${exe}.gz`);
console.log(`${exe}.gz: ${(gz.length / 1048576).toFixed(1)} MB`);
if (process.argv.includes("--mac")) compile("bun-darwin-arm64", join(DIST, "ForeverAH-Updater-macos"));
