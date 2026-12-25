// Pure tooltip comparison for item-watch.ts.
import type { Tooltip } from "./tooltip";

const QUALITY = ["Poor", "Common", "Uncommon", "Rare", "Epic", "Legendary", "Artifact", "Heirloom"];
const money = (c: number | null) => (c == null ? "none" : c >= 10000 ? `${(c / 10000).toFixed(2).replace(/\.?0+$/, "")}g` : c >= 100 ? `${Math.round(c / 100)}s` : `${c}c`);
const lineText = (l: Tooltip["lines"][number]) => (l.r ? `${l.t} | ${l.r}` : l.t);

/** Random-enchant items ("Monk's Staff of the Owl"): the API previews a random suffix, re-rolled at each data publish. */
const base = (n: string) => { const i = n.lastIndexOf(" of "); return i > 0 ? n.slice(0, i) : n; };
export const suffixOnlyRename = (a: string, b: string) => a !== b && a.includes(" of ") && b.includes(" of ") && base(a) === base(b);

/** Differences a player would notice, e.g. ["+12 Stamina → +15 Stamina", "sell 1.2g → 2g"]; [] when identical. */
export function tooltipDiff(before: Tooltip, after: Tooltip): string[] {
  const out: string[] = [];
  if (suffixOnlyRename(before.name, after.name)) return []; // stats belong to the rolled suffix: not comparable
  if (before.name !== after.name) out.push(`renamed from ${before.name}`);
  if (before.quality !== after.quality) out.push(`quality ${QUALITY[before.quality] ?? before.quality} → ${QUALITY[after.quality] ?? after.quality}`);
  const a = before.lines.map(lineText), b = after.lines.map(lineText);
  const gone = a.filter((x) => !b.includes(x)), added = b.filter((x) => !a.includes(x));
  // Pair a removed line with an added one that starts the same ("Use: Drink to ..."), and show only the
  // words that changed: "Use: … 30 min → 1 hour …".
  const head = (s: string) => s.split(" ").slice(0, 3).join(" ");
  for (const g of gone) {
    const num = (t: string) => t.replace(/[\d.,]+/g, "#");
    const k = added.findIndex((x) => num(x) === num(g)); // same stat, new number: short, show whole lines
    if (k >= 0) { out.push(g.length > 40 ? wordDiff(g, added[k]) : `${g} → ${added[k]}`); added.splice(k, 1); continue; }
    const i = added.findIndex((x) => head(x) === head(g));
    if (i >= 0) { out.push(wordDiff(g, added[i])); added.splice(i, 1); } else out.push(`removed: ${g}`);
  }
  for (const x of added) out.push(`added: ${x}`);
  if ((before.sell ?? null) !== (after.sell ?? null)) out.push(`sell ${money(before.sell)} → ${money(after.sell)}`);
  return out;
}

/** "A B C D" vs "A X D" -> "A … B C → X … D" trimmed to the changed span with one word of context. */
export function wordDiff(a: string, b: string): string {
  const x = a.split(" "), y = b.split(" ");
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  let j = 0;
  while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
  const lead = i > 0 ? `${i > 2 ? x[0] + " … " : x.slice(0, i - 1).join(" ") + (i > 1 ? " " : "")}${x[i - 1]} ` : "";
  const tail = j > 0 ? ` ${x[x.length - j]}${j > 1 ? " …" : ""}` : "";
  return `${lead}${x.slice(i, x.length - j).join(" ")} → ${y.slice(i, y.length - j).join(" ")}${tail}`;
}
