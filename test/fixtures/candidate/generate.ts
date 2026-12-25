// Writes the synthetic candidate fixtures: Blizzard profile-forever-us responses for a made-up level-60 Undead
// Mage, "Testy Testerson", plus a Warcraft Logs zone response in the live GraphQL shape. Every value is invented
// for the tests (gear choice, enchants, talents, recipes, pets, standings, stats, parses); only the JSON shapes and
// public game ids (items, factions, professions, zones, encounters) follow the real APIs. Talent names, ids and
// rank text are read from the static talent-tree fixtures next to this file (Blizzard static data, mage trees).
// Run: bun test/fixtures/candidate/generate.ts
import { join } from "node:path";

const DIR = import.meta.dir;
const API = "https://us.api.blizzard.com";
const S = "static-1.60.1_70399-forever-us", P = "profile-forever-us";
const SLUG = "testy-testerson";
const key = (path: string, ns = S) => ({ href: `${API}${path}?namespace=${ns}` });
const ref = (path: string, name: string, id: number) => ({ key: key(path), name, id });
const self = (sub = "") => ({ self: key(`/profile/wow/character/${SLUG}${sub}`, P) });
const character = { key: key(`/profile/wow/character/${SLUG}`, P), name: "Testy", id: 1000001, surname: "Testerson", slug: SLUG };
const write = (name: string, body: unknown) => Bun.write(join(DIR, `${name}.json`), JSON.stringify(body, null, 2) + "\n");

// ---------- profile ----------
const profileLinks = ["achievements", "titles", "pvp_summary:pvp-summary", "encounters", "media:character-media", "specializations", "statistics",
  "mythic_keystone_profile:mythic-keystone-profile", "equipment", "appearance", "collections", "reputations", "quests",
  "achievements_statistics:achievements/statistics", "professions"];
const profile: Record<string, unknown> = {
  _links: self(), id: 1000001, name: "Testy",
  gender: { type: "FEMALE", name: "Female" }, faction: { type: "HORDE", name: "Horde" },
  race: ref("/data/wow/playable-race/5", "Undead", 5), character_class: ref("/data/wow/playable-class/8", "Mage", 8),
  guild: { key: key("/data/wow/guild/test-guild", P), name: "test guild", id: 100001, faction: { type: "HORDE", name: "Horde" }, slug: "test-guild" },
  level: 60, experience: 0, achievement_points: 5,
};
for (const l of profileLinks) {
  const [k, path = k] = l.split(":");
  profile[k] = { href: `${API}/profile/wow/character/${SLUG}/${path}?namespace=${P}` };
}
profile.last_login_timestamp = 1797300000000;
Object.assign(profile, { is_remix: false, surname: "Testerson", ruleset: { key: key("/data/wow/ruleset/1", "dynamic-forever-us"), name: "PvP", id: 1 }, name_search: "Testy Testerson" });

// ---------- equipment ----------
const WHITE = { r: 255, g: 255, b: 255, a: 1 }, GREEN = { r: 0, g: 255, b: 0, a: 1 };
const QUAL: Record<string, string> = { POOR: "Poor", COMMON: "Common", UNCOMMON: "Uncommon", RARE: "Rare", EPIC: "Epic" };
type Stat = [type: string, name: string, value: number, equip?: boolean];
type ItemSpec = {
  slot: [string, string]; id: number; name: string; q: string; cls: [number, string]; sub: [number, string]; inv: [string, string];
  armor?: number; stats?: Stat[]; sell?: number; level?: number; classes?: boolean; set?: boolean; durability?: number; hidden?: boolean;
  description?: string; enchant?: [string, number]; unique?: string; spell?: [number, string, string]; weapon?: [number, number, number]; bop?: boolean;
};
const SET_ITEMS: [number, string, boolean][] = [
  [16682, "Magister's Boots", true], [16683, "Magister's Bindings", false], [16684, "Magister's Gloves", true], [16685, "Magister's Belt", false],
  [16686, "Magister's Crown", true], [16687, "Magister's Leggings", false], [16688, "Magister's Robes", true], [16689, "Magister's Mantle", true],
];
const SET_EFFECTS: [string, number][] = [
  ["Set: +200 Armor.", 2], ["Set: Increases damage and healing done by magical spells and effects by up to 20.", 4],
  ["Set: Increases your chance to critically hit with spells by 1%.", 6], ["Set: Reduces the mana cost of your Arcane spells by 5%.", 8],
];
const equipped = SET_ITEMS.filter(([, , on]) => on).length;
const itemSet = {
  item_set: ref("/data/wow/item-set/181", "Magister's Regalia", 181),
  items: SET_ITEMS.map(([id, name, on]) => ({ item: ref(`/data/wow/item/${id}`, name, id), ...(on ? { is_equipped: true } : {}) })),
  effects: SET_EFFECTS.map(([display_string, required_count]) => ({ display_string, required_count, ...(required_count <= equipped ? { is_active: true } : {}) })),
  display_string: `Magister's Regalia (${equipped}/${SET_ITEMS.length})`,
};
const money = (c: number) => ({ value: c, display_strings: { header: "Sell Price:", gold: String(Math.floor(c / 10000)), silver: String(Math.floor(c / 100) % 100), copper: String(c % 100) } });
const CLOTH: [number, string] = [4, "Armor"], CLOTH_SUB: [number, string] = [1, "Cloth"], MISC_SUB: [number, string] = [0, "Miscellaneous"];

function item(s: ItemSpec) {
  const o: Record<string, unknown> = {
    item: { key: key(`/data/wow/item/${s.id}`), id: s.id }, slot: { type: s.slot[0], name: s.slot[1] }, quantity: 1, context: s.bop ? 5 : 3,
    quality: { type: s.q, name: QUAL[s.q] }, name: s.name, media: { key: key(`/data/wow/media/item/${s.id}`), id: s.id },
    item_class: ref(`/data/wow/item-class/${s.cls[0]}`, s.cls[1], s.cls[0]),
    item_subclass: ref(`/data/wow/item-class/${s.cls[0]}/item-subclass/${s.sub[0]}`, s.sub[1], s.sub[0]),
    inventory_type: { type: s.inv[0], name: s.inv[1] },
  };
  if (s.bop !== undefined) o.binding = s.bop ? { type: "ON_ACQUIRE", name: "Binds when picked up" } : { type: "ON_EQUIP", name: "Binds when equipped" };
  if (s.unique) o.unique_equipped = s.unique;
  if (s.weapon) {
    const [min, max, speed] = s.weapon, dps = (min + max) / 2 / (speed / 1000);
    o.weapon = { damage: { min_value: min, max_value: max, display_string: `${min} - ${max} Damage`, damage_class: { type: s.inv[0] === "RANGEDRIGHT" ? "SHADOW" : "PHYSICAL", name: s.inv[0] === "RANGEDRIGHT" ? "Shadow" : "Physical" } },
      attack_speed: { value: speed, display_string: `Speed ${(speed / 1000).toFixed(2)}` }, dps: { value: dps, display_string: `(${dps.toFixed(1)} damage per second)` } };
  }
  if (s.armor) o.armor = { value: s.armor, display: { display_string: `${s.armor} Armor`, color: WHITE } };
  if (s.stats) o.stats = s.stats.map(([type, name, value, equip]) => ({ type: { type, name }, value, ...(equip ? { is_equip_bonus: true } : {}), display: { display_string: `+${value} ${name}`, color: equip ? GREEN : WHITE } }));
  if (s.spell) o.spells = [{ spell: ref(`/data/wow/spell/${s.spell[0]}`, s.spell[1], s.spell[0]), description: s.spell[2] }];
  if (s.sell) o.sell_price = money(s.sell);
  const req: Record<string, unknown> = {};
  if (s.classes) req.playable_classes = { links: [ref("/data/wow/playable-class/8", "Mage", 8)], display_string: "Classes: Mage" };
  if (s.level) req.level = { value: s.level, display_string: `Requires Level ${s.level}` };
  if (Object.keys(req).length) o.requirements = req;
  if (s.set) o.set = itemSet;
  if (s.durability) o.durability = { value: s.durability, display_string: `Durability ${s.durability} / ${s.durability}` };
  if (s.enchant) o.enchantments = [{ display_string: s.enchant[0], enchantment_id: s.enchant[1], enchantment_slot: { id: 0, type: "PERMANENT" } }];
  if (s.description) o.description = s.description;
  if (s.hidden) o.is_subclass_hidden = true;
  return o;
}
const INT = (v: number): Stat => ["INTELLECT", "Intellect", v], STA = (v: number): Stat => ["STAMINA", "Stamina", v], SPI = (v: number): Stat => ["SPIRIT", "Spirit", v];
const SP = (v: number): Stat => ["SPELL_POWER", "Spell Power", v, true], CRIT = (v: number): Stat => ["CRIT_RATING", "Critical Strike", v, true];
const armorPiece = (slot: [string, string], inv: [string, string], id: number, name: string, armor: number, stats: Stat[], extra: Partial<ItemSpec> = {}): ItemSpec =>
  ({ slot, id, name, q: "RARE", cls: CLOTH, sub: CLOTH_SUB, inv, armor, stats, sell: 10000 + id % 9000, level: 55, bop: true, durability: 40, ...extra });
const items: ItemSpec[] = [
  armorPiece(["HEAD", "Head"], ["HEAD", "Head"], 16686, "Magister's Crown", 70, [INT(20), STA(10), SPI(10), SP(12)], { set: true, classes: true, level: 57, durability: 50 }),
  { slot: ["NECK", "Neck"], id: 18723, name: "Animated Chain Necklace", q: "RARE", cls: CLOTH, sub: MISC_SUB, inv: ["NECK", "Neck"], stats: [STA(7), SP(14)], sell: 20000, level: 56, bop: true, hidden: true },
  armorPiece(["SHOULDER", "Shoulders"], ["SHOULDER", "Shoulder"], 16689, "Magister's Mantle", 60, [INT(15), STA(8), SPI(8)], { set: true }),
  { slot: ["SHIRT", "Shirt"], id: 2575, name: "Red Linen Shirt", q: "COMMON", cls: [4, "Armor"], sub: MISC_SUB, inv: ["BODY", "Shirt"], sell: 25, hidden: true },
  armorPiece(["CHEST", "Chest"], ["ROBE", "Chest"], 16688, "Magister's Robes", 90, [INT(22), STA(10), SPI(10)], { set: true, enchant: ["Enchanted: +4 All Stats", 1891], durability: 80 }),
  armorPiece(["WAIST", "Waist"], ["WAIST", "Waist"], 11662, "Ban'thok Sash", 45, [INT(10), STA(10), SP(8)]),
  armorPiece(["LEGS", "Legs"], ["LEGS", "Legs"], 13170, "Skyshroud Leggings", 75, [INT(20), STA(15), SPI(10), CRIT(1)], { durability: 65 }),
  armorPiece(["FEET", "Feet"], ["FEET", "Feet"], 16682, "Magister's Boots", 50, [INT(10), STA(10), SPI(5)], { set: true, enchant: ["Enchanted: +7 Stamina", 1887] }),
  armorPiece(["WRIST", "Wrist"], ["WRIST", "Wrist"], 11766, "Flameweave Cuffs", 35, [INT(10), STA(5), SP(5)], { durability: 30 }),
  armorPiece(["HANDS", "Hands"], ["HAND", "Hands"], 16684, "Magister's Gloves", 45, [INT(10), STA(5), SPI(10)], { set: true }),
  { slot: ["FINGER_1", "Ring 1"], id: 13001, name: "Maiden's Circle", q: "RARE", cls: CLOTH, sub: MISC_SUB, inv: ["FINGER", "Finger"], stats: [INT(10), SP(10)], sell: 15000, level: 56, bop: true, hidden: true, unique: "Unique-Equipped" },
  { slot: ["FINGER_2", "Ring 2"], id: 942, name: "Freezing Band", q: "RARE", cls: CLOTH, sub: MISC_SUB, inv: ["FINGER", "Finger"], stats: [STA(5), ["FROST_RESISTANCE", "Frost Resistance", 10]], sell: 12000, level: 50, bop: false, hidden: true },
  { slot: ["TRINKET_1", "Trinket 1"], id: 12930, name: "Briarwood Reed", q: "RARE", cls: CLOTH, sub: MISC_SUB, inv: ["TRINKET", "Trinket"], sell: 18000, level: 55, bop: true, hidden: true,
    spell: [900201, "Briarwood Focus", "Equip: Increases damage and healing done by magical spells and effects by up to 20."] },
  { slot: ["TRINKET_2", "Trinket 2"], id: 11832, name: "Burst of Knowledge", q: "RARE", cls: CLOTH, sub: MISC_SUB, inv: ["TRINKET", "Trinket"], bop: true, hidden: true, unique: "Unique-Equipped",
    spell: [900202, "Knowledge Burst", "Use: Reduces the mana cost of your spells by 100 for 10 sec. (5 Min Cooldown)"], description: "Test fixture flavour text." },
  { slot: ["BACK", "Back"], id: 13386, name: "Archivist Cape", q: "RARE", cls: CLOTH, sub: CLOTH_SUB, inv: ["CLOAK", "Back"], armor: 40, stats: [INT(10), STA(5), SP(5)], sell: 14000, level: 55, bop: true, hidden: true },
  { slot: ["MAIN_HAND", "Main Hand"], id: 18534, name: "Rod of the Ogre Magi", q: "RARE", cls: [2, "Weapon"], sub: [10, "Staff"], inv: ["TWOHWEAPON", "Two-Hand"], stats: [INT(20), STA(20), SPI(10), SP(20)],
    sell: 40000, level: 56, bop: true, durability: 100, weapon: [100, 150, 3200], enchant: ["Enchanted: +30 Spell Power", 2504] },
  { slot: ["RANGED", "Ranged"], id: 13396, name: "Skul's Ghastly Touch", q: "RARE", cls: [2, "Weapon"], sub: [19, "Wand"], inv: ["RANGEDRIGHT", "Ranged"], stats: [STA(5)], sell: 16000, level: 55, bop: true, durability: 65, weapon: [50, 90, 1500] },
  { slot: ["TABARD", "Tabard"], id: 23192, name: "Tabard of the Scarlet Crusade", q: "COMMON", cls: [4, "Armor"], sub: MISC_SUB, inv: ["TABARD", "Tabard"], hidden: true },
];
const equipment = { _links: self("/equipment"), character, equipped_items: items.map(item), equipped_item_sets: [itemSet] };

// ---------- specializations (talents read from the static trees) ----------
type Tree = { spec_talent_nodes: { ranks: { rank: number; tooltip: { talent: { name: string; id: number }; spell_tooltip: { spell: { name: string; id: number }; description: string; cast_time: string } } }[] }[] };
const TREES: [number, string][] = [[237, "Arcane"], [8, "Fire"], [6, "Frost"]];
const trees = new Map<number, Tree>();
for (const [id] of TREES) trees.set(id, await Bun.file(join(DIR, `talent-tree-1112-${id}.json`)).json());
function spec(specId: number, picks: [string, number][]) {
  const name = TREES.find(([id]) => id === specId)![1];
  const talents = picks.map(([talentName, rank]) => {
    const node = trees.get(specId)!.spec_talent_nodes.find((n) => n.ranks[0]?.tooltip.talent.name === talentName);
    if (!node || rank > node.ranks.length) throw new Error(`no ${talentName} rank ${rank} in ${name}`);
    const t = node.ranks[rank - 1].tooltip;
    return { talent: { name: t.talent.name, id: t.talent.id }, spell_tooltip: { spell: { name: t.spell_tooltip.spell.name, id: t.spell_tooltip.spell.id }, description: t.spell_tooltip.description, cast_time: t.spell_tooltip.cast_time }, talent_rank: rank };
  });
  return { specialization: ref(`/data/wow/playable-specialization/${specId}`, name, specId), talents, specialization_name: name, spent_points: picks.reduce((a, [, r]) => a + r, 0) };
}
const specializations = {
  _links: self("/specializations"), character,
  specialization_groups: [
    { is_active: true, specializations: [
      spec(237, [["Arcane Concentration", 5], ["Arcane Subtlety", 2], ["Arcane Impact", 3], ["Arcane Meditation", 3], ["Arcane Mind", 5], ["Arcane Resilience", 3]]),
      spec(8, [["Incineration", 5], ["Ignite", 5], ["Impact", 3], ["Improved Scorch", 3], ["Master of Elements", 3], ["Critical Mass", 3], ["Fire Power", 3], ["Pyroblast", 1], ["Blast Wave", 1], ["Burning Soul", 2], ["Combustion", 1]]),
    ] },
    { is_active: false, specializations: [ // spends nothing in Arcane, so Arcane is absent here (the page still draws it)
      spec(8, [["Incineration", 5], ["Improved Fire Blast", 2], ["Impact", 3], ["Pyroblast", 1]]),
      spec(6, [["Improved Frostbolt", 5], ["Ice Shards", 5], ["Frostbite", 3], ["Improved Frost Nova", 2], ["Permafrost", 3], ["Frost Channeling", 3], ["Improved Blizzard", 3],
        ["Arctic Reach", 2], ["Ice Block", 1], ["Shatter", 3], ["Improved Cone of Cold", 3], ["Cold Snap", 1], ["Winter's Chill", 5], ["Ice Barrier", 1]]),
    ] },
  ],
};

// ---------- statistics (round invented numbers) ----------
const rating = (value: number, rating_normalized = 0, rating_bonus = 0) => ({ rating_bonus, value, rating_normalized });
const be = (base: number, effective = base) => ({ base, effective });
const statistics = {
  _links: self("/statistics"),
  health: 4000, power: 6000, power_type: ref("/data/wow/power-type/0", "Mana", 0), speed: rating(0),
  strength: be(30), agility: be(40), intellect: be(120, 300), stamina: be(50, 200),
  melee_crit: rating(5), melee_haste: rating(0), mastery: rating(0), bonus_armor: 200, lifesteal: rating(0),
  versatility: 0, versatility_damage_done_bonus: 0, versatility_healing_done_bonus: 0, versatility_damage_taken_bonus: 0, avoidance: rating(0),
  attack_power: 20, main_hand_damage_min: 100, main_hand_damage_max: 150, main_hand_speed: 3.2, main_hand_dps: 40, off_hand_damage_min: 0, off_hand_damage_max: 0,
  off_hand_speed: 2, off_hand_dps: 0, spell_power: 400, spell_penetration: 0, spell_crit: rating(10, 20, 2), mana_regen: 100, mana_regen_combat: 30,
  armor: be(100, 900), dodge: rating(3), parry: rating(0), block: rating(0), ranged_crit: rating(5), ranged_haste: rating(0), spell_haste: rating(0),
  spirit: be(120, 180), defense: be(300), fire_resistance: be(0, 10), shadow_resistance: be(10), nature_resistance: be(0), arcane_resistance: be(0, 5),
  frost_resistance: be(0, 20), movement_speed: 100, ranged_attack_power: 0, ranged_damage_min: 50, ranged_damage_max: 90, expertise: 0, off_hand_expertise: 0,
  armor_penetration: 0, spell_healing: 400, melee_hit: rating(0), off_hand_hit: rating(0), ranged_hit: rating(0), spell_hit: rating(2, 20, 2),
  character,
};

// ---------- professions ----------
const recipes = (list: [number, string][]) => list.map(([id, name]) => ({ key: key(`/data/wow/recipe/${id}`), name, id }));
const prof = (id: number, name: string, tierId: number, skill: number, max: number, known: [number, string][]) =>
  ({ profession: ref(`/data/wow/profession/${id}`, name, id), tiers: [{ skill_points: skill, max_skill_points: max, tier: { name, id: tierId }, known_recipes: recipes(known) }] });
const professions = {
  _links: self("/professions"), character,
  primaries: [
    prof(197, "Tailoring", 2950, 280, 300, [[900301, "Bolt of Runecloth"], [900302, "Runecloth Bag"], [900303, "Runecloth Robe"], [900304, "Frostweave Gloves"], [900305, "Mooncloth"], [900306, "Felcloth Hood"]]),
    prof(333, "Enchanting", 2951, 225, 300, [[900311, "Enchant Bracer - Lesser Intellect"], [900312, "Enchant Chest - Greater Mana"], [900313, "Lesser Magic Wand"]]),
  ],
  secondaries: [prof(356, "Fishing", 2943, 150, 225, [[900321, "Fishing Basics"]])],
};

// ---------- pvp, collections, reputations, achievements, misc ----------
const pvp = { _links: self("/pvp-summary"), pvp_map_statistics: [{ world_map: { name: "Warsong Gulch", id: 489 }, match_statistics: { played: 4, won: 3, lost: 1 } }], honorable_kills: 250, character, pvp_rank: 0 };
const PETS: [number, string][] = [[901, "Black Tabby Cat"], [902, "Prairie Dog"], [903, "Mechanical Squirrel"], [904, "Hyacinth Macaw"]];
const pets = { _links: self("/collections/pets"), pets: PETS.map(([sid, name], i) => ({ species: ref(`/data/wow/pet/${sid}`, name, sid), level: 1, quality: { type: "COMMON", name: "Common" },
  stats: { breed_id: 0, health: 100, power: 0, speed: 0 }, creature_display: { key: key(`/data/wow/media/creature-display/${950 + i}`), id: 950 + i }, id: 900101 + i })), unlocked_battle_pet_slots: 0 };
const mounts = { _links: self("/collections/mounts"), mounts: [[66, "Red Skeletal Horse"], [67, "Blue Skeletal Horse"]].map(([id, name]) => ({ mount: ref(`/data/wow/mount/${id}`, name as string, id as number), is_useable: true })) };
const REPS: [number, string, number, number, number, string][] = [ // faction, name, tier, value, max, standing
  [68, "Undercity", 6, 6000, 21000, "Revered"], [529, "Argent Dawn", 5, 3000, 12000, "Honored"], [76, "Orgrimmar", 5, 1000, 12000, "Honored"],
  [609, "Cenarion Circle", 4, 2000, 6000, "Friendly"], [530, "Darkspear Trolls", 4, 500, 6000, "Friendly"], [81, "Thunder Bluff", 4, 0, 6000, "Friendly"],
  [59, "Thorium Brotherhood", 3, 1500, 3000, "Neutral"], [749, "Hydraxian Waterlords", 3, 0, 3000, "Neutral"],
];
const reputations = { _links: self("/reputations"), character, reputations: REPS.map(([id, name, tier, value, max, standing]) => ({ faction: ref(`/data/wow/reputation-faction/${id}`, name, id), standing: { raw: tier * 3000 + value, value, max, tier, name: standing } })) };
const ACH: [number, string, number][] = [[900401, "Novice Mage", 1796000000000], [900402, "Explorer of the Barrens", 1796400000000], [900403, "Warsong Gulch Veteran", 1796800000000], [900404, "Into the Barrow Deeps", 0]];
const achRef = (id: number, name: string) => ref(`/data/wow/achievement/${id}`, name, id);
const achievements = {
  _links: self("/achievements"), total_quantity: 3, total_points: 5,
  achievements: ACH.map(([id, name, at], i) => ({ id, achievement: achRef(id, name), criteria: { id: 900500 + i, amount: at ? 1 : 0, is_completed: !!at, ...(i === 3 ? { child_criteria: [{ id: 900510, amount: 0, is_completed: false }] } : {}) }, ...(at ? { completed_timestamp: at } : {}) })),
  category_progress: [["Dungeons", 900601, 1], ["Player vs. Player", 900602, 1], ["Exploration", 900603, 1]].map(([name, id, quantity]) => ({ category: ref(`/data/wow/achievement-category/${id}`, name as string, id as number), quantity, points: 0 })),
  recent_events: ACH.filter(([, , at]) => at).reverse().map(([id, name, at]) => ({ achievement: achRef(id, name), timestamp: at })),
  character, statistics: { href: `${API}/profile/wow/character/${SLUG}/achievements/statistics?namespace=${P}` },
};
const render = (k: string, ext: string) => ({ key: k, value: `https://render.worldofwarcraft.com/forever-us/character/1234/56/1000001-${k}.${ext}` });
const media = { _links: self("/character-media"), character, assets: [render("main-raw", "png"), render("main-sd-raw", "png"), render("avatar", "jpg"), render("avatar-sd", "jpg")] };

// ---------- Warcraft Logs zone response (thinned; three Forever raid zones, round numbers) ----------
const ZONES: { id: number; size: number; enc: [number, string, number, number][] }[] = [ // encounter id, name, kills, best parse
  { id: 3001, size: 40, enc: [[251084, "Onyxia", 3, 50]] },
  { id: 3002, size: 20, enc: [[3337, "Bandalar, Summit Guardian", 5, 70], [3338, "Old Gloomlurker", 2, 40], [3349, "The Wild King", 0, 0]] },
  { id: 3003, size: 10, enc: [[3483, "Well of Sorrow", 1, 30], [3488, "Umbrinoth", 0, 0]] },
];
const wclChar: Record<string, unknown> = { id: 100000001, name: "Testy Testerson", classID: 8 };
for (const z of ZONES) for (const metric of ["dps", "hps"] as const) {
  const killed = z.enc.filter(([, , k]) => k > 0);
  const avg = killed.length ? Math.round(killed.reduce((a, [, , , p]) => a + p, 0) / killed.length / (metric === "hps" ? 2 : 1)) : null;
  wclChar[`z${z.id}_${metric}`] = {
    bestPerformanceAverage: avg, medianPerformanceAverage: avg && avg - 10, difficulty: 3, metric, partition: -1, zone: z.id, size: z.size,
    allStars: metric === "dps" ? [{ partition: 1, spec: "Fire", points: 100, possiblePoints: 120 * z.enc.length, rank: 4000, regionRank: 1000, serverRank: 100, rankPercent: avg, total: 9000, rankTooltip: null }] : [],
    rankings: z.enc.map(([id, name, kills, best]) => {
      const pct = kills ? (metric === "hps" ? best / 2 : best) : null;
      return { encounter: { id, name }, rankPercent: pct, medianPercent: pct && pct - 10, lockedIn: true, totalKills: kills, fastestKill: kills ? 300000 : 0,
        allStars: { points: kills ? 50 : 0, possiblePoints: 120, partition: 1, rank: kills ? 4000 : "-", regionRank: kills ? 1000 : "-", serverRank: kills ? 100 : "-", rankPercent: pct ?? "-", total: kills ? 9000 : 0 },
        spec: kills ? "Fire" : null, bestSpec: kills ? "Fire" : null, bestAmount: kills ? (metric === "hps" ? 100 : 500) : 0, rankTooltip: null,
        ...(kills ? { bestRank: { rank_id: 8000000 + id, class: 8, spec: 2, per_second_amount: metric === "hps" ? 100 : 500, ilvl: 60, fight_metadata: 200000 + id } } : {}) };
    }),
  };
}
const DAY = 86_400_000, T = Date.UTC(2026, 11, 20, 2); // newest report, Sunday 2026-12-20 02:00 UTC
const code = (i: number) => `FxTestReport${String(i).padStart(4, "0")}`;
const REPORTS: [number, string, { id: number; name: string } | null, [number, number][]][] = [ // day offset, title, zone, fights [encounter, minute]
  [0, "Barrow Deeps clear", { id: 3003, name: "The Barrow Deeps" }, [[3483, 10], [0, 20], [3488, 30]]],
  [1, "Hyjal", { id: 3002, name: "Hyjal Summit" }, [[3337, 15], [3338, 45]]],
  [3, "Ony", { id: 3001, name: "Onyxia's Lair" }, [[251084, 5]]],
  [4, "Dungeon night", { id: 3000, name: "Dungeons" }, [[10329, 1], [10239, 30]]],
  [8, "Hyjal", { id: 3002, name: "Hyjal Summit" }, [[3337, 20], [3349, 50]]],
  [10, "Ony", { id: 3001, name: "Onyxia's Lair" }, [[251084, 8]]],
  [12, "Unlisted", null, []],
  [15, "Hyjal", { id: 3002, name: "Hyjal Summit" }, [[3337, 25]]],
];
wclChar.recentReports = { data: REPORTS.map(([d, title, zone, fights], i) => ({ code: code(i + 1), title, startTime: T - d * DAY, zone, fights: fights.map(([encounterID, min]) => ({ encounterID, startTime: min * 60_000 })) })) };

await Promise.all([
  write("profile", profile), write("equipment", equipment), write("specializations", specializations), write("statistics", statistics),
  write("character-media", media), write("professions", professions), write("pvp-summary", pvp),
  write("encounters_raids", { _links: self("/encounters/raids"), character }), write("reputations", reputations), write("achievements", achievements),
  write("collections_mounts", mounts), write("collections_pets", pets), write("titles", { _links: self("/titles"), character }),
  write("wcl-zone", { data: { characterData: { character: wclChar } } }),
]);
console.log("wrote candidate fixtures to", DIR);
