// Pure helpers for patch-watch.ts: split a Blizzard forum post (Discourse "cooked" HTML) into dated
// hotfix sections, date them, and map item names a model returned to our item ids.
export type Section = { date: string | null; text: string; postedAt: string; postId?: number };

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** HTML -> plain text with line breaks kept at block boundaries. */
export function toText(html: string): string {
  return html
    .replace(/<(br|\/p|\/li|\/h[1-6]|\/div|\/ul|\/ol)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|’/g, "'").replace(/&nbsp;/g, " ")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

/** "December 11, 2026" -> "2026-12-11". */
export function isoDate(m: string, d: string, y: string): string {
  return `${y}-${String(MONTHS.indexOf(m.toLowerCase()) + 1).padStart(2, "0")}-${d.padStart(2, "0")}`;
}

/**
 * Split at each line that starts with a date ("December 11, 2026" or "Hotfixes December 14, 2026").
 * Text before the first date (announcements) becomes an undated section if it says anything.
 */
export function splitSections(html: string, postedAt: string): Section[] {
  const lines = toText(html).split("\n");
  const out: Section[] = [];
  let cur: Section | null = null, lead: string[] = [];
  for (const line of lines) {
    const head = /^(?:hotfixes\s+)?(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(20\d\d)\s*$/i.exec(line.trim());
    if (head) {
      if (cur) out.push(cur);
      const m = head[1][0].toUpperCase() + head[1].slice(1).toLowerCase();
      cur = { date: isoDate(m, head[2], head[3]), text: "", postedAt };
      continue;
    }
    if (cur) cur.text += (cur.text ? "\n" : "") + line; else lead.push(line);
  }
  if (cur) out.push(cur);
  const leadText = lead.join("\n").trim();
  if (leadText.length > 40) out.unshift({ date: null, text: leadText, postedAt });
  return out.filter((s) => s.text.trim().length > 0);
}

/** A section dated D posted after D still went live on D (US evening): use the post time if it's within 2 days, else noon UTC of D. */
export function sectionDate(date: string, postedAt: string): string {
  const d = Date.parse(`${date}T12:00:00Z`), p = Date.parse(postedAt);
  return Number.isFinite(p) && p >= d - 86_400_000 && p - d < 2 * 86_400_000 ? new Date(p).toISOString() : new Date(d).toISOString();
}

/** Model-returned names -> known items (exact, case-insensitive; a trailing plural "s" is tolerated). */
export function matchItems(names: string[], byName: Map<string, number>): { id: number; name: string }[] {
  const out = new Map<number, string>();
  for (const raw of names) {
    const n = raw.trim().toLowerCase();
    const id = byName.get(n) ?? (n.endsWith("s") ? byName.get(n.slice(0, -1)) : undefined);
    if (id != null) out.set(id, raw.trim());
  }
  return [...out].map(([id, name]) => ({ id, name }));
}
