// Battle.net Game Data API client for WoW: Forever (US).
// Credentials come from env or the macOS Keychain (battlenet-client-id / battlenet-client-secret).
// Rules from the developer portal: Basic-auth header for the token, Bearer header for calls
// (never in the URL); 100 req/s and 36,000 req/h per client; 429 = back off.
import { $ } from "bun";
import { loadConfig } from "./config";

const REGION = "us";
const API = `https://${REGION}.api.blizzard.com`;
export const NS_DYNAMIC = `dynamic-forever-${REGION}`;
export const NS_STATIC = `static-forever-${REGION}`;

const MAX_ATTEMPTS = 3;
let token: { value: string; expiresAt: number } | null = null;

// Credentials: BNET_CLIENT_ID / BNET_CLIENT_SECRET env vars, else macOS Keychain generic passwords
// under account BNET_KEYCHAIN_ACCOUNT, else config keychain.bnetAccount, else "wow-forever-ah".
async function credential(envName: string, service: string): Promise<string> {
  const fromEnv = process.env[envName];
  if (fromEnv) return fromEnv;
  const account = process.env.BNET_KEYCHAIN_ACCOUNT ?? loadConfig().keychain?.bnetAccount ?? "wow-forever-ah";
  return (await $`security find-generic-password -a ${account} -s ${service} -w`.quiet().text()).trim();
}

async function getToken(): Promise<string> {
  if (token && Date.now() < token.expiresAt - 60_000) return token.value;
  const id = await credential("BNET_CLIENT_ID", "battlenet-client-id");
  const secret = await credential("BNET_CLIENT_SECRET", "battlenet-client-secret");
  const res = await fetch("https://oauth.battle.net/token", {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(`${id}:${secret}`),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(apiRetry.timeoutMs),
  });
  if (!res.ok) throw new Error(`token request failed: HTTP ${res.status}`);
  const body = (await res.json()) as { access_token: string; expires_in: number };
  token = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return token.value;
}

/** `kind` is the discriminant: `status` alone can't narrow the union because the error arm is `number`. */
export type ApiResult<T> =
  | { kind: "ok"; status: 200; lastModified: string | null; body: T; bytes: number }
  | { kind: "not-modified"; status: 304; lastModified: string | null }
  | { kind: "error"; status: number; error: string };

/** Retry tuning. Exported so tests can shrink the backoff; production uses the defaults. */
export const apiRetry = { baseMs: 2_000, timeoutMs: 30_000 };

/** GET with Bearer auth, optional If-Modified-Since, and bounded backoff on 429/5xx and on thrown
 *  network errors (socket closed, DNS, per-attempt timeout). Each attempt is capped by AbortSignal.timeout,
 *  so a hung connection can't stall a job. The last attempt's network error is rethrown. */
export async function apiGet<T>(path: string, namespace: string, ifModifiedSince?: string | null): Promise<ApiResult<T>> {
  const url = `${API}${path}${path.includes("?") ? "&" : "?"}namespace=${namespace}&locale=en_US`;
  const backoff = (attempt: number) => Bun.sleep(apiRetry.baseMs * 2 ** attempt); // 4s, 8s
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res: Response;
    let buf: ArrayBuffer | null = null;
    try {
      const headers: Record<string, string> = { Authorization: `Bearer ${await getToken()}` };
      if (ifModifiedSince) headers["If-Modified-Since"] = ifModifiedSince;
      res = await fetch(url, { headers, signal: AbortSignal.timeout(apiRetry.timeoutMs) });
      if (res.status === 200) buf = await res.arrayBuffer(); // the body read can drop mid-stream too
    } catch (e) {
      if (attempt < MAX_ATTEMPTS) { await backoff(attempt); continue; }
      throw e;
    }
    if (buf) return { kind: "ok", status: 200, lastModified: res.headers.get("last-modified"), body: JSON.parse(new TextDecoder().decode(buf)) as T, bytes: buf.byteLength };
    if (res.status === 304) return { kind: "not-modified", status: 304, lastModified: res.headers.get("last-modified") ?? ifModifiedSince ?? null };
    if (res.status === 401 && attempt < MAX_ATTEMPTS) { token = null; continue; }
    if ((res.status === 429 || res.status >= 500) && attempt < MAX_ATTEMPTS) {
      await backoff(attempt);
      continue;
    }
    return { kind: "error", status: res.status, error: (await res.text()).slice(0, 200) };
  }
  return { kind: "error", status: 0, error: "exhausted retries" };
}

// Both /auctions/{house} (non-stackable gear) and /auctions/{house}/commodities (stackables:
// cloth, ore, herbs) return an array keyed `auctions`. Gear carries buyout; commodities carry unit_price.
export type Auction = {
  id: number;
  item: { id: number };
  buyout?: number;
  bid?: number;
  unit_price?: number;
  quantity: number;
  time_left: "SHORT" | "MEDIUM" | "LONG" | "VERY_LONG";
};
