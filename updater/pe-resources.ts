// Stamps the icon and version info into the Windows exe after `bun build --compile`, because Bun refuses
// --windows-icon / --windows-title / --windows-publisher / --windows-version / --windows-description unless it runs ON
// Windows (bun 1.4.2: "only available when compiling on Windows"), and this exe is built on macOS.
//
// How: parse the PE's resource tree, drop the icon (RT_ICON 3, RT_GROUP_ICON 14) and version (RT_VERSION 16)
// resources, add ours, rebuild the tree and write it back IN PLACE into the existing .rsrc section. Bun's own icon is a
// ~270 KB bitmap, so the rebuilt tree (a ~90 KB PNG icon set) fits with room to spare, and no other section moves:
// the code, the .bun payload section and every RVA stay where they were. The rest of the old section is zeroed, the
// resource data directory's size updated and the PE checksum recomputed. If ours ever didn't fit, it throws.
import { readIco } from "./icon/ico";

export const RT_ICON = 3, RT_GROUP_ICON = 14, RT_VERSION = 16, RT_MANIFEST = 24;
const LANG_EN_US = 1033;

type Section = { name: string; vsize: number; va: number; rawSize: number; raw: number };
type Pe = { view: DataView; sections: Section[]; dd: number; checksumOff: number };

function parsePe(b: Uint8Array): Pe {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (view.getUint16(0, true) !== 0x5a4d) throw new Error("not an MZ file");
  const pe = view.getUint32(0x3c, true);
  if (view.getUint32(pe, true) !== 0x4550) throw new Error("no PE signature");
  const nsec = view.getUint16(pe + 6, true), optSize = view.getUint16(pe + 20, true), opt = pe + 24;
  const magic = view.getUint16(opt, true);
  if (magic !== 0x20b && magic !== 0x10b) throw new Error("unknown optional header");
  const sections: Section[] = [];
  for (let i = 0; i < nsec; i++) {
    const s = opt + optSize + 40 * i;
    sections.push({ name: new TextDecoder().decode(b.subarray(s, s + 8)).replace(/\0+$/, ""), vsize: view.getUint32(s + 8, true), va: view.getUint32(s + 12, true), rawSize: view.getUint32(s + 16, true), raw: view.getUint32(s + 20, true) });
  }
  return { view, sections, dd: opt + (magic === 0x20b ? 112 : 96), checksumOff: opt + 64 };
}

/** The PE subsystem (2 = Windows GUI, no console window; 3 = console). */
export function peSubsystem(b: Uint8Array): number {
  const { view } = parsePe(b);
  return view.getUint16(view.getUint32(0x3c, true) + 24 + 68, true);
}

export type Res = { type: number; id: number; lang: number; data: Uint8Array };

function rsrcSection(p: Pe): { sec: Section; rva: number; size: number } {
  const rva = p.view.getUint32(p.dd + 2 * 8, true), size = p.view.getUint32(p.dd + 2 * 8 + 4, true);
  const sec = p.sections.find((s) => rva >= s.va && rva < s.va + Math.max(s.vsize, s.rawSize));
  if (!rva || !sec) throw new Error("exe has no resource section");
  return { sec, rva, size };
}

/** Every resource in the exe (IDs only: a named type, name or language throws, since the rebuild doesn't keep names). */
export function readResources(b: Uint8Array, opts: { dropNamed?: number[] } = {}): Res[] {
  const p = parsePe(b), v = p.view, { sec, rva } = rsrcSection(p);
  const base = rva - sec.va + sec.raw;
  const out: Res[] = [];
  const entries = (o: number) => {
    const n = v.getUint16(o + 12, true) + v.getUint16(o + 14, true);
    return Array.from({ length: n }, (_, i) => ({ id: v.getUint32(o + 16 + 8 * i, true), to: v.getUint32(o + 20 + 8 * i, true) }));
  };
  for (const t of entries(base)) {
    if (t.id & 0x80000000 || !(t.to & 0x80000000)) throw new Error("named resource type");
    for (const n of entries(base + (t.to & 0x7fffffff))) {
      if (n.id & 0x80000000) { if (opts.dropNamed?.includes(t.id)) continue; throw new Error(`named resource in type ${t.id}`); }
      for (const l of entries(base + (n.to & 0x7fffffff))) {
        if (l.to & 0x80000000) throw new Error("resource tree deeper than 3 levels");
        const d = base + l.to, dataRva = v.getUint32(d, true), len = v.getUint32(d + 4, true);
        const ds = p.sections.find((s) => dataRva >= s.va && dataRva < s.va + Math.max(s.vsize, s.rawSize))!;
        const off = dataRva - ds.va + ds.raw;
        out.push({ type: t.id, id: n.id, lang: l.id, data: b.slice(off, off + len) });
      }
    }
  }
  return out;
}

const align = (n: number, a: number) => (n + a - 1) & ~(a - 1);

/** A resource section image for `res`, laid out for a section that starts at `sectionRva`. */
export function buildResourceSection(res: Res[], sectionRva: number): Uint8Array {
  const tree = new Map<number, Map<number, Map<number, Uint8Array>>>();
  for (const r of res) {
    const t = tree.get(r.type) ?? new Map(); tree.set(r.type, t);
    const n = t.get(r.id) ?? new Map(); t.set(r.id, n);
    n.set(r.lang, r.data);
  }
  const sortKeys = <T>(m: Map<number, T>) => [...m.keys()].sort((a, b) => a - b);
  const dirSize = (n: number) => 16 + 8 * n;
  let size = dirSize(tree.size);
  for (const t of tree.values()) { size += dirSize(t.size); for (const n of t.values()) size += dirSize(n.size); }
  const dataEntriesAt = size;
  size += 16 * res.length;
  let dataAt = align(size, 8);
  const blobsStart = dataAt;
  for (const r of res) dataAt = align(dataAt + r.data.length, 8);
  const out = new Uint8Array(dataAt);
  const v = new DataView(out.buffer);
  let dirCursor = 0, entryCursor = dataEntriesAt, blobCursor = blobsStart;
  const writeDir = (keys: number[], child: (k: number) => number) => {
    const at = dirCursor;
    dirCursor += dirSize(keys.length);
    v.setUint16(at + 14, keys.length, true);
    keys.forEach((k, i) => { v.setUint32(at + 16 + 8 * i, k, true); v.setUint32(at + 20 + 8 * i, child(k), true); });
    return at;
  };
  // Breadth-first would also do; depth-first with pre-reserved slots keeps it short: reserve each directory before
  // filling its children so offsets are known when written.
  const rootKeys = sortKeys(tree);
  const rootAt = dirCursor; dirCursor += dirSize(rootKeys.length);
  v.setUint16(rootAt + 14, rootKeys.length, true);
  rootKeys.forEach((tk, ti) => {
    const t = tree.get(tk)!;
    const nameKeys = sortKeys(t);
    const typeAt = dirCursor; dirCursor += dirSize(nameKeys.length);
    v.setUint16(typeAt + 14, nameKeys.length, true);
    v.setUint32(rootAt + 16 + 8 * ti, tk, true); v.setUint32(rootAt + 20 + 8 * ti, (0x80000000 | typeAt) >>> 0, true);
    nameKeys.forEach((nk, ni) => {
      const langs = t.get(nk)!;
      const langAt = writeDir(sortKeys(langs), (lk) => {
        const data = langs.get(lk)!;
        const e = entryCursor; entryCursor += 16;
        v.setUint32(e, sectionRva + blobCursor, true); v.setUint32(e + 4, data.length, true);
        out.set(data, blobCursor); blobCursor = align(blobCursor + data.length, 8);
        return e;
      });
      v.setUint32(typeAt + 16 + 8 * ni, nk, true); v.setUint32(typeAt + 20 + 8 * ni, (0x80000000 | langAt) >>> 0, true);
    });
  });
  return out;
}

/** RT_ICON entries (ids 1..n, each a PNG) plus the RT_GROUP_ICON (id 1) that lists them, from an ICO file. */
export function iconResources(ico: Uint8Array, lang = LANG_EN_US): Res[] {
  const imgs = readIco(ico);
  const group = new Uint8Array(6 + 14 * imgs.length);
  const g = new DataView(group.buffer);
  g.setUint16(2, 1, true); g.setUint16(4, imgs.length, true);
  imgs.forEach((img, i) => {
    const e = 6 + 14 * i;
    group[e] = img.size === 256 ? 0 : img.size; group[e + 1] = img.size === 256 ? 0 : img.size;
    g.setUint16(e + 4, 1, true); g.setUint16(e + 6, 32, true);
    g.setUint32(e + 8, img.png.length, true); g.setUint16(e + 12, i + 1, true);
  });
  return [...imgs.map((img, i) => ({ type: RT_ICON, id: i + 1, lang, data: img.png })), { type: RT_GROUP_ICON, id: 1, lang, data: group }];
}

// ---------- VS_VERSIONINFO ----------

const utf16z = (s: string) => { const b = new Uint8Array((s.length + 1) * 2); for (let i = 0; i < s.length; i++) { b[2 * i] = s.charCodeAt(i) & 0xff; b[2 * i + 1] = s.charCodeAt(i) >> 8; } return b; };
const concat = (parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const pad4 = (b: Uint8Array) => (b.length % 4 ? concat([b, new Uint8Array(4 - (b.length % 4))]) : b);

/** One version-info block: wLength, wValueLength, wType, key, padding, value, padding, children (each child starts on
 *  a 4-byte boundary). wLength counts everything except padding after the block's own end. */
function block(key: string, value: Uint8Array | null, valueLength: number, type: 0 | 1, children: Uint8Array[] = []): Uint8Array {
  let body = pad4(concat([new Uint8Array(6), utf16z(key)]));
  if (value) body = concat([body, value]);
  for (const c of children) body = concat([pad4(body), c]);
  const v = new DataView(body.buffer);
  v.setUint16(0, body.length, true); v.setUint16(2, valueLength, true); v.setUint16(4, type, true);
  return body;
}

export type VersionMeta = { version: string; title: string; description: string; publisher: string; copyright?: string; originalFilename: string };

export function versionResource(m: VersionMeta, lang = LANG_EN_US): Res {
  const [a = 0, b = 0, c = 0, d = 0] = m.version.split(".").map((x) => Number(x) || 0);
  const fixed = new Uint8Array(52), f = new DataView(fixed.buffer);
  f.setUint32(0, 0xfeef04bd, true); f.setUint32(4, 0x00010000, true);
  f.setUint32(8, (a << 16) | b, true); f.setUint32(12, (c << 16) | d, true);
  f.setUint32(16, (a << 16) | b, true); f.setUint32(20, (c << 16) | d, true);
  f.setUint32(24, 0x3f, true); f.setUint32(32, 0x40004, true); f.setUint32(36, 1, true);
  const str = (k: string, val: string) => block(k, utf16z(val), val.length + 1, 1);
  const strings = [
    str("CompanyName", m.publisher), str("FileDescription", m.description), str("FileVersion", m.version),
    str("InternalName", m.title), str("LegalCopyright", m.copyright ?? ""), str("OriginalFilename", m.originalFilename),
    str("ProductName", m.title), str("ProductVersion", m.version),
  ];
  const table = block("040904B0", null, 0, 1, strings);
  const sfi = block("StringFileInfo", null, 0, 1, [table]);
  const tr = new Uint8Array(4); new DataView(tr.buffer).setUint16(0, 0x0409, true); new DataView(tr.buffer).setUint16(2, 0x04b0, true);
  const vfi = block("VarFileInfo", null, 0, 1, [block("Translation", tr, 4, 0)]);
  return { type: RT_VERSION, id: 1, lang, data: block("VS_VERSION_INFO", fixed, 52, 0, [sfi, vfi]) };
}

/** Reads the string table back out of a VS_VERSIONINFO blob (for the build check and tests). */
export function readVersionStrings(data: Uint8Array): Record<string, string> {
  const s = Buffer.from(data).toString("utf16le");
  const out: Record<string, string> = {};
  for (const k of ["CompanyName", "FileDescription", "FileVersion", "ProductName", "ProductVersion", "OriginalFilename"]) {
    const i = s.indexOf(`${k}\0`);
    if (i < 0) continue;
    const rest = s.slice(i + k.length + 1).replace(/^\0+/, "");
    out[k] = rest.slice(0, rest.indexOf("\0"));
  }
  return out;
}

// ---------- Patch ----------

/** PE checksum (the ImageHlp algorithm): 16-bit one's-complement-style sum with the checksum field taken as zero,
 *  plus the file length. Windows only checks it for drivers and some system DLLs; kept correct anyway. */
function peChecksum(b: Uint8Array, checksumOff: number): number {
  let sum = 0;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = b.length & ~1;
  for (let i = 0; i < n; i += 2) {
    if (i === checksumOff || i === checksumOff + 2) continue;
    sum += v.getUint16(i, true);
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  if (b.length & 1) { sum += b[b.length - 1]; sum = (sum & 0xffff) + (sum >>> 16); }
  sum = (sum & 0xffff) + (sum >>> 16);
  return (sum + b.length) >>> 0;
}

/** A copy of `exe` with its icon and version info replaced. Keeps every other resource (the manifest). */
export function stampExe(exe: Uint8Array, ico: Uint8Array, meta: VersionMeta): Uint8Array {
  const out = exe.slice();
  const p = parsePe(out), { sec, rva } = rsrcSection(p);
  if (rva !== sec.va) throw new Error("resource directory doesn't start its section");
  const keep = readResources(out, { dropNamed: [RT_GROUP_ICON] }).filter((r) => r.type !== RT_ICON && r.type !== RT_GROUP_ICON && r.type !== RT_VERSION);
  const lang = keep.find((r) => r.type === RT_MANIFEST)?.lang ?? LANG_EN_US;
  const image = buildResourceSection([...keep, ...iconResources(ico, lang), versionResource(meta, lang)], sec.va);
  if (image.length > sec.rawSize) throw new Error(`resources (${image.length} bytes) don't fit .rsrc (${sec.rawSize})`);
  out.fill(0, sec.raw, sec.raw + sec.rawSize);
  out.set(image, sec.raw);
  p.view.setUint32(p.dd + 2 * 8 + 4, image.length, true);
  p.view.setUint32(p.checksumOff, 0, true);
  p.view.setUint32(p.checksumOff, peChecksum(out, p.checksumOff), true);
  return out;
}
