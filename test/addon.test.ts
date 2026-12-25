// ForeverAH addon: Lua serialisation, the Data.lua export, the posting rule (TS side, against the case table the Lua
// side also runs), the zip package, and a block-balance lint of the addon's Lua (no Lua interpreter needed).
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { luaNumber, luaString } from "../lib/lua";
import { addonRows, ANOMALY, CHUNK, exportDataLua, HOW, renderDataLua, rowLua, type AddonRow } from "../lib/addon-export";
import { suggestPrice } from "../lib/addon-suggest";
import { ADDON_DIR, buildAddonZip } from "../lib/addon-package";
import { crc32, makeZip } from "../lib/zip";
import { loadPricing } from "../lib/rank";

const H = 113;
const iso = (h: number) => new Date(Date.UTC(2026, 11, 20) + h * 3_600_000).toISOString();

describe("Lua serialisation", () => {
  test("strings escape backslash, quotes, newlines and control bytes", () => {
    expect(luaString(`a"b\\c`)).toBe(`"a\\"b\\\\c"`);
    expect(luaString("x\ny\r\tz")).toBe(`"x\\ny\\r\\tz"`);
    expect(luaString("\u0001" + "2")).toBe(`"\\0012"`); // three digits, so the following "2" can't join the escape
    expect(luaString("\u007f")).toBe(`"\\127"`);
    expect(luaString("Zul'Farrak é")).toBe(`"Zul'Farrak é"`);
    expect(luaString("]]")).toBe(`"]]"`);
  });
  test("numbers: integers plain, decimals trimmed, non-finite as nil", () => {
    expect(luaNumber(12345)).toBe("12345");
    expect(luaNumber(-0)).toBe("0");
    expect(luaNumber(2.5)).toBe("2.5");
    expect(luaNumber(2.0004)).toBe("2");
    expect(luaNumber(1 / 3, 1)).toBe("0.3");
    expect(luaNumber(-0.04, 1)).toBe("0");
    expect(luaNumber(NaN)).toBe("nil");
    expect(luaNumber(Infinity)).toBe("nil");
    expect(luaNumber(null)).toBe("nil");
  });
});

describe("Data.lua rows", () => {
  const full: AddonRow = { id: 2589, vendorOnly: false, value: 950, how: HOW.ah, min: 900, p20: 1000, median7: 1100, listings: 34, soldPerDay: 12.345, anomaly: ANOMALY.dip, vendor: 13 };
  test("positional fields, sold/day to one decimal", () => {
    expect(rowLua(full)).toBe("D[2589]={950,1,900,1000,1100,34,12.3,2,13}");
  });
  test("missing values are nil; vendor-only items are a bare number", () => {
    expect(rowLua({ ...full, min: null, median7: null, soldPerDay: null })).toBe("D[2589]={950,1,nil,1000,nil,34,nil,2,13}");
    expect(rowLua({ id: 7, vendorOnly: true, vendor: 25 })).toBe("D[7]=25");
  });
  test("render is deterministic and chunks rows into local functions", () => {
    const rows: AddonRow[] = Array.from({ length: CHUNK + 5 }, (_, i) => ({ id: i + 1, vendorOnly: true, vendor: i + 1 }));
    const meta = { updated: 1766000000, house: H, asOf: "2026-12-24T10:00:00.000Z" };
    const a = renderDataLua(rows, meta);
    expect(a).toBe(renderDataLua(rows, meta));
    expect(a.split("do local function f(D)").length - 1).toBe(2);
    expect(a.split("end f(D) end").length - 1).toBe(2);
    expect(a).toContain(`ns.data = {updated=1766000000,house=113,asOf="2026-12-24T10:00:00.000Z",cut=0.05,dipRatio=0.7,count=${CHUNK + 5},items=D}`);
  });
});

describe("export from the database", () => {
  function seed() {
    const db = openDb(":memory:");
    const snap = db.prepare("INSERT INTO snapshots (house_id, kind, fetched_at, market_at, n_auctions) VALUES (?, 'items', ?, ?, 1) RETURNING id");
    const ip = db.prepare("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit, sold_est) VALUES (?, ?, ?, 50, ?, ?, ?, ?)");
    for (let i = 0; i < 21; i++) {
      const t = iso(-40 + i * 2);
      const { id } = snap.get(H, t, t) as { id: number };
      ip.run(id, 10, 20, 990, i === 20 ? 5000 : 1000, i === 20 ? 5000 : 1000, 2); // fresh spike on the last snapshot
      ip.run(id, 11, 1, 300, 300, 300, 0); // single listing: vendor value
    }
    const it = db.prepare("INSERT INTO items (item_id, name, vendor_sell, quality, item_class, item_level) VALUES (?, ?, ?, 1, 'Trade Goods', 20)");
    it.run(10, "Spiky", 10); it.run(11, "Lonely", 50); it.run(12, "Vendor only", 77); it.run(13, "Nothing", 0);
    return db;
  }
  test("market value matches loadPricing to the copper; spike flagged; vendor-only and empty items handled", () => {
    const db = seed();
    const p = loadPricing(db, H);
    const rows = addonRows(p);
    expect(rows.map((r) => r.id)).toEqual([10, 11, 12]); // 13 has neither AH data nor a vendor price
    const r10 = rows[0] as Extract<AddonRow, { vendorOnly: false }>;
    expect(r10.value).toBe(Math.round(p.value(10).v));
    expect(r10.value).toBe(950); // held at the 1000 median, less 5%
    expect(r10.anomaly).toBe(ANOMALY.spike);
    expect(r10.p20).toBe(5000);
    expect(r10.median7).toBe(1000);
    expect(r10.min).toBe(990);
    expect(r10.soldPerDay).toBeCloseTo(p.sold7.get(10)! / 7);
    const r11 = rows[1] as Extract<AddonRow, { vendorOnly: false }>;
    expect(r11.how).toBe(HOW.vendor);
    expect(r11.value).toBe(50);
    expect(rows[2]).toEqual({ id: 12, vendorOnly: true, vendor: 77 });
    const out = exportDataLua(db, H);
    expect(out.rows).toBe(3);
    expect(out.text).toContain("D[12]=77");
    expect(out.text).toContain(`updated=${Math.floor(Date.parse(iso(0)) / 1000)}`);
  });
});

/** The case table in addon/ForeverAH/SuggestCases.lua, one `{ k = v, ... },` per line. */
function luaCases() {
  const text = readFileSync(join(ADDON_DIR, "SuggestCases.lua"), "utf8");
  const out: Record<string, number | string | null>[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*\{(.*)\},\s*$/);
    if (!m) continue;
    const c: Record<string, number | string | null> = {};
    for (const kv of m[1].split(",")) {
      const [k, v] = kv.split("=").map((s) => s.trim());
      c[k] = v === "nil" ? null : v.startsWith('"') ? v.slice(1, -1) : Number(v);
    }
    out.push(c);
  }
  return out;
}

describe("posting suggestion", () => {
  const cases = luaCases();
  test("the shared case table parses", () => expect(cases.length).toBeGreaterThanOrEqual(12));
  for (const [i, c] of cases.entries()) {
    test(`case ${i + 1}: ${c.code}`, () => {
      const got = suggestPrice({ lowest: c.lowest as number | null, median7: c.median7 as number | null, p20: c.p20 as number | null, vendor: c.vendor as number, cut: 0.05, dipRatio: (c.dipRatio as number | undefined) ?? 0.7 });
      expect(got).toEqual({ price: c.price as number | null, code: c.code as never });
    });
  }
  test("never below the vendor break-even, even when undercutting", () => {
    for (const lowest of [1, 50, 99, 100, 101, 500]) {
      const s = suggestPrice({ lowest, median7: null, p20: null, vendor: 95 });
      expect(s.price!).toBeGreaterThanOrEqual(100);
    }
  });
});

describe("zip package", () => {
  /** Minimal reader: entry names and inflated bytes from the central directory. */
  function unzip(z: Uint8Array) {
    const v = new DataView(z.buffer, z.byteOffset, z.byteLength);
    let eocd = z.length - 22;
    while (v.getUint32(eocd, true) !== 0x06054b50) eocd--;
    const n = v.getUint16(eocd + 10, true);
    let p = v.getUint32(eocd + 16, true);
    const out = new Map<string, Uint8Array>();
    for (let i = 0; i < n; i++) {
      const csize = v.getUint32(p + 20, true), nlen = v.getUint16(p + 28, true), elen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true), off = v.getUint32(p + 42, true);
      const crc = v.getUint32(p + 16, true);
      const name = new TextDecoder().decode(z.subarray(p + 46, p + 46 + nlen));
      const lnl = v.getUint16(off + 26, true), lel = v.getUint16(off + 28, true);
      const data = new Uint8Array(inflateRawSync(z.subarray(off + 30 + lnl + lel, off + 30 + lnl + lel + csize)));
      expect(crc32(data)).toBe(crc);
      out.set(name, data);
      p += 46 + nlen + elen + clen;
    }
    return out;
  }
  test("crc32 matches the standard check value", () => expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926));
  test("round-trips entries", () => {
    const z = unzip(makeZip([{ name: "a/", data: new Uint8Array(0) }, { name: "a/b.txt", data: "hello ".repeat(100) }]));
    expect([...z.keys()]).toEqual(["a/", "a/b.txt"]);
    expect(new TextDecoder().decode(z.get("a/b.txt"))).toBe("hello ".repeat(100));
  });
  test("addon zip: root folder ForeverAH/, TOC and every TOC file present, Data.lua from the argument", () => {
    const { zip, files } = buildAddonZip("-- test data\n");
    const z = unzip(zip);
    expect(files.every((f) => f.startsWith("ForeverAH/"))).toBe(true);
    expect(new TextDecoder().decode(z.get("ForeverAH/Data.lua"))).toBe("-- test data\n");
    const toc = new TextDecoder().decode(z.get("ForeverAH/ForeverAH.toc"));
    const listed = toc.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    expect(listed.length).toBeGreaterThan(5);
    for (const f of listed) expect(z.has(`ForeverAH/${f}`)).toBe(true);
    expect(z.has("ForeverAH/LICENSE.txt")).toBe(true);
  });
});

/** Strips comments and strings from Lua source, leaving keywords and punctuation. */
function luaTokens(src: string): string[] {
  let s = src.replace(/--\[(=*)\[[\s\S]*?\]\1\]/g, " ").replace(/\[(=*)\[[\s\S]*?\]\1\]/g, '""');
  s = s.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""').replace(/--[^\n]*/g, " ");
  return s.match(/[A-Za-z_][A-Za-z0-9_]*|[(){}[\]]/g) ?? [];
}

describe("addon Lua lint (no interpreter available: block and bracket balance only)", () => {
  const files = readdirSync(ADDON_DIR).filter((f) => f.endsWith(".lua") && f !== "Data.lua");
  test("finds the addon's Lua files", () => expect(files.length).toBeGreaterThan(3)); // zero files would pass silently
  for (const f of files) {
    test(f, () => {
      const t = luaTokens(readFileSync(join(ADDON_DIR, f), "utf8"));
      let blocks = 0, paren = 0, brace = 0, square = 0;
      for (let i = 0; i < t.length; i++) {
        const w = t[i];
        // while/for open with their `do`; `function`, `if`, `do`, `repeat` open; `end`/`until` close.
        if (w === "function" || w === "if" || w === "do" || w === "repeat") blocks++;
        else if (w === "end" || w === "until") blocks--;
        else if (w === "(") paren++; else if (w === ")") paren--;
        else if (w === "{") brace++; else if (w === "}") brace--;
        else if (w === "[") square++; else if (w === "]") square--;
        expect(blocks).toBeGreaterThanOrEqual(0);
      }
      expect({ blocks, paren, brace, square }).toEqual({ blocks: 0, paren: 0, brace: 0, square: 0 });
      // Lua has no `!=`, `+=` or `//` comments: catch the usual slips from other languages.
      const code = readFileSync(join(ADDON_DIR, f), "utf8").replace(/"(?:\\.|[^"\\\n])*"/g, '""').replace(/--[^\n]*/g, "");
      expect(code).not.toMatch(/!=|\+=|-=|&&|\|\||\/\//);
    });
  }
});
