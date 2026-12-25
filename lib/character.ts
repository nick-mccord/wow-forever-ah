// Candidate scouting: one WoW: Forever character from the Blizzard Profile API (namespace profile-forever-us),
// mapped to the compact shape web/pages/candidate.js renders. Forever is realmless: a character's address is
// the lowercase "{name}-{surname}" slug (verified 2026-12-22). Pure apart from fetchCandidate's injected getter.

export const NS_PROFILE = "profile-forever-us";

// Lowercase letters, Latin-1 and Latin Extended-A (accented names), minus × and ÷. Name and surname, one hyphen.
const PART = "[a-z\\u00df-\\u00f6\\u00f8-\\u00ff\\u0100-\\u017f]{2,24}";
const SLUG = new RegExp(`^${PART}-${PART}$`);

/** "Testy Testerson" / "testy-testerson" -> "testy-testerson"; null for anything else. The result
 *  can contain only letters and one hyphen, so it can never add a path segment, query or fragment upstream. */
export function normalizeSlug(input: string): string | null {
  if (typeof input !== "string" || input.length > 60) return null;
  const s = input.trim().toLowerCase().replace(/\s+/g, "-");
  return SLUG.test(s) ? s : null;
}

/** Character render images: https on render.worldofwarcraft.com only, default port, no credentials. */
export function isRenderUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === "render.worldofwarcraft.com" && u.port === "" && !u.username && !u.password;
  } catch { return false; }
}

/** Item and spell icon images: a render URL whose path is /{namespace}/icons/{size}/{name}.jpg, nothing else. */
export function isIconUrl(url: string): boolean {
  if (!isRenderUrl(url)) return false;
  const u = new URL(url);
  return !u.search && !u.hash && /^\/[a-z0-9-]{1,40}\/icons\/\d{1,3}\/[a-z0-9_-]{1,80}\.jpg$/i.test(u.pathname);
}

/** Every profile sub-resource the page uses. /talents and /hunter-pets 404 on Forever; talents live in /specializations. */
export const CHARACTER_SECTIONS = [
  { key: "profile", path: "" },
  { key: "equipment", path: "/equipment" },
  { key: "specializations", path: "/specializations" },
  { key: "statistics", path: "/statistics" },
  { key: "media", path: "/character-media" },
  { key: "professions", path: "/professions" },
  { key: "pvp", path: "/pvp-summary" },
  { key: "reputations", path: "/reputations" },
  { key: "achievements", path: "/achievements" },
  { key: "mounts", path: "/collections/mounts" },
  { key: "pets", path: "/collections/pets" },
  { key: "titles", path: "/titles" },
] as const;
export type SectionKey = (typeof CHARACTER_SECTIONS)[number]["key"];
export type Raw = Partial<Record<SectionKey, { status: number; body: unknown }>>;
export type Getter = (path: string) => Promise<{ status: number; body: unknown }>;

/** Profile first (a 404 means unknown, under level 10, or never logged out since launch), then the rest in parallel. */
export async function fetchCandidate(slug: string, get: Getter): Promise<{ kind: "not-found" } | { kind: "ok"; raw: Raw }> {
  if (normalizeSlug(slug) !== slug) throw new Error("invalid character slug");
  const base = `/profile/wow/character/${encodeURIComponent(slug)}`;
  const profile = await get(base);
  if (profile.status === 404) return { kind: "not-found" };
  if (profile.status !== 200) throw new Error(`profile: HTTP ${profile.status}`);
  const raw: Raw = { profile };
  const rest = CHARACTER_SECTIONS.filter((s) => s.key !== "profile");
  const got = await Promise.all(rest.map((s) => get(base + s.path).catch(() => ({ status: 0, body: null }))));
  rest.forEach((s, i) => { raw[s.key] = got[i]; });
  return { kind: "ok", raw };
}

// ---------- Mapping ----------
type J = Record<string, any>; // Blizzard JSON; every access below tolerates a missing field
const QUALITY: Record<string, number> = { POOR: 0, COMMON: 1, UNCOMMON: 2, RARE: 3, EPIC: 4, LEGENDARY: 5, ARTIFACT: 6, HEIRLOOM: 7 };
const NO_ILVL = new Set(["SHIRT", "TABARD"]);
const iso = (ms: unknown) => (typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : null);
const humanize = (k: string) => k.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const fmtNum = (v: number) => (Number.isInteger(v) ? String(v) : String(+v.toFixed(2)));

import { gearScore } from "./gearscore";
import type { Level, LevelSource } from "./item-level";
import type { TalentTree } from "./talents";

export type TalentGroupLayout = { active: boolean; split: string; trees: TalentTree[] };
export type ItemInfo = { itemLevel: number | null; known: boolean } | null;

export type Candidate = ReturnType<typeof mapCandidate>;

/** Raw section responses -> page shape. `itemInfo` supplies item level and "the app has an item page for it". */
export function mapCandidate(slug: string, raw: Raw, itemInfo: (id: number) => ItemInfo) {
  const ok = (k: SectionKey): J | null => (raw[k]?.status === 200 && raw[k]!.body && typeof raw[k]!.body === "object" ? (raw[k]!.body as J) : null);
  const missing = CHARACTER_SECTIONS.filter((s) => s.key !== "profile" && !ok(s.key)).map((s) => s.key);
  const p = ok("profile") ?? {};

  const profile = {
    id: p.id ?? null, name: p.name ?? slug, surname: p.surname ?? null, level: p.level ?? null,
    race: p.race?.name ?? null, raceId: p.race?.id ?? null, className: p.character_class?.name ?? null, classId: p.character_class?.id ?? null,
    gender: p.gender?.name ?? null, faction: p.faction?.name ?? null, ruleset: p.ruleset?.name ?? null,
    guild: p.guild ? { name: p.guild.name ?? null, slug: p.guild.slug ?? null } : null,
    achievementPoints: p.achievement_points ?? null, lastLogin: iso(p.last_login_timestamp),
    activeTitle: p.active_title?.display_string ?? p.active_title?.name ?? null,
  };

  const media = ((ok("media")?.assets ?? []) as J[]).filter((a) => typeof a.key === "string" && typeof a.value === "string" && isRenderUrl(a.value))
    .map((a) => ({ key: a.key as string, url: a.value as string }));

  const equipment = ((ok("equipment")?.equipped_items ?? []) as J[]).map((e) => {
    const id = Number(e.item?.id) || 0;
    const info = itemInfo(id);
    const appLevel: number | null = e.level?.value ?? info?.itemLevel ?? null;
    return {
      slot: e.slot?.type ?? "", slotName: e.slot?.name ?? "", id, name: e.name ?? `item ${id}`,
      quality: QUALITY[e.quality?.type] ?? 1, itemClass: e.item_class?.name ?? null, subclass: e.is_subclass_hidden ? null : e.item_subclass?.name ?? null,
      invType: e.inventory_type?.type ?? "", invName: e.inventory_type?.name ?? null,
      binding: e.binding?.name ?? null, unique: e.unique_equipped ?? null, armor: e.armor?.value ?? null,
      stats: ((e.stats ?? []) as J[]).map((s) => ({ text: s.display?.display_string ?? `${s.value} ${s.type?.name ?? ""}`, equip: !!s.is_equip_bonus })),
      spells: ((e.spells ?? []) as J[]).map((s) => s.description).filter(Boolean) as string[],
      enchants: ((e.enchantments ?? []) as J[]).map((x) => x.display_string).filter(Boolean) as string[],
      set: e.set?.display_string ?? null,
      setItems: ((e.set?.items ?? []) as J[]).map((x) => ({ name: x.item?.name ?? "?", equipped: !!x.is_equipped })),
      setEffects: ((e.set?.effects ?? []) as J[]).map((x) => ({ text: (x.display_string ?? "") as string, active: !!x.is_active })).filter((x) => x.text),
      durability: e.durability?.display_string ?? null,
      requires: [e.requirements?.playable_classes?.display_string, e.requirements?.level?.display_string, e.requirements?.skill?.display_string].filter(Boolean) as string[],
      description: e.description ?? null,
      weapon: e.weapon ? { damage: e.weapon.damage?.display_string ?? null, speed: e.weapon.attack_speed?.display_string ?? null, dps: e.weapon.dps?.display_string ?? null } : null,
      itemLevel: appLevel, levelSource: (appLevel != null ? "app" : null) as LevelSource | null, known: info?.known ?? false,
    };
  });

  const talents = ((ok("specializations")?.specialization_groups ?? []) as J[]).map((g) => {
    const trees = ((g.specializations ?? []) as J[]).map((t) => ({
      name: t.specialization_name ?? t.specialization?.name ?? "?", specId: Number(t.specialization?.id) || null, points: t.spent_points ?? 0,
      talents: ((t.talents ?? []) as J[]).map((x) => ({ id: Number(x.talent?.id) || null, name: x.talent?.name ?? x.spell_tooltip?.spell?.name ?? "?", rank: x.talent_rank ?? 0,
        spellId: x.spell_tooltip?.spell?.id ?? null, description: x.spell_tooltip?.description ?? "" })),
    }));
    return { active: !!g.is_active, trees, split: trees.map((t) => t.points).join("/") };
  });

  // Every field of /statistics, in Blizzard's order. {base, effective} -> effective (base); {value, rating_*} -> percent (rating).
  const st = ok("statistics") ?? {};
  const stats = Object.entries(st).filter(([k]) => k !== "_links" && k !== "character").map(([key, v]) => {
    let value: string, detail: string | null = null;
    if (typeof v === "number") value = fmtNum(v);
    else if (v && typeof v === "object" && "effective" in v) { value = fmtNum((v as J).effective); if ((v as J).base !== (v as J).effective) detail = `base ${fmtNum((v as J).base)}`; }
    else if (v && typeof v === "object" && "value" in v) { value = `${fmtNum((v as J).value)}%`; if ((v as J).rating_normalized) detail = `rating ${fmtNum((v as J).rating_normalized)}`; }
    else if (v && typeof v === "object" && "name" in v) value = String((v as J).name);
    else value = typeof v === "string" ? v : JSON.stringify(v);
    return { key, label: humanize(key), value, detail };
  });

  const pr = ok("professions") ?? {};
  const prof = (list: J[] = []) => list.map((x) => {
    const tiers = ((x.tiers ?? []) as J[]).map((t) => ({ name: t.tier?.name ?? "", skill: t.skill_points ?? 0, max: t.max_skill_points ?? 0 }));
    const top = tiers[0] ?? { skill: x.skill_points ?? 0, max: x.max_skill_points ?? 0 };
    return { name: x.profession?.name ?? "?", skill: top.skill, max: top.max, tiers };
  });
  const professions = { primary: prof(pr.primaries), secondary: prof(pr.secondaries) };

  const pv = ok("pvp") ?? {};
  const pvp = {
    honorableKills: pv.honorable_kills ?? null, rank: pv.pvp_rank ?? null,
    maps: ((pv.pvp_map_statistics ?? []) as J[]).map((m) => ({ name: m.world_map?.name ?? "?", played: m.match_statistics?.played ?? 0, won: m.match_statistics?.won ?? 0, lost: m.match_statistics?.lost ?? 0 })),
  };

  const reputations = ((ok("reputations")?.reputations ?? []) as J[]).map((r) => ({
    name: r.faction?.name ?? "?", standing: r.standing?.name ?? "?", tier: r.standing?.tier ?? 0, value: r.standing?.value ?? 0, max: r.standing?.max ?? 0,
  })).sort((a, b) => b.tier - a.tier || b.value - a.value);

  const ach = ok("achievements") ?? {};
  const achievements = {
    points: ach.total_points ?? profile.achievementPoints, completed: ach.total_quantity ?? null,
    recent: ((ach.recent_events ?? []) as J[]).slice(0, 10).map((e) => ({ name: e.achievement?.name ?? "?", id: e.achievement?.id ?? null, at: iso(e.timestamp) })),
  };
  const mountList = ((ok("mounts")?.mounts ?? []) as J[]).map((m) => m.mount?.name).filter(Boolean) as string[];
  const petList = (ok("pets")?.pets ?? []) as J[];
  const titles = ((ok("titles")?.titles ?? []) as J[]).map((t) => t.name).filter(Boolean) as string[];

  return {
    slug, profile, media, equipment, itemLevel: summarizeGear(equipment, profile.className === "Hunter"), talents, talentTrees: null as TalentGroupLayout[] | null, stats, professions, pvp, reputations, achievements,
    mounts: { count: mountList.length, names: mountList }, pets: { count: petList.length, names: petList.map((x) => x.species?.name).filter(Boolean) as string[] },
    titles, missing,
  };
}

type GearItem = { slot: string; quality: number; invType: string; itemLevel: number | null };
/** Average item level and GearScore over the slots that count (everything but shirt and tabard). `known` < `slots`
 *  means some levels are unknown: the average covers only the known ones and the GearScore scores those as 0. */
export function summarizeGear(items: GearItem[], isHunter: boolean) {
  const counted = items.filter((e) => !NO_ILVL.has(e.slot));
  const lv = counted.filter((e) => e.itemLevel != null);
  const gs = gearScore(items, isHunter);
  return { avg: lv.length ? Math.round((lv.reduce((a, e) => a + e.itemLevel!, 0) / lv.length) * 10) / 10 : null, known: lv.length, slots: counted.length, gearScore: gs.score, unknownSlots: gs.unknown };
}

/** Apply resolved item levels (lib/item-level.ts) to a mapped candidate and recompute the summary. Mutates `c`. */
export function applyItemLevels(c: Candidate, levels: Map<number, Level>): Candidate {
  for (const e of c.equipment) {
    if (e.itemLevel != null) continue;
    const l = levels.get(e.id);
    if (l) { e.itemLevel = l.level; e.levelSource = l.source; }
  }
  c.itemLevel = summarizeGear(c.equipment, c.profile.className === "Hunter");
  return c;
}
