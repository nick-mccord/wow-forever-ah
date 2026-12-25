#!/usr/bin/env bun
// Writes addon/ForeverAH/Data.lua from the live database (read-only), for the ForeverAH addon (docs/addon.md).
// The quick path for trying prices in game: addon-package.ts writes the same file and also builds the zip and the
// signed version.json the server and updater use.
//   bun addon-export.ts [--db path/to/ah.sqlite] [--out path/to/Data.lua]
import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";
import { join } from "node:path";
import { exportDataLua } from "./lib/addon-export";
import { ADDON_DIR } from "./lib/addon-package";
import { loadConfig } from "./lib/config";
import { DATA_DIR } from "./lib/db";

const { values } = parseArgs({ options: { db: { type: "string" }, out: { type: "string" } } });
const db = new Database(values.db ?? join(DATA_DIR, "ah.sqlite"), { readonly: true });
const t0 = performance.now();
const r = exportDataLua(db, loadConfig().houseIds[0]);
const out = values.out ?? join(ADDON_DIR, "Data.lua");
await Bun.write(out, r.text);
console.log(`addon-export: ${r.rows} items, ${(r.text.length / 1024).toFixed(0)} KB, market time ${r.asOf ?? "none"}, ${Math.round(performance.now() - t0)} ms -> ${out}`);
