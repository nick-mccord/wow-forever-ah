// serve.ts request hardening, end to end against a throwaway database: the Host allowlist (DNS-rebinding guard), the
// write guard's Origin and Content-Type checks, headers on the private copy, the shared copy's recompute budget, and the
// refusal of test secrets against the live database. Nothing here calls Blizzard or Warcraft Logs.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { isLiveDb } from "../lib/test-secrets";

const PASS = "hardening test passphrase";
const PUBLIC_HOST = "ah.example.test";
const dir = mkdtempSync(join(tmpdir(), "wfa-hard-"));
const DB = join(dir, "ah.sqlite");
const env = { ...process.env, WFA_TEST_PASSPHRASE: PASS, WFA_TEST_COOKIE_SECRET: "z".repeat(48), WOW_AH_PUBLIC_HOST: PUBLIC_HOST };
type Srv = { proc: ReturnType<typeof Bun.spawn>; base: string; port: string };
const procs: Srv[] = [];

async function start(pub: boolean): Promise<Srv> {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "serve.ts"), "--port", "0", "--db", DB, "--no-prewarm", ...(pub ? ["--public"] : [])], { stdout: "pipe", stderr: "pipe", env });
  const reader = proc.stdout.getReader();
  let out = "";
  for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
    const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
    if (m) { reader.releaseLock(); const s = { proc, base: `http://127.0.0.1:${m[1]}`, port: m[1] }; procs.push(s); return s; }
  }
  proc.kill();
  throw new Error(`serve.ts did not start: ${out}`);
}

let pub: Srv, priv: Srv, cookie = "";
beforeAll(async () => {
  openDb(DB).close(); // full schema, no data
  pub = await start(true); priv = await start(false);
  const r = await fetch(`${pub.base}/login`, { method: "POST", body: new URLSearchParams({ password: PASS }), redirect: "manual" });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
}, 30_000);
afterAll(() => { for (const s of procs) { try { s.proc.kill(); } catch { /* gone */ } } rmSync(dir, { recursive: true, force: true }); });

const req = (s: Srv, path: string, init: RequestInit = {}) => fetch(s.base + path, { redirect: "manual", ...init, headers: { cookie, ...(init.headers as Record<string, string> ?? {}) } });

describe("Host allowlist (DNS rebinding)", () => {
  test("a foreign Host is refused with 421 on both copies, before the gate or any route", async () => {
    for (const s of [priv, pub]) {
      for (const host of [`evil.test:${s.port}`, "evil.test", `127.0.0.1.evil.test:${s.port}`, `127.0.0.1:${Number(s.port) + 1}`]) {
        const r = await req(s, "/api/meta", { headers: { host } });
        expect(r.status).toBe(421);
        expect(await r.text()).not.toContain("house");
      }
    }
  });
  test("127.0.0.1 and localhost with the server's port are accepted on both copies", async () => {
    for (const s of [priv, pub]) for (const host of [`127.0.0.1:${s.port}`, `localhost:${s.port}`, `LOCALHOST:${s.port}`]) {
      expect((await req(s, "/api/meta", { headers: { host } })).status).toBe(200);
    }
  });
  test("the public host is accepted only on the shared copy", async () => {
    expect((await req(pub, "/api/meta", { headers: { host: PUBLIC_HOST } })).status).toBe(200);
    expect((await req(priv, "/api/meta", { headers: { host: PUBLIC_HOST } })).status).toBe(421);
  });
});

describe("write guard", () => {
  const post = (origin: string | null, type: string, extra: Record<string, string> = {}) =>
    req(priv, "/api/events", { method: "POST", headers: { "content-type": type, ...(origin ? { origin } : {}), ...extra }, body: JSON.stringify({ kind: "other", title: "x", at: "2026-12-24T00:00:00Z" }) });
  test("only an exact application/json Content-Type is accepted", async () => {
    expect((await post(null, "text/plain;x=application/json")).status).toBe(415);
    expect((await post(null, "text/plain; charset=application/json")).status).toBe(415);
    expect((await post(null, "application/jsonx")).status).toBe(415);
    expect((await post(null, "Application/JSON; charset=utf-8")).status).toBe(201); // passes the guard and is saved
  });
  test("an unparsable or foreign Origin is a 403, and X-Forwarded-Host can't vouch for one", async () => {
    expect((await post("null", "application/json")).status).toBe(403);
    expect((await post("not a url", "application/json")).status).toBe(403);
    expect((await post(`http://evil.test:${priv.port}`, "application/json")).status).toBe(403);
    expect((await post(`http://evil.test:${priv.port}`, "application/json", { "x-forwarded-host": `evil.test:${priv.port}` })).status).toBe(403);
    expect((await post(`http://localhost:${priv.port}`, "application/json")).status).toBe(201);
  });
});

test("the private copy sends the same CSP and framing headers as the shared copy", async () => {
  for (const path of ["/", "/api/meta"]) {
    const r = await req(priv, path);
    expect(r.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("strict-transport-security")).toBeNull(); // plain http on 127.0.0.1: no HSTS
  }
});

test("logout on the shared copy is POST only", async () => {
  expect((await req(pub, "/logout")).status).toBe(405);
  expect((await req(pub, "/logout", { method: "POST" })).status).toBe(303);
});

describe("shared copy recompute budget", () => {
  test("junk params don't mint cache entries, so they never spend the budget", async () => {
    for (let i = 0; i < 80; i++) {
      const r = await req(pub, `/api/rank?minKills=30&top=100&junk=${i}`, { headers: { "cf-connecting-ip": "192.0.2.10" } });
      expect(r.status).toBe(200);
      await r.arrayBuffer();
    }
  });
  test("a client making too many uncached views gets 429; others and cached views still work", async () => {
    const ip = { "cf-connecting-ip": "192.0.2.20" };
    const statuses: number[] = [];
    for (let i = 1; i <= 70; i++) { const r = await req(pub, `/api/rank?top=${i}`, { headers: ip }); statuses.push(r.status); await r.arrayBuffer(); }
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(60).every((s) => s === 429)).toBe(true);
    expect((await req(pub, "/api/rank?top=5", { headers: ip })).status).toBe(200); // cached: free
    expect((await req(pub, "/api/rank?top=71", { headers: { "cf-connecting-ip": "192.0.2.21" } })).status).toBe(200);
  }, 30_000);
});

describe("shared copy lookup budgets", () => {
  test("uncached per-item views are budgeted per client: one client hitting the cap gets 429, others don't", async () => {
    const ip = { "cf-connecting-ip": "192.0.2.30" };
    let first429 = 0;
    for (let i = 1; i <= 700 && !first429; i++) { const r = await req(pub, `/api/item/${i}`, { headers: ip }); if (r.status === 429) first429 = i; await r.arrayBuffer(); }
    expect(first429).toBe(601); // 600 per client per hour
    for (const p of ["/api/sell/1", "/api/item/1/heatmap", "/api/mob/npc%3A1", "/api/events?from=2026-01-01&to=2026-02-01"])
      expect({ p, s: (await req(pub, p, { headers: ip })).status }).toEqual({ p, s: 429 });
    expect((await req(pub, "/api/events", { headers: ip })).status).toBe(200); // the default events view is not budgeted
    expect((await req(pub, "/api/item/1", { headers: { "cf-connecting-ip": "192.0.2.31" } })).status).not.toBe(429);
  }, 60_000);
  test("the private copy has no lookup budget", async () => {
    for (let i = 0; i < 5; i++) expect((await req(priv, `/api/item/${i + 1}`, { headers: { "cf-connecting-ip": "192.0.2.32" } })).status).not.toBe(429);
  });
  test("fresh candidate lookups are capped per client, not only globally", () => {
    const src = readFileSync(join(import.meta.dir, "..", "serve.ts"), "utf8");
    expect(src).toMatch(/candidateLimit = PUBLIC \? makeLimiter\(CANDIDATE_PER_CLIENT_HOUR, CANDIDATE_PER_HOUR\)/);
    expect(src).toContain("loadCandidate(slug, clientIp(req))");
    expect(src).toContain("if (!candidateLimit(client)) return hit ?? \"busy\";");
  });
});

describe("test secrets never reach the live database", () => {
  // Never spawns a server on the live database: the check is a pure function, tested on temp files, and serve.ts
  // is checked to run it before the gate or any database is opened.
  test("isLiveDb matches the live file through relative paths and symlinks, and nothing else", () => {
    const d = mkdtempSync(join(tmpdir(), "wfa-live-"));
    try {
      const live = join(d, "ah.sqlite"), copy = join(d, "copy.sqlite"), link = join(d, "link.sqlite");
      writeFileSync(live, ""); writeFileSync(copy, ""); symlinkSync(live, link);
      expect(isLiveDb(live, live)).toBe(true);
      expect(isLiveDb(link, live)).toBe(true);
      expect(isLiveDb(join(d, ".", "sub", "..", "ah.sqlite"), live)).toBe(true);
      expect(isLiveDb(copy, live)).toBe(false);
      expect(isLiveDb(join(d, "missing.sqlite"), live)).toBe(false);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  test("serve.ts refuses test secrets with the live --db before building the gate or opening the database", () => {
    const src = readFileSync(join(import.meta.dir, "..", "serve.ts"), "utf8");
    const check = src.indexOf('isLiveDb(values.db!, join(DATA_DIR, "ah.sqlite"))');
    expect(check).toBeGreaterThan(0);
    expect(src.slice(check, check + 300)).toContain("process.exit(1)");
    expect(check).toBeLessThan(src.indexOf("makeGate("));
    expect(check).toBeLessThan(src.indexOf("openDb(DB_PATH)"));
  });
});

test("the page footer shows the served updater exe's sha256 (or nothing when there is no exe)", async () => {
  const html = await (await req(priv, "/")).text();
  expect(html).not.toContain("<!--updater-sha256-->");
  const exe = join(import.meta.dir, "..", "dist", "ForeverAH-Updater.exe");
  if (existsSync(exe)) expect(html).toContain(`sha256 <code>${new Bun.CryptoHasher("sha256").update(readFileSync(exe)).digest("hex")}</code>`);
}, 30_000);
