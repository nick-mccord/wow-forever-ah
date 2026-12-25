// Pure build-config logic for updater/build.ts, shared by its two paths (tested in test/updater-build.test.ts):
//   ci     GitHub Actions on a GitHub-hosted Windows runner (release-updater.yml): Bun's native --windows-* flags, no
//          PE patching, trusted keys only from the committed updater/keys/update-signing.pub, no default site URL
//          (the setup dialog asks). Needs no secret, so the public workflow can build what SignPath signs.
//   local  the maintainer's machine: trusted keys from the local signing key (plus FOREVER_AH_EXTRA_PUBKEYS), an
//          optional default site URL for the guild-served build, and the PE patcher off Windows.
import { siteUrlOk } from "./setup";

export type BuildMode = "ci" | "local";

export interface BuildMeta { version: string; title: string; description: string; publisher: string; originalFilename: string }

export interface BuildInputs {
  mode: BuildMode;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  /** updater/run.ts VERSION. */
  version: string;
  /** Contents of updater/keys/update-signing.pub, if present. */
  committedKeys?: string;
  /** Local path only: public key of the build machine's signing key, if any. */
  signerKey?: string;
  /** Local path only: config publicUrl (config.local.json). */
  configUrl?: string;
}

export interface BuildConfig {
  mode: BuildMode;
  siteUrl: string;
  pubkeys: string[];
  /** Bun's --windows-icon/title/... flags (only accepted when building on Windows). */
  nativeFlags: boolean;
  /** Stamp icon and version resources with updater/pe-resources.ts after compiling. */
  patchPe: boolean;
  /** Also write the .gz that serve.ts sends; the CI artifact is the exe alone. */
  gzip: boolean;
  meta: BuildMeta;
}

export const meta = (version: string): BuildMeta => ({ version: `${version}.0`, title: "ForeverAH", description: "Keeps ForeverAH addon prices fresh", publisher: "ForeverAH", originalFilename: "ForeverAH-Updater.exe" });

/** `--ci` or FOREVER_AH_BUILD_MODE=ci selects the CI path; anything else is local. */
export function buildMode(argv: string[], env: Record<string, string | undefined>): BuildMode {
  return argv.includes("--ci") || env.FOREVER_AH_BUILD_MODE === "ci" ? "ci" : "local";
}

/** A raw 32-byte Ed25519 public key in base64. */
export function validPubkey(k: string): boolean {
  return /^[A-Za-z0-9+/]+=*$/.test(k) && Buffer.from(k, "base64").length === 32;
}

/** Keys from the committed key file: one per line, `#` comments and blank lines ignored. Throws on a malformed line. */
export function parseKeyFile(text: string): string[] {
  const keys = text.split(/\r?\n/).map((l) => l.replace(/#.*/, "").trim()).filter(Boolean);
  const bad = keys.find((k) => !validPubkey(k));
  if (bad) throw new Error(`updater/keys/update-signing.pub: "${bad.slice(0, 12)}..." is not a raw 32-byte Ed25519 public key in base64`);
  return keys;
}

function extraKeys(env: Record<string, string | undefined>): string[] {
  const keys = (env.FOREVER_AH_EXTRA_PUBKEYS ?? "").split(",").map((k) => k.trim()).filter(Boolean);
  const bad = keys.find((k) => !validPubkey(k));
  if (bad) throw new Error(`FOREVER_AH_EXTRA_PUBKEYS: "${bad.slice(0, 12)}..." is not a raw 32-byte Ed25519 public key in base64`);
  return keys;
}

export function resolveBuild(i: BuildInputs): BuildConfig {
  const onWindows = i.platform === "win32";
  if (i.mode === "ci") {
    if (!onWindows) throw new Error("CI build runs on Windows only (native --windows-* flags, no PE patching)");
    if (i.committedKeys === undefined) throw new Error("CI build needs updater/keys/update-signing.pub");
    const pubkeys = parseKeyFile(i.committedKeys);
    if (!pubkeys.length) throw new Error("updater/keys/update-signing.pub lists no key");
    // A release tag must name the version the exe reports, so the signed file and its tag can't disagree.
    const ref = i.env.GITHUB_REF_TYPE === "tag" ? i.env.GITHUB_REF_NAME ?? "" : "";
    if (ref.startsWith("updater-v") && ref !== `updater-v${i.version}`) throw new Error(`tag ${ref} doesn't match updater VERSION ${i.version} (updater/run.ts)`);
    return { mode: "ci", siteUrl: "", pubkeys, nativeFlags: true, patchPe: false, gzip: false, meta: meta(i.version) };
  }
  const siteUrl = i.env.FOREVER_AH_SITE_URL ?? i.configUrl ?? "";
  if (siteUrl && !siteUrlOk(siteUrl)) throw new Error(`site URL should look like https://ah.example.com, got ${siteUrl}`);
  const pubkeys = [...new Set([...(i.signerKey ? [i.signerKey] : []), ...extraKeys(i.env)])];
  if (!pubkeys.length) throw new Error("no signing key: run `bun updater/keygen.ts` (or set FOREVER_AH_SIGNING_KEY) first");
  return { mode: "local", siteUrl, pubkeys, nativeFlags: onWindows, patchPe: !onWindows, gzip: true, meta: meta(i.version) };
}

/** Arguments after `bun build` for the Windows exe. */
export function windowsCompileArgs(cfg: BuildConfig, paths: { entry: string; out: string; ico: string }): string[] {
  return [
    paths.entry, "--compile", "--minify", "--target=bun-windows-x64", `--outfile=${paths.out}`, ...defines(cfg), "--windows-hide-console",
    ...(cfg.nativeFlags ? [`--windows-icon=${paths.ico}`, `--windows-title=${cfg.meta.title}`, `--windows-publisher=${cfg.meta.publisher}`,
      `--windows-description=${cfg.meta.description}`, `--windows-version=${cfg.meta.version}`] : []),
  ];
}

export function defines(cfg: BuildConfig): string[] {
  return [`--define=__FOREVER_AH_DEFAULT_URL__=${JSON.stringify(cfg.siteUrl)}`, `--define=__FOREVER_AH_PUBKEYS__=${JSON.stringify(cfg.pubkeys.join(","))}`];
}
