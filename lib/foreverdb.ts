// ForeverDB.net's Companion addon data: download (sha256-checked) and text parsers for Data/Loot.lua and
// Data/GearSources.lua. The Lua is only ever read as text, never executed.
// Data from ForeverDB.net (https://foreverdb.net), GPL-3.0; section 7(b) requires that credit wherever it's shown.
// Only the addon download files are used (their robots.txt allows that), not the paid /api/v1.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Confidence, InstanceKind, SourceKind, SourceRow } from "./item-source";

const BASE = "https://foreverdb.net/";
const MANIFEST = `${BASE}downloads/addon-manifest.json`;
export const FOREVERDB_FILES = ["Data/Loot.lua", "Data/GearSources.lua"];

type Manifest = { data?: { version?: string; files?: { path: string; url: string; sha256: string }[] } };
const sha256 = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

/** Bring `dir` up to date with the manifest. A file whose hash already matches isn't downloaded again; a
 *  download that doesn't match its hash throws and leaves the old copy in place. */
export async function syncForeverDb(dir: string, get: (url: string) => Promise<Uint8Array>) {
  const manifest = JSON.parse(new TextDecoder().decode(await get(MANIFEST))) as Manifest;
  mkdirSync(dir, { recursive: true });
  let downloaded = 0;
  for (const path of FOREVERDB_FILES) {
    const f = manifest.data?.files?.find((x) => x.path === path);
    if (!f?.sha256 || !f.url) throw new Error(`foreverdb: ${path} missing from the addon manifest`);
    const dest = join(dir, basename(path));
    if (existsSync(dest) && sha256(readFileSync(dest)) === f.sha256) continue;
    const url = new URL(f.url, BASE);
    if (url.origin !== new URL(BASE).origin) throw new Error(`foreverdb: unexpected download host ${url.host}`);
    const body = await get(url.href);
    if (sha256(body) !== f.sha256) throw new Error(`foreverdb: sha256 mismatch for ${path}`);
    writeFileSync(`${dest}.tmp`, body);
    renameSync(`${dest}.tmp`, dest);
    downloaded++;
  }
  return { version: manifest.data?.version ?? "?", downloaded };
}

const STR = `"((?:[^"\\\\]|\\\\.)*)"`;
const unquote = (s: string) => s.replace(/\\(.)/g, "$1");
const num = (s: string | undefined) => { const v = Number(s); return s && Number.isFinite(v) && v > 0 ? v : null; };
const base = (p: Partial<SourceRow> & Pick<SourceRow, "item_id" | "kind" | "confidence">): SourceRow =>
  ({ boss: null, instance: null, instance_kind: null, pct: null, kills: null, origin: "foreverdb", via: null, ...p });

export type Instance = { name: string; kind: InstanceKind; bosses: Set<string> };
export type ParsedLoot = { rows: SourceRow[]; instances: Map<number, Instance> };

/** Loot.lua: one instance header, one line per boss, then `trash` and `clue` strings. An entry is
 *  "item:pct:src[:h[:kills[:seen]]]": src f seen in Forever, c Classic data; pct 0 unknown; kills = looted
 *  kills the rate was measured over, empty when the rate is Classic's. Clue entries are "item:bossNpc[:h]". */
export function parseLoot(text: string): ParsedLoot {
  const rows: SourceRow[] = [], instances = new Map<number, Instance>();
  const INST = new RegExp(`^\\s*\\{ id = (\\d+), name = ${STR}, kind = "(dungeon|raid)"`);
  const BOSS = new RegExp(`^\\s*\\{ (?:npc = (\\d+), )?name = ${STR}, loot = "([^"]*)"`);
  let cur: Instance | null = null, npcs = new Map<number, string>();
  const entries = (s: string, kind: SourceKind, boss: string | null) => {
    for (const e of s.split(";")) {
      const [id, pct, src, , kills] = e.split(":");
      if (!cur || !num(id) || (src !== "f" && src !== "c")) continue;
      rows.push(base({ item_id: Number(id), kind, boss, instance: cur.name, instance_kind: cur.kind, pct: num(pct), kills: num(kills), confidence: src === "f" ? "forever" : "classic" }));
    }
  };
  for (const line of text.split("\n")) {
    let m: RegExpExecArray | null;
    if ((m = INST.exec(line))) {
      cur = { name: unquote(m[2]), kind: m[3] as InstanceKind, bosses: new Set() };
      instances.set(Number(m[1]), cur);
      npcs = new Map();
    } else if (cur && (m = BOSS.exec(line))) {
      const name = unquote(m[2]);
      cur.bosses.add(name);
      if (m[1]) npcs.set(Number(m[1]), name);
      entries(m[3], "boss", name);
    } else if (cur && (m = /^\s*trash = "([^"]*)"/.exec(line))) {
      entries(m[1], "trash", null);
    } else if (cur && (m = /^\s*clue = "([^"]*)"/.exec(line))) {
      for (const e of m[1].split(";")) {
        const [id, npc] = e.split(":");
        if (!num(id)) continue;
        const boss = npcs.get(Number(npc)) ?? null;
        rows.push(base({ item_id: Number(id), kind: boss ? "boss" : "other", boss, instance: cur.name, instance_kind: cur.kind, confidence: "clue" }));
      }
    }
  }
  return { rows, instances };
}

export const bossNames = (l: ParsedLoot) => new Map([...l.instances].map(([id, i]) => [id, i.bosses]));

// Labels: s Seen in Forever, c Clue (unconfirmed), f Forever client, k Classic data.
const LABEL: Record<string, Confidence> = { s: "forever", f: "forever", c: "clue", k: "classic" };
const table = (text: string, name: string) => new Map([...(new RegExp(`^ns\\.${name} = \\{(.*)\\}$`, "m").exec(text)?.[1] ?? "")
  .matchAll(new RegExp(`\\[(\\d+)\\]=${STR}`, "g"))].map((m) => [Number(m[1]), unquote(m[2]).split("^")]));

/** GearSources.lua: "id(base36)|name|groups|flags|side|twin|limit|sources", sources `~`-separated, fields
 *  `^`-separated with the source type first and its label last. Instance and vendor names come from the
 *  file's gfInst and gfVendor tables; `lootBosses` tells bosses from other mobs inside an instance. */
export function parseGearSources(text: string, lootBosses: Map<number, Set<string>> = new Map()): SourceRow[] {
  const start = text.indexOf("ns.gfItemText = [==["), end = text.indexOf("]==]", start);
  if (start < 0 || end < 0) return [];
  const insts = table(text, "gfInst"), vendors = table(text, "gfVendor"), rows: SourceRow[] = [];
  for (const line of text.slice(start, end).split("\n").slice(1)) {
    const cols = line.split("|");
    const item_id = parseInt(cols[0], 36);
    if (cols.length < 8 || !item_id) continue;
    for (const s of cols.slice(7).join("|").split("~")) {
      const f = s.split("^");
      const confidence = LABEL[f.at(-1) ?? ""];
      if (!confidence) continue;
      const add = (kind: SourceKind, boss: string | null, extra: Partial<SourceRow> = {}) =>
        rows.push(base({ item_id, kind, boss: boss || null, confidence, ...extra }));
      switch (f[0]) {
        case "d": { // d^instance^creature^pct^flag^label
          const id = Number(f[1]), inst = insts.get(id), name = f[2];
          const boss = !!name && (lootBosses.get(id)?.has(name) || !!inst?.[7]?.split(";").includes(name));
          add(boss ? "boss" : name || confidence === "clue" ? "other" : "trash", name, {
            instance: inst?.[0] ?? `instance ${id}`, instance_kind: (inst?.[1] as InstanceKind) ?? null,
            pct: num(f[3]), via: name && !boss ? "mob" : null,
          });
          break;
        }
        case "q": add("quest", f[2]); break;                                     // q^quest^name^level^side^label
        case "V": add("vendor", vendors.get(Number(f[1]))?.[0] ?? null); break;  // V^npc^copper^flag^label
        case "m": add("other", f[2], { via: "mob", pct: num(f[3]) }); break;     // m^npc^name^pct^label
        case "R": add("rare", f[2], { pct: num(f[3]) }); break;                  // R^npc^name^pct^label
        case "w": add("world", null); break;
        case "x": add("other", f[2], { via: "container" }); break;               // x^item^name^label
        case "o": add("other", f[1], { via: "chest", pct: num(f[2]) }); break;   // o^name^pct^label
        case "c": add("crafted", f[2] ? `${f[1]} (${f[2]})` : f[1]); break;      // c^profession^skill^spell^label
        case "p": add("other", f[1], { via: "pvp" }); break;                     // p^rank^side^label
        case "r": add("other", f[3], { via: "reputation" }); break;              // r^faction^standing^name^label
      }
    }
  }
  return rows;
}

const place = (r: SourceRow) => `${r.item_id}|${r.boss ?? ""}|${r.instance ?? ""}`;
/** Both files list boss drops; Loot.lua's rows carry the kill counts, so they win over GearSources'. */
export function mergeForeverDb(loot: ParsedLoot, gear: SourceRow[]): SourceRow[] {
  const have = new Set(loot.rows.map(place));
  return [...loot.rows, ...gear.filter((r) => !r.instance || !have.has(place(r)))];
}

/** Item names from GearSources.lua's gfItemText ("id(base36)|name|..."). ForeverDB lists Forever's own items (new raid,
 *  dungeon and trash gear) that the community item list doesn't have yet, so this fills names the AH would otherwise
 *  show as bare ids. */
export function parseGearNames(text: string): Map<number, string> {
  const start = text.indexOf("ns.gfItemText = [==["), end = text.indexOf("]==]", start);
  const names = new Map<number, string>();
  if (start < 0 || end < 0) return names;
  for (const m of text.slice(start, end).matchAll(/^([0-9a-z]+)\|([^|\n]+)\|/gm)) {
    const id = parseInt(m[1], 36), name = m[2].trim();
    if (id > 0 && name) names.set(id, name);
  }
  return names;
}
