// What the desktop updater trusts: Ed25519-signed version.json, downloads matched to the signed hashes and sizes,
// server file names confined to the addon folder, zip bombs stopped, https only, System32 programs by full path.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { addonVersion, buildAddonZip } from "../lib/addon-package";
import { generateSigningKey, privateKeyFrom, signVersion, verifyVersion, type SignedVersion } from "../lib/addon-sign";
import { makeZip, readZip } from "../lib/zip";
import { entryPath, scanLocal, sha256, validFileKey } from "../updater/core";
import { checkFresh, checkRemote, compareVersions, updateOnce, type Ctx } from "../updater/run";
import { sameSite, siteUrlOk, systemExe, POWERSHELL_REL } from "../updater/setup";

const KEY = generateSigningKey(), OTHER = generateSigningKey();
const priv = privateKeyFrom(KEY.privateKey);
const DATA = "-- data A\n";
const built = buildAddonZip(DATA, { mtime: new Date(0) });
const tocVer = new TextDecoder().decode(built.entries.find((e) => e.name === "ForeverAH/ForeverAH.toc")!.data as Uint8Array).match(/^##\s*Version:\s*(\S+)/m)![1];
const base = addonVersion(tocVer, 1_700_000_000, built.zip, DATA, built.entries);
const signed = () => signVersion(base, priv);

describe("version.json signature", () => {
  test("a signed version.json verifies with its key and not with another", () => {
    expect(verifyVersion(signed(), [KEY.publicKey])).toBe(true);
    expect(verifyVersion(signed(), [OTHER.publicKey])).toBe(false);
    expect(verifyVersion(signed(), [OTHER.publicKey, KEY.publicKey])).toBe(true); // rotation: either trusted key
  });
  test("tampering with any signed field breaks it", () => {
    const tweaks: ((v: SignedVersion) => void)[] = [
      (v) => { v.dataSha256 = sha256("evil"); }, (v) => { v.zipSha256 = sha256("evil"); }, (v) => { v.version = "9.9.9"; },
      (v) => { v.dataUpdated += 1; }, (v) => { v.zipBytes += 1; }, (v) => { v.files["Core.lua"] = sha256("evil"); },
      (v) => { v.files["Extra.lua"] = sha256("x"); }, (v) => { v.signature = Buffer.alloc(64).toString("base64"); },
    ];
    for (const t of tweaks) { const v = structuredClone(signed()); t(v); expect(verifyVersion(v, [KEY.publicKey])).toBe(false); }
  });
  test("missing or malformed signatures fail; key order in the JSON doesn't matter", () => {
    const { signature, ...unsigned } = signed();
    expect(verifyVersion(unsigned, [KEY.publicKey])).toBe(false);
    expect(verifyVersion({ ...unsigned, signature: "not base64!" }, [KEY.publicKey])).toBe(false);
    const reordered = JSON.parse(JSON.stringify({ signature, ...Object.fromEntries(Object.entries(unsigned).reverse()) }));
    expect(verifyVersion(reordered, [KEY.publicKey])).toBe(true);
    expect(verifyVersion(signed(), ["short"])).toBe(false);
  });
  test("checkRemote refuses unsigned, wrongly signed, keyless builds and file names outside the addon", () => {
    expect(() => checkRemote(signed(), [KEY.publicKey])).not.toThrow();
    const { signature: _s, ...unsigned } = signed();
    expect(() => checkRemote(unsigned, [KEY.publicKey])).toThrow(/not signed/);
    expect(() => checkRemote(signed(), [OTHER.publicKey])).toThrow(/signature check failed/);
    expect(() => checkRemote(signed(), [])).toThrow(/no signing key/);
    for (const bad of ["../../x.txt", "C:/x.lua", "/etc/passwd", "a\\b.lua", "sub/../../x"]) {
      const v = signVersion({ ...base, files: { ...base.files, [bad]: sha256("x") } }, priv); // even when signed
      expect(() => checkRemote(v, [KEY.publicKey])).toThrow(/outside the addon folder/);
    }
  });
});

describe("replay protection", () => {
  test("compareVersions orders dotted numbers numerically", () => {
    expect(compareVersions("1.10.0", "1.9.2")).toBeGreaterThan(0);
    expect(compareVersions("0.1.0", "0.1")).toBe(0);
    expect(compareVersions("0.1.0", "0.2.0")).toBeLessThan(0);
  });
  test("checkFresh refuses an older version or older data, and accepts equal or newer", () => {
    const v = signed();
    expect(() => checkFresh(v, {})).not.toThrow();
    expect(() => checkFresh(v, { version: v.version, dataUpdated: v.dataUpdated })).not.toThrow();
    expect(() => checkFresh(v, { dataUpdated: v.dataUpdated + 1 })).toThrow(/older than the installed data/);
    expect(() => checkFresh(v, { version: "99.0.0" })).toThrow(/older than the installed 99\.0\.0/);
    expect(() => checkFresh({ ...v, dataUpdated: "x" as unknown as number }, {})).toThrow(/unexpected shape/);
  });
});

describe("server file names", () => {
  test("only plain addon-relative paths pass", () => {
    for (const ok of ["Core.lua", "sub/a.lua", "ForeverAH.toc"]) expect(validFileKey(ok)).toBe(true);
    for (const bad of ["", "..", "../x", "a/../../x", "/abs", "C:x", "C:\\x", "a\\b", "a//b", "./a"]) expect(validFileKey(bad)).toBe(false);
  });
  test("scanLocal never reads outside the addon folder", () => {
    const d = mkdtempSync(join(tmpdir(), "fah-scan-"));
    try {
      mkdirSync(join(d, "ForeverAH"));
      writeFileSync(join(d, "secret.txt"), "private");
      const l = scanLocal(join(d, "ForeverAH"), { "../secret.txt": "x", "Core.lua": "y" });
      expect(Object.keys(l.files)).toEqual(["Core.lua"]);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe("zip bomb", () => {
  test("an entry that inflates past its declared size is refused", () => {
    const z = makeZip([{ name: "ForeverAH/a.lua", data: new TextEncoder().encode("x".repeat(1000)) }]);
    // Lie in the central directory: declare 10 bytes for a 1000-byte entry.
    const v = new DataView(z.buffer, z.byteOffset, z.byteLength);
    let cd = 0; while (v.getUint32(cd, true) !== 0x02014b50) cd++;
    v.setUint32(cd + 24, 10, true);
    expect(() => readZip(z)).toThrow(/declared size/);
  });
  test("a zip whose declared total exceeds the cap is refused before inflating", () => {
    const big = new Uint8Array(2 * 1024 * 1024);
    const z = makeZip([{ name: "ForeverAH/a.lua", data: big }, { name: "ForeverAH/b.lua", data: big }]);
    expect(readZip(z).size).toBe(2);
    expect(() => readZip(z, 3 * 1024 * 1024)).toThrow(/more than/);
    expect(deflateRawSync(big).length).toBeLessThan(10_000); // why the cap matters: tiny on the wire
  });
});

describe("https and system programs", () => {
  test("site URLs: https anywhere, http only for this machine", () => {
    for (const ok of ["https://ah.example.com", "https://ah.example.com/", "http://127.0.0.1:31350", "http://localhost:8080/"]) expect(siteUrlOk(ok)).toBe(true);
    for (const bad of ["http://ah.example.com", "http://127.0.0.1.evil.com", "http://localhost.evil.com", "ftp://x", "https://", "javascript:alert(1)"]) expect(siteUrlOk(bad)).toBe(false);
  });
  test("System32 programs resolve to absolute paths from SystemRoot, never a bare name", () => {
    expect(systemExe("conhost.exe", { SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\conhost.exe");
    expect(systemExe(POWERSHELL_REL, {})).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(systemExe("schtasks.exe", { SystemRoot: "relative\\dir" })).toBe("C:\\Windows\\System32\\schtasks.exe");
    expect(systemExe("schtasks.exe", { SystemRoot: "C:\\%TEMP%" })).toBe("C:\\Windows\\System32\\schtasks.exe");
  });
  test("Windows device names, trailing dots or spaces and 8.3 aliases are refused", () => {
    for (const bad of ["CON", "nul.lua", "sub/COM1.txt", "LPT9", "Core.lua.", "Core.lua ", "CORE~1.LUA"]) expect({ bad, p: entryPath(`ForeverAH/${bad}`) }).toEqual({ bad, p: null });
    for (const ok of ["Console.lua", "Null.lua", "Data.lua", "a~b.lua"]) expect(entryPath(`ForeverAH/${ok}`)).toBe(ok);
  });
  test("a saved passphrase or cookie only goes back to the same site", () => {
    expect(sameSite("https://ah.example.com", "https://ah.example.com/")).toBe(true);
    expect(sameSite("https://ah.example.com", "https://AH.example.com")).toBe(true);
    expect(sameSite("https://ah.example.com", "https://ah.example.net")).toBe(false);
    expect(sameSite("https://ah.example.com", "https://ah.example.com:8443")).toBe(false);
    expect(sameSite("https://ah.example.com", "http://ah.example.com")).toBe(false);
    expect(sameSite(undefined, "https://ah.example.com")).toBe(false);
    expect(sameSite("not a url", "https://ah.example.com")).toBe(false);
  });
  test("no updater module spawns a Windows program by bare name", () => {
    for (const f of ["gui.ts", "platform.ts", "main.ts"]) {
      const src = readFileSync(join(import.meta.dir, "..", "updater", f), "utf8");
      expect({ f, hit: /spawn(Sync)?\(\s*\[\s*"[a-z]+\.exe"/i.test(src) }).toEqual({ f, hit: false });
    }
  });
});

describe("updateOnce against a fake server", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "fah-trust-")); mkdirSync(join(dir, "AddOns")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function serve(o: { version?: object; zip?: Uint8Array; data?: string }) {
    return Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/addon/version.json") return Response.json(o.version ?? signed());
        if (p === "/addon/ForeverAH.zip") return new Response(o.zip ?? built.zip, { headers: { "Content-Type": "application/zip" } });
        if (p === "/addon/Data.lua") return new Response(o.data ?? DATA);
        return new Response("no", { status: 404 });
      },
    });
  }
  const ctxFor = (url: string): Ctx => ({
    cfg: { url, addonsDir: join(dir, "AddOns"), passphrase: null }, state: {}, publicKeys: [KEY.publicKey],
    paths: { dir, state: join(dir, "state.json"), log: join(dir, "log") }, log: () => {},
  });

  test("a genuine signed update installs", async () => {
    const s = serve({});
    try {
      const r = await updateOnce(ctxFor(`http://127.0.0.1:${s.port}`));
      expect(r.action).toBe("zip");
      expect(existsSync(join(dir, "AddOns", "ForeverAH", "ForeverAH.toc"))).toBe(true);
    } finally { s.stop(true); }
  });
  test("tampered metadata, a missing signature and a tampered file are all refused, and nothing is written", async () => {
    const evilZip = makeZip([{ name: "ForeverAH/ForeverAH.toc", data: new TextEncoder().encode(`## Version: ${tocVer}\n`) }, { name: "ForeverAH/Core.lua", data: new TextEncoder().encode("SendChatMessage('pwned')") }]);
    const { signature: _s, ...unsigned } = signed();
    const cases: [object, RegExp][] = [
      [{ version: { ...signed(), zipSha256: sha256(evilZip), zipBytes: evilZip.length }, zip: evilZip }, /signature check failed/],
      [{ version: unsigned }, /not signed/],
      [{ zip: evilZip }, /doesn't match the signed/],
    ];
    for (const [o, re] of cases) {
      const s = serve(o);
      try { await expect(updateOnce(ctxFor(`http://127.0.0.1:${s.port}`))).rejects.toThrow(re); } finally { s.stop(true); }
      expect(existsSync(join(dir, "AddOns", "ForeverAH", "Core.lua"))).toBe(false);
    }
  });
  test("a tampered Data.lua is refused", async () => {
    const s = serve({});
    try {
      const ctx = ctxFor(`http://127.0.0.1:${s.port}`);
      await updateOnce(ctx); // install
      const next = signVersion(addonVersion(tocVer, 1_700_000_100, built.zip, "-- data B\n", built.entries), priv);
      s.reload({ fetch(req) { const p = new URL(req.url).pathname; return p === "/addon/version.json" ? Response.json(next) : new Response("-- evil\n"); } });
      await expect(updateOnce(ctx)).rejects.toThrow(/Data\.lua hash .* doesn't match the signed/);
      expect(readFileSync(join(dir, "AddOns", "ForeverAH", "Data.lua"), "utf8")).toBe(DATA);
    } finally { s.stop(true); }
  });
  test("an older signed version.json (a replay) is refused and nothing changes", async () => {
    const s = serve({});
    try {
      const ctx = ctxFor(`http://127.0.0.1:${s.port}`);
      const newer = signVersion(addonVersion(tocVer, 1_700_000_500, built.zip, "-- data B\n", built.entries), priv);
      s.reload({ fetch(req) { const p = new URL(req.url).pathname; return p === "/addon/version.json" ? Response.json(newer) : p === "/addon/Data.lua" ? new Response("-- data B\n") : new Response(built.zip, { headers: { "Content-Type": "application/zip" } }); } });
      await updateOnce(ctx); // install
      await updateOnce(ctx); // data B
      expect(ctx.state.dataUpdated).toBe(1_700_000_500);
      s.reload({ fetch(req) { const p = new URL(req.url).pathname; return p === "/addon/version.json" ? Response.json(signed()) : p === "/addon/Data.lua" ? new Response(DATA) : new Response(built.zip, { headers: { "Content-Type": "application/zip" } }); } });
      await expect(updateOnce(ctx)).rejects.toThrow(/older than the installed data.*replay/);
      expect(readFileSync(join(dir, "AddOns", "ForeverAH", "Data.lua"), "utf8")).toBe("-- data B\n");
      expect(ctx.state.dataUpdated).toBe(1_700_000_500);
    } finally { s.stop(true); }
  });
  test("an oversized version.json is refused unread", async () => {
    const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("{" + " ".repeat(200_000) + "}", { headers: { "Content-Type": "application/json" } }) });
    try { await expect(updateOnce(ctxFor(`http://127.0.0.1:${s.port}`))).rejects.toThrow(/version\.json.*more than/); } finally { s.stop(true); }
  });
  test("a 304 for Data.lua that contradicts the signed hash is a retryable failure, not success", async () => {
    const s = serve({});
    try {
      const ctx = ctxFor(`http://127.0.0.1:${s.port}`);
      await updateOnce(ctx);
      const next = signVersion(addonVersion(tocVer, 1_700_000_100, built.zip, "-- data B\n", built.entries), priv);
      s.reload({ fetch(req) { return new URL(req.url).pathname === "/addon/version.json" ? Response.json(next) : new Response(null, { status: 304 }); } });
      await expect(updateOnce(ctx)).rejects.toThrow(/304/);
    } finally { s.stop(true); }
  });
  test("a non-https site is refused before any request", async () => {
    await expect(updateOnce(ctxFor("http://ah.example.com"))).rejects.toThrow(/must be https/);
  });
});
