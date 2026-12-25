#!/usr/bin/env bun
// Packages the ForeverAH addon as a zip whose root holds ForeverAH/ (the layout CurseForge and Interface/AddOns expect),
// with Data.lua exported fresh from the database at packaging time.
//   bun addon-package.ts                        CurseForge build: dist/ForeverAH-<version>.zip, and refreshes addon/ForeverAH/Data.lua
//   bun addon-package.ts --out X.zip --no-tree  guild-site build (serve.ts): writes X.zip, plus Data.lua and version.json beside
//                                               it (the desktop updater's lean path), each atomically; leaves the source tree alone
//   [--db path/to/ah.sqlite] [--version 1.2.3]
import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";
import { mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { exportDataLua } from "./lib/addon-export";
import { ADDON_DIR, addonVersion, buildAddonZip, tocVersion } from "./lib/addon-package";
import { loadSigningKey, signVersion } from "./lib/addon-sign";
import { loadConfig, ROOT } from "./lib/config";
import { DATA_DIR } from "./lib/db";

const { values } = parseArgs({ options: { db: { type: "string" }, out: { type: "string" }, version: { type: "string" }, "no-tree": { type: "boolean" } } });
const db = new Database(values.db ?? join(DATA_DIR, "ah.sqlite"), { readonly: true });
const data = exportDataLua(db, loadConfig().houseIds[0]);
db.close();
if (!values["no-tree"]) await Bun.write(join(ADDON_DIR, "Data.lua"), data.text);
const version = values.version ?? tocVersion();
const out = values.out ?? join(ROOT, "dist", `ForeverAH-${version}.zip`);
// Zip timestamps are the market time, not the build time, so the same prices always give the same zip bytes (and ETag).
const dataUpdated = data.asOf ? Math.floor(Date.parse(data.asOf) / 1000) : Math.floor(Date.now() / 1000);
const { zip, files, entries } = buildAddonZip(data.text, { mtime: new Date(dataUpdated * 1000) });
mkdirSync(dirname(out), { recursive: true });
const put = async (path: string, bytes: Uint8Array | string) => {
  const tmp = `${path}.tmp-${process.pid}`;
  await Bun.write(tmp, bytes);
  renameSync(tmp, path); // atomic: a reader never sees a half-written file
};
if (values.out) await put(join(dirname(out), "Data.lua"), data.text);
await put(out, zip);
// version.json last: it names the bytes above, Ed25519-signed (lib/addon-sign.ts) so the updater can tell it's genuine.
// No signing key: written unsigned, with a warning; the desktop updater refuses an unsigned one.
if (values.out) {
  const v = addonVersion(version, dataUpdated, zip, data.text, entries);
  const key = loadSigningKey();
  if (!key) console.error("addon-package: no signing key (run `bun updater/keygen.ts`, or set FOREVER_AH_SIGNING_KEY); version.json is unsigned and the desktop updater will refuse it");
  await put(join(dirname(out), "version.json"), JSON.stringify(key ? signVersion(v, key) : v));
}
console.log(`addon-package: ${out} (${(zip.length / 1024).toFixed(0)} KB, ${data.rows} items, market time ${data.asOf ?? "none"}, ${files.length} entries)`);
