// Candidate scouting page: slug validation, Blizzard profile mapping (fixtures are synthetic profile-forever-us
// responses for a made-up character, testy-testerson, in the shape of real ones), the render-host allowlist and the fetch fan-out.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CHARACTER_SECTIONS, fetchCandidate, isRenderUrl, mapCandidate, normalizeSlug, type Raw } from "../lib/character";

const FX = join(import.meta.dir, "fixtures", "candidate");
const fx = async (name: string) => Bun.file(join(FX, `${name}.json`)).json();
async function rawAll(): Promise<Raw> {
  const raw: Raw = {};
  for (const s of CHARACTER_SECTIONS) {
    const file = s.path ? s.path.slice(1).replace("/", "_") : "profile";
    raw[s.key] = { status: 200, body: await fx(file) };
  }
  return raw;
}

describe("normalizeSlug", () => {
  test("accepts a display name or a slug", () => {
    expect(normalizeSlug("Testy Testerson")).toBe("testy-testerson");
    expect(normalizeSlug("  testy-testerson ")).toBe("testy-testerson");
    expect(normalizeSlug("TESTY   TESTERSON")).toBe("testy-testerson");
    expect(normalizeSlug("Ãrwen Läufer")).toBe("ãrwen-läufer");
  });
  test("rejects anything that could change the upstream path", () => {
    for (const bad of ["../x", "a%2Fb", "a/b-c", "a-b/../c", "testy", "a-b-c", "", "x".repeat(30) + "-y", "a?b-c", "abc-de#f", "abc-def\u0000", "ab c-de", "ab-cd;", "ab-c\u00d7d", "1abc-def"])
      expect(normalizeSlug(bad)).toBeNull();
  });
  test("non-strings are rejected", () => {
    expect(normalizeSlug(undefined as unknown as string)).toBeNull();
    expect(normalizeSlug(42 as unknown as string)).toBeNull();
  });
});

describe("isRenderUrl", () => {
  test("only https render.worldofwarcraft.com images", () => {
    expect(isRenderUrl("https://render.worldofwarcraft.com/forever-us/character/1234/56/1000001-avatar.jpg")).toBe(true);
    expect(isRenderUrl("http://render.worldofwarcraft.com/forever-us/a.jpg")).toBe(false);
    expect(isRenderUrl("https://render.worldofwarcraft.com.evil.example/a.jpg")).toBe(false);
    expect(isRenderUrl("https://evil.example/render.worldofwarcraft.com/a.jpg")).toBe(false);
    expect(isRenderUrl("https://user@render.worldofwarcraft.com/a.jpg")).toBe(false);
    expect(isRenderUrl("https://render.worldofwarcraft.com:8443/a.jpg")).toBe(false);
    expect(isRenderUrl("not a url")).toBe(false);
  });
});

describe("mapCandidate", () => {
  test("profile header", async () => {
    const c = mapCandidate("testy-testerson", await rawAll(), () => null);
    expect(c.profile).toMatchObject({ name: "Testy", surname: "Testerson", level: 60, race: "Undead", className: "Mage", classId: 8, faction: "Horde", ruleset: "PvP", achievementPoints: 5 });
    expect(c.profile.guild).toEqual({ name: "test guild", slug: "test-guild" });
    expect(c.profile.lastLogin).toBe(new Date((await fx("profile")).last_login_timestamp).toISOString());
    expect(c.media.map((m) => m.key).sort()).toEqual(["avatar", "avatar-sd", "main-raw", "main-sd-raw"]);
    expect(c.missing).toEqual([]);
  });

  test("equipment by slot with quality, enchants, set and item level", async () => {
    const c = mapCandidate("testy-testerson", await rawAll(), (id) => (id === 16686 ? { itemLevel: 61, known: true } : null));
    expect(c.equipment).toHaveLength(18);
    const head = c.equipment.find((e) => e.slot === "HEAD")!;
    expect(head).toMatchObject({ id: 16686, name: "Magister's Crown", quality: 3, itemLevel: 61, known: true, set: "Magister's Regalia (5/8)" });
    expect(head.stats.map((s) => s.text)).toContain("+20 Intellect");
    expect(head.stats.find((s) => s.text === "+12 Spell Power")?.equip).toBe(true);
    expect(c.equipment.find((e) => e.slot === "MAIN_HAND")!.enchants).toEqual(["Enchanted: +30 Spell Power"]);
    expect(c.equipment.find((e) => e.slot === "SHIRT")!.quality).toBe(1);
    expect(c.itemLevel).toMatchObject({ avg: 61, known: 1, slots: 16 }); // shirt and tabard never count
    expect(head).toMatchObject({ invType: "HEAD", levelSource: "app", setItems: expect.arrayContaining([{ name: "Magister's Crown", equipped: true }]) });
    expect(head.setEffects).toHaveLength(4);
    expect(c.equipment.find((e) => e.slot === "FINGER_1")!.unique).toBe("Unique-Equipped");
    expect(c.equipment.find((e) => e.slot === "NECK")!.requires).toEqual(["Requires Level 56"]);
  });

  test("talents: both groups, points per tree, active flag", async () => {
    const c = mapCandidate("testy-testerson", await rawAll(), () => null);
    expect(c.talents).toHaveLength(2);
    const active = c.talents.find((g) => g.active)!;
    expect(active.trees.map((t) => `${t.name}:${t.points}`)).toEqual(["Arcane:21", "Fire:30"]);
    expect(active.split).toBe("21/30");
    expect(active.trees[0].talents[0]).toMatchObject({ id: 135340, name: "Arcane Concentration", rank: 5, spellId: 11213 });
    expect(active.trees[0].specId).toBe(237);
  });

  test("statistics: every field is kept", async () => {
    const raw = await rawAll();
    const c = mapCandidate("testy-testerson", raw, () => null);
    const src = raw.statistics!.body as Record<string, unknown>;
    const fields = Object.keys(src).filter((k) => k !== "_links" && k !== "character");
    expect(c.stats.map((s) => s.key).sort()).toEqual(fields.sort());
    const { intellect, spell_crit } = src as { intellect: { base: number; effective: number }; spell_crit: { value: number } };
    expect(c.stats.find((s) => s.key === "intellect")).toMatchObject({ value: String(intellect.effective), detail: `base ${intellect.base}` });
    expect(c.stats.find((s) => s.key === "spell_crit")?.value).toBe(`${+spell_crit.value.toFixed(2)}%`);
    expect(c.stats.find((s) => s.key === "power_type")?.value).toBe("Mana");
  });

  test("professions, pvp, collections, reputations", async () => {
    const c = mapCandidate("testy-testerson", await rawAll(), () => null);
    const FISHING = (await fx("professions")).secondaries.find((p: { profession: { name: string } }) => p.profession.name === "Fishing").tiers[0];
    expect(c.professions.primary.map((p) => `${p.name} ${p.skill}/${p.max}`)).toEqual(["Tailoring 280/300", "Enchanting 225/300"]);
    expect(c.professions.secondary.find((p) => p.name === "Fishing")).toMatchObject({ skill: FISHING.skill_points, max: FISHING.max_skill_points });
    expect(c.pvp).toMatchObject({ honorableKills: (await fx("pvp-summary")).honorable_kills, rank: 0 });
    expect(c.pvp.maps[0]).toEqual({ name: "Warsong Gulch", played: 4, won: 3, lost: 1 });
    expect(c.mounts.count).toBe(2);
    expect(c.pets.count).toBe(4);
    expect(c.reputations).toHaveLength(8);
    expect(c.reputations[0]).toMatchObject({ name: expect.any(String), standing: expect.any(String) });
  });
});

describe("fetchCandidate", () => {
  test("404 on the profile is not-found, without fanning out", async () => {
    const seen: string[] = [];
    const r = await fetchCandidate("nobody-here", async (p) => { seen.push(p); return { status: 404, body: null }; });
    expect(r).toEqual({ kind: "not-found" });
    expect(seen).toEqual(["/profile/wow/character/nobody-here"]);
  });
  test("fans out to every section with the slug url-encoded; a failed section is reported, not fatal", async () => {
    const seen: string[] = [];
    const r = await fetchCandidate("ãrwen-läufer", async (p) => {
      seen.push(p);
      if (p.endsWith("/pvp-summary")) return { status: 500, body: null };
      return { status: 200, body: p.endsWith("ufer") ? { name: "Ãrwen", level: 20 } : {} };
    });
    expect(r.kind).toBe("ok");
    expect(seen).toHaveLength(CHARACTER_SECTIONS.length);
    expect(seen.every((p) => p.startsWith("/profile/wow/character/%C3%A3rwen-l%C3%A4ufer"))).toBe(true);
    if (r.kind === "ok") expect(r.raw.pvp?.status).toBe(500);
  });
  test("refuses an invalid slug before any request", async () => {
    let calls = 0;
    await expect(fetchCandidate("../x", async () => { calls++; return { status: 200, body: {} }; })).rejects.toThrow();
    expect(calls).toBe(0);
  });
});
