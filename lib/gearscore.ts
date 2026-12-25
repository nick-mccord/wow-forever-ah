// GearScore as defined by the TacoTip addon's GearScore module for Classic/TBC/WotLK (github.com/anzz1/TacoTip, by
// anzz1), itself based on GearScoreLite by Mirrikat45. This is an original TypeScript implementation of that formula;
// the numeric weights come from TacoTip's gearscore.lua at commit 99cb7f2e12be7628529715f7e73e293919722309 (read
// 2026-12-22): the slot modifiers (GS_ItemTypes), formula tables A/B/C, scale 1.8618 and the rarity factors. Rules
// implemented to match it: shirt and tabard excluded, off-hand halved only when a two-hander sits in the main hand
// (Titan's Grip), hunter weapon/ranged weights. Credited in the README.
// It is an addon convention, not a Blizzard number: Forever's item levels run higher than Classic Era's, so the
// absolute value is only comparable between Forever characters scored the same way. Pure; no I/O.

/** Blizzard inventory_type.type -> TacoTip slot modifier (INVTYPE_* without the prefix; TWOHWEAPON = 2HWEAPON). */
export const SLOT_MOD: Record<string, number> = {
  RELIC: 0.3164, TRINKET: 0.5625, TWOHWEAPON: 2.0, WEAPONMAINHAND: 1.0, WEAPONOFFHAND: 1.0, RANGED: 0.3164,
  THROWN: 0.3164, RANGEDRIGHT: 0.3164, SHIELD: 1.0, WEAPON: 1.0, HOLDABLE: 1.0, HEAD: 1.0, NECK: 0.5625,
  SHOULDER: 0.75, CHEST: 1.0, ROBE: 1.0, WAIST: 0.75, LEGS: 1.0, FEET: 0.75, WRIST: 0.5625, HAND: 0.75,
  FINGER: 0.5625, CLOAK: 0.5625, BODY: 0,
};
type AB = { A: number; B: number };
const FORMULA: Record<"A" | "B" | "C", Partial<Record<number, AB>>> = {
  A: { 4: { A: 91.45, B: 0.65 }, 3: { A: 81.375, B: 0.8125 }, 2: { A: 73.0, B: 1.0 } },
  B: { 4: { A: 26.0, B: 1.2 }, 3: { A: 0.75, B: 1.8 }, 2: { A: 8.0, B: 2.0 }, 1: { A: 0.0, B: 2.25 } },
  C: { 4: { A: 0.25, B: 1.6275 } },
};
const SCALE = 1.8618;

/** One item's score: TT_GS:GetItemScore. quality uses Blizzard's 0 poor .. 5 legendary, 7 heirloom. */
export function itemScore(quality: number, itemLevel: number, invType: string): number {
  const mod = SLOT_MOD[invType];
  if (mod == null || !Number.isFinite(itemLevel)) return 0;
  let rarity = quality, ilvl = itemLevel, qscale = 1;
  if (rarity === 5) { qscale = 1.3; rarity = 4; }
  else if (rarity === 1 || rarity === 0) { qscale = 0.005; rarity = 2; }
  else if (rarity === 7) { rarity = 3; ilvl = 187.05; }
  const table = ilvl < 100 && rarity === 4 ? FORMULA.C
    : ilvl < 168 && rarity === 4 ? FORMULA.B
    : ilvl < 148 && rarity === 3 ? FORMULA.B
    : ilvl < 138 && rarity === 2 ? FORMULA.B
    : ilvl <= 120 ? FORMULA.B : FORMULA.A;
  const f = table[rarity];
  if (rarity < 2 || rarity > 4 || !f) return 0;
  return Math.max(0, Math.floor(((ilvl - f.A) / f.B) * mod * SCALE * qscale));
}

export type GsItem = { slot: string; quality: number; itemLevel: number | null; invType: string };
export type GearScore = { score: number; scored: number; slots: number; unknown: string[] };

const EXCLUDED = new Set(["SHIRT", "TABARD"]);

/** Whole character: TT_GS:GetScore. Items without a known level score 0 and are listed in `unknown`, so a partial
 *  score is never passed off as complete. `isHunter` applies TacoTip's hunter weights (melee x0.3164, ranged x5.3224). */
export function gearScore(items: GsItem[], isHunter = false): GearScore {
  const counted = items.filter((i) => !EXCLUDED.has(i.slot));
  const main = counted.find((i) => i.slot === "MAIN_HAND"), off = counted.find((i) => i.slot === "OFF_HAND");
  const titanGrip = main && off && (main.invType === "TWOHWEAPON" || off.invType === "TWOHWEAPON") ? 0.5 : 1;
  let score = 0;
  const unknown: string[] = [];
  for (const i of counted) {
    if (i.itemLevel == null) { unknown.push(i.slot); continue; }
    let s = itemScore(i.quality, i.itemLevel, i.invType);
    if (isHunter && i.slot === "MAIN_HAND") s *= 0.3164;
    if (isHunter && i.slot === "OFF_HAND") s *= 0.3164;
    if (isHunter && i.slot === "RANGED") s *= 5.3224;
    if (i.slot === "MAIN_HAND" || i.slot === "OFF_HAND") s *= titanGrip;
    score += s;
  }
  return { score: Math.floor(score), scored: counted.length - unknown.length, slots: counted.length, unknown };
}
