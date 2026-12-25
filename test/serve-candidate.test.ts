// serve.ts candidate routes on the shared copy (--public), end to end against a throwaway database. Only paths
// that must be refused before any upstream call are exercised, so the test never touches Blizzard or WCL.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { ensureRosterSchema, storeClassNames, upsertCharacters } from "../lib/roster";

const PASS = "candidate test passphrase";
const dir = mkdtempSync(join(tmpdir(), "wfa-cand-"));
const DB = join(dir, "ah.sqlite");
let proc: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined, base = "", cookie = "";

beforeAll(async () => {
  const seed = openDb(DB); // one indexed character, so /api/characters has something to find
  ensureRosterSchema(seed);
  storeClassNames(seed, { classes: [{ id: 8, name: "Mage" }] });
  upsertCharacters(seed, [{ slug: "testy-testerson", name: "Testy", surname: "Testerson", level: 60, classId: 8, raceId: 5, faction: "HORDE", guildSlug: "test-guild", guildName: "test guild" }], "roster");
  seed.close();
  const p = Bun.spawn(["bun", join(import.meta.dir, "..", "serve.ts"), "--port", "0", "--db", DB, "--no-prewarm", "--public"],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, WFA_TEST_PASSPHRASE: PASS, WFA_TEST_COOKIE_SECRET: "y".repeat(48) } });
  proc = p;
  const reader = p.stdout.getReader();
  let out = "";
  for (const deadline = Date.now() + 15_000; Date.now() < deadline && !base;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
    const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
    if (m) base = `http://127.0.0.1:${m[1]}`;
  }
  reader.releaseLock();
  if (!base) throw new Error(`serve.ts did not start: ${out}`);
  const r = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ password: PASS }), redirect: "manual" });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
}, 30_000);
afterAll(() => { proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

const get = (path: string, init: RequestInit = {}) => fetch(base + path, { redirect: "manual", ...init, headers: { cookie, ...(init.headers as Record<string, string> ?? {}) } });

test("the candidate API needs the guild login like everything else", async () => {
  expect((await fetch(`${base}/api/candidate/testy-testerson`)).status).toBe(401);
});

test("malformed or path-changing slugs are refused before any upstream call", async () => {
  for (const p of ["/api/candidate/a%2Fb", "/api/candidate/..%2Fx", "/api/candidate/x", "/api/candidate/a-b-c", "/api/candidate/%3Cscript%3E-x", "/api/candidate/"]) {
    const r = await get(p);
    expect(r.status).toBe(400);
    expect(r.headers.get("content-type")).toContain("application/json");
  }
});

test("writes are refused on the shared copy", async () => {
  expect((await get("/api/candidate/testy-testerson", { method: "POST" })).status).toBe(403);
});

test("WCL and render images only exist for characters already looked up (no open proxy)", async () => {
  expect((await get("/api/candidate/nobody-here/wcl")).status).toBe(404);
  const img = await get("/candidate-media/nobody-here/avatar");
  expect(img.status).toBe(404);
  expect(img.headers.get("content-type")).toBe("image/svg+xml");
  const arbitrary = await get("/candidate-media/nobody-here/https%3A%2F%2Fevil.example"); // only avatar|main, never a URL
  expect(arbitrary.status).toBe(404);
  expect(arbitrary.headers.get("content-type")).toBe("image/svg+xml");
  expect((await get("/candidate-media/..%2F..%2Fetc-passwd/avatar")).status).toBe(404);
});

test("talent icons on the shared copy: unknown spell ids get the placeholder without any upstream lookup; bad ids never route", async () => {
  const r = await get("/icons/spell/16039.jpg"); // no candidate looked up on this server, so the id isn't allowed
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toContain("image/svg+xml");
  for (const p of ["/icons/spell/abc.jpg", "/icons/spell/1234567890.jpg", "/icons/spell/-1.jpg", "/icons/spell/1.png", "/icons/x"]) {
    const bad = await get(p);
    expect(bad.status).toBe(404); // a 404 placeholder, not the SPA shell or an upstream lookup
    expect(bad.headers.get("content-type")).toBe("image/svg+xml");
  }
});

test("character autocomplete is NOT served on the shared copy (owner's copy only): 401 logged out, 404 logged in", async () => {
  expect((await fetch(`${base}/api/characters?q=test`)).status).toBe(401); // behind the gate like everything else
  for (const q of ["test", "Testy%20Testers", "", "'%20OR%201%3D1%20--"]) expect((await get(`/api/characters?q=${q}`)).status).toBe(404);
});

test("character autocomplete is GET only", async () => {
  for (const method of ["POST", "PUT", "DELETE"]) expect((await get("/api/characters?q=test", { method })).status).toBe(403); // shared copy: read-only
});
