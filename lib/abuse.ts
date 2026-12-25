// Pure analysis of the public copy's access log (serve.ts --public -> data/access-public.jsonl) for
// abuse-watch.ts. Returns the day's numbers and the reasons, if any, that a human should look.
export type Hit = { ts: string; ip: string; cc: string | null; m: string; p: string; q: number; s: number; a: 0 | 1; ms: number; ua: string };

export const LIMITS = {
  failedLoginsPerIp: 8,     // = the gate's own lockout threshold: anything at it was locked out
  failedLoginsTotal: 40,    // a guild typo now and then is fine; 40+ in a day is guessing
  authedIps: 40,            // more distinct signed-in IPs than a guild plausibly has -> passphrase may have leaked
  requestsPerIp: 6000,      // ~4/min all day from one IP: a scraper, not a person
  serverErrors: 5,
  probePaths: 10,           // requests for wp-admin, .env, .git, *.php ... (scanners)
};
const PROBE = /(wp-|wordpress|\.env|\.git|phpmyadmin|\.php|\/admin|\/cgi-bin|\.aws|\.ssh|\/actuator|\/server-status|\.\.)/i;

export type DayReport = {
  window: { from: string; to: string }; requests: number; ips: number; authedIps: number; countries: Record<string, number>;
  failedLogins: number; lockouts: string[]; okLogins: number; serverErrors: number; badPaths: number; probes: number;
  topIps: { ip: string; n: number; authed: boolean; cc: string | null }[]; newCountries: string[]; alerts: string[];
};

export function analyze(hits: Hit[], from: Date, to: Date, priorCountries: Set<string> = new Set()): DayReport {
  const day = hits.filter((h) => { const t = Date.parse(h.ts); return t >= +from && t < +to; });
  const byIp = new Map<string, { n: number; authed: boolean; cc: string | null; failed: number }>();
  let failedLogins = 0, okLogins = 0, serverErrors = 0, badPaths = 0, probes = 0;
  const countries: Record<string, number> = {};
  for (const h of day) {
    const e = byIp.get(h.ip) ?? { n: 0, authed: false, cc: h.cc, failed: 0 };
    e.n++; if (h.a) e.authed = true;
    if (h.p === "/login" && h.m === "POST") {
      if (h.s === 303) okLogins++; else { failedLogins++; e.failed++; }
    }
    if (h.s >= 500) serverErrors++;
    if (h.s === 400) badPaths++;
    if (PROBE.test(h.p)) probes++;
    byIp.set(h.ip, e);
  }
  for (const [, e] of byIp) if (e.cc) countries[e.cc] = (countries[e.cc] ?? 0) + 1;
  const authedIps = [...byIp.values()].filter((e) => e.authed).length;
  const lockouts = [...byIp].filter(([, e]) => e.failed >= LIMITS.failedLoginsPerIp).map(([ip, e]) => `${ip} (${e.cc ?? "?"}, ${e.failed} wrong)`);
  const authedCountries = new Set([...byIp.values()].filter((e) => e.authed && e.cc).map((e) => e.cc!));
  const newCountries = priorCountries.size ? [...authedCountries].filter((c) => !priorCountries.has(c)) : [];
  const topIps = [...byIp].sort((a, b) => b[1].n - a[1].n).slice(0, 5).map(([ip, e]) => ({ ip, n: e.n, authed: e.authed, cc: e.cc }));

  const alerts: string[] = [];
  if (lockouts.length) alerts.push(`${lockouts.length} IP(s) hit the wrong-passphrase lockout: ${lockouts.slice(0, 3).join(", ")}`);
  if (failedLogins >= LIMITS.failedLoginsTotal) alerts.push(`${failedLogins} wrong passphrases in 24h (guessing?)`);
  if (authedIps >= LIMITS.authedIps) alerts.push(`${authedIps} different IPs signed in: more than the guild, the passphrase may have leaked (rotate it)`);
  if (newCountries.length) alerts.push(`signed-in visitors from new countries: ${newCountries.join(", ")}`);
  for (const t of topIps) if (t.n >= LIMITS.requestsPerIp) alerts.push(`${t.ip} (${t.cc ?? "?"}) made ${t.n} requests (scraping?)`);
  if (serverErrors >= LIMITS.serverErrors) alerts.push(`${serverErrors} server errors (5xx)`);
  if (probes >= LIMITS.probePaths) alerts.push(`${probes} scanner probes (wp-admin, .env, .git ...)`);
  return { window: { from: from.toISOString(), to: to.toISOString() }, requests: day.length, ips: byIp.size, authedIps, countries,
    failedLogins, lockouts, okLogins, serverErrors, badPaths, probes, topIps, newCountries, alerts };
}
