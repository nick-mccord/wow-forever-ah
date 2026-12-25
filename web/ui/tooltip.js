// Item hover card: Blizzard's tooltip lines (stats, armor, binding, requirements) served from the
// local cache at /api/tooltip/:id, plus the current AH price. One delegated listener covers every
// item link (a.it -> #/item/ID) and anything with data-item-tip="ID"; the only third-party call is the
// Wowhead fallback below, made by the browser for Forever-only items Blizzard hasn't published.
// Pages can also register ready-made cards (setLocalTips) for elements with data-local-tip="KEY": the candidate
// page's paperdoll and talent trees use this for character-specific data (enchants, set pieces, talent ranks).
// Local cards also open on click/tap, so they work on touch screens.
import { esc } from "../core/esc.js";
import { money } from "../core/format.js";

const cache = new Map(); // id -> Promise<tip | null>
let card = null, timer = 0, current = null;
const local = new Map(); // key -> tip, replaced wholesale by the page that owns them

/** Register the cards for this page's data-local-tip elements (replaces any previous set). */
export function setLocalTips(entries) {
  local.clear();
  for (const [k, v] of entries) local.set(String(k), v);
}

/** Item id for a hovered element, or null. Exported for tests. */
export function tipTarget(el) {
  const a = el?.closest?.("a.it[href^='#/item/'], [data-item-tip], [data-local-tip]");
  if (!a) return null;
  if (a.dataset?.localTip != null) {
    const tip = local.get(a.dataset.localTip);
    return tip ? { el: a, id: `l:${a.dataset.localTip}`, tip } : null;
  }
  const raw = a.dataset?.itemTip ?? /#\/item\/(\d+)/.exec(a.getAttribute("href") ?? "")?.[1];
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? { el: a, id } : null;
}

/** Tooltip JSON -> card HTML. Pure; exported for tests. */
export function tipHtml(t) {
  if (t.local) return `<div class="tn q${Number(t.quality ?? 1)}">${esc(t.name)}</div>${t.lines.map((l) => `<div class="tl${l.c ? ` t-${l.c}` : ""}"><span>${esc(l.t)}</span>${l.r ? `<span class="tr">${esc(l.r)}</span>` : ""}</div>`).join("")}`;
  const row = (l) => `<div class="tl${l.c ? ` t-${l.c}` : ""}"><span>${esc(l.t)}</span>${l.r ? `<span class="tr">${esc(l.r)}</span>` : ""}</div>`;
  const ah = t.ah
    ? `<div class="tl t-ah"><span>AH now</span><span class="tr">${money(t.ah.p20 ?? t.ah.min)}${t.ah.listings ? ` · ${Number(t.ah.listings)} listed` : ""}</span></div>`
    : `<div class="tl t-ah t-grey"><span>Not on the AH now</span></div>`;
  const sell = t.sell ? `<div class="tl"><span>Sell price</span><span class="tr">${money(t.sell)}</span></div>` : "";
  return `<div class="tn q${Number(t.quality)}">${esc(t.name)}</div>${t.lines.map(row).join("")}${sell}${ah}`;
}

const load = (id) => {
  if (!cache.has(id)) cache.set(id, fetch(`/api/tooltip/${id}`).then((r) => (r.ok ? r.json() : null)).catch(() => { cache.delete(id); return null; }));
  return cache.get(id);
};

function place(el) {
  const r = el.getBoundingClientRect(), w = card.offsetWidth, h = card.offsetHeight;
  let x = r.right + 12, y = r.top;
  if (x + w > innerWidth - 8) x = Math.max(8, r.left - w - 12);
  if (y + h > innerHeight - 8) y = Math.max(8, innerHeight - h - 8);
  card.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}

function hide() {
  clearTimeout(timer);
  current = null;
  if (card) card.hidden = true;
}

// Wowhead fallback, ONLY for Forever-only items Blizzard hasn't published (the API marks them with
// tip.wowhead). The browser asks Wowhead's public tooltip endpoint (the one its own widget uses; CORS *)
// and we keep the TEXT only: wowheadLines() tokenizes the HTML (no DOM, nothing executed) and nothing from it is
// inserted as markup. Sunset once Blizzard's item API covers these items (item-watch reports the count).
const WH_TIP = (id) => `https://nether.wowhead.com/tooltip/item/${id}?dataEnv=16&locale=0`;
const whCache = new Map();
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
// An out-of-range or malformed numeric entity stays as written (fromCodePoint would throw).
const codePoint = (e, m) => {
  const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
};
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => (e[0] === "#" ? codePoint(e, m) : ENT[e.toLowerCase()] ?? m));
/**
 * Wowhead tooltip HTML -> card lines, by tokenizing tags in document order (no DOM, nothing executed,
 * nothing re-inserted as markup). <br>, rows, divs and tables break lines; <th> starts the right column.
 */
export function wowheadLines(html) {
  const lines = [], s = String(html).replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
  let cur = "";
  const flush = () => { if (cur.trim()) lines.push(cur); cur = ""; };
  for (const m of s.matchAll(/<\/?([a-z0-9]+)[^>]*>|[^<]+/gi)) {
    if (!m[1]) { cur += decode(m[0]); continue; }
    const tag = m[1].toLowerCase();
    if (tag === "br" || tag === "tr" || tag === "div" || tag === "table" || tag === "p") flush();
    else if (tag === "th" && !m[0].startsWith("</")) cur += "\t";
  }
  flush();
  const out = [];
  for (const raw of lines) {
    const [l, r] = raw.split("\t").map((x) => x.replace(/\s+/g, " ").trim());
    if (!l || /^Sell Price/i.test(l)) continue;
    const c = /^(Equip|Use|Chance on hit):/i.test(l) ? "green" : /^\(\d\) Set/.test(l) ? "grey" : undefined;
    out.push({ t: l.slice(0, 200), ...(c ? { c } : {}), ...(r ? { r: r.slice(0, 60) } : {}) });
  }
  return out;
}
async function wowheadTip(tip) {
  if (!whCache.has(tip.id)) {
    whCache.set(tip.id, fetch(WH_TIP(tip.id)).then((r) => (r.ok ? r.json() : null)).catch(() => null));
  }
  const w = await whCache.get(tip.id);
  if (!w?.tooltip) return null;
  const lines = wowheadLines(w.tooltip);
  if (lines[0]?.t === tip.name) lines.shift(); // the card prints the name itself
  const crafted = tip.lines.find((l) => /^Crafted with/.test(l.t));
  return { ...tip, quality: Number.isInteger(w.quality) ? w.quality : tip.quality,
    lines: [...lines, ...(crafted ? [{ ...crafted, c: "grey" }] : []), { t: "Item data: Wowhead (not in Blizzard's API yet)", c: "grey" }] };
}

async function show(t) {
  current = t.id;
  if (t.tip) { // registered card: no fetch
    card.innerHTML = tipHtml({ ...t.tip, local: true });
    card.hidden = false;
    place(t.el);
    return;
  }
  const tip = await load(t.id);
  if (current !== t.id || !tip || !t.el.isConnected) return;
  const shown = (tip.wowhead && (await wowheadTip(tip))) || tip; // Wowhead's data when Blizzard has none; recipe card if that fails
  if (current !== t.id || !t.el.isConnected) return;
  card.innerHTML = tipHtml(shown);
  card.hidden = false;
  place(t.el);
}

export function initItemTooltips(root = document) {
  card = document.createElement("div");
  card.className = "itip";
  card.setAttribute("role", "tooltip");
  card.hidden = true;
  document.body.appendChild(card);
  const enter = (e) => {
    const t = tipTarget(e.target);
    if (!t || t.id === current) return;
    clearTimeout(timer);
    timer = setTimeout(() => show(t), 120);
  };
  const leave = (e) => {
    const t = tipTarget(e.target);
    if (t && !t.el.contains(e.relatedTarget)) hide();
  };
  root.addEventListener("mouseover", enter);
  root.addEventListener("mouseout", leave);
  root.addEventListener("focusin", enter);
  root.addEventListener("focusout", hide);
  root.addEventListener("click", (e) => { // tap on touch screens: hover never fires there
    const t = tipTarget(e.target);
    if (t?.tip && !e.target.closest?.("a[href]")) { clearTimeout(timer); if (current === t.id && !card.hidden) hide(); else show(t); }
  });
  addEventListener("scroll", hide, { passive: true });
  addEventListener("hashchange", hide);
}
