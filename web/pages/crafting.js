// #/crafting  Profit per craft.
import { $, app, esc, api, hashParams, setHashParams, showLoadError } from "../core/dom.js";
import { money, moneyText, n } from "../core/format.js";
import { itemLink } from "../core/links.js";
import { starBtn } from "../ui/star.js";
import { bindFlags, flagControls, flagsFromHash, flagsToParams } from "../core/flags.js";
import { info } from "../core/info.js";
import { sparkline, fewListings } from "../ui/spark.js";
import { ahNowLine, AHNOW_TIP, VALUE_TIP } from "../ui/ahnow.js";
import { craftFlags, marginTxt, reagentChips, shoppingList, sold } from "../ui/recipes.js";

function profitMove(r, prev) {
  if (!prev) return `<span class="muted">-</span>`;
  if (r.profit == null || r.prevProfit == null) return `<span class="muted">-</span>`;
  const d = r.profit - r.prevProfit;
  if (Math.abs(d) < 1) return `<span class="muted">=</span>`;
  return `<span style="color:${d > 0 ? "#4ade80" : "#f87171"}" title="Profit was ${esc(moneyText(r.prevProfit))}">${money(d, { sign: true })}</span>`;
}

export async function pageCrafting() {
  const p = hashParams();
  const st = { profession: p.get("profession") ?? "", minProfitG: p.get("minProfitG") ?? "", minMargin: p.get("minMargin") ?? "", minSold: p.get("minSold") ?? "", incomplete: p.get("incomplete") === "1", q: p.get("q") ?? "", ...flagsFromHash(p) };
  app.innerHTML = `<h1>Crafting</h1>
    <div class="sub">Profit per craft at current prices, after a 5% AH cut. ${info("Product value (AH net of the assumed 5% cut, vendor sell as a floor) minus reagents bought at the cheaper of AH min and vendor. Mats are priced at market, so profit is what crafting earns over selling the mats.")}</div>
    <div class="controls">
      <label>Profession <select id="cp"><option value="">All</option></select></label>
      <label>Min profit (g) <input id="cmp" type="number" step="0.1" value="${esc(st.minProfitG)}"></label>
      <label>Min margin % ${info("Profit divided by cost.")} <input id="cmm" type="number" step="5" value="${esc(st.minMargin)}"></label>
      <label>Min sold/day ${info("Estimated product units sold per day over 7 days. Rows with unknown sales (under 24h of history) are kept.")} <input id="cms" type="number" min="0" step="0.5" value="${esc(st.minSold)}"></label>
      <label><input id="cinc" type="checkbox" ${st.incomplete ? "" : "checked"}> Hide incomplete</label>
      <label>Search <input id="cq" type="search" class="txt" value="${esc(st.q)}" placeholder="recipe name"></label>
      ${flagControls(st)}
    </div><div id="ctbl"><p class="muted">Loading…</p></div>`;
  const apply = () => {
    const np = new URLSearchParams();
    for (const k of ["profession", "minProfitG", "minMargin", "minSold", "q"]) if (st[k]) np.set(k, st[k]);
    if (st.incomplete) np.set("incomplete", "1");
    flagsToParams(np, st);
    setHashParams("#/crafting", np);
    loadCraftTable(st);
  };
  $("#cp").addEventListener("change", (e) => { st.profession = e.target.value; apply(); });
  $("#cmp").addEventListener("change", (e) => { st.minProfitG = e.target.value; apply(); });
  $("#cmm").addEventListener("change", (e) => { st.minMargin = e.target.value; apply(); });
  $("#cms").addEventListener("change", (e) => { st.minSold = e.target.value; apply(); });
  $("#cinc").addEventListener("change", (e) => { st.incomplete = !e.target.checked; apply(); });
  bindFlags(st, apply);
  let t;
  $("#cq").addEventListener("input", (e) => { clearTimeout(t); t = setTimeout(() => { st.q = e.target.value.trim(); apply(); }, 250); });
  loadCraftTable(st);
}

let craftTicket = 0;
async function loadCraftTable(st) {
  const qs = new URLSearchParams({ top: "200" });
  if (st.profession) qs.set("profession", st.profession);
  if (st.minProfitG !== "") qs.set("minProfit", String(Math.round(Number(st.minProfitG) * 10000)));
  if (st.minMargin !== "") qs.set("minMargin", st.minMargin);
  if (st.minSold !== "") qs.set("minSold", st.minSold);
  if (st.incomplete) qs.set("incomplete", "1");
  if (st.q) qs.set("q", st.q);
  if (st.grey) qs.set("grey", "1");
  if (st.suspect) qs.set("suspect", "1");
  const ticket = ++craftTicket;
  let d;
  try { d = await api("/api/crafting?" + qs); }
  catch (err) { const el = $("#ctbl"); if (el && ticket === craftTicket) showLoadError(el, err, () => loadCraftTable(st)); return; }
  const el = $("#ctbl");
  if (!el || ticket !== craftTicket) return;
  const sel = $("#cp");
  if (sel && sel.options.length === 1) {
    sel.insertAdjacentHTML("beforeend", d.professions.map((x) => `<option value="${esc(x.name)}" ${x.name === st.profession ? "selected" : ""}>${esc(x.name)} (${Number(x.priced)}/${Number(x.n)})</option>`).join(""));
  }
  if (!d.recipes) { el.innerHTML = `<p class="muted">No recipe data. Run <code>bun import-recipes.ts</code>.</p>`; return; }
  const vs = d.prev ? `vs ${Math.round(d.prev.hours)}h ago` : "vs 24h ago";
  const rowHtml = (r, i) => `<tr class="${r.incomplete || r.illiquid ? "luck" : ""}" data-i="${i}"><td class="rank">${i + 1}</td>
      <td><span class="sw">${starBtn(r.itemId)}${itemLink(r.itemId, r.itemName, r.quality)}</span>${r.qty !== 1 ? ` <span class="muted">×${r.qty % 1 ? r.qty.toFixed(1) : Number(r.qty)}</span>` : ""} ${craftFlags(r)}${r.recipeChange ? ` <span class="pill rcpill" data-info="${esc(`Recipe changed (found ${r.recipeChange.detected_at.slice(0, 10)}): ${r.recipeChange.summary}`)}">recipe changed</span>` : ""} <button class="cart" type="button" title="Shopping list" aria-label="Shopping list">🛒</button><div class="chips">${reagentChips(r.reagents)}</div></td>
      <td class="muted">${esc(r.profession)}</td><td class="num">${r.skill == null ? `<span class="muted">?</span>` : Number(r.skill)}</td>
      <td class="num">${money(r.cost)}</td><td class="num">${money(r.value)}${ahNowLine(r.ahNow, r.anomaly)}</td><td class="num">${r.profit == null ? `<span class="muted">-</span>` : `<span class="${r.profit >= 0 ? "" : "neg"}">${money(r.profit)}</span>`}</td>
      <td class="num">${marginTxt(r.margin)}</td><td class="spark-cell">${sparkline(r.spark, { lowConfidence: r.lowConfidence, width: 64, height: 18 })}${fewListings(r.lowConfidence)}</td><td class="num">${sold(r.soldPerDay)}</td><td class="num">${n(r.listings)}</td><td class="num">${profitMove(r, d.prev)}</td></tr>`;
  const table = d.rows.length
    ? `<table class="craft"><thead><tr><th>#</th><th>Product</th><th>Profession</th><th class="num">Skill</th><th class="num">Cost${info("Reagents bought at the cheaper of AH min and vendor price.")}</th><th class="num">Value${info(`${VALUE_TIP} Vendor sell is the floor; × quantity made. ${AHNOW_TIP}`)}</th><th class="num">Profit</th><th class="num">Margin${info("Profit divided by cost.")}</th><th>Price 24h${info("Product price trend. Dashed grey line: few listings, low confidence.")}</th><th class="num">Sold/day${info("Estimated units sold per day over 7 days. Counts auctions that vanished while VERY_LONG, so it undercounts. Faded rows are illiquid or incomplete.")}</th><th class="num">Listings${info("Product listings now.")}</th><th class="num">${vs}${info("Profit change vs prices " + (d.prev ? Math.round(d.prev.hours) + "h" : "24h") + " earlier.")}</th></tr></thead><tbody></tbody></table>
    <div id="cmorebox"></div>`
    : `<p class="muted">Nothing matches these filters.</p>`;
  el.innerHTML = table
    + `<div class="note">${d.rows.length} of ${Number(d.total)} · ${Number(d.incomplete)} incomplete hidden${d.prev ? ` · vs prices ${Number(d.prev.hours)}h ago` : ""} ${info("Incomplete = a reagent has no AH or vendor price. Hover a reagent chip for its cost and source. AH cut " + (d.ahCut * 100).toFixed(0) + "% is assumed from Classic.")}</div>`;
  const tbl = el.querySelector("table.craft");
  if (tbl) showRows(tbl, d.rows.map(rowHtml).join(""));
  bindCart(el, d.rows);
}

// 200 rows with reagent chips is ~12k DOM nodes, so only the first PAGE are in the table. Every row is
// parsed up front into an inert <template> (no layout, no image loads) and handed to the sorter as
// table.allRows, so sorting still orders all of them and the top PAGE of the sorted list shows.
const PAGE = 50;
function showRows(table, html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = `<table><tbody>${html}</tbody></table>`;
  table.allRows = [...tpl.content.querySelectorAll("tbody > tr")];
  table.shown = Math.min(PAGE, table.allRows.length);
  table.tBodies[0].append(...table.allRows.slice(0, table.shown));
  const box = $("#cmorebox");
  const paint = () => {
    const left = table.allRows.length - table.shown;
    box.innerHTML = left > 0 ? `<button class="btn" type="button" id="cmore">Show ${Math.min(PAGE, left)} more</button> <button class="btn" type="button" id="call">Show all ${table.allRows.length}</button> <span class="muted">showing ${table.shown} of ${table.allRows.length}</span>` : "";
    box.querySelector("#cmore")?.addEventListener("click", () => more(PAGE));
    box.querySelector("#call")?.addEventListener("click", () => more(Infinity));
  };
  const more = (k) => {
    // Rows already shown keep their place; the next ones come from the current (possibly sorted) order.
    const shown = new Set(table.tBodies[0].rows);
    const next = Math.min(table.allRows.length, table.shown + k);
    table.tBodies[0].append(...table.allRows.slice(table.shown, next).filter((r) => !shown.has(r)));
    table.shown = next;
    paint();
  };
  paint();
}

// Click a row (or its cart button) to toggle an inline shopping list underneath.
// Delegated, so rows shown later by "Show more" or reordered by a sort work too.
function bindCart(el, rows) {
  const table = el.querySelector("table.craft");
  if (!table) return;
  table.tBodies[0].addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-i]");
    if (!tr || (e.target.closest("a, input, .info, [data-info]") && !e.target.closest(".cart"))) return;
    const r = rows[+tr.dataset.i];
    const next = tr.nextElementSibling;
    if (next?.classList.contains("shoprow")) { next.remove(); return; }
    const row = document.createElement("tr");
    row.className = "shoprow";
    row.innerHTML = `<td></td><td colspan="${tr.children.length - 1}"><div class="shopbox"><label>Crafts <input class="shopn" type="number" min="1" step="1" value="1"></label><div class="shopbody">${shoppingList(r, 1)}</div></div></td>`;
    tr.after(row);
    const inp = row.querySelector(".shopn");
    inp.addEventListener("input", () => { row.querySelector(".shopbody").innerHTML = shoppingList(r, inp.value); });
  });
}
