// serve.ts end to end: the guild copy (--public) and, for contrast, the private copy, each a real `bun serve.ts`
// process on a random port against a throwaway database. The public gate takes its secrets from WFA_TEST_*,
// which serve.ts honours only together with --db (never the live database or the Keychain).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { COOKIE } from "../lib/guest-gate";
import { generateSigningKey } from "../lib/addon-sign";

// A throwaway signing key: the server's addon build signs version.json with it, the updater trusts only it.
const SIGN = generateSigningKey();

const HOUSE = (await Bun.file(join(import.meta.dir, "..", "config.json")).json() as { houseIds: number[] }).houseIds[0];
const PASS = "correct horse battery staple";
const SECRET = "x".repeat(48);
const dir = mkdtempSync(join(tmpdir(), "wfa-serve-"));
const DB = join(dir, "ah.sqlite");
type Srv = { proc: ReturnType<typeof Bun.spawn>; base: string };
const procs: Srv[] = [];

async function start(pub: boolean): Promise<Srv> {
  const args = ["bun", join(import.meta.dir, "..", "serve.ts"), "--port", "0", "--db", DB, "--no-prewarm", ...(pub ? ["--public"] : [])];
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", env: { ...process.env, WFA_TEST_PASSPHRASE: PASS, WFA_TEST_COOKIE_SECRET: SECRET, FOREVER_AH_SIGNING_KEY: SIGN.privateKey } });
  const reader = proc.stdout.getReader();
  let out = "";
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
    const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
    if (m) { reader.releaseLock(); const s = { proc, base: `http://127.0.0.1:${m[1]}` }; procs.push(s); return s; }
  }
  proc.kill();
  throw new Error(`serve.ts did not start: ${out}${await new Response(proc.stderr).text()}`);
}

let pub: Srv, priv: Srv, cookie = "";
beforeAll(async () => {
  const db = openDb(DB); // full schema, no data
  db.query("INSERT INTO fetch_log (house_id, kind, requested_at, status, error) VALUES (?, 'items', ?, 500, 'secret upstream detail')").run(HOUSE, new Date().toISOString());
  db.close();
  pub = await start(true); priv = await start(false); // one at a time: both migrate the same file on start
  const r = await fetch(`${pub.base}/login`, { method: "POST", body: new URLSearchParams({ password: PASS }), redirect: "manual" });
  expect(r.status).toBe(303);
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
  expect(cookie.startsWith(`${COOKIE}=`)).toBe(true);
}, 30_000);
afterAll(() => { for (const s of procs) s.proc.kill(); rmSync(dir, { recursive: true, force: true }); });

const get = (s: Srv, path: string, init: RequestInit = {}, auth = true) =>
  fetch(s.base + path, { redirect: "manual", ...init, headers: { ...(auth ? { cookie } : {}), ...(init.headers as Record<string, string> ?? {}) } });

describe("serve.ts --public", () => {
  test("unauthenticated: pages get the login form, the API a 401", async () => {
    const page = await get(pub, "/", {}, false);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('name="password"');
    expect((await get(pub, "/api/meta", {}, false)).status).toBe(401);
    expect((await get(pub, "/api/%77atch", {}, false)).status).toBe(401);
  });

  test("wrong passphrase is refused", async () => {
    const r = await fetch(`${pub.base}/login`, { method: "POST", body: new URLSearchParams({ password: "not the passphrase" }), redirect: "manual" });
    expect(r.status).toBe(401);
  });

  test("private lists are hidden however the path is spelled", async () => {
    for (const p of ["/api/watch", "/api/%77atch", "/api/WATCH", "/api//watch", "/api/runs", "/api/watch/5"]) {
      const r = await get(pub, p);
      expect([403, 404]).toContain(r.status);
      expect(await r.text()).not.toContain("rows");
    }
    expect((await get(priv, "/api/watch")).status).toBe(200); // the private copy still serves it
  });

  test("every write is refused", async () => {
    for (const method of ["POST", "DELETE", "PUT", "PATCH"]) {
      const r = await get(pub, "/api/events", { method, headers: { "content-type": "application/json" }, body: "{}" });
      expect(r.status).toBe(403);
    }
    expect((await get(pub, "/api/watch/1", { method: "DELETE" })).status).toBe(403);
  });

  test("a malformed %-escape is a 400, not a crash", async () => {
    const r = await get(pub, "/api/%E0%A4%A");
    expect(r.status).toBe(400);
    expect((await get(pub, "/api/meta")).status).toBe(200); // server still up
  });

  test("/api/status leaves out the raw fetch error", async () => {
    const p = await (await get(pub, "/api/status")).json() as Record<string, unknown>;
    expect(p.public).toBe(true);
    expect("lastFetchError" in p).toBe(false);
    expect(JSON.stringify(p)).not.toContain("secret upstream detail");
    const q = await (await get(priv, "/api/status")).json() as Record<string, unknown>;
    expect(q.lastFetchError).toBe("secret upstream detail");
  });

  test("hardening headers on every response", async () => {
    const r = await get(pub, "/api/meta");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  test("character index: owner's copy only; the guild copy answers 404 even when logged in", async () => {
    const r = await get(pub, "/api/characters?q=te&limit=5");
    expect(r.status).toBe(404);
    await r.text();
  });

  test("addon zip: behind the gate on the guild copy, served on both, built beside the --db", async () => {
    const anon = await get(pub, "/addon/ForeverAH.zip", {}, false); // a logged-out download fails (401), never a login page saved as the file
    expect(anon.status).toBe(401);
    expect(anon.headers.get("content-type")).not.toBe("application/zip");
    expect(await anon.text()).toContain("Log in at the site first");
    const r = await get(pub, "/addon/ForeverAH.zip");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/zip");
    const bytes = new Uint8Array(await r.arrayBuffer());
    expect([bytes[0], bytes[1]]).toEqual([0x50, 0x4b]); // "PK"
    expect(new TextDecoder().decode(bytes)).toContain("ForeverAH/Data.lua");
    expect((await get(priv, "/addon/ForeverAH.zip")).status).toBe(200);
    expect((await get(pub, "/addon/ForeverAH.zip", { method: "POST" })).status).toBe(403);
  }, 30_000);

  test("updater endpoints: 401 without the cookie on the guild copy, version.json names the bytes, ETag + 304 on both copies", async () => {
    for (const path of ["/addon/version.json", "/addon/Data.lua"]) {
      const anon = await get(pub, path, {}, false);
      expect(anon.status).toBe(401); // not the login page: the updater re-logs-in on this
      await anon.arrayBuffer();
    }
    for (const s of [pub, priv]) {
      const v = await (await get(s, "/addon/version.json")).json() as { version: string; dataSha256: string; zipSha256: string; zipBytes: number; files: Record<string, string> };
      expect(v.version).toMatch(/^\d+\.\d+/);
      expect(v.files["ForeverAH.toc"]).toMatch(/^[0-9a-f]{64}$/);
      const d = await get(s, "/addon/Data.lua", { headers: { "accept-encoding": "identity" } });
      expect(d.status).toBe(200);
      expect(d.headers.get("etag")).toBe(`"${v.dataSha256}"`);
      const body = new Uint8Array(await d.arrayBuffer());
      expect(new Bun.CryptoHasher("sha256").update(body).digest("hex")).toBe(v.dataSha256);
      const again = await get(s, "/addon/Data.lua", { headers: { "if-none-match": `"${v.dataSha256}"` } });
      expect(again.status).toBe(304);
      expect((await again.arrayBuffer()).byteLength).toBe(0);
      const z = await get(s, "/addon/ForeverAH.zip", { headers: { "if-none-match": `"${v.zipSha256}"` } });
      expect(z.status).toBe(304);
      await z.arrayBuffer();
    }
    expect((await get(pub, "/addon/Data.lua", { method: "POST" })).status).toBe(403);
  }, 30_000);

  test("the desktop updater logs in with the passphrase and installs the addon from the guild copy", async () => {
    const { updateOnce } = await import("../updater/run");
    const addons = join(dir, "AddOns"), home = join(dir, "fah-home");
    const { mkdirSync, readdirSync } = await import("node:fs");
    mkdirSync(addons); mkdirSync(home);
    const state: Record<string, unknown> = {};
    const ctx = { cfg: { url: pub.base, addonsDir: addons, passphrase: { scheme: "plain" as const, value: PASS } }, state, paths: { dir: home, state: join(home, "state.json"), log: join(home, "updater.log") }, log: () => {}, publicKeys: [SIGN.publicKey] };
    const r1 = await updateOnce(ctx);
    expect(r1.action).toBe("zip");
    expect((state.cookie as { value: string }).value.startsWith(`${COOKIE}=`)).toBe(true);
    expect(readdirSync(addons)).toEqual(["ForeverAH"]);
    const r2 = await updateOnce(ctx); // reuses the cookie, nothing changed
    expect(r2).toMatchObject({ action: "none", downloads: 0 });
    const bad = { ...ctx, state: {} as Record<string, unknown>, cfg: { ...ctx.cfg, passphrase: { scheme: "plain" as const, value: "wrong passphrase!!" } } };
    await expect(updateOnce(bad)).rejects.toThrow(/login refused/);
    expect(bad.state.authFailedAt).toBeTruthy();
    await expect(updateOnce(bad)).rejects.toThrow(/waiting before retrying/); // backoff: no second wrong guess
  }, 30_000);

  // Last: breaks the database for both servers.
  test("a 500 shows guests no exception text (the private copy keeps it)", async () => {
    const db = openDb(DB);
    db.exec("DROP TABLE drops");
    db.close();
    const r = await get(pub, "/api/zones");
    expect(r.status).toBe(500);
    const body = await r.text();
    expect(JSON.parse(body)).toEqual({ error: "internal error" });
    expect(body).not.toContain("drops");
    const pr = await get(priv, "/api/zones");
    expect(pr.status).toBe(500);
    expect(await pr.text()).toContain("no such table");
  });
});
