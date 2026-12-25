import { expect, test } from "bun:test";
import { makeGate, COOKIE, MAX_FAILS, SESSION_MS } from "../lib/guest-gate";

const PW = "correct horse battery staple", SECRET = "x".repeat(40);
const post = (pw: string, ip = "192.0.2.4") => { const f = new FormData(); f.set("password", pw); return new Request("https://h/login", { method: "POST", body: f, headers: { "cf-connecting-ip": ip } }); };
const get = (path: string, cookie?: string) => new Request(`https://h${path}`, { headers: cookie ? { cookie } : {} });
const cookieOf = (r: Response) => r.headers.get("set-cookie")!.split(";")[0];

test("no cookie: pages get the login form, API and icons get 401", async () => {
  const g = makeGate({ password: PW, secret: SECRET });
  expect(g.check(get("/"))!.status).toBe(200);
  expect(await g.check(get("/#/crafting"))!.text()).toContain('name="password"');
  expect(g.check(get("/api/rank"))!.status).toBe(401);
  expect(g.check(get("/icons/1.jpg"))!.status).toBe(401);
});
test("right passphrase sets a Secure HttpOnly cookie that opens everything; wrong one doesn't", async () => {
  const g = makeGate({ password: PW, secret: SECRET });
  expect((await g.login(post("nope nope nope"))).status).toBe(401);
  const ok = await g.login(post(PW));
  expect(ok.status).toBe(303);
  const sc = ok.headers.get("set-cookie")!;
  for (const flag of ["HttpOnly", "Secure", "SameSite=Lax"]) expect(sc).toContain(flag);
  expect(g.check(get("/api/rank", cookieOf(ok)))).toBeNull();
});
test("forged, expired or old-passphrase cookies are rejected", async () => {
  let t = 1_000_000;
  const g = makeGate({ password: PW, secret: SECRET, now: () => t });
  const c = cookieOf(await g.login(post(PW)));
  expect(g.check(get("/api/x", `${COOKIE}=${Date.now() + 9e9}.forged`))!.status).toBe(401);
  t += SESSION_MS + 1;
  expect(g.check(get("/api/x", c))!.status).toBe(401);
  const rotated = makeGate({ password: PW + "!", secret: SECRET, now: () => 1_000_000 });
  expect(rotated.check(get("/api/x", c))!.status).toBe(401); // changing the passphrase logs everyone out
});
test("failed attempts are limited per IP", async () => {
  const g = makeGate({ password: PW, secret: SECRET });
  for (let i = 0; i < MAX_FAILS; i++) expect((await g.login(post("wrong guess here", "198.51.100.9"))).status).toBe(401);
  expect((await g.login(post(PW, "198.51.100.9"))).status).toBe(429); // even the right one, until the window passes
  expect((await g.login(post(PW, "198.51.100.8"))).status).toBe(303); // other IPs unaffected
});
test("weak configuration is refused", () => {
  expect(() => makeGate({ password: "short", secret: SECRET })).toThrow();
  expect(() => makeGate({ password: PW, secret: "short" })).toThrow();
});
test("X-Forwarded-For can't pick the limiter key", async () => {
  const g = makeGate({ password: PW, secret: SECRET });
  const xff = (pw: string, ip: string) => { const f = new FormData(); f.set("password", pw); return new Request("https://h/login", { method: "POST", body: f, headers: { "x-forwarded-for": ip } }); };
  for (let i = 0; i < MAX_FAILS; i++) await g.login(xff("wrong guess here", `10.0.0.${i}`));
  expect((await g.login(xff(PW, "10.9.9.9"))).status).toBe(429); // all keyed as "local", rotation doesn't help
});
test("the global cap slows IP rotation but never locks out a correct passphrase", async () => {
  const { GLOBAL_MAX_FAILS, UNDER_ATTACK_FAILS } = await import("../lib/guest-gate");
  const g = makeGate({ password: PW, secret: SECRET });
  for (let i = 0; i < MAX_FAILS; i++) await g.login(post("wrong guess here", "198.51.100.66"));
  for (let i = 0; i < GLOBAL_MAX_FAILS; i++) await g.login(post("wrong guess here", `172.16.${i >> 8}.${i & 255}`));
  expect((await g.login(post(PW, "203.0.113.7"))).status).toBe(303); // a fresh IP with the right passphrase gets in
  expect((await g.login(post(PW, "198.51.100.66"))).status).toBe(429); // the per-IP lock still holds
  // Under attack a new IP gets UNDER_ATTACK_FAILS wrong guesses, not MAX_FAILS.
  for (let i = 0; i < UNDER_ATTACK_FAILS; i++) expect((await g.login(post("wrong guess here", "203.0.113.50"))).status).toBe(401);
  expect((await g.login(post(PW, "203.0.113.50"))).status).toBe(429);
});
test("logout is POST only, so a third-party <img> can't log a guest out", () => {
  const g = makeGate({ password: PW, secret: SECRET });
  expect(g.logout(get("/logout")).status).toBe(405);
  const r = g.logout(new Request("https://h/logout", { method: "POST" }));
  expect(r.status).toBe(303);
  expect(r.headers.get("set-cookie")).toContain("Max-Age=0");
});
test("IPv6 clients are limited per /64, IPv4 per address", async () => {
  const { limitKey } = await import("../lib/guest-gate");
  expect(limitKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
  expect(limitKey("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
  expect(limitKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
  expect(limitKey("::ffff:192.0.2.4")).toBe("192.0.2.4");
  expect(limitKey("192.0.2.4")).toBe("192.0.2.4");
  expect(limitKey("local")).toBe("local");
  const g = makeGate({ password: PW, secret: SECRET });
  for (let i = 0; i < MAX_FAILS; i++) expect((await g.login(post("wrong guess here", `2001:db8:5:6::${(i + 1).toString(16)}`))).status).toBe(401);
  expect((await g.login(post(PW, "2001:db8:5:6:ffff::9"))).status).toBe(429); // a new address in the same /64 is still locked
  expect((await g.login(post(PW, "2001:db8:5:7::1"))).status).toBe(303); // the next /64 is someone else
});
test("past the hard ceiling every attempt waits for a global slot; a correct passphrase is slowed, never refused", async () => {
  const { GLOBAL_HARD_FAILS, HARD_SPACING_MS } = await import("../lib/guest-gate");
  let t = 5_000_000;
  const waits: number[] = [];
  const g = makeGate({ password: PW, secret: SECRET, now: () => t, sleep: async (ms) => { waits.push(ms); t += ms; } });
  for (let i = 0; i < GLOBAL_HARD_FAILS; i++) await g.login(post("wrong guess here", `172.20.${i >> 8}.${i & 255}`));
  expect(waits.length).toBe(0); // below the ceiling nobody waits
  const a = g.login(post("wrong guess here", "203.0.113.90")), b = g.login(post(PW, "203.0.113.91"));
  expect((await a).status).toBe(401);
  expect((await b).status).toBe(303);
  expect(waits.length).toBeGreaterThan(0);
  expect(Math.max(...waits)).toBeLessThanOrEqual(HARD_SPACING_MS);
});
test("a full counter map never evicts a live counter to make room", async () => {
  const mod = await import("../lib/guest-gate");
  const g = mod.makeGate({ password: PW, secret: SECRET, now: () => 9_000_000, sleep: async () => {} }); // a flood within one instant
  for (let i = 0; i < mod.MAX_FAILS; i++) await g.login(post("wrong guess here", "198.51.100.200"));
  for (let i = 0; i < mod.MAX_TRACKED + 5; i++) await g.login(post("wrong guess here", `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`));
  expect((await g.login(post(PW, "198.51.100.200"))).status).toBe(429); // the first sprayer's lock survived the flood
});
test("logged-out binary downloads get a plain-text 401, never the login page saved as a fake .exe/.zip", async () => {
  const g = makeGate({ password: PW, secret: SECRET });
  for (const p of ["/addon/ForeverAH-Updater.exe", "/addon/ForeverAH.zip", "/addon/ForeverAH-0.1.0.zip"]) {
    const r = g.check(get(p))!;
    expect({ p, s: r.status, t: r.headers.get("content-type") }).toEqual({ p, s: 401, t: "text/plain; charset=utf-8" });
    expect(await r.text()).toBe("Log in at the site first, then download again.\n");
  }
  expect(g.check(get("/"))!.status).toBe(200); // page navigations keep the login form
  const c = cookieOf(await g.login(post(PW)));
  expect(g.check(get("/addon/ForeverAH-Updater.exe", c))).toBeNull(); // signed in: the download goes through
});
