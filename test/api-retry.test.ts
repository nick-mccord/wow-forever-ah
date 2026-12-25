import { afterAll, beforeAll, expect, test } from "bun:test";
import { apiGet, apiRetry } from "../lib/api";

// apiGet must retry thrown network errors (a closed socket once cost recipe-watch a whole day).
const realFetch = globalThis.fetch;
const saved = { ...apiRetry };
const savedEnv = { id: process.env.BNET_CLIENT_ID, secret: process.env.BNET_CLIENT_SECRET };
const restore = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
beforeAll(() => {
  process.env.BNET_CLIENT_ID = "test-id";
  process.env.BNET_CLIENT_SECRET = "test-secret";
  apiRetry.baseMs = 1;
});
afterAll(() => {
  globalThis.fetch = realFetch; Object.assign(apiRetry, saved);
  restore("BNET_CLIENT_ID", savedEnv.id); restore("BNET_CLIENT_SECRET", savedEnv.secret); // later files see the real env
});

function mockFetch(apiResponses: (() => Response)[]) {
  let apiCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    expect(init?.signal).toBeInstanceOf(AbortSignal); // every request carries a timeout
    if (url.startsWith("https://oauth.battle.net/")) return Response.json({ access_token: "tok", expires_in: 3600 });
    return apiResponses[apiCalls++]();
  }) as typeof fetch;
  return () => apiCalls;
}

test("retries a thrown network error and then succeeds", async () => {
  const calls = mockFetch([
    () => { throw new Error("The socket connection was closed unexpectedly"); },
    () => new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { "last-modified": "Mon, 21 Dec 2026 10:00:00 GMT" } }),
  ]);
  const r = await apiGet<{ ok: number }>("/x", "ns");
  expect(r.status).toBe(200);
  expect("body" in r && r.body.ok).toBe(1);
  expect(calls()).toBe(2);
});

test("rethrows after the last attempt", async () => {
  const boom = () => { throw new Error("socket closed"); };
  const calls = mockFetch([boom, boom, boom]);
  await expect(apiGet("/x", "ns")).rejects.toThrow("socket closed");
  expect(calls()).toBe(3);
});

test("still backs off on 5xx", async () => {
  const calls = mockFetch([() => new Response("busy", { status: 503 }), () => new Response(null, { status: 304 })]);
  const r = await apiGet("/x", "ns", "Mon, 21 Dec 2026 10:00:00 GMT");
  expect(r.status).toBe(304);
  expect(calls()).toBe(2);
});
