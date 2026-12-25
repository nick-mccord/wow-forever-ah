#!/usr/bin/env bun
// Creates the addon signing key in the macOS Keychain if it doesn't exist, and prints its PUBLIC key (never the
// private one). The private key goes to `security` on stdin (`security -i`), so it never appears in argv or on disk.
//   bun updater/keygen.ts     create if absent, print the public key
import { generateSigningKey, loadSigningKey, publicKeyOf, SIGNING_ACCOUNT, SIGNING_SERVICE } from "../lib/addon-sign";

if (process.platform !== "darwin") { console.error("keygen stores the key in the macOS Keychain; elsewhere set FOREVER_AH_SIGNING_KEY"); process.exit(2); }
const have = loadSigningKey({});
if (have) {
  console.log(`signing key exists (Keychain ${SIGNING_SERVICE} / ${SIGNING_ACCOUNT}); public key: ${publicKeyOf(have)}`);
} else {
  const k = generateSigningKey();
  const r = Bun.spawnSync(["security", "-i"], { stdin: new TextEncoder().encode(`add-generic-password -s ${SIGNING_SERVICE} -a ${SIGNING_ACCOUNT} -w ${k.privateKey}\n`), stdout: "ignore", stderr: "pipe" });
  const back = loadSigningKey({});
  if (r.exitCode !== 0 || !back || publicKeyOf(back) !== k.publicKey) { console.error(`couldn't store the key in the Keychain: ${r.stderr.toString().slice(0, 200)}`); process.exit(1); }
  console.log(`signing key created (Keychain ${SIGNING_SERVICE} / ${SIGNING_ACCOUNT}); public key: ${k.publicKey}`);
}
