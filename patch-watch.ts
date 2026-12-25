#!/usr/bin/env bun
// Daily patch-note watch: read Blizzard's official WoW: Forever hotfix posts on us.forums.blizzard.com
// (public Discourse JSON, one request per topic page, descriptive User-Agent), split them into dated
// sections, and have a small model (config judgeCommand) judge each NEW or EDITED section
// for auction-house impact: drop rates, recipes/reagents, vendor prices, consumable effects, raid or
// dungeon access and timing, AH rules. Relevant sections become 'patch' Events entries naming the items
// involved, and the run prints a summary for the scheduler to forward. Prints NO_ACTION when there is nothing new.
//   bun patch-watch.ts             check and apply (daily scheduled job)
//   bun patch-watch.ts --dry-run   fetch + judge, print, write nothing
//   bun patch-watch.ts --no-llm    record sections without judging them (tests, outages)
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { loadConfig } from "./lib/config";
import { openDb } from "./lib/db";
import { addEvent } from "./lib/events";
import { splitSections, sectionDate, matchItems, type Section } from "./lib/patch-notes";
import { reportFailures } from "./lib/fail";

reportFailures("wow-patch-watch");

const { values } = parseArgs({ options: { "dry-run": { type: "boolean" }, "no-llm": { type: "boolean" } } });
const DRY = !!values["dry-run"], NO_LLM = !!values["no-llm"];
const FORUM = "https://us.forums.blizzard.com/en/wow";
const UA = "wow-forever-ah/1.0 (personal auction-house tracker; one check per day)";
// Forever's forum categories: 347 General Discussion, 352 Bug Report (where the hotfix topic lives).
const CATEGORIES = [352, 347];
// The judge is pluggable: env PATCH_JUDGE_CMD (a JSON argv array) or config judgeCommand. It runs with no
// shell, gets the system prompt and the section text appended as its last two arguments, and must print
// a JSON verdict on stdout. With none configured the run records sections unjudged, as with --no-llm.
const JUDGE: string[] | undefined = process.env.PATCH_JUDGE_CMD ? JSON.parse(process.env.PATCH_JUDGE_CMD) : loadConfig().judgeCommand;
const SKIP_JUDGE = !NO_LLM && !JUDGE?.length;
if (SKIP_JUDGE) console.error("patch-watch: no judge command configured (PATCH_JUDGE_CMD or judgeCommand); recording sections unjudged");

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  await Bun.sleep(500); // gentle: well under a request a second
  return (await r.json()) as T;
}

function ensurePatchSchema(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS patch_sections (
    key TEXT PRIMARY KEY,               -- topic_id:YYYY-MM-DD (or topic_id:post_id when undated)
    topic_id INTEGER NOT NULL, post_id INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
    section_date TEXT, posted_at TEXT NOT NULL, hash TEXT NOT NULL, text TEXT NOT NULL,
    judged_at TEXT, relevant INTEGER, impact TEXT, summary TEXT, items_json TEXT, event_id INTEGER, seen_at TEXT NOT NULL)`);
}

type Topic = { id: number; title: string; slug: string };
type Post = { id: number; post_number: number; created_at: string; updated_at: string; cooked: string; staff?: boolean; username: string };
type Verdict = { market_relevant: boolean; impact: "high" | "medium" | "low"; summary: string; items: string[] };

const SYSTEM = `You read official World of Warcraft: Forever hotfix notes for a player who trades on the auction house.
Decide whether the section changes anything that can move auction-house prices or supply: drop rates or loot tables, crafting recipes or reagent counts, profession changes, vendor prices or vendor items, consumable effects or durations (flasks, elixirs, potions, food), raid/dungeon access, difficulty or timing, gathering nodes, the auction house or mail rules, bind rules, gold sinks or rewards.
Class tuning, ability bug fixes, UI, quests and cosmetics are NOT market-relevant unless they clearly change demand for specific tradeable items.
Impact: "high" = directly changes the cost, supply or usefulness of tradeable items (recipes, drop rates, vendor prices, consumable effects, bind rules); "medium" = indirect but real (raid or dungeon difficulty/loot, gathering spawns, reward tables); "low" = marginal or speculative. When market_relevant is false use "low".
Reply with JSON only: {"market_relevant": boolean, "impact": "high"|"medium"|"low", "summary": "one plain sentence, max 160 chars, what changed and the likely market effect", "items": ["exact item names mentioned or directly affected, max 12"]}`;

async function judge(s: Section): Promise<Verdict> {
  const p = Bun.spawn([...JUDGE!, SYSTEM, s.text.slice(0, 12000)], { stdout: "pipe", stderr: "pipe" });
  const [out, code] = [await new Response(p.stdout).text(), await p.exited];
  if (code !== 0) throw new Error(`judge exit ${code}: ${(await new Response(p.stderr).text()).slice(0, 160)}`);
  const m = out.match(/\{[\s\S]*\}/);
  // No JSON is a judge failure, not a verdict: throwing counts it in judgeErrors so the section is retried.
  if (!m) throw new Error(`judge reply had no JSON: ${out.slice(0, 160)}`);
  const v = JSON.parse(m[0]) as Verdict;
  return { market_relevant: !!v.market_relevant, impact: (["high", "medium", "low"].includes(v.impact) ? v.impact : "low") as Verdict["impact"], summary: String(v.summary ?? "").slice(0, 200), items: (v.items ?? []).map(String).slice(0, 12) };
}

// 1. Discover hotfix / patch-note topics posted by Blizzard staff.
const topics = new Map<number, Topic>();
for (const c of CATEGORIES) {
  const l = await getJson<{ topic_list: { topics: (Topic & { posters?: unknown })[] } }>(`${FORUM}/c/${c}.json`);
  for (const t of l.topic_list.topics) if (/hotfix|patch notes/i.test(t.title)) topics.set(t.id, { id: t.id, title: t.title, slug: t.slug });
}
const db = openDb();
ensurePatchSchema(db);
for (const r of db.query("SELECT DISTINCT topic_id AS id, title FROM patch_sections").all() as { id: number; title: string }[])
  if (!topics.has(r.id)) topics.set(r.id, { id: r.id, title: r.title, slug: "-" }); // keep following known topics after they drop off page 1

const own = (s: Section) => (s.date ? Number(sectionDate(s.date, s.postedAt) === new Date(Date.parse(s.postedAt)).toISOString()) : 0);
// 2. Fetch every staff post and split into dated sections; keep the fullest copy per date.
const sections = new Map<string, Section & { topic: Topic; url: string; hash: string }>();
for (const t of topics.values()) {
  const head = await getJson<{ title: string; slug: string; post_stream: { stream: number[]; posts: Post[] } }>(`${FORUM}/t/${t.id}.json`);
  t.title = head.title; t.slug = head.slug;
  const have = new Map(head.post_stream.posts.map((p) => [p.id, p]));
  const missing = head.post_stream.stream.filter((id) => !have.has(id));
  for (let i = 0; i < missing.length; i += 20) {
    const q = missing.slice(i, i + 20).map((id) => `post_ids[]=${id}`).join("&");
    const more = await getJson<{ post_stream: { posts: Post[] } }>(`${FORUM}/t/${t.id}/posts.json?${q}`);
    for (const p of more.post_stream.posts) have.set(p.id, p);
  }
  for (const p of have.values()) {
    if (!p.staff) continue;
    for (const s of splitSections(p.cooked, p.created_at)) {
      const key = `${t.id}:${s.date ?? `post${p.id}`}`;
      // Post 1 is re-edited to repeat the latest hotfix; prefer the post made for that date (right time and
      // link), then the fuller text.
      const prev = sections.get(key);
      if (prev && (own(prev) > own(s) || (own(prev) === own(s) && prev.text.length >= s.text.length))) continue;
      sections.set(key, { ...s, postId: p.id, topic: t, url: `${FORUM}/t/${t.slug}/${t.id}/${p.post_number}`, hash: createHash("sha1").update(s.text).digest("hex") });
    }
  }
}

// 3. New or edited sections get judged; relevant ones become events (only from the first AH snapshot on).
const firstSnap = (db.query("SELECT MIN(COALESCE(market_at, fetched_at)) AS t FROM snapshots").get() as { t: string | null }).t ?? "9999";
const known = new Map((db.query("SELECT key, hash, event_id FROM patch_sections").all() as { key: string; hash: string; event_id: number | null }[]).map((r) => [r.key, r]));
const fresh = [...sections].filter(([k, s]) => known.get(k)?.hash !== s.hash).sort((a, b) => (a[1].date ?? "").localeCompare(b[1].date ?? ""));
if (!fresh.length) { console.log("NO_ACTION"); process.exit(0); }

const itemNames = new Map((db.query("SELECT item_id, name FROM items WHERE name IS NOT NULL AND name != ''").all() as { item_id: number; name: string }[]).map((r) => [r.name.toLowerCase(), r.item_id]));
const now = new Date().toISOString();
const report: string[] = [];
let judgeErrors = 0;
for (const [key, s] of fresh) {
  let v: Verdict | null = null;
  if (!NO_LLM && !SKIP_JUDGE) {
    try { v = await judge(s); } catch (e) { judgeErrors++; console.error(String(e)); }
  }
  const items = v ? matchItems(v.items, itemNames) : [];
  const at = s.date ? sectionDate(s.date, s.postedAt) : s.postedAt;
  const line = `${s.date ?? s.postedAt.slice(0, 10)}${known.has(key) ? " (edited)" : ""}: ${v ? (v.market_relevant ? `[${v.impact}] ${v.summary}` : "not market-relevant") : "not judged"}`;
  if (DRY) { console.log(line); continue; }
  let eventId = known.get(key)?.event_id ?? null;
  if (eventId && v) db.query("UPDATE events SET impact = ? WHERE id = ?").run(v.market_relevant ? v.impact : "none", eventId); // edited post re-judged
  // Every judged hotfix from the first AH snapshot on gets an event: market-relevant ones carry their
  // impact (yellow marker at medium/high), the rest impact 'none' (green: class tuning, bug fixes).
  const impact = v ? (v.market_relevant ? v.impact : "none") : null;
  if (v && at >= firstSnap && !eventId) {
    const names = items.map((i) => i.name).slice(0, 8).join(", ");
    eventId = addEvent(db, {
      at, kind: "patch", approximate: false, impact,
      title: `Hotfix ${s.date ?? ""}: ${v.market_relevant ? v.summary : `no market impact (${v.summary})`}`.slice(0, 200),
      notes: `${v.summary}${names ? ` Items: ${names}.` : ""} Impact ${v.impact} (model judgement). Official notes: ${s.url}`.slice(0, 1000),
    });
  }
  db.query(`INSERT INTO patch_sections (key, topic_id, post_id, title, url, section_date, posted_at, hash, text, judged_at, relevant, impact, summary, items_json, event_id, seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET post_id = excluded.post_id, title = excluded.title, url = excluded.url, hash = excluded.hash, text = excluded.text, judged_at = excluded.judged_at,
      relevant = excluded.relevant, impact = excluded.impact, summary = excluded.summary, items_json = excluded.items_json, event_id = COALESCE(patch_sections.event_id, excluded.event_id)`)
    .run(key, s.topic.id, s.postId ?? null, s.topic.title, s.url, s.date, s.postedAt, s.hash, s.text, v ? now : null, v ? (v.market_relevant ? 1 : 0) : null, v?.impact ?? null, v?.summary ?? null, JSON.stringify(items), eventId, now);
  if (v?.market_relevant) report.push(`• ${line}${items.length ? ` (${items.slice(0, 5).map((i) => i.name).join(", ")})` : ""}`);
}
if (DRY) process.exit(0);
// Unjudged sections keep judged_at NULL and a NULL hash match next run would skip them, so clear the hash to retry.
if (judgeErrors) db.query("UPDATE patch_sections SET hash = 'retry' WHERE judged_at IS NULL").run();
const tail = judgeErrors ? `\n(${judgeErrors} section(s) couldn't be judged; will retry tomorrow)`
  : SKIP_JUDGE ? `\n(${fresh.length} new section(s) recorded unjudged: no judge command configured)` : "";
console.log(report.length ? `wow-patch-watch: ${report.length} market-relevant hotfix section(s)\n${report.join("\n")}${tail}` : tail ? `wow-patch-watch:${tail}` : "NO_ACTION");
