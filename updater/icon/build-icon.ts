#!/usr/bin/env bun
// Renders updater/icon/forever-f.svg to PNGs (16-256 px) with resvg and packs them into updater/icon/forever-f.ico
// (the exe icon, via --windows-icon) and web/favicon.ico (the site's favicon). The svg and the ico are committed;
// rerun this only when the svg changes:  bun updater/icon/build-icon.ts [--preview <path.png>]
// For 16 and 24 px the fine-detail groups (rim studs, inner ring, stem highlight) are dropped so the F stays legible.
import { Resvg } from "@resvg/resvg-js";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packIco } from "./ico";

export const SIZES = [16, 24, 32, 48, 64, 128, 256];
const DIR = import.meta.dir;
const svg = readFileSync(join(DIR, "forever-f.svg"), "utf8");

const simplify = (s: string) => s.replace(/<!--detail-->[\s\S]*?<!--\/detail-->/g, "");

export function render(size: number): Uint8Array {
  const src = size <= 24 ? simplify(svg) : svg;
  return new Uint8Array(new Resvg(src, { fitTo: { mode: "width", value: size } }).render().asPng());
}

if (import.meta.main) {
  const images = SIZES.map((size) => ({ size, png: render(size) }));
  const ico = packIco(images);
  writeFileSync(join(DIR, "forever-f.ico"), ico);
  const favicon = packIco(images.filter((i) => i.size <= 48));
  writeFileSync(join(DIR, "..", "..", "web", "favicon.ico"), favicon);
  const i = process.argv.indexOf("--preview");
  if (i > 0 && process.argv[i + 1]) {
    writeFileSync(process.argv[i + 1], images.find((x) => x.size === 256)!.png);
    for (const s of [16, 32]) writeFileSync(process.argv[i + 1].replace(/\.png$/, `-${s}.png`), images.find((x) => x.size === s)!.png);
  }
  console.log(`forever-f.ico: ${images.length} sizes, ${ico.length} bytes; web/favicon.ico: ${favicon.length} bytes`);
}
