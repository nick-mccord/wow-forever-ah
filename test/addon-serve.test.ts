// lib/addon-serve.ts: strong ETags that always describe the bytes sent, including the updater exe's gzip twin.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../lib/addon-package";
import { fileCache, sendCached } from "../lib/addon-serve";

const gzReq = new Request("https://h/addon/ForeverAH-Updater.exe", { headers: { "accept-encoding": "gzip" } });

test("a gzip twin that unpacks to the same bytes is served under the -gz tag; a stale or foreign one is ignored", async () => {
  const d = mkdtempSync(join(tmpdir(), "wfa-serve-"));
  try {
    const exe = join(d, "x.exe"), body = new TextEncoder().encode("MZ fake exe ".repeat(100));
    writeFileSync(exe, body);
    writeFileSync(`${exe}.gz`, Bun.gzipSync(body));
    const later = new Date(Date.now() + 5000); utimesSync(`${exe}.gz`, later, later);
    let f = fileCache(exe, { stream: true })()!;
    expect(f.sha).toBe(sha256Hex(body));
    let r = sendCached(gzReq, f, {});
    expect(r.headers.get("etag")).toBe(`"${f.sha}-gz"`);
    expect(r.headers.get("content-encoding")).toBe("gzip");

    writeFileSync(`${exe}.gz`, Bun.gzipSync(new TextEncoder().encode("something else"))); utimesSync(`${exe}.gz`, later, later);
    f = fileCache(exe, { stream: true })()!;
    r = sendCached(gzReq, f, {});
    expect(r.headers.get("content-encoding")).toBeNull(); // not the hashed bytes: plain file served instead
    expect(r.headers.get("etag")).toBe(`"${f.sha}"`);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(body);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
