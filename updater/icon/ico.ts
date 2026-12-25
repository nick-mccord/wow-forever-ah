// A minimal ICO container writer and reader: PNG-encoded entries (supported by Windows Vista and later, and by Bun's
// --windows-icon, which copies each entry into an RT_ICON resource as is).
// Layout: ICONDIR (6 bytes: reserved 0, type 1, count) + one 16-byte ICONDIRENTRY per image + the PNG bytes.

export type IcoImage = { size: number; png: Uint8Array };

export function packIco(images: IcoImage[]): Uint8Array {
  const head = 6 + 16 * images.length;
  const total = head + images.reduce((s, i) => s + i.png.length, 0);
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  v.setUint16(0, 0, true); v.setUint16(2, 1, true); v.setUint16(4, images.length, true);
  let off = head;
  images.forEach((img, n) => {
    if (img.size < 1 || img.size > 256) throw new Error(`icon size ${img.size} out of range`);
    const e = 6 + 16 * n;
    out[e] = img.size === 256 ? 0 : img.size; // width (0 means 256)
    out[e + 1] = img.size === 256 ? 0 : img.size; // height
    out[e + 2] = 0; out[e + 3] = 0; // palette colours, reserved
    v.setUint16(e + 4, 1, true); // planes
    v.setUint16(e + 6, 32, true); // bits per pixel
    v.setUint32(e + 8, img.png.length, true);
    v.setUint32(e + 12, off, true);
    out.set(img.png, off);
    off += img.png.length;
  });
  return out;
}

export function readIco(ico: Uint8Array): IcoImage[] {
  const v = new DataView(ico.buffer, ico.byteOffset, ico.byteLength);
  if (v.getUint16(0, true) !== 0 || v.getUint16(2, true) !== 1) throw new Error("not an ICO");
  const n = v.getUint16(4, true);
  const out: IcoImage[] = [];
  for (let i = 0; i < n; i++) {
    const e = 6 + 16 * i;
    const len = v.getUint32(e + 8, true), off = v.getUint32(e + 12, true);
    out.push({ size: ico[e] || 256, png: ico.subarray(off, off + len) });
  }
  return out;
}
