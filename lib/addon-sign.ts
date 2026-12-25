// Ed25519 signatures on /addon/version.json, so the desktop updater installs only what the key holder published.
// version.json names the sha256 and size of ForeverAH.zip and Data.lua; the updater checks every download against
// those signed values, so one signature covers all the bytes it installs. A tampered tunnel or CDN can still withhold
// updates, but it can't push code or data the key didn't sign, and the updater refuses a signed version.json older
// than what it installed (updater/run.ts checkFresh), so old signatures can't be replayed. The key sits on the serving
// host, so this does not defend against that host itself being compromised (docs/addon.md#signed-updates).
//
// What is signed: signedBytes(v), a fixed, versioned serialisation of every version.json field (not the JSON text,
// so key order and whitespace don't matter). The signature travels in version.json as `signature` (base64).
// Keys: the private key is PKCS#8 DER, base64; it lives in the build machine's macOS Keychain (generic password,
// service SIGNING_SERVICE, account SIGNING_ACCOUNT), created by `bun updater/keygen.ts`, or comes from env
// FOREVER_AH_SIGNING_KEY (tests, non-macOS hosts). Public keys are the raw 32 bytes, base64; updater/build.ts embeds
// them in the exe. docs/addon.md#signed-updates covers rotation.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import type { AddonVersion } from "./addon-package";

export const SIGNING_SERVICE = "forever-ah-signing-key";
export const SIGNING_ACCOUNT = "wow-forever-ah";
const DOMAIN = "ForeverAH-version-v1\n";
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export type SignedVersion = AddonVersion & { signature?: string };

/** The bytes a signature covers: every field, files sorted by name, behind a domain tag. */
export function signedBytes(v: AddonVersion): Uint8Array {
  const files = Object.keys(v.files ?? {}).sort().map((k) => [k, v.files[k]]);
  return new TextEncoder().encode(DOMAIN + JSON.stringify([v.version, v.dataUpdated, v.zipSha256, v.zipBytes, v.dataSha256, v.dataBytes, files]));
}

export const privateKeyFrom = (b64: string): KeyObject => createPrivateKey({ key: Buffer.from(b64.trim(), "base64"), format: "der", type: "pkcs8" });

/** Raw 32-byte public key (base64) of a private key. */
export function publicKeyOf(priv: KeyObject): string {
  const x = createPublicKey(priv).export({ format: "jwk" }).x;
  if (!x) throw new Error("not an Ed25519 key");
  return Buffer.from(x, "base64url").toString("base64");
}

const publicKeyFrom = (raw: string): KeyObject | null => {
  const b = Buffer.from(raw.trim(), "base64");
  if (b.length !== 32) return null;
  try { return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, b]), format: "der", type: "spki" }); } catch { return null; }
};

/** A fresh key pair: { privateKey: PKCS#8 DER base64, publicKey: raw base64 }. */
export function generateSigningKey(): { privateKey: string; publicKey: string } {
  const { privateKey } = generateKeyPairSync("ed25519");
  return { privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), publicKey: publicKeyOf(privateKey) };
}

export function signVersion(v: AddonVersion, priv: KeyObject): SignedVersion {
  const { signature: _drop, ...rest } = v as SignedVersion;
  return { ...rest, signature: sign(null, signedBytes(rest), priv).toString("base64") };
}

/** True when `v.signature` verifies against one of `publicKeys` (raw base64). False for a missing or malformed one. */
export function verifyVersion(v: SignedVersion, publicKeys: string[]): boolean {
  if (typeof v?.signature !== "string" || !v.signature) return false;
  const sig = Buffer.from(v.signature, "base64");
  if (sig.length !== 64) return false;
  let data: Uint8Array;
  try { data = signedBytes(v); } catch { return false; }
  return publicKeys.some((k) => { const key = publicKeyFrom(k); try { return !!key && verify(null, data, key, sig); } catch { return false; } });
}

/** The signing key: env FOREVER_AH_SIGNING_KEY, else the macOS Keychain item. null when neither exists. Never logs it. */
export function loadSigningKey(env: Record<string, string | undefined> = process.env): KeyObject | null {
  if (env.FOREVER_AH_SIGNING_KEY) return privateKeyFrom(env.FOREVER_AH_SIGNING_KEY);
  if (process.platform !== "darwin") return null;
  const r = Bun.spawnSync(["security", "find-generic-password", "-s", SIGNING_SERVICE, "-a", SIGNING_ACCOUNT, "-w"], { stdout: "pipe", stderr: "ignore" });
  if (r.exitCode !== 0) return null;
  const b64 = r.stdout.toString().trim();
  return b64 ? privateKeyFrom(b64) : null;
}
