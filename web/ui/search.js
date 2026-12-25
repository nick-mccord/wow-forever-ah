// Header search: lazy index load, fuzzy scoring, keyboard navigation, "/" to focus. Page-aware: on #/candidate…
// it searches characters instead (suggestions from /api/characters, the server's index of characters seen in
// lookups, guild rosters and Warcraft Logs), and Enter on text with no suggestion looks the name up directly.
import { $, esc, apiIndex } from "../core/dom.js";
import { icon, mobHref } from "../core/links.js";
import { CLASS_COLOR, toSlug } from "../pages/candidate.js";

let index = null;
let hits = [], sel = 0;
const ITEM_PLACEHOLDER = "Search items, recipes, mobs  ( / )", CHAR_PLACEHOLDER = "Search characters: Name Surname  ( / )";
const charMode = () => /^#\/candidate(?:[/?]|$)/.test(location.hash);
let charSeq = 0, charTimer = 0, charHitsFor = ""; // the text the current character suggestions answer

async function loadIndex() {
  if (index) return index;
  const d = await apiIndex();
  index = [
    ...d.items.map(([id, name, quality]) => ({ type: "item", id, name, quality, lc: name.toLowerCase() })),
    ...d.mobs.map(([src, zone]) => ({ type: "mob", id: src, name: src, zone, lc: src.toLowerCase() })),
    ...(d.recipes ?? []).map(([rid, name, itemId, prof, quality]) => ({ type: "recipe", id: itemId, rid, name, prof, quality, lc: name.toLowerCase() })),
  ];
  return index;
}

function score(lc, s) {
  if (lc === s) return 1000;
  if (lc.startsWith(s)) return 800 - lc.length;
  const i = lc.indexOf(s);
  if (i > 0 && /[\s(\-']/.test(lc[i - 1])) return 600 - lc.length;
  if (i >= 0) return 400 - i - lc.length / 10;
  // subsequence: every char in order, rewarding tight matches
  let p = 0, gaps = 0;
  for (const ch of s) { const k = lc.indexOf(ch, p); if (k < 0) return -1; gaps += k - p; p = k + 1; }
  return 200 - gaps * 4 - lc.length / 10;
}

export function initSearch() {
  const q = $("#q"), results = $("#results");

  let mode = null;
  function applyMode() {
    const m = charMode() ? "char" : "item";
    if (m === mode) return;
    mode = m;
    q.placeholder = m === "char" ? CHAR_PLACEHOLDER : ITEM_PLACEHOLDER;
    q.setAttribute("aria-label", m === "char" ? "Search characters" : "Search items, recipes and mobs");
    q.value = ""; hits = []; results.hidden = true; results.innerHTML = "";
  }

  function renderResults() {
    const text = q.value.trim();
    if (!hits.length) {
      const free = mode === "char" && toSlug(text).includes("-");
      results.hidden = !text || (mode === "char" && text.length < 2);
      results.innerHTML = !text ? "" : mode === "char"
        ? `<li class="muted">${free ? `No indexed character matches. Enter looks up “${esc(text)}”.` : "No indexed character matches. Type the full Name Surname and press Enter."}</li>`
        : `<li class="muted">No matches</li>`;
      return;
    }
    results.innerHTML = hits.map((h, i) => `<li data-i="${i}" class="${i === sel ? "sel" : ""}">${h.type === "char"
      ? `<span style="color:${CLASS_COLOR[h.classId] ?? "inherit"}">${esc(h.name)} ${esc(h.surname ?? "")}</span><span class="tag">${[h.level ? `${Number(h.level)}${h.class ? ` ${esc(h.class)}` : ""}` : esc(h.class ?? ""), h.guild ? `&lt;${esc(h.guild)}&gt;` : ""].filter(Boolean).join(" · ")}</span>`
      : h.type === "item"
      ? `${icon(h.id)}<span class="q${Number(h.quality)}">${esc(h.name)}</span><span class="tag">item</span>`
      : h.type === "recipe"
        ? `${icon(h.id)}<span class="q${Number(h.quality)}">${esc(h.name)}</span><span class="tag">${esc(h.prof)} · recipe</span>`
        : `<span>${esc(h.name)}</span><span class="tag">${esc(h.zone ?? "")} · mob</span>`}</li>`).join("");
    results.hidden = false;
  }

  // Character mode: debounced, and a response that arrives after a newer keystroke is dropped.
  function charSearch() {
    clearTimeout(charTimer);
    const text = q.value.trim();
    const seq = ++charSeq;
    if (text.length < 2) { hits = []; renderResults(); return; }
    charTimer = setTimeout(async () => {
      let rows = [];
      try {
        const r = await fetch(`/api/characters?q=${encodeURIComponent(text)}&limit=10`);
        rows = r.ok ? await r.json() : []; // 400 = not a name (digits, symbols): no suggestions, Enter still tries
      } catch { rows = []; }
      if (seq !== charSeq) return;
      hits = rows.map((x) => ({ type: "char", ...x }));
      charHitsFor = text;
      sel = 0;
      renderResults();
    }, 120);
  }

  async function doSearch() {
    applyMode();
    if (mode === "char") return charSearch();
    const s = q.value.trim().toLowerCase();
    if (!s) { hits = []; renderResults(); return; }
    const idx = await loadIndex();
    hits = idx.map((e) => ({ e, sc: score(e.lc, s) })).filter((x) => x.sc >= 0)
      .sort((a, b) => b.sc - a.sc || (b.e.type === "item" ? 1 : 0) - (a.e.type === "item" ? 1 : 0))
      .slice(0, 14).map((x) => x.e);
    sel = 0;
    renderResults();
  }

  function openHit(h) {
    if (!h) return;
    location.hash = h.type === "char" ? `#/candidate/${encodeURIComponent(h.slug)}` : h.type === "mob" ? mobHref(h.id) : `#/item/${h.id}`;
    q.value = ""; hits = []; results.hidden = true; q.blur();
  }
  /** Character mode, Enter with no suggestion: look the typed "Name Surname" up, as the old in-page form did. */
  function openFreeText() {
    const s = toSlug(q.value);
    if (!s) return;
    clearTimeout(charTimer); charSeq++;
    location.hash = `#/candidate/${encodeURIComponent(s)}`;
    q.value = ""; hits = []; results.hidden = true; q.blur();
  }

  applyMode();
  window.addEventListener("hashchange", applyMode);
  q.addEventListener("input", doSearch);
  q.addEventListener("focus", () => { applyMode(); if (mode === "item") loadIndex(); if (q.value) doSearch(); });
  q.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { sel = Math.min(sel + 1, hits.length - 1); renderResults(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { sel = Math.max(sel - 1, 0); renderResults(); e.preventDefault(); }
    else if (e.key === "Enter") {
      // Character mode: suggestions still in flight for newer text must not pick an older match.
      const current = mode !== "char" || charHitsFor === q.value.trim();
      if (hits[sel] && current) openHit(hits[sel]); else if (mode === "char") openFreeText();
      e.preventDefault();
    }
    else if (e.key === "Escape") { q.value = ""; hits = []; results.hidden = true; q.blur(); }
  });
  results.addEventListener("mousedown", (e) => {
    const li = e.target.closest("li[data-i]");
    if (li) { e.preventDefault(); openHit(hits[+li.dataset.i]); }
  });
  q.addEventListener("blur", () => setTimeout(() => (results.hidden = true), 100));
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && document.activeElement !== q && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName ?? "")) {
      e.preventDefault(); q.focus(); q.select();
    }
  });
}
