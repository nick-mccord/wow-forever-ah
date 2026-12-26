// Endgame dungeons (55-60, plus Zul'Farrak) scored as whole clears for the farm ranking (lib/rank.ts adds them as kind "dungeon" rows).
//   gold per clear = Σ bosses (expected loot value, each boss once) + Σ trash mobs (estimated count × per-kill value)
//   gold per hour  = gold per clear × 60 / clear minutes
// Values use the same loadPricing / farmValue rules as the open-world ranking, with two dungeon rules on top:
// - Soulbound: an item that binds on pickup (item_binding.binding = ON_ACQUIRE, or QUEST, from the Blizzard item API or the
//   tooltip cache, filled by bindings.ts) is worth its vendor price only. Unknown binding counts as tradeable, flagged.
// - Group: in a 5-man (the default) every item drop is shared, so your expected share is 1/5, and looted coin is
//   split evenly too (COIN_SPLIT).
// Trash per clear is an ESTIMATE: a mob's corpse count (max sample_size in drops) ÷ the dungeon's "runs", taken as the
// median boss corpse count, clamped to [TRASH_MIN, TRASH_MAX]. With under two sampled bosses it falls back to
// DEFAULT_TRASH. Trash drops follow the open-world reliable/luck split (MIN_SEEN corpses); boss loot all counts as value,
// since a boss always drops something and per-item noise is carried by the 90% range instead.
// Boss loot comes from item_source (ForeverDB) unless drops has the same boss on a larger sample. A published rate
// with no kill count is treated as CLASSIC_RATE_SAMPLE kills (for the sample comparison and its 90% range). Coin always comes from drops (item_source has none).
// Clear time: logged dungeon runs (runs.kind = 'dungeon', source = key or name) > your entered time
// (dungeon_clear_times) > the def's assumed minutes (flagged "assumed", like open-world paceAssumed).
import type { Database } from "bun:sqlite";
import { dropRange, median } from "./stats";
import { farmValue, isReliable, dropRangeOf, type DropRow, type Pricing } from "./rank";
import { hasTable } from "./db";

export type DungeonDef = {
  key: string; name: string;
  /** item_source.instance for boss loot. */
  instance: string;
  /** drops.zone values whose mobs can belong here (filtered by `trash`). */
  zones: string[];
  /** Mob names (npc id stripped) that are trash of this dungeon, among mobs of `zones`. */
  trash: RegExp;
  /** npc ids that belong here whatever their zone (the drop tables leave many instance mobs with no zone). */
  ids: number[];
  /** Boss names as item_source spells them; aliases (drops spelling) after a "|". */
  bosses: string[];
  /** Assumed clear time until one is logged or entered. */
  minutes: number;
};

// BRD npc ids (its mobs carry no zone in the drop tables): Anvilrage/Shadowforge/Doomforge/Fireguard/Twilight's Hammer
// trash, Bloodhounds, golems and every BRD boss. 7091 (Shadowforge Ambusher, Uldaman) is deliberately left out.
const BRD_IDS = [8889, 8891, 8892, 8893, 8894, 8895, 8896, 8897, 8898, 8899, 8902, 8903, 8904, 8905, 8908, 8909, 8910, 8911, 8912,
  8913, 8914, 8915, 8920, 8921, 8922, 8933, 8983, 9016, 9017, 9018, 9019, 9024, 9025, 9029, 9031, 9033, 9041, 9042, 9056, 9156,
  9319, 9476, 9499, 9502, 9537, 9541, 9543, 9545, 9938, 9956, 10043];

export const DUNGEONS: DungeonDef[] = [
  {
    key: "strat-live", name: "Stratholme (Live)", instance: "Stratholme", zones: ["Stratholme"],
    // Scarlet side plus the Festival Lane / King's Square undead. Ghouls and cadavers roam both sides; the split is a judgement call.
    trash: /^(Crimson |Rockwing |Shrieking Banshee|Wailing Banshee|Stratholme Courier|Plague Ghoul|Ghoul Ravener|Ravaged Cadaver|Grand Crusader Dathrohan)/,
    ids: [10808, 11120, 11121, 11143, 11058],
    bosses: ["Timmy the Cruel", "Malor the Zealous", "Cannon Master Willey", "Archivist Galford", "Balnazzar|Grand Crusader Dathrohan",
      "Hearthsinger Forresten", "The Unforgiven", "Crimson Hammersmith", "Skul", "Stonespine", "Postmaster Malown", "Fras Siabi"],
    minutes: 45,
  },
  {
    key: "strat-ud", name: "Stratholme (Undead)", instance: "Stratholme", zones: ["Stratholme"],
    trash: /^(Skeletal |Thuzadin |Mangled Cadaver|Fleshflayer Ghoul|Bile Spewer|Venom Belcher|Patchwork Horror|Crypt |Eye of Naxxramas|Black Guard Sentry|Broken Cadaver|Plagued Maggot|Unseen Servant)/,
    ids: [10394, 10439],
    bosses: ["Magistrate Barthilas", "Baroness Anastari", "Nerub'enkan", "Maleki the Pallid", "Ramstein the Gorger", "Baron Rivendare", "Black Guard Swordsmith"],
    minutes: 45,
  },
  {
    key: "scholo", name: "Scholomance", instance: "Scholomance", zones: ["Scholomance"], trash: /./,
    ids: [1853, 10506, 14861],
    bosses: ["Kirtonos|Kirtonos the Herald", "Jandice Barov", "Rattlegore", "Marduk Blackpool", "Vectus", "Ras Frostwhisperer|Ras Frostwhisper",
      "Instructor Malicia", "Doctor Theolen Krastinov", "Lorekeeper Polkelt", "The Ravenian", "Lord Alexei Barov", "Lady Illucia Barov", "Darkmaster Gandling"],
    minutes: 75,
  },
  {
    key: "dm-east", name: "Dire Maul (East)", instance: "Dire Maul", zones: ["Dire Maul"],
    trash: /^(Warpwood (Crusher|Stomper|Tangler)|Whip Lasher|Phase Lasher|Fel Lash|Wildspawn |Hydroling|Death Lash)/,
    ids: [],
    bosses: ["Pusillin", "Zevrim Thornhoof", "Hydrospawn", "Lethtendris", "Alzzin the Wildshaper", "Isalien"],
    minutes: 35,
  },
  {
    key: "dm-west", name: "Dire Maul (West)", instance: "Dire Maul", zones: ["Dire Maul"],
    trash: /^(Eldreth |Arcane (Aberration|Feedback|Torrent)|Mana Remnant|Rotting Highborne|Skeletal Highborne|Residual Monstrosity|Ironbark Protector|Petrified Treant|Warpwood (Guardian|Treant))/,
    ids: [],
    bosses: ["Tendris Warpwood", "Illyanna Ravenoak", "Magister Kalendris", "Immol'thar", "Prince Tortheldrin", "Tsu'zee", "Lord Hel'nurath"],
    minutes: 40,
  },
  {
    key: "dm-north", name: "Dire Maul (North)", instance: "Dire Maul", zones: ["Dire Maul"], trash: /^(Gordok |Ogre )/,
    ids: [],
    bosses: ["Guard Mol'dar", "Stomper Kreeg", "Guard Fengus", "Guard Slip'kik", "Captain Kromcrush", "Cho'Rush the Observer", "King Gordok"],
    minutes: 30,
  },
  {
    key: "lbrs", name: "Lower Blackrock Spire", instance: "Blackrock Spire", zones: ["Blackrock Spire"],
    trash: /^(Spirestone |Smolderthorn |Firebrand |Scarshield |Spire (Spider|Spiderling|Scorpid|Scarab)|Bloodaxe |Crystal Fang|Bannok Grimaxe|Ghok Bashguud|Burning Felguard)/,
    ids: [10268, 10584],
    bosses: ["Highlord Omokk", "Shadow Hunter Vosh'gajin", "War Master Voone", "Mother Smolderweb", "Urok Doomhowl", "Quartermaster Zigris",
      "Halycon", "Gizrul the Slavener", "Overlord Wyrmthalak"],
    minutes: 60,
  },
  {
    key: "ubrs", name: "Upper Blackrock Spire", instance: "Blackrock Spire", zones: ["Blackrock Spire"],
    trash: /^(Blackhand |Rage Talon |Chromatic |Rookery |Jed Runewatcher|Goraluk Anvilcrack)/,
    ids: [10258, 10264, 10339, 10429, 10442, 10447, 10683, 10742, 16080],
    bosses: ["Pyroguard Emberseer", "Solakar Flamewreath", "Gyth", "Warchief Rend Blackhand", "The Beast", "General Drakkisath",
      "Jed Runewatcher", "Goraluk Anvilcrack", "Lord Valthalak", "Mor Grayhoof"],
    minutes: 75,
  },
  {
    key: "brd", name: "Blackrock Depths", instance: "Blackrock Depths", zones: [], trash: /./, ids: BRD_IDS,
    bosses: ["High Interrogator Gerstahn", "Lord Roccor", "Houndmaster Grebmar", "Ring of Law", "Pyromancer Loregrain", "Fineous Darkvire",
      "Warder Stilgiss", "Bael'Gar", "General Angerforge", "Golem Lord Argelmach", "Hurley Blackbreath", "Ribbly Screwspigot", "Plugger Spazzring",
      "Phalanx", "Lord Incendius", "Ambassador Flamelash", "The Seven", "Magmus", "Emperor Dagran Thaurissan"],
    minutes: 90,
  },
  {
    // Below the 55-60 band (44-54), added on request (2026-12-24). Bosses as item_source spells them.
    key: "zf", name: "Zul'Farrak", instance: "Zul'Farrak", zones: ["Zul'Farrak"],
    trash: /^(Sandfury |Scarab|Sul'lithuz |Dustwraith|Zerillis|Sandarr Dunereaver)/,
    ids: [],
    bosses: ["Antu'sul", "Theka the Martyr", "Witch Doctor Zum'rah", "Hydromancer Velratha", "Gahz'rilla", "Nekrum Gutchewer",
      "Shadowpriest Sezz'ziz", "Sergeant Bly", "Ruuzlu", "Chief Ukorz Sandscalp"],
    minutes: 40,
  },
];
// Forever-only dungeons in item_source (City of Dalaran, Excavation Site: Wetlands, Ruins of Lordaeron, The Hall of Thanes)
// drop item level 21-38 loot, so none is 55-60. No "Shaper's Terrace" (or any other Forever-only 55-60 instance) is in the data.

export const COIN_SPLIT = true; // looted coin is split evenly across the party in WoW
export const GROUP_SIZE = 5;
export const TRASH_MIN = 0.2;
export const TRASH_MAX = 40;
export const DEFAULT_TRASH = 3;
export const CLASSIC_RATE_SAMPLE = 10;

export type Group = "solo" | "5man";
export type ClearSource = "logged" | "entered" | "assumed";

// ---------- pure helpers ----------
/** Mob name without its " (npcId)" suffix. */
export const mobName = (source: string) => source.replace(/\s*\(\d+\)\s*$/, "");
const npcOf = (source: string): number | null => { const m = source.match(/\((\d+)\)\s*$/); return m ? Number(m[1]) : null; };
export const normName = (s: string) => mobName(s).toLowerCase().replace(/[^a-z]/g, "");

/** Runs behind a dungeon's samples: the median boss corpse count, null under two sampled bosses. */
export function runsEstimate(bossCorpses: number[]): number | null {
  const xs = bossCorpses.filter((x) => x > 0);
  return xs.length >= 2 ? median(xs) : null;
}

/** Estimated kills of one trash mob per clear: its corpses ÷ runs, clamped; DEFAULT_TRASH without a runs estimate. */
export function trashPerClear(mobCorpses: number, runs: number | null): number {
  if (runs == null || !(runs > 0) || !(mobCorpses > 0)) return DEFAULT_TRASH;
  return Math.min(TRASH_MAX, Math.max(TRASH_MIN, Math.round((mobCorpses / runs) * 10) / 10));
}

/** Your share of a drop: an item is one of five rolls in a 5-man; coin too while COIN_SPLIT (the default). */
export const shareOf = (itemId: number, group: Group, coinSplit = COIN_SPLIT): number =>
  group === "solo" || (itemId === 0 && !coinSplit) ? 1 : 1 / GROUP_SIZE;

/** Clear minutes by priority: logged runs > entered > assumed. */
export function clearMinutes(def: Pick<DungeonDef, "minutes">, logged: { runs: number; minutes: number } | null, entered: number | null): { minutes: number; source: ClearSource } {
  if (logged && logged.runs > 0 && logged.minutes > 0) return { minutes: logged.minutes / logged.runs, source: "logged" };
  if (entered != null && entered > 0) return { minutes: entered, source: "entered" };
  return { minutes: def.minutes, source: "assumed" };
}

export const perHourOf = (perClear: number, minutes: number) => (minutes > 0 ? (perClear * 60) / minutes : 0);

export type Binding = "ON_ACQUIRE" | "ON_EQUIP" | "ON_USE" | "QUEST" | "NONE";
/** Unit value with the soulbound rule: bind-on-pickup (and quest items, also soulbound) is vendor only. Unknown binding (undefined) values as tradeable. */
export function dungeonUnitValue(pricing: Pricing, itemId: number, unitsPerHour: number, binding: Binding | null | undefined) {
  if ((binding === "ON_ACQUIRE" || binding === "QUEST") && itemId !== 0) {
    const vendor = pricing.items.get(itemId)?.vendor_sell ?? 0;
    const fv = farmValue(pricing, itemId, unitsPerHour);
    return { v: vendor, how: "bop" as const, lost: Math.max(0, fv.v - vendor), capped: false };
  }
  const fv = farmValue(pricing, itemId, unitsPerHour);
  return { v: fv.v, how: fv.how, lost: 0, capped: fv.capped };
}

/** Which dungeon a mob source belongs to (key), and the boss name it matches, if any. */
export function assignMob(source: string, zone: string | null, defs: DungeonDef[] = DUNGEONS): { key: string; boss: string | null } | null {
  const name = mobName(source), n = normName(source), npc = npcOf(source);
  if (!name || name === "unnamed") return null;
  for (const d of defs) {
    const inZone = zone != null && d.zones.includes(zone);
    const byId = npc != null && d.ids.includes(npc);
    if (!inZone && !byId) continue;
    const boss = d.bosses.find((b) => b.split("|").some((a) => normName(a) === n)) ?? null;
    if (boss) return { key: d.key, boss };
    if (byId || d.trash.test(name)) return { key: d.key, boss: null };
  }
  return null;
}

/** drops zones the dungeon list covers: every mob there is dungeon content, matched or not. */
export const DUNGEON_ZONES = new Set(DUNGEONS.flatMap((d) => d.zones));
export const isDungeonMob = (source: string, zone: string | null) => (zone != null && DUNGEON_ZONES.has(zone)) || assignMob(source, zone) != null;

// ---------- schema ----------
export function ensureDungeonSchema(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS dungeon_clear_times (dungeon TEXT PRIMARY KEY, minutes REAL NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS item_binding (item_id INTEGER PRIMARY KEY, binding TEXT, origin TEXT NOT NULL, fetched_at TEXT NOT NULL)`);
}

/** Sets (minutes > 0) or clears (null / 0) your clear time for a dungeon key. Throws on bad input. */
export function setClearTime(db: Database, dungeon: unknown, minutes: unknown): { dungeon: string; minutes: number | null } {
  const key = String(dungeon ?? "");
  if (!DUNGEONS.some((d) => d.key === key)) throw new Error("unknown dungeon");
  ensureDungeonSchema(db);
  if (minutes == null || minutes === "" || Number(minutes) === 0) {
    db.query("DELETE FROM dungeon_clear_times WHERE dungeon = ?").run(key);
    return { dungeon: key, minutes: null };
  }
  const m = Number(minutes);
  if (!Number.isFinite(m) || m < 1 || m > 600) throw new Error("minutes must be 1-600");
  db.query("INSERT OR REPLACE INTO dungeon_clear_times (dungeon, minutes, updated_at) VALUES (?, ?, ?)").run(key, m, new Date().toISOString());
  return { dungeon: key, minutes: m };
}


export function loadBindings(db: Database): Map<number, Binding | null> {
  if (!hasTable(db, "item_binding")) return new Map();
  return new Map((db.query("SELECT item_id, binding FROM item_binding").all() as { item_id: number; binding: Binding | null }[]).map((r) => [r.item_id, r.binding]));
}

/** Binding type from a Blizzard /data/wow/item/{id} body (preview_item.binding.type), NONE when it has none. */
export function bindingOfItem(body: any): Binding {
  const t = body?.preview_item?.binding?.type;
  return t === "ON_ACQUIRE" || t === "ON_EQUIP" || t === "ON_USE" || t === "QUEST" ? t : "NONE";
}
/** Binding from a cached tooltip's first line (lib/tooltip.ts puts binding.name there). */
export function bindingOfTooltipLine(first: string | undefined): Binding {
  return first === "Binds when picked up" ? "ON_ACQUIRE" : first === "Binds when equipped" ? "ON_EQUIP" : first === "Binds when used" ? "ON_USE" : first === "Quest Item" ? "QUEST" : "NONE";
}

// ---------- scoring ----------
export type DungeonItem = { itemId: number; name: string; from: string; qty: number; value: number; how: string; bop: boolean; bindingKnown: boolean; perClear: number; reliable: boolean };
export type DungeonResult = {
  key: string; name: string; group: Group;
  perClear: number; perClearLow: number; perClearHigh: number; luck: number;
  perHour: number; perHourLow: number; perHourHigh: number;
  minutes: number; clearSource: ClearSource; assumedMinutes: number; enteredMinutes: number | null; loggedRuns: number;
  runsEstimate: number | null; bossCount: number; trashKills: number;
  totals: { boss: number; trash: number; coin: number };
  bosses: { boss: string; from: "item_source" | "drops"; sample: number | null; perClear: number; top: DungeonItem[] }[];
  trash: { source: string; corpses: number; count: number; perKill: number; perClear: number }[];
  topItems: DungeonItem[];
  /** Soulbound items, valued at vendor only: what they add per clear, and the AH value per unit that rule removed (0 when unlisted). */
  bopExcluded: { itemId: number; name: string; perClear: number; lost: number }[];
  /** Items valued with no binding known (not looked up, or missing from Forever's item API): treated as tradeable. */
  bindingUnknown: number;
  best: { name: string; v: number; itemId: number | null };
  hoursToSaturate: number | null; saturatedItem: string | null; saturated: boolean;
};

type SrcRow = { item_id: number; boss: string; pct: number | null; kills: number | null; confidence: string };

/** Item ids whose binding matters for the dungeon list: listed boss loot in item_source and every drop of a dungeon mob. */
export function bindingCandidates(db: Database): number[] {
  const ids = new Set<number>();
  if (hasTable(db, "item_source")) {
    const inst = [...new Set(DUNGEONS.map((d) => d.instance))];
    for (const r of db.query(`SELECT DISTINCT item_id FROM item_source WHERE kind = 'boss' AND instance IN (${inst.map(() => "?").join(",")})`).all(...inst) as { item_id: number }[]) ids.add(r.item_id);
  }
  for (const r of db.query("SELECT DISTINCT source, zone, item_id FROM drops WHERE source_kind = 'mob' AND item_id != 0").all() as { source: string; zone: string | null; item_id: number }[])
    if (isDungeonMob(r.source, r.zone || null)) ids.add(r.item_id);
  ids.delete(0);
  return [...ids].sort((a, b) => a - b);
}

export function putBinding(db: Database, itemId: number, binding: Binding | null, origin: "api" | "tooltip" | "miss" | "wowhead") {
  db.query("INSERT OR REPLACE INTO item_binding (item_id, binding, origin, fetched_at) VALUES (?, ?, ?, ?)").run(itemId, binding, origin, new Date().toISOString());
}

export function dungeonClears(db: Database, pricing: Pricing, opts: { group?: Group; only?: string[] } = {}): DungeonResult[] {
  if (!hasTable(db, "drops")) return [];
  const group: Group = opts.group ?? "5man";
  const defs = DUNGEONS.filter((d) => !opts.only || opts.only.includes(d.key));
  const zones = [...new Set(defs.flatMap((d) => d.zones))];
  const drops = db.query(`SELECT source, source_kind, zone, item_id, drop_rate, sample_size, origin, observed FROM drops
    WHERE source_kind = 'mob' AND (zone IN (${zones.map(() => "?").join(",") || "''"}) OR zone IS NULL OR zone = '')
    ORDER BY source, item_id, CASE origin WHEN 'own-log' THEN 0 ELSE 1 END`).all(...zones) as DropRow[];
  // Mob -> dungeon, deduped by item (own-log first, as rank() does).
  const mobs = new Map<string, { key: string; boss: string | null; corpses: number; drops: DropRow[] }>();
  for (const d of drops) {
    let m = mobs.get(d.source);
    if (!m) {
      const a = assignMob(d.source, d.zone || null, defs);
      if (!a) continue;
      mobs.set(d.source, (m = { ...a, corpses: 0, drops: [] }));
    }
    if (m.drops.some((x) => x.item_id === d.item_id)) continue;
    m.corpses = Math.max(m.corpses, d.sample_size ?? 0);
    m.drops.push(d);
  }
  const srcRows = hasTable(db, "item_source")
    ? db.query(`SELECT item_id, boss, instance, pct, kills, confidence FROM item_source WHERE kind = 'boss' AND origin != 'droptables' AND pct IS NOT NULL AND pct > 0`).all() as (SrcRow & { instance: string })[]
    : [];
  const bindings = loadBindings(db);
  const entered = hasTable(db, "dungeon_clear_times")
    ? new Map((db.query("SELECT dungeon, minutes FROM dungeon_clear_times").all() as { dungeon: string; minutes: number }[]).map((r) => [r.dungeon, r.minutes])) : new Map<string, number>();
  const hasRuns = hasTable(db, "runs");
  const nameOf = (id: number) => (id === 0 ? "Coin" : pricing.items.get(id)?.name ?? `item ${id}`);

  const out: DungeonResult[] = [];
  for (const def of defs) {
    const logged = hasRuns ? db.query("SELECT COUNT(*) AS runs, COALESCE(SUM(minutes), 0) AS minutes FROM runs WHERE kind = 'dungeon' AND source IN (?, ?)").get(def.key, def.name) as { runs: number; minutes: number } : null;
    const ct = clearMinutes(def, logged, entered.get(def.key) ?? null);
    const clearsPerHour = 60 / ct.minutes;
    const mine = [...mobs.entries()].filter(([, m]) => m.key === def.key);
    const bossMobs = new Map<string, { source: string; corpses: number; drops: DropRow[] }>();
    for (const [source, m] of mine) if (m.boss) {
      const was = bossMobs.get(m.boss);
      if (!was || m.corpses > was.corpses) bossMobs.set(m.boss, { source, corpses: m.corpses, drops: m.drops });
    }
    const runs = runsEstimate([...bossMobs.values()].map((b) => b.corpses));

    const items: DungeonItem[] = [];
    let low = 0, high = 0, luck = 0, coin = 0, bossTotal = 0, trashTotal = 0;
    const unknown = new Set<number>();
    const bop = new Map<number, { perClear: number; lost: number }>();
    let hoursToSaturate: number | null = null, saturatedItem: string | null = null, saturated = false;
    const value = (itemId: number, qty: number, from: string, reliable: boolean, range: [number, number] | null): DungeonItem => {
      const share = shareOf(itemId, group);
      const myQty = qty * share;
      const b = bindings.get(itemId);
      if (itemId !== 0 && b == null) unknown.add(itemId);
      const uv = dungeonUnitValue(pricing, itemId, myQty * clearsPerHour, b);
      const perClear = myQty * uv.v;
      if (uv.how === "bop") { const w = bop.get(itemId); bop.set(itemId, { perClear: (w?.perClear ?? 0) + perClear, lost: Math.max(w?.lost ?? 0, uv.lost) }); }
      if (reliable && uv.how === "ah") {
        const fv = farmValue(pricing, itemId, myQty * clearsPerHour);
        if (fv.hoursToSaturate != null && (hoursToSaturate == null || fv.hoursToSaturate < hoursToSaturate)) { hoursToSaturate = fv.hoursToSaturate; saturatedItem = nameOf(itemId); }
        if (fv.capped) saturated = true;
      }
      if (reliable) {
        const [lo, hi] = range ?? [qty, qty];
        low += qty ? perClear * (lo / qty) : 0; high += qty ? perClear * (hi / qty) : 0;
        if (itemId === 0) coin += perClear;
      } else luck += perClear;
      const it: DungeonItem = { itemId, name: nameOf(itemId), from, qty, value: uv.v, how: uv.how, bop: uv.how === "bop", bindingKnown: itemId === 0 || b != null, perClear, reliable };
      items.push(it);
      return it;
    };

    // Bosses: each once per clear.
    const bosses: DungeonResult["bosses"] = [];
    for (const boss of def.bosses) {
      const bname = boss.split("|")[0];
      const fromSrc = new Map<number, SrcRow>();
      for (const r of srcRows) {
        if (r.instance !== def.instance || normName(r.boss ?? "") !== normName(bname)) continue;
        const was = fromSrc.get(r.item_id);
        const rank = (x: SrcRow) => (x.confidence === "forever" ? 2 : x.confidence === "classic" ? 1 : 0) * 1e6 + (x.kills ?? 0);
        if (!was || rank(r) > rank(was)) fromSrc.set(r.item_id, r);
      }
      const srcSample = fromSrc.size ? Math.max(...[...fromSrc.values()].map((r) => r.kills ?? CLASSIC_RATE_SAMPLE)) : 0;
      const bm = bossMobs.get(boss);
      if (!fromSrc.size && !bm) continue;
      const useDrops = !!bm && bm.corpses > srcSample;
      const lines: DungeonItem[] = [];
      if (useDrops) {
        for (const d of bm!.drops) lines.push(value(d.item_id, d.drop_rate, bname, true, dropRangeOf(d)));
      } else {
        for (const r of fromSrc.values()) {
          const p = r.pct! / 100;
          const n = r.kills ?? CLASSIC_RATE_SAMPLE; // a published rate with no kill count gets a 10-kill range, not none
          lines.push(value(r.item_id, p, bname, true, dropRange(p, Math.round(p * n), n)));
        }
        const c = bm?.drops.find((d) => d.item_id === 0);
        if (c) lines.push(value(0, c.drop_rate, bname, true, dropRangeOf(c)));
      }
      const perClear = lines.reduce((s, l) => s + l.perClear, 0);
      bossTotal += perClear;
      bosses.push({ boss: bname, from: useDrops ? "drops" : "item_source", sample: useDrops ? bm!.corpses : fromSrc.size ? srcSample : null, perClear, top: [...lines].sort((a, b) => b.perClear - a.perClear).slice(0, 5) });
    }

    // Trash: estimated count × per-kill value.
    const trash: DungeonResult["trash"] = [];
    let trashKills = 0;
    for (const [source, m] of mine) {
      if (m.boss) continue;
      const count = trashPerClear(m.corpses, runs);
      trashKills += count;
      let perClear = 0;
      for (const d of m.drops) {
        const rel = isReliable(d);
        const [lo, hi] = dropRangeOf(d);
        const it = value(d.item_id, d.drop_rate * count, mobName(source), rel, [lo * count, hi * count]);
        if (rel) perClear += it.perClear;
      }
      trashTotal += perClear;
      trash.push({ source, corpses: m.corpses, count, perKill: count ? perClear / count : 0, perClear });
    }
    if (!bosses.length && !trash.length) continue;
    trash.sort((a, b) => b.perClear - a.perClear);
    const perClear = bossTotal + trashTotal;
    const reliableItems = items.filter((i) => i.reliable && i.itemId !== 0);
    // Same item from several sources: merged for the top list.
    const merged = new Map<number, DungeonItem>();
    for (const i of reliableItems) { const w = merged.get(i.itemId); merged.set(i.itemId, w ? { ...w, qty: w.qty + i.qty, perClear: w.perClear + i.perClear, from: w.from === i.from ? w.from : "several" } : { ...i }); }
    const topItems = [...merged.values()].sort((a, b) => b.perClear - a.perClear).slice(0, 8);
    const best = topItems[0] ? { name: topItems[0].name, v: topItems[0].perClear, itemId: topItems[0].itemId } : { name: "", v: 0, itemId: null };
    out.push({
      key: def.key, name: def.name, group, perClear, perClearLow: low, perClearHigh: high, luck,
      perHour: perHourOf(perClear, ct.minutes), perHourLow: perHourOf(low, ct.minutes), perHourHigh: perHourOf(high, ct.minutes),
      minutes: Math.round(ct.minutes * 10) / 10, clearSource: ct.source, assumedMinutes: def.minutes, enteredMinutes: entered.get(def.key) ?? null, loggedRuns: logged?.runs ?? 0,
      runsEstimate: runs, bossCount: bosses.length, trashKills: Math.round(trashKills),
      totals: { boss: bossTotal, trash: trashTotal, coin },
      bosses: bosses.sort((a, b) => b.perClear - a.perClear), trash: trash.slice(0, 15), topItems,
      bopExcluded: [...bop.entries()].map(([itemId, b]) => ({ itemId, name: nameOf(itemId), perClear: b.perClear, lost: b.lost })).sort((a, b) => b.perClear - a.perClear || b.lost - a.lost).slice(0, 10),
      bindingUnknown: unknown.size, best, hoursToSaturate, saturatedItem, saturated,
    });
  }
  return out;
}
