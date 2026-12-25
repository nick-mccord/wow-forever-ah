// Shared-password gate for the public (guild) copy of the app: serve.ts --public.
// - One passphrase for everyone. A correct one sets a signed, HttpOnly, Secure cookie for 30 days.
// - The cookie is an HMAC over its expiry and a fingerprint of the passphrase, so changing the
//   passphrase logs every guest out at once (that is how access is revoked).
// - Failed logins are limited per client (Cloudflare's CF-Connecting-IP behind the tunnel: the address for IPv4, its
//   /64 for IPv6, since one IPv6 customer holds a whole /64), in memory, so the counters reset on restart. Add an edge
//   rate-limit rule for /login as well (docs/shared-copy.md).
// - Non-browser clients (the ForeverAH desktop updater, updater/) use the same flow: POST /login with the passphrase,
//   keep the cookie, send it as a Cookie header. No second secret and no token in any URL.
// Pure apart from the clock and an in-memory attempt counter; tests drive it with plain Requests.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

// __Host-: the browser only accepts it with Secure, Path=/ and no Domain, so a sibling subdomain can't set or shadow it.
export const COOKIE = "__Host-fah_session";
const DAY = 86_400_000;
export const SESSION_MS = 30 * DAY;
export const MAX_FAILS = 8, FAIL_WINDOW_MS = 15 * 60_000;
// Across all clients: once GLOBAL_MAX_FAILS wrong guesses land in the window (someone rotating addresses), each
// client's allowance drops from MAX_FAILS to UNDER_ATTACK_FAILS. Past GLOBAL_HARD_FAILS, the hard ceiling: every login
// attempt, right or wrong, waits for a global slot, one per HARD_SPACING_MS, so guessing from any number of addresses
// runs at most 1000/HARD_SPACING_MS per second. A correct passphrase from a client that isn't itself locked is never
// answered "wrong" or locked out: it is only slowed, and right and wrong attempts wait alike (no timing tell). If more
// than MAX_WAITING attempts are already queued, a new one is asked to retry (503) without being checked.
// At most MAX_TRACKED clients are remembered. When full, expired counters are dropped, but a live counter is never
// evicted to make room (that would let a sprayer wipe its own history); a client beyond the cap is limited by the
// global slots alone.
export const GLOBAL_MAX_FAILS = 300, UNDER_ATTACK_FAILS = 2, MAX_TRACKED = 10_000;
export const GLOBAL_HARD_FAILS = 600, HARD_SPACING_MS = 500, MAX_WAITING = 200;

export type Gate = {
  /** null = let the request through; otherwise the response to send instead (login page, 401, ...). */
  check(req: Request): Response | null;
  /** POST /login (form field "password"). */
  login(req: Request): Promise<Response>;
  /** POST /logout only, so a third-party page can't log a guest out with an <img>. */
  logout(req: Request): Response;
};

const sha = (s: string) => createHash("sha256").update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(sha(a), sha(b)); // equal-length digests: no length leak

/** Cloudflare sets CF-Connecting-IP and overwrites any client-sent value; the origin is reachable only via
 *  the tunnel. No X-Forwarded-For fallback: a client controls that header. */
export function clientIp(req: Request): string {
  return req.headers.get("cf-connecting-ip") ?? "local";
}

/** The limiter key for a client IP: an IPv4 address as is, an IPv6 address cut to its /64 ("2001:db8:1:2::/64"),
 *  an IPv4-mapped IPv6 address as its IPv4. Anything unparseable is used verbatim. */
export function limitKey(ip: string): string {
  const v4 = ip.match(/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (v4) return v4[1];
  if (!ip.includes(":")) return ip;
  const bare = ip.replace(/%.*$/, "").toLowerCase();
  const [head, tail] = bare.split("::");
  if (bare.split("::").length > 2) return ip;
  const h = head ? head.split(":") : [], t = tail != null ? (tail ? tail.split(":") : []) : null;
  const groups = t == null ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  if (groups.length < 4 || groups.slice(0, 4).some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export function makeGate(opts: { password: string; secret: string; now?: () => number; sleep?: (ms: number) => Promise<unknown> }): Gate {
  if (opts.password.length < 12) throw new Error("guild passphrase must be at least 12 characters");
  if (opts.secret.length < 32) throw new Error("cookie secret must be at least 32 characters");
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const pwTag = sha(`pw:${opts.password}`).toString("hex").slice(0, 16);
  const sign = (exp: number) => createHmac("sha256", opts.secret).update(`v1.${exp}.${pwTag}`).digest("base64url");
  const fails = new Map<string, number[]>();

  const valid = (req: Request) => {
    const c = (req.headers.get("cookie") ?? "").split(/;\s*/).find((x) => x.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    if (!c) return false;
    const [expS, mac] = c.split(".");
    const exp = Number(expS);
    return Number.isFinite(exp) && exp > now() && !!mac && same(mac, sign(exp));
  };
  let globalFails: number[] = [];
  const recent = (ip: string) => (fails.get(ip) ?? []).filter((t) => t > now() - FAIL_WINDOW_MS);
  const sweep = () => {
    const cut = now() - FAIL_WINDOW_MS;
    globalFails = globalFails.filter((t) => t > cut);
    if (globalFails.length > GLOBAL_MAX_FAILS * 4) globalFails = globalFails.slice(-GLOBAL_MAX_FAILS * 4); // bounded; only the cap matters
    if (fails.size > MAX_TRACKED / 2) for (const [ip, ts] of fails) if (!ts.some((t) => t > cut)) fails.delete(ip);
  };
  // The hard ceiling's global slots: one login evaluation per HARD_SPACING_MS while it is in force.
  let nextSlot = 0, waiting = 0;
  const slot = async (): Promise<boolean> => {
    if (globalFails.length < GLOBAL_HARD_FAILS) return true;
    if (waiting >= MAX_WAITING) return false;
    const t = now(), at = Math.max(t, nextSlot);
    nextSlot = at + HARD_SPACING_MS;
    if (at > t) { waiting++; try { await sleep(at - t); } finally { waiting--; } }
    return true;
  };

  return {
    check(req) {
      const path = new URL(req.url).pathname;
      if (path === "/login" || path === "/logout") return null; // handled by login()/logout()
      if (valid(req)) return null;
      // Machine endpoints get a 401 the desktop updater can act on (log in again), not the login page.
      if (path.startsWith("/api/") || path.startsWith("/icons/") || path === "/addon/version.json" || path === "/addon/Data.lua") return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      // Binary downloads (the addon zip, the updater exe) never get the login HTML: a browser following a download link
      // would save that page under the .exe/.zip name, and Windows then calls the file corrupt. A 401 makes the
      // download fail visibly instead.
      if (/^\/addon\/[^/]+\.(exe|zip)$/i.test(path)) return new Response("Log in at the site first, then download again.\n", { status: 401, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
      return loginPage(200);
    },
    async login(req) {
      if (req.method !== "POST") return loginPage(200);
      const key = limitKey(clientIp(req));
      sweep();
      const f = recent(key);
      const allowance = globalFails.length >= GLOBAL_MAX_FAILS ? UNDER_ATTACK_FAILS : MAX_FAILS;
      if (f.length >= allowance) return loginPage(429, "Too many attempts. Try again in 15 minutes.");
      let pw = "";
      try { pw = String((await req.formData()).get("password") ?? ""); } catch { /* not a form */ }
      if (!(await slot())) return loginPage(503, "The site is busy. Try again in a minute.");
      if (!pw || !same(pw, opts.password)) {
        // A client past the tracking cap keeps no counter of its own (no live counter is evicted for it).
        if (fails.has(key) || fails.size < MAX_TRACKED) fails.set(key, [...f, now()]);
        globalFails.push(now());
        return loginPage(401, "Wrong passphrase.");
      }
      fails.delete(key);
      const exp = now() + SESSION_MS;
      return new Response(null, { status: 303, headers: {
        Location: "/",
        "Set-Cookie": `${COOKIE}=${exp}.${sign(exp)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MS / 1000}`,
        "Cache-Control": "no-store",
      } });
    },
    logout(req) {
      if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: { Allow: "POST", "Content-Type": "text/plain", "Cache-Control": "no-store" } });
      return new Response(null, { status: 303, headers: { Location: "/login", "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`, "Cache-Control": "no-store" } });
    },
  };
}

function loginPage(status: number, msg = ""): Response {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Forever AH</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1318;color:#d9e0e8;font:15px/1.5 system-ui,sans-serif}
form{background:#161b22;border:1px solid #2a333f;border-radius:10px;padding:28px 30px;width:min(340px,90vw)}h1{margin:0 0 4px;font-size:20px;color:#e0b04a}
p{margin:0 0 18px;color:#8592a3;font-size:13px}input{width:100%;box-sizing:border-box;padding:10px;border-radius:6px;border:1px solid #2a333f;background:#0f1318;color:inherit;font-size:15px}
button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:6px;background:#e0b04a;color:#111;font-weight:600;font-size:15px;cursor:pointer}.err{color:#f87171;margin:10px 0 0;font-size:13px}</style></head>
<body><form method="post" action="/login"><h1>Forever AH</h1><p>Guild auction-house tracker. Enter the passphrase from Discord.</p>
<input type="password" name="password" autocomplete="current-password" autofocus required aria-label="Passphrase">
<button type="submit">Enter</button>${msg ? `<p class="err" role="alert">${msg}</p>` : ""}</form></body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}
