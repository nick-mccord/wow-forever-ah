// Warcraft Logs v2 (GraphQL) client for the candidate page: best parses per Forever raid zone, a link to the
// best logged kill per boss, and recent reports.
// Credentials: WCL_CLIENT_ID / WCL_CLIENT_SECRET env vars, else macOS Keychain generic passwords
// warcraftlogs-client-id / warcraftlogs-client-secret under the same account lib/api.ts uses
// (BNET_KEYCHAIN_ACCOUNT, else config keychain.bnetAccount, else "wow-forever-ah"). None found: the page says
// "not connected" and shows outbound links only. Basic auth for the token, Bearer header for queries; the
// token is never put in a URL.
// UNVERIFIED (2026-12-22): whether the public v2 API serves WoW: Forever characters, and which serverSlug a
// realmless character needs. Default is the ruleset name slug (e.g. "pvp"); override with config wcl.serverSlug.
// The Forever zone ids below come from community sources, not from Warcraft Logs. See docs/candidate.md.
import { loadConfig } from "./config";
import type { Obs } from "./boss-median";

export const WCL_SITE = "https://forever.warcraftlogs.com";
// Forever has its own API host: www.warcraftlogs.com answers with retail zones and never finds a Forever character
// (probed 2026-12-22). Forever names are "Name Surname"; serverSlug is the ruleset ("pvp", "normal"), region "us".
const WCL_TOKEN = `${WCL_SITE}/oauth/token`;
const WCL_API = `${WCL_SITE}/api/v2/client`;
const TIMEOUT_MS = 20_000;

export const FOREVER_ZONES = [
  { id: 3001, name: "Onyxia's Lair" },
  { id: 3002, name: "Hyjal Summit" },
  { id: 3003, name: "The Barrow Deeps" },
];
const METRICS = ["dps", "hps"] as const;
type Metric = (typeof METRICS)[number];
const MAX_ENCOUNTER_LOOKUPS = 16;
const RECENT_LIMIT = 25; // reports scanned for last run / lockout
const RECENT_SHOWN = 10; // reports listed in the appendix

const REPORT_CODE = /^[A-Za-z0-9]{8,40}$/;
export function reportUrl(code: unknown, fightID?: unknown): string | null {
  if (typeof code !== "string" || !REPORT_CODE.test(code)) return null;
  return `${WCL_SITE}/reports/${code}${Number.isInteger(fightID) && (fightID as number) > 0 ? `#fight=${fightID}` : ""}`;
}

/** Character page (URL scheme follows the main site's /character/{region}/{server}/{name}; unverified on Forever) and a site search. */
export function wclLinks(name: string, serverSlug: string, region: string) {
  return {
    character: `${WCL_SITE}/character/${encodeURIComponent(region)}/${encodeURIComponent(serverSlug)}/${encodeURIComponent(name.toLowerCase())}`,
    search: `${WCL_SITE}/search/?term=${encodeURIComponent(name)}`,
  };
}

// ---------- Queries (character identity only ever travels as GraphQL variables) ----------
const CHAR = "character(name: $name, serverSlug: $server, serverRegion: $region)";
const HEAD = "query($name: String, $server: String, $region: String)";
export function zoneQuery(zones: { id: number }[]): string {
  const z = zones.filter((x) => Number.isInteger(x.id)).flatMap((x) => METRICS.map((m) => `z${x.id}_${m}: zoneRankings(zoneID: ${x.id}, metric: ${m})`));
  // recentReports feeds both the appendix list and the per-raid last run / lockout: fights(killType: Kills) gives the
  // boss kills in each report, startTime is relative to the report's start.
  return `${HEAD} { characterData { ${CHAR} { id name classID ${z.join(" ")} recentReports(limit: ${RECENT_LIMIT}) { data { code title startTime zone { id name } fights(killType: Kills) { encounterID startTime } } } } } }`;
}
export function encounterQuery(list: { id: number; metric: Metric }[]): string {
  const e = list.filter((x) => Number.isInteger(x.id) && (METRICS as readonly string[]).includes(x.metric))
    .map((x) => `e${x.id}_${x.metric}: encounterRankings(encounterID: ${x.id}, metric: ${x.metric})`);
  return `${HEAD} { characterData { ${CHAR} { id ${e.join(" ")} } } }`;
}

// ---------- Parsing ----------
type J = Record<string, any>;
const numOrNull = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
export type WclEncounter = { id: number; name: string; rankPercent: number | null; medianPercent: number | null; kills: number; fastestMs: number | null; bestAmount: number | null; spec: string | null; report: string | null };
export type WclZone = { zoneId: number; zoneName: string; metric: Metric; bestAvg: number | null; medianAvg: number | null; encounters: WclEncounter[] };
export type WclReport = { code: string; title: string; zone: string | null; startTime: string | null; url: string };
/** Logged activity per Forever raid, from the recent reports: last report start and every boss-kill time (ms). */
export type WclRun = { zoneId: number; zoneName: string; lastRun: string | null; killTimes: number[] };
export type Lockout = "locked" | "not-locked" | "none";

/** Was there a logged boss kill in this raid since the weekly reset? A kill exactly at the reset counts as locked.
 *  "none" when no run in this raid was logged at all. */
export function lockoutStatus(run: { lastRun: string | null; killTimes: number[] } | undefined, resetMs: number): Lockout {
  if (!run || (!run.lastRun && !run.killTimes.length)) return "none";
  return run.killTimes.some((t) => t >= resetMs) ? "locked" : "not-locked";
}

// US weekly reset: Tuesday 15:00 UTC. Used only when the events table has no reset row in the last week.
const WEEK_MS = 7 * 24 * 3600_000;
export function assumedUsReset(nowMs: number): number {
  const d = new Date(nowMs);
  const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 15) - ((d.getUTCDay() - 2 + 7) % 7) * 24 * 3600_000;
  return t > nowMs ? t - WEEK_MS : t;
}
/** The current week's reset: the latest known reset (events table, "Weekly reset" rows) at or before now and less
 *  than a week old, else the assumed US reset. */
export function currentWeeklyReset(nowMs: number, knownResetsMs: number[]): { at: number; source: "events" | "assumed" } {
  const k = knownResetsMs.filter((t) => Number.isFinite(t) && t <= nowMs && nowMs - t < WEEK_MS).sort((a, b) => b - a)[0];
  return k != null ? { at: k, source: "events" } : { at: assumedUsReset(nowMs), source: "assumed" };
}

// Spec names Warcraft Logs and Blizzard use for healing specs (Classic classes).
const HEAL_SPECS = new Set(["restoration", "holy", "discipline"]);
const isHealSpec = (s: string | null | undefined) => !!s && HEAL_SPECS.has(s.toLowerCase());
/** Which metric to show first. 1) the active talent spec's role (most points in the active group), if that metric
 *  has ranked kills; 2) the spec WCL ranked most kills under; 3) the metric with the higher best average, then more
 *  kills. Default dps. An Elemental shaman with better hps percentiles still opens on dps: hps parses under a dps
 *  spec are incidental healing. */
export function defaultMetric(zones: { metric: Metric; bestAvg: number | null; encounters: { kills: number; spec: string | null }[] }[], activeSpec: string | null): Metric {
  const has = (m: Metric) => zones.some((z) => z.metric === m);
  if (!has("dps") && !has("hps")) return activeSpec && isHealSpec(activeSpec) ? "hps" : "dps";
  if (!has("dps")) return "hps";
  if (!has("hps")) return "dps";
  if (activeSpec) return isHealSpec(activeSpec) ? "hps" : "dps";
  const specKills = new Map<string, number>();
  for (const z of zones) for (const e of z.encounters) if (e.spec) specKills.set(e.spec, (specKills.get(e.spec) ?? 0) + e.kills);
  const top = [...specKills].sort((a, b) => b[1] - a[1])[0];
  if (top) return isHealSpec(top[0]) ? "hps" : "dps";
  const score = (m: Metric) => {
    const zs = zones.filter((z) => z.metric === m);
    return [Math.max(...zs.map((z) => z.bestAvg ?? -1)), zs.reduce((a, z) => a + z.encounters.reduce((b, e) => b + e.kills, 0), 0)];
  };
  const [ha, hk] = score("hps"), [da, dk] = score("dps");
  return ha > da || (ha === da && hk > dk) ? "hps" : "dps";
}

/** True when WCL refused part of the query for budget ("no database points remaining", hourly points). */
export function rateLimited(body: unknown): boolean {
  return (((body as J)?.errors ?? []) as J[]).some((e) => /points|rate limit/i.test(String(e?.message ?? "")));
}

export function parseZoneResponse(body: unknown): { found: boolean; id: number | null; zones: WclZone[]; recent: WclReport[]; runs: WclRun[]; limited: boolean } {
  const ch = (body as J)?.data?.characterData?.character as J | null | undefined;
  const limited = rateLimited(body);
  if (!ch) return { found: false, id: null, zones: [], recent: [], runs: [], limited };
  const zones: WclZone[] = [];
  for (const z of FOREVER_ZONES) for (const m of METRICS) {
    const r = ch[`z${z.id}_${m}`] as J | null;
    const encounters = ((r?.rankings ?? []) as J[]).filter((x) => (x.totalKills ?? 0) > 0).map((x) => ({
      id: Number(x.encounter?.id) || 0, name: String(x.encounter?.name ?? "?"), rankPercent: numOrNull(x.rankPercent), medianPercent: numOrNull(x.medianPercent),
      kills: Number(x.totalKills) || 0, fastestMs: numOrNull(x.fastestKill) || null, bestAmount: numOrNull(x.bestAmount), spec: x.spec ?? x.bestSpec ?? null, report: null,
    }));
    if (encounters.length) zones.push({ zoneId: z.id, zoneName: z.name, metric: m, bestAvg: numOrNull(r?.bestPerformanceAverage), medianAvg: numOrNull(r?.medianPerformanceAverage), encounters });
  }
  const reports = (ch.recentReports?.data ?? []) as J[];
  const startOf = (r: J) => (typeof r.startTime === "number" && r.startTime > 0 ? r.startTime : null);
  const recent = reports.flatMap((r) => {
    const url = reportUrl(r.code);
    const st = startOf(r);
    return url ? [{ code: r.code as string, title: String(r.title ?? ""), zone: r.zone?.name ?? null, startTime: st ? new Date(st).toISOString() : null, url }] : [];
  }).slice(0, RECENT_SHOWN);
  const runs = FOREVER_ZONES.map((z) => {
    let last = 0;
    const killTimes: number[] = [];
    for (const r of reports) {
      const st = startOf(r);
      if (Number(r.zone?.id) !== z.id || !st) continue;
      last = Math.max(last, st);
      for (const f of (r.fights ?? []) as J[]) if (Number(f?.encounterID) > 0) killTimes.push(st + (typeof f.startTime === "number" && f.startTime > 0 ? f.startTime : 0));
    }
    return { zoneId: z.id, zoneName: z.name, lastRun: last ? new Date(last).toISOString() : null, killTimes: killTimes.sort((a, b) => a - b) };
  });
  return { found: true, id: Number.isInteger(ch.id) && ch.id > 0 ? (ch.id as number) : null, zones, recent, runs, limited };
}

/** Every ranked kill in an encounterRankings response, as boss-median observations (amount, spec percentile,
 *  duration). Rows without a report, spec, amount or percentile are skipped. */
export function parseObservations(body: unknown, character: string): Obs[] {
  const ch = (body as J)?.data?.characterData?.character as J | null | undefined;
  if (!ch) return [];
  const out: Obs[] = [];
  for (const [k, v] of Object.entries(ch)) {
    const m = /^e(\d+)_(dps|hps)$/.exec(k);
    if (!m || !v) continue;
    for (const r of ((v as J).ranks ?? []) as J[]) {
      const amount = numOrNull(r?.amount), pct = numOrNull(r?.rankPercent), fight = Number(r?.report?.fightID);
      const spec = typeof r?.spec === "string" && r.spec ? r.spec : null;
      if (amount == null || amount <= 0 || pct == null || !spec || !reportUrl(r?.report?.code) || !Number.isInteger(fight)) continue;
      const d = numOrNull(r?.duration);
      out.push({ encounterId: Number(m[1]), metric: m[2] as "dps" | "hps", spec, character, report: r.report.code, fight, amount, rankPercent: pct, durationMs: d && d > 0 ? d : null });
    }
  }
  return out;
}

/** "1084_dps" -> best-ranked logged kill for that encounter and metric. */
export function parseEncounterResponse(body: unknown): Map<string, { rankPercent: number | null; amount: number | null; url: string }> {
  const out = new Map<string, { rankPercent: number | null; amount: number | null; url: string }>();
  const ch = (body as J)?.data?.characterData?.character as J | null | undefined;
  if (!ch) return out;
  for (const [k, v] of Object.entries(ch)) {
    const m = /^e(\d+)_(dps|hps)$/.exec(k);
    if (!m || !v) continue;
    const best = [...((v as J).ranks ?? []) as J[]].sort((a, b) => (b.rankPercent ?? -1) - (a.rankPercent ?? -1)).find((r) => reportUrl(r.report?.code));
    if (best) out.set(`${m[1]}_${m[2]}`, { rankPercent: numOrNull(best.rankPercent), amount: numOrNull(best.amount), url: reportUrl(best.report.code, best.report.fightID)! });
  }
  return out;
}

// ---------- Lookup ----------
export type WclResult = {
  status: "not-configured" | "not-found" | "ok" | "error";
  links: { character: string; search: string };
  zones: WclZone[];
  recent: WclReport[];
  runs: WclRun[];
  /** Ranked kills seen in this lookup, for lib/boss-median.ts. Server-side only: stripped before the response. */
  observations?: Obs[];
  /** Some fields were refused for WCL's point budget, so the data shown is incomplete. */
  partial?: boolean;
  error?: string;
};
type Creds = { id: string; secret: string };
type Deps = { creds?: () => Promise<Creds | null>; fetch?: typeof fetch };

export async function wclCredentials(): Promise<Creds | null> {
  const fromEnv = (n: string) => process.env[n] || null;
  const account = process.env.BNET_KEYCHAIN_ACCOUNT ?? loadConfig().keychain?.bnetAccount ?? "wow-forever-ah";
  const kc = (service: string) => {
    if (process.platform !== "darwin") return null;
    const r = Bun.spawnSync(["security", "find-generic-password", "-a", account, "-s", service, "-w"], { stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 ? r.stdout.toString().trim() || null : null;
  };
  const id = fromEnv("WCL_CLIENT_ID") ?? kc("warcraftlogs-client-id");
  const secret = fromEnv("WCL_CLIENT_SECRET") ?? kc("warcraftlogs-client-secret");
  return id && secret ? { id, secret } : null;
}

const tokens = new Map<string, { value: string; expiresAt: number }>(); // keyed by client id + secret hash
async function token(c: Creds, f: typeof fetch): Promise<string> {
  const key = `${c.id}:${Bun.hash(c.secret)}`;
  const t = tokens.get(key);
  if (t && Date.now() < t.expiresAt - 60_000) return t.value;
  const res = await f(WCL_TOKEN, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${c.id}:${c.secret}`), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials", signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`token: HTTP ${res.status}`);
  const b = (await res.json()) as { access_token: string; expires_in: number };
  tokens.set(key, { value: b.access_token, expiresAt: Date.now() + b.expires_in * 1000 });
  return b.access_token;
}

export async function wclLookup(who: { name: string; serverSlug: string; region: string }, deps: Deps = {}): Promise<WclResult> {
  const links = wclLinks(who.name, who.serverSlug, who.region);
  const base = { links, zones: [] as WclZone[], recent: [] as WclReport[], runs: [] as WclRun[] };
  const creds = await (deps.creds ?? wclCredentials)();
  if (!creds) return { status: "not-configured", ...base };
  const f = deps.fetch ?? fetch;
  try {
    const bearer = await token(creds, f);
    const gql = (query: string) => gqlPost(f, bearer, query, { name: who.name, server: who.serverSlug, region: who.region });
    const z = parseZoneResponse(await gql(zoneQuery(FOREVER_ZONES)));
    if (!z.found) return z.limited ? { status: "error", ...base, error: "Warcraft Logs API budget used up, try again later" } : { status: "not-found", ...base };
    // Every ranking and report field refused: an empty page would read as "no logs", which is wrong.
    if (z.limited && !z.zones.length && !z.recent.length) return { status: "error", ...base, error: "Warcraft Logs API budget used up, try again later" };
    let partial = z.limited;
    let observations: Obs[] = [];
    const wanted = z.zones.flatMap((zone) => zone.encounters.map((e) => ({ id: e.id, metric: zone.metric }))).slice(0, MAX_ENCOUNTER_LOOKUPS);
    if (wanted.length) {
      const eb = await gql(encounterQuery(wanted));
      partial ||= rateLimited(eb);
      const best = parseEncounterResponse(eb);
      observations = parseObservations(eb, who.name);
      for (const zone of z.zones) for (const e of zone.encounters) e.report = best.get(`${e.id}_${zone.metric}`)?.url ?? null;
    }
    // Link by WCL's numeric id once we have it: the /character/id/{n} form doesn't depend on how the site slugs names.
    const withId = z.id ? { ...links, character: `${WCL_SITE}/character/id/${z.id}` } : links;
    return { status: "ok", links: withId, zones: z.zones, recent: z.recent, runs: z.runs, observations, ...(partial ? { partial } : {}) };
  } catch (e) {
    // Status line only: never the upstream body (it can echo the query or account details).
    return { status: "error", ...base, error: String((e as Error).message ?? e).replace(/[^\w :.-]/g, "").slice(0, 80) };
  }
}

// ---------- Roster crawl seeding (roster-crawl.ts) ----------
// characterRankings costs about 2 points per 100-row page (measured 2026-12-22: 260.92 -> 262.93 for one page);
// a candidate lookup costs about 52. rateLimitData rides along on every query so the crawl can meter itself.
export function encountersQuery(zones: { id: number }[] = FOREVER_ZONES): string {
  const z = zones.filter((x) => Number.isInteger(x.id)).map((x) => `z${x.id}: zone(id: ${x.id}) { encounters { id } }`);
  return `{ rateLimitData { pointsSpentThisHour } worldData { ${z.join(" ")} } }`;
}
export function parseEncounters(body: unknown): { ids: number[]; spent: number | null } {
  const b = body as J;
  const ids = FOREVER_ZONES.flatMap((z) => ((b?.data?.worldData?.[`z${z.id}`]?.encounters ?? []) as J[]).map((e) => Number(e?.id)).filter((n) => Number.isInteger(n) && n > 0));
  const spent = b?.data?.rateLimitData?.pointsSpentThisHour;
  return { ids, spent: typeof spent === "number" ? spent : null };
}
export const RANKINGS_QUERY = `query($id: Int!, $page: Int!) { rateLimitData { pointsSpentThisHour } worldData { encounter(id: $id) { characterRankings(serverRegion: "US", page: $page) } } }`;

/** One GraphQL call with the app's WCL client credentials. Throws when WCL isn't configured or answers non-2xx. */
export async function wclGraphql(query: string, variables: Record<string, unknown> = {}, deps: Deps = {}): Promise<unknown> {
  const creds = await (deps.creds ?? wclCredentials)();
  if (!creds) throw new Error("Warcraft Logs not configured");
  const f = deps.fetch ?? fetch;
  return gqlPost(f, await token(creds, f), query, variables);
}

/** POST one GraphQL query with a bearer token; the parsed body, or a throw on non-2xx. */
async function gqlPost(f: typeof fetch, bearer: string, query: string, variables: Record<string, unknown>): Promise<unknown> {
  const res = await f(WCL_API, {
    method: "POST", signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`api: HTTP ${res.status}`);
  return res.json();
}
