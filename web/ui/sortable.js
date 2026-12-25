// Sortable tables. Every <table> with a <thead> gets click-to-sort headers (click again to reverse).
// Values are parsed from cell text: g/s/c money, %, ▲/▼ rank moves, numbers, then text. A sort survives
// re-renders (filters, refresh) because it is keyed by the table's header signature and reapplied on insert.
const sortState = new Map(); // header signature -> { col, dir }
const sigOf = (table) => [...table.tHead.rows[0].cells].map((c) => c.textContent.trim()).join("|");

function cellValue(td) {
  if (td.dataset.v != null) return Number(td.dataset.v);
  const t = td.textContent.replace(/\u00a0/g, " ").trim().replace(/^[☆★]\s*/, ""); // watch stars don't sort
  if (!t || t === "-" || t === "?" || /^no pace$/i.test(t)) return null;
  const m = t.match(/^(-|\+)?\s*(?:(\d[\d,]*)g)?\s*(?:(\d+)s)?\s*(?:(\d+)c)?/);
  if (m && (m[2] || m[3] || m[4])) {
    const v = (+(m[2] || "0").replace(/,/g, "")) * 10000 + (+(m[3] || 0)) * 100 + (+(m[4] || 0));
    return m[1] === "-" ? -v : v;
  }
  const cap = t.match(/^([<>])\s*(-?)999%/); // capped percentages from pct()
  if (cap) return cap[1] === ">" ? 1e6 : -1e6;
  const mv = t.match(/^([▲▼])(\d+)/);
  if (mv) return mv[1] === "▲" ? +mv[2] : -mv[2];
  if (t === "=") return 0;
  if (/^new\b/i.test(t)) return 1e9;
  const n = t.match(/^[+-]?\d[\d,]*(\.\d+)?/);
  if (n) return Number(n[0].replace(/,/g, ""));
  return t.toLowerCase();
}

// A table that renders only its first rows (crafting's "Show more") puts every row, rendered or not, in
// table.allRows and the visible count in table.shown; sorting then orders all of them and shows the top.
function applySort(table, col, dir) {
  const body = table.tBodies[0];
  if (!body) return;
  const rows = table.allRows ?? [...body.rows];
  rows.sort((a, b) => {
    const x = a.cells[col] ? cellValue(a.cells[col]) : null, y = b.cells[col] ? cellValue(b.cells[col]) : null;
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1; // blanks last either way
    const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    return dir === "asc" ? c : -c;
  });
  if (table.allRows) body.replaceChildren(...rows.slice(0, table.shown ?? rows.length));
  else body.append(...rows);
  [...table.tHead.rows[0].cells].forEach((th, i) => { th.dataset.sort = i === col ? dir : ""; th.setAttribute("aria-sort", i === col ? (dir === "asc" ? "ascending" : "descending") : "none"); });
}

function sortBy(table, i) {
  const sig = sigOf(table), cur = sortState.get(sig);
  // First click: numbers sort high-to-low (what you usually want), text A-Z.
  const firstNumeric = (table.allRows ?? [...table.tBodies[0].rows]).map((r) => r.cells[i] && cellValue(r.cells[i])).find((v) => v != null);
  const dir = cur?.col === i ? (cur.dir === "asc" ? "desc" : "asc") : (typeof firstNumeric === "number" ? "desc" : "asc");
  sortState.set(sig, { col: i, dir });
  applySort(table, i, dir);
}

// Wrap in a horizontal scroller so a wide table never widens the page. The wrapper only becomes a
// scroll container while the table actually overflows (otherwise sticky headers use the page scroll).
// Pages that write their own <div class="tablewrap"> get the same overflow check (they used to be skipped,
// so Item/Mob/Watchlist tables pushed the whole page sideways on a phone).
function wrap(table) {
  let w = table.parentElement;
  if (!w?.classList.contains("tablewrap")) {
    w = document.createElement("div");
    w.className = "tablewrap";
    table.replaceWith(w);
    w.append(table);
  }
  const check = () => w.classList.toggle("scrolls", table.scrollWidth > w.clientWidth + 1);
  new ResizeObserver(check).observe(w);
  new ResizeObserver(check).observe(table);
  check();
  return w;
}

function wireTable(table) {
  if (!table.tHead || table.dataset.sortable) return;
  table.dataset.sortable = "1";
  wrap(table);
  [...table.tHead.rows[0].cells].forEach((th, i) => {
    th.classList.add("sortable");
    th.tabIndex = 0;
    th.setAttribute("role", "columnheader");
    th.setAttribute("aria-sort", "none");
    th.addEventListener("click", () => sortBy(table, i));
    th.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); sortBy(table, i); table.tHead.rows[0].cells[i].focus(); }
    });
  });
  const saved = sortState.get(sigOf(table));
  if (saved) applySort(table, saved.col, saved.dir);
}

export function initSortable() {
  const hdr = document.querySelector("header");
  const setHdr = () => document.documentElement.style.setProperty("--hdr", hdr.offsetHeight + "px");
  if (hdr) { setHdr(); window.addEventListener("load", setHdr); document.fonts?.ready.then(setHdr); new ResizeObserver(setHdr).observe(hdr); }
  const root = document.getElementById("app") ?? document.body;
  const wireAll = () => root.querySelectorAll("table").forEach(wireTable);
  new MutationObserver(wireAll).observe(root, { childList: true, subtree: true });
  wireAll();
}
