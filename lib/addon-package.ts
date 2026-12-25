// Builds the ForeverAH addon zip: the zip root holds one folder, ForeverAH/, with the TOC, the Lua files, a fresh
// Data.lua (passed in, never read from the tree) and the licence/readme. Used by addon-package.ts (CurseForge build)
// and by serve.ts (/addon/ForeverAH.zip, the hourly guild-site build).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeZip, type ZipEntry } from "./zip";

export const ADDON_ROOT = join(import.meta.dir, "..", "addon");
export const ADDON_DIR = join(ADDON_ROOT, "ForeverAH");

/** The `## Version:` from the TOC (the zip name's version). */
export function tocVersion(dir = ADDON_DIR): string {
  const m = readFileSync(join(dir, "ForeverAH.toc"), "utf8").match(/^##\s*Version:\s*(\S+)/m);
  return m ? m[1] : "0.0.0";
}

/** Zip bytes for the addon with `dataLua` as its Data.lua. Files are added in name order (TOC first), so two builds
 *  from the same inputs differ only in timestamps. */
export function buildAddonZip(dataLua: string, opts: { dir?: string; root?: string; mtime?: Date } = {}): { zip: Uint8Array; files: string[]; entries: ZipEntry[] } {
  const dir = opts.dir ?? ADDON_DIR, root = opts.root ?? ADDON_ROOT, mtime = opts.mtime ?? new Date();
  const own = readdirSync(dir).filter((f) => (f.endsWith(".lua") || f.endsWith(".toc")) && f !== "Data.lua")
    .sort((a, b) => (a.endsWith(".toc") ? -1 : b.endsWith(".toc") ? 1 : a.localeCompare(b)));
  const entries: ZipEntry[] = [{ name: "ForeverAH/", data: new Uint8Array(0), mtime }];
  for (const f of own) entries.push({ name: `ForeverAH/${f}`, data: readFileSync(join(dir, f)), mtime });
  entries.push({ name: "ForeverAH/Data.lua", data: dataLua, mtime });
  for (const [src, as] of [["LICENSE", "LICENSE.txt"], ["README.md", "README.md"]]) {
    try { entries.push({ name: `ForeverAH/${as}`, data: readFileSync(join(root, src)), mtime }); } catch { /* optional */ }
  }
  return { zip: makeZip(entries), files: entries.map((e) => e.name), entries };
}

export const sha256Hex = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/** /addon/version.json: what the desktop updater (updater/) compares against the player's AddOns/ForeverAH/.
 *  `files` maps each shipped file except Data.lua (path under ForeverAH/) to its sha256, so a code change is caught
 *  even when nobody bumped the TOC version; `dataSha256`/`zipSha256` are the exact bytes /addon/Data.lua and
 *  /addon/ForeverAH.zip serve (and their ETags). */
export type AddonVersion = {
  version: string; dataUpdated: number; zipSha256: string; zipBytes: number; dataSha256: string; dataBytes: number;
  files: Record<string, string>;
};

export function addonVersion(version: string, dataUpdated: number, zip: Uint8Array, dataLua: string | Uint8Array, entries: ZipEntry[]): AddonVersion {
  const files: Record<string, string> = {};
  for (const e of entries) {
    const rel = e.name.replace(/^ForeverAH\//, "");
    if (!rel || rel.endsWith("/") || rel === "Data.lua") continue;
    files[rel] = sha256Hex(e.data);
  }
  const data = typeof dataLua === "string" ? new TextEncoder().encode(dataLua) : dataLua;
  return { version, dataUpdated, zipSha256: sha256Hex(zip), zipBytes: zip.length, dataSha256: sha256Hex(data), dataBytes: data.length, files };
}
