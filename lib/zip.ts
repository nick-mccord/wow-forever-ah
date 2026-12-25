// Tiny ZIP writer (deflate, no zip64) for the ForeverAH addon package. No dependencies, no shelling out.
import { deflateRawSync, inflateRawSync } from "node:zlib";

export type ZipEntry = { name: string; data: Uint8Array | string; mtime?: Date };

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(d: Date): { time: number; date: number } {
  const y = Math.max(1980, d.getFullYear());
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

/** A zip archive of the entries, in the given order. Names use forward slashes. */
export function makeZip(entries: ZipEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const local: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const raw = typeof e.data === "string" ? enc.encode(e.data) : e.data;
    const comp = new Uint8Array(deflateRawSync(raw, { level: 9 }));
    const crc = crc32(raw);
    const { time, date } = dosTime(e.mtime ?? new Date());
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 8, true);
    lh.setUint16(10, time, true); lh.setUint16(12, date, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, comp.length, true); lh.setUint32(22, raw.length, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    local.push(new Uint8Array(lh.buffer), name, comp);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 0x0314, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 8, true);
    ch.setUint16(12, time, true); ch.setUint16(14, date, true); ch.setUint32(16, crc, true);
    ch.setUint32(20, comp.length, true); ch.setUint32(24, raw.length, true); ch.setUint16(28, name.length, true);
    ch.setUint32(38, (e.name.endsWith("/") ? 0o40755 : 0o100644) << 16, true); ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + comp.length;
  }
  const cdSize = central.reduce((s, b) => s + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  const parts = [...local, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(parts.reduce((s, b) => s + b.length, 0));
  let p = 0;
  for (const b of parts) { out.set(b, p); p += b.length; }
  return out;
}

/** Hard cap on the total uncompressed size readZip accepts (the addon zip unpacks to well under 2 MB). */
export const ZIP_MAX_TOTAL = 20 * 1024 * 1024;

/** Entries of a zip written by makeZip (or any plain deflate/stored zip without zip64), by name, CRC-checked.
 *  Throws on anything it can't read: a truncated download, an unknown method, a bad CRC, or more than `maxTotal`
 *  uncompressed bytes (each entry is inflated with its declared size as the output limit, so a zip bomb stops early).
 *  Used by the desktop updater. */
export function readZip(z: Uint8Array, maxTotal = ZIP_MAX_TOTAL): Map<string, Uint8Array> {
  const v = new DataView(z.buffer, z.byteOffset, z.byteLength);
  let eocd = z.length - 22;
  const floor = Math.max(0, z.length - 22 - 0xffff);
  while (eocd >= floor && v.getUint32(eocd, true) !== 0x06054b50) eocd--;
  if (eocd < floor) throw new Error("not a zip (no end record)");
  const n = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const out = new Map<string, Uint8Array>();
  const dec = new TextDecoder();
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (p + 46 > z.length || v.getUint32(p, true) !== 0x02014b50) throw new Error("corrupt zip directory");
    const method = v.getUint16(p + 10, true), crc = v.getUint32(p + 16, true), csize = v.getUint32(p + 20, true), usize = v.getUint32(p + 24, true);
    const nlen = v.getUint16(p + 28, true), elen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true), off = v.getUint32(p + 42, true);
    const name = dec.decode(z.subarray(p + 46, p + 46 + nlen));
    if (off + 30 > z.length || v.getUint32(off, true) !== 0x04034b50) throw new Error(`corrupt zip entry ${name}`);
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    if (start + csize > z.length) throw new Error(`truncated zip entry ${name}`);
    total += usize;
    if (total > maxTotal) throw new Error(`zip unpacks to more than ${maxTotal} bytes`);
    const raw = z.subarray(start, start + csize);
    let data: Uint8Array | null;
    try { data = method === 8 ? new Uint8Array(inflateRawSync(raw, { maxOutputLength: Math.max(1, usize) })) : method === 0 ? raw.slice() : null; }
    catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (e instanceof RangeError || code === "ERR_BUFFER_TOO_LARGE") throw new Error(`zip entry ${name} inflates past its declared size`);
      throw new Error(`corrupt deflate data in ${name}`);
    }
    if (!data) throw new Error(`unsupported zip method ${method} for ${name}`);
    if (data.length !== usize) throw new Error(`zip entry ${name} is ${data.length} bytes, not its declared ${usize}`);
    if (crc32(data) !== crc) throw new Error(`CRC mismatch in ${name}`);
    out.set(name, data);
    p += 46 + nlen + elen + clen;
  }
  return out;
}
