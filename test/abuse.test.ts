import { expect, test } from "bun:test";
import { analyze, LIMITS, type Hit } from "../lib/abuse";

const from = new Date("2026-12-21T00:00:00Z"), to = new Date("2026-12-22T00:00:00Z");
const h = (over: Partial<Hit>): Hit => ({ ts: "2026-12-21T12:00:00Z", ip: "192.0.2.1", cc: "US", m: "GET", p: "/api/rank", q: 0, s: 200, a: 1, ms: 3, ua: "x", ...over });

test("a quiet guild day raises nothing", () => {
  const r = analyze([h({}), h({ ip: "192.0.2.2" }), h({ m: "POST", p: "/login", s: 303, a: 0 }), h({ m: "POST", p: "/login", s: 401, a: 0 })], from, to);
  expect(r.alerts).toEqual([]);
  expect(r).toMatchObject({ authedIps: 2, okLogins: 1, failedLogins: 1 });
});
test("lockouts, guessing, leaked passphrase, scanners and new countries are flagged", () => {
  const hits: Hit[] = [];
  for (let i = 0; i < LIMITS.failedLoginsPerIp; i++) hits.push(h({ ip: "198.51.100.6", cc: "RU", m: "POST", p: "/login", s: 401, a: 0 }));
  for (let i = 0; i < LIMITS.failedLoginsTotal; i++) hits.push(h({ ip: `203.0.113.${i}`, m: "POST", p: "/login", s: 401, a: 0 }));
  for (let i = 0; i < LIMITS.authedIps; i++) hits.push(h({ ip: `198.51.100.${100 + i}`, cc: i === 0 ? "BR" : "US" }));
  for (let i = 0; i < LIMITS.probePaths; i++) hits.push(h({ ip: "203.0.113.250", p: "/wp-admin/x.php", s: 200, a: 0 }));
  const r = analyze(hits, from, to, new Set(["US"]));
  const all = r.alerts.join(" | ");
  for (const needle of ["lockout", "wrong passphrases", "may have leaked", "new countries: BR", "scanner probes"]) expect(all).toContain(needle);
});
test("hits outside the window are ignored", () => {
  expect(analyze([h({ ts: "2026-12-20T23:59:59Z" })], from, to).requests).toBe(0);
});
