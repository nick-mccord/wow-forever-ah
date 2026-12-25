// Character index for the candidate page's autocomplete: every WoW: Forever character this app has seen, from
// candidate lookups, guild rosters (Blizzard /data/wow/guild/{slug}/roster, namespace profile-forever-us) and
// Warcraft Logs rankings. Blizzard has no character search (/data/wow/search/character is 404 on Forever), so
// this table is the only way to suggest names. Pure SQL over an injected Database; no network here except
// through the getters callers pass in. See docs/candidate.md "Character index".
import type { Database } from "bun:sqlite";
import { normalizeSlug } from "./character";

export const ROSTER_TTL_MS = 24 * 3600_000;

export function ensureRosterSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS characters (
      slug TEXT PRIMARY KEY,            -- "name-surname", lowercase (lib/character.ts normalizeSlug)
      name TEXT NOT NULL,
      surname TEXT,
      level INTEGER,
      class_id INTEGER,
      race_id INTEGER,
      faction TEXT,                     -- HORDE | ALLIANCE
      guild_slug TEXT,
      guild_name TEXT,
      source TEXT NOT NULL,             -- lookup | roster | wcl (the latest writer)
      seen_at TEXT NOT NULL,
      name_f TEXT NOT NULL,             -- folded for search (lowercase, accents removed)
      surname_f TEXT NOT NULL DEFAULT '',
      full_f TEXT NOT NULL              -- name_f || ' ' || surname_f
    );
    CREATE INDEX IF NOT EXISTS characters_name_f ON characters(name_f);
    CREATE INDEX IF NOT EXISTS characters_surname_f ON characters(surname_f);
    CREATE INDEX IF NOT EXISTS characters_full_f ON characters(full_f);
    CREATE INDEX IF NOT EXISTS characters_guild ON characters(guild_slug);
    CREATE TABLE IF NOT EXISTS guilds (
      slug TEXT PRIMARY KEY,
      name TEXT,
      faction TEXT,
      members INTEGER,
      roster_at TEXT,                   -- last successful roster fetch
      tried_at TEXT,                    -- last roster attempt, successful or not
      last_status INTEGER,              -- HTTP status of the last roster attempt
      source TEXT NOT NULL              -- lookup | wcl
    );
    -- Warcraft Logs guild name -> Blizzard slug, so a name is probed once (a miss is re-probed after a week).
    CREATE TABLE IF NOT EXISTS guild_names (
      name TEXT PRIMARY KEY,
      slug TEXT,                        -- NULL: no variant answered 200
      checked_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS class_names (id INTEGER PRIMARY KEY, name TEXT NOT NULL, fetched_at TEXT NOT NULL);
  `);
  // Added after the first baseline: last candidate-page lookup, kept across roster refreshes; ranks scouted characters first.
  const cols = db.query("PRAGMA table_info(characters)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "looked_up_at")) db.exec("ALTER TABLE characters ADD COLUMN looked_up_at TEXT");
}

// ---------- Normalisation ----------
const SPECIAL: Record<string, string> = { "ß": "ss", "æ": "ae", "ø": "o", "œ": "oe", "đ": "d", "ł": "l", "ŀ": "l", "ı": "i", "ħ": "h", "ŧ": "t", "ŋ": "n", "þ": "th", "ð": "d", "ĸ": "k" };
/** Lowercase, accents removed ("Ålïce" -> "alice"), whitespace collapsed. */
export function fold(s: string): string {
  return String(s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[ßæøœđłŀıħŧŋþðĸ]/g, (c) => SPECIAL[c] ?? c).replace(/\s+/g, " ").trim();
}

/** Search text -> folded query, or null when it isn't something a character name can start with. Letters
 *  (any script Blizzard allows in names), spaces, hyphens and apostrophes only; hyphens count as spaces, so
 *  "testy-testers" matches like "testy testers". 2-40 characters. */
export function searchQuery(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (t.length < 2 || t.length > 40) return null;
  if (!/^[\p{L}\p{M}' -]+$/u.test(t)) return null;
  const q = fold(t.replace(/[-]+/g, " ")).replace(/'/g, "");
  return /^[a-z][a-z ]{1,39}$/.test(q) ? q : null;
}

/** "https://us.api.blizzard.com/profile/wow/character/testy-testerson?namespace=..." -> "testy-testerson". */
export function slugFromHref(href: unknown): string | null {
  if (typeof href !== "string") return null;
  const m = /\/profile\/wow\/character\/([^/?#]+)/.exec(href);
  if (!m) return null;
  try { return normalizeSlug(decodeURIComponent(m[1])); } catch { return null; }
}

/** Blizzard guild slugs to try for a guild *name* (from Warcraft Logs), most likely first. Verified on Forever
 *  2026-12-22: lowercase, spaces -> hyphens, accents KEPT ("MiXeD cAsE" -> "mixed-case", "Exámple" ->
 *  "exámple"; the lookup is case-insensitive). Accents must not be folded: "example" is a different guild.
 *  No live guild name with an apostrophe has been seen yet, so for those the apostrophe is dropped, then turned into
 *  a hyphen. Every variant is URL-encoded by the caller, and a hit only counts if sameGuildName() agrees. */
export function guildSlugCandidates(name: string): string[] {
  const lc = String(name ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!lc || lc.length > 48) return [];
  const sp = (s: string) => s.replace(/ /g, "-");
  return [...new Set([sp(lc), sp(lc.replace(/['’]/g, "")), sp(lc.replace(/['’]/g, "-"))])].filter((s) => s && s !== "." && s !== ".." && !/[/?#\\]/.test(s));
}

/** Does Blizzard's guild name match the Warcraft Logs one? Case and apostrophes ignored, accents and everything
 *  else significant (so "<wrong> Gold Team" is not "Gold Team", and "Exámple" is not "Example"). */
export function sameGuildName(wcl: string, blizzard: unknown): boolean {
  const k = (s: string) => s.toLowerCase().replace(/['’]/g, "").replace(/\s+/g, " ").trim();
  return typeof blizzard === "string" && k(wcl) === k(blizzard);
}

// ---------- Upserts ----------
export type CharRow = {
  slug: string; name: string; surname: string | null; level: number | null; classId: number | null; raceId: number | null;
  faction: string | null; guildSlug: string | null; guildName: string | null;
};
export type Source = "lookup" | "roster" | "wcl";

const iso = (ms: number) => new Date(ms).toISOString();

/** Insert or update characters. A lookup or roster row is authoritative (guild included: no guild = guildless);
 *  a Warcraft Logs row never overwrites what Blizzard said, it only adds characters the index doesn't have.
 *  Returns how many were new and how many existed. */
export function upsertCharacters(db: Database, rows: CharRow[], source: Source, now = Date.now()): { added: number; updated: number } {
  const exists = db.query<{ one: number }, [string]>("SELECT 1 AS one FROM characters WHERE slug = ?");
  const write = db.query(`INSERT INTO characters (slug, name, surname, level, class_id, race_id, faction, guild_slug, guild_name, source, seen_at, name_f, surname_f, full_f, looked_up_at)
    VALUES ($slug, $name, $surname, $level, $class, $race, $faction, $gslug, $gname, $source, $seen, $nf, $sf, $ff, $looked)
    ON CONFLICT(slug) DO UPDATE SET name = excluded.name, surname = COALESCE(excluded.surname, surname),
      level = COALESCE(excluded.level, level), class_id = COALESCE(excluded.class_id, class_id), race_id = COALESCE(excluded.race_id, race_id),
      faction = COALESCE(excluded.faction, faction), guild_slug = excluded.guild_slug, guild_name = excluded.guild_name,
      source = excluded.source, seen_at = excluded.seen_at, looked_up_at = COALESCE(excluded.looked_up_at, looked_up_at), name_f = excluded.name_f, surname_f = excluded.surname_f, full_f = excluded.full_f`);
  const insertOnly = db.query(`INSERT OR IGNORE INTO characters (slug, name, surname, level, class_id, race_id, faction, guild_slug, guild_name, source, seen_at, name_f, surname_f, full_f)
    VALUES ($slug, $name, $surname, $level, $class, $race, $faction, $gslug, $gname, $source, $seen, $nf, $sf, $ff)`);
  let added = 0, updated = 0;
  db.transaction(() => {
    for (const r of rows) {
      const slug = normalizeSlug(r.slug);
      if (!slug || !r.name) continue;
      const had = !!exists.get(slug);
      if (had && source === "wcl") continue;
      const nf = fold(r.name), sf = fold(r.surname ?? "");
      const params = { $slug: slug, $name: r.name, $surname: r.surname, $level: r.level, $class: r.classId, $race: r.raceId, $faction: r.faction,
        $gslug: r.guildSlug, $gname: r.guildName, $source: source, $seen: iso(now), $nf: nf, $sf: sf, $ff: sf ? `${nf} ${sf}` : nf };
      if (source === "wcl") insertOnly.run(params); else write.run({ ...params, $looked: source === "lookup" ? iso(now) : null });
      if (had) updated++; else added++;
    }
  })();
  return { added, updated };
}

export type GuildRow = { slug: string; name: string | null; faction: string | null; members: number | null };
/** Record a guild (known to exist). Never clears a roster time. */
export function upsertGuild(db: Database, g: GuildRow, source: "lookup" | "wcl"): boolean {
  const had = !!db.query("SELECT 1 FROM guilds WHERE slug = ?").get(g.slug);
  db.query(`INSERT INTO guilds (slug, name, faction, members, source) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET name = COALESCE(excluded.name, name), faction = COALESCE(excluded.faction, faction), members = COALESCE(excluded.members, members)`)
    .run(g.slug, g.name, g.faction, g.members, source);
  return !had;
}

/** Guilds whose roster wasn't attempted in the last `maxAgeMs`: never-fetched first, guilds of looked-up characters
 *  (and --guild seeds) before WCL-seeded ones, then oldest first. */
export function staleGuilds(db: Database, now: number, maxAgeMs = ROSTER_TTL_MS, limit = 1000): string[] {
  const cut = iso(now - maxAgeMs);
  return (db.query<{ slug: string }, [string, number]>(
    `SELECT slug FROM guilds WHERE COALESCE(tried_at, roster_at) IS NULL OR COALESCE(tried_at, roster_at) < ?
     ORDER BY COALESCE(tried_at, roster_at) IS NOT NULL, source <> 'lookup', COALESCE(tried_at, roster_at), slug LIMIT ?`).all(cut, limit)).map((r) => r.slug);
}
/** A roster for this guild was attempted within `maxAgeMs`. */
export function guildIsFresh(db: Database, slug: string, now: number, maxAgeMs = ROSTER_TTL_MS): boolean {
  const r = db.query<{ t: string | null }, [string]>("SELECT COALESCE(tried_at, roster_at) AS t FROM guilds WHERE slug = ?").get(slug);
  return !!r?.t && r.t >= iso(now - maxAgeMs);
}

// ---------- Rosters ----------
type J = Record<string, any>;
/** Blizzard roster JSON -> character rows. Uses member.character.slug when present (it is, on Forever), else the
 *  slug in key.href. Members whose slug doesn't validate are skipped. */
export function rosterMembers(body: unknown, guild: { slug: string; name: string | null }): CharRow[] {
  const out: CharRow[] = [];
  for (const m of ((body as J)?.members ?? []) as J[]) {
    const c = m?.character as J | undefined;
    if (!c || typeof c.name !== "string") continue;
    const slug = (typeof c.slug === "string" ? normalizeSlug(c.slug) : null) ?? slugFromHref(c.key?.href);
    if (!slug) continue;
    const surname = typeof c.surname === "string" ? c.surname : null;
    const int = (v: unknown) => (Number.isInteger(v) ? (v as number) : null);
    out.push({ slug, name: c.name, surname, level: int(c.level), classId: int(c.playable_class?.id), raceId: int(c.playable_race?.id),
      faction: typeof c.faction?.type === "string" ? c.faction.type : null, guildSlug: guild.slug, guildName: guild.name });
  }
  return out;
}

export type Get = (path: string) => Promise<{ status: number; body: unknown }>;

/** Fetch one guild's roster and fold it into the index. Characters who left the guild keep their row (with the old
 *  guild) until a lookup or another roster says otherwise. Any HTTP failure is recorded on the guild row. */
export async function refreshGuild(db: Database, slug: string, get: Get, now = Date.now()): Promise<{ status: number; added: number; updated: number; members: number }> {
  const r = await get(`/data/wow/guild/${encodeURIComponent(slug)}/roster`);
  if (r.status !== 200 || !r.body) {
    db.query(`INSERT INTO guilds (slug, source, tried_at, last_status) VALUES (?, 'lookup', ?, ?)
      ON CONFLICT(slug) DO UPDATE SET tried_at = excluded.tried_at, last_status = excluded.last_status`).run(slug, iso(now), r.status);
    return { status: r.status, added: 0, updated: 0, members: 0 };
  }
  const g = ((r.body as J).guild ?? {}) as J;
  const name = typeof g.name === "string" ? g.name : null;
  const rows = rosterMembers(r.body, { slug, name });
  const res = upsertCharacters(db, rows, "roster", now);
  db.query(`INSERT INTO guilds (slug, name, faction, members, roster_at, tried_at, last_status, source) VALUES (?, ?, ?, ?, ?, ?, 200, 'lookup')
    ON CONFLICT(slug) DO UPDATE SET name = COALESCE(excluded.name, name), faction = COALESCE(excluded.faction, faction), members = excluded.members,
      roster_at = excluded.roster_at, tried_at = excluded.tried_at, last_status = 200`)
    .run(slug, name, typeof g.faction?.type === "string" ? g.faction.type : null, rows.length, iso(now), iso(now));
  return { status: 200, ...res, members: rows.length };
}

// ---------- Classes ----------
/** /data/wow/playable-class/index -> class_names. */
export function storeClassNames(db: Database, body: unknown, now = Date.now()): number {
  const list = (((body as J)?.classes ?? []) as J[]).filter((c) => Number.isInteger(c?.id) && typeof c?.name === "string");
  const q = db.query("INSERT INTO class_names (id, name, fetched_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, fetched_at = excluded.fetched_at");
  db.transaction(() => { for (const c of list) q.run(c.id, c.name, iso(now)); })();
  return list.length;
}
export const classNamesNeeded = (db: Database, now = Date.now()) =>
  !(db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM class_names WHERE fetched_at > ?").get(iso(now - 30 * 24 * 3600_000))?.n);

// ---------- Search ----------
export type CharHit = { slug: string; name: string; surname: string | null; level: number | null; classId: number | null; class: string | null; guild: string | null };
/** Prefix match on name, on surname, and on "name surname" (folded). Exact full name first, then characters looked
 *  up on the candidate page (most recent first), then name prefix, then surname prefix; ties by level (high first) and
 *  name. With ~90k characters indexed a short prefix matches hundreds, so scouted characters must not drown.
 *  `q` must come from searchQuery(). */
export function searchCharacters(db: Database, q: string, limit = 10): CharHit[] {
  const lim = Math.max(1, Math.min(20, Math.floor(limit) || 10));
  if (!/^[a-z][a-z ]*$/.test(q)) return [];
  const g = `${q}*`; // GLOB: case-sensitive and index-friendly; q holds only a-z and spaces, so no wildcards
  return db.query<CharHit, [string, string, string, string, string, number]>(
    `SELECT c.slug, c.name, c.surname, c.level, c.class_id AS classId, k.name AS class, c.guild_name AS guild FROM characters c
     LEFT JOIN class_names k ON k.id = c.class_id
     WHERE c.full_f GLOB ?1 OR c.name_f GLOB ?2 OR c.surname_f GLOB ?3
     ORDER BY (c.full_f = ?4) DESC, c.looked_up_at IS NULL, c.looked_up_at DESC, (c.full_f GLOB ?5) DESC, (c.name_f GLOB ?2) DESC, COALESCE(c.level, 0) DESC, c.name_f, c.surname_f
     LIMIT ?6`).all(g, g, g, q, g, lim);
}
