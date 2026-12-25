// The updater's two build paths (updater/build-config.ts): CI on Windows embeds only the committed public key and no
// default site, with native flags; the local path keeps the signing key, optional site URL and PE patching off Windows.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateSigningKey } from "../lib/addon-sign";
import { buildMode, parseKeyFile, resolveBuild, validPubkey, windowsCompileArgs, type BuildInputs } from "../updater/build-config";

const A = generateSigningKey().publicKey, B = generateSigningKey().publicKey;
const KEYS = `# comment\n${A}\n\n${B}  # rotation\n`;
const ci = (over: Partial<BuildInputs> = {}) => resolveBuild({ mode: "ci", platform: "win32", env: {}, version: "2.3.0", committedKeys: KEYS, ...over });
const local = (over: Partial<BuildInputs> = {}) => resolveBuild({ mode: "local", platform: "darwin", env: {}, version: "2.3.0", signerKey: A, ...over });
const paths = { entry: "main.ts", out: "out.exe", ico: "f.ico" };

describe("build mode", () => {
  test("--ci or FOREVER_AH_BUILD_MODE=ci selects CI, otherwise local", () => {
    expect(buildMode(["bun", "build.ts", "--ci"], {})).toBe("ci");
    expect(buildMode(["bun", "build.ts"], { FOREVER_AH_BUILD_MODE: "ci" })).toBe("ci");
    expect(buildMode(["bun", "build.ts", "--mac"], {})).toBe("local");
  });
});

describe("committed key file", () => {
  test("parses keys, skipping comments and blank lines", () => {
    expect(parseKeyFile(KEYS)).toEqual([A, B]);
    expect(parseKeyFile(KEYS.replace(/\n/g, "\r\n"))).toEqual([A, B]);
  });
  test("rejects a line that is not a 32-byte base64 key", () => {
    expect(() => parseKeyFile(`${A}\nnot-a-key\n`)).toThrow(/not a raw 32-byte/);
    expect(validPubkey(Buffer.alloc(31).toString("base64"))).toBe(false);
    expect(validPubkey(A)).toBe(true);
  });
  test("the shipped key file is well-formed and holds at least one key", () => {
    expect(parseKeyFile(readFileSync(join(import.meta.dir, "..", "updater", "keys", "update-signing.pub"), "utf8")).length).toBeGreaterThan(0);
  });
});

describe("CI path", () => {
  test("native flags, no PE patching, committed keys only, no site URL even if one is in the environment", () => {
    const c = ci({ env: { FOREVER_AH_SITE_URL: "https://ah.example.com", FOREVER_AH_EXTRA_PUBKEYS: B }, signerKey: B, configUrl: "https://x.example.com" });
    expect(c).toMatchObject({ mode: "ci", siteUrl: "", pubkeys: [A, B], nativeFlags: true, patchPe: false, gzip: false });
    expect(ci({ committedKeys: `${A}\n` }).pubkeys).toEqual([A]); // FOREVER_AH_EXTRA_PUBKEYS never adds keys in CI
  });
  test("refuses off Windows, without the key file, or with an empty one", () => {
    expect(() => ci({ platform: "linux" })).toThrow(/Windows only/);
    expect(() => ci({ committedKeys: undefined })).toThrow(/update-signing\.pub/);
    expect(() => ci({ committedKeys: "# none\n" })).toThrow(/no key/);
  });
  test("a release tag must match the updater version", () => {
    expect(() => ci({ env: { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "updater-v2.3.0" } })).not.toThrow();
    expect(() => ci({ env: { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "updater-v2.4.0" } })).toThrow(/doesn't match/);
    expect(() => ci({ env: { GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main" } })).not.toThrow();
  });
  test("compile args carry the native metadata flags and an empty default URL", () => {
    const args = windowsCompileArgs(ci(), paths);
    expect(args).toContain("--windows-hide-console");
    expect(args).toContain("--windows-icon=f.ico");
    expect(args).toContain("--windows-version=2.3.0.0");
    expect(args).toContain(`--define=__FOREVER_AH_DEFAULT_URL__=""`);
    expect(args).toContain(`--define=__FOREVER_AH_PUBKEYS__=${JSON.stringify(`${A},${B}`)}`);
  });
});

describe("local path", () => {
  test("off Windows: PE patching, no native flags, signer key plus extras, env URL over config", () => {
    const c = local({ env: { FOREVER_AH_SITE_URL: "https://ah.example.com", FOREVER_AH_EXTRA_PUBKEYS: ` ${B} ,${A}` }, configUrl: "https://x.example.com" });
    expect(c).toMatchObject({ mode: "local", siteUrl: "https://ah.example.com", pubkeys: [A, B], nativeFlags: false, patchPe: true, gzip: true });
    expect(local({ configUrl: "https://x.example.com" }).siteUrl).toBe("https://x.example.com");
    expect(local().siteUrl).toBe("");
    const args = windowsCompileArgs(local(), paths);
    expect(args).toContain("--windows-hide-console");
    expect(args.some((a) => a.startsWith("--windows-icon"))).toBe(false);
  });
  test("on Windows the local path uses the native flags", () => {
    expect(local({ platform: "win32" })).toMatchObject({ nativeFlags: true, patchPe: false });
  });
  test("refuses a bad site URL, a bad extra key, or no key at all", () => {
    expect(() => local({ env: { FOREVER_AH_SITE_URL: "ftp://nope" } })).toThrow(/site URL/);
    expect(() => local({ env: { FOREVER_AH_EXTRA_PUBKEYS: "abc" } })).toThrow(/FOREVER_AH_EXTRA_PUBKEYS/);
    expect(() => local({ signerKey: undefined })).toThrow(/no signing key/);
  });
});
