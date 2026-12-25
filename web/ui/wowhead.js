// Pure Wowhead / Blizzard link helpers (no DOM, unit-tested). Hover cards are ui/tooltip.js
// (local cache; the browser asks Wowhead only for Forever-only items Blizzard hasn't published). Zone ids are AreaTable ids.
const WOWHEAD_BASE = "https://www.wowhead.com/forever";
const pid = (n) => {
  const v = Number(n);
  return Number.isInteger(v) && v > 0 ? v : null;
};
const mk = (kind) => (n) => (pid(n) ? `${WOWHEAD_BASE}/${kind}=${pid(n)}` : null);
export const itemUrl = mk("item");
export const npcUrl = mk("npc");
export const zoneUrl = mk("zone");
export const searchUrl = (q) => `${WOWHEAD_BASE}/search?q=${encodeURIComponent(String(q).trim())}`;

/** "Tar Lord (6519)" -> 6519, else null. */
export const npcIdFromSource = (source) => {
  const m = /\((\d+)\)\s*$/.exec(String(source ?? ""));
  return m ? Number(m[1]) : null;
};

/** Blizzard news URL from event notes: a news.blizzard.com / blizzard.com https URL, or "Blizzard news <id>". */
export const blizzardSource = (notes) => {
  const s = String(notes ?? "");
  const u = /https:\/\/(?:[\w-]+\.)*blizzard\.com\/[^\s)"'<>]*/i.exec(s);
  if (u) return u[0].replace(/[.,;]+$/, "");
  const a = /blizzard\s+news\s*(?:article\s*)?#?\s*(\d{6,})/i.exec(s) ?? /news\.blizzard\.com\/[\w-]+\/article\/(\d+)/i.exec(s);
  return a ? `https://news.blizzard.com/en-us/article/${a[1]}` : null;
};
