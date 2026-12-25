// Crafting building blocks shared by the crafting page and the item page.
import { esc } from "../core/dom.js";
import { money, moneyText } from "../core/format.js";
import { icon, itemLink } from "../core/links.js";

const SRC_LABEL = { ah: "AH min", "ah-thin": "AH, thin (<3 listings, p20)", vendor: "vendor" };

export const reagentChips = (rs) => rs.map((g) =>
  // Name on the chip; hovering opens the item card (stats + AH price, ui/tooltip.js via data-item-tip).
  `<a class="chip${g.unit == null ? " miss" : g.source === "ah-thin" ? " thin" : ""}" href="#/item/${Number(g.itemId)}" data-item-tip="${Number(g.itemId)}" aria-label="${esc(
    `${g.name} ×${g.count}: ${g.unit == null ? "no AH or vendor price" : `${moneyText(g.total)} (${moneyText(g.unit)} each, ${SRC_LABEL[g.source]})`}`)}">${icon(g.itemId)}<b>${Number(g.count)}</b><span class="chipname">${esc(g.name)}</span><span class="chipcost">${g.unit == null ? "no price" : moneyText(g.total)}</span></a>`).join("");

export const sold = (x) => (x == null ? `<span class="muted" data-info="needs 24h of history">—</span>` : x.toFixed(x < 10 ? 1 : 0));

export function craftFlags(r) {
  const f = [];
  if (r.incomplete) f.push(`<span class="pill lk" title="A reagent has neither an AH listing nor a vendor price">incomplete</span>`);
  if (r.illiquid) f.push(`<span class="pill lk" title="No estimated sales of the product in 7 days: valued at half (or zero sell-through)">illiquid</span>`);
  if (r.valueHow === "vendor") f.push(`<span class="pill" title="Valued at vendor sell: no AH market (fewer than 3 listings), grey, or vendor beats AH net">vendor</span>`);
  if (r.thinReagents) f.push(`<span class="pill lk" title="${Number(r.thinReagents)} reagent(s) priced from fewer than 3 AH listings">thin mats</span>`);
  return f.join(" ");
}

export const marginTxt = (m) => (m == null ? `<span class="muted">-</span>` : `<span class="${m >= 0 ? "up" : "down"}">${(m * 100).toFixed(0)}%</span>`);

function recipeTable(rows) {
  return `<table class="craft"><thead><tr><th>Product</th><th>Profession</th><th class="num">Skill</th><th>Reagents</th><th class="num">Cost</th><th class="num">Value</th><th class="num">Profit</th><th class="num">Margin</th><th class="num">Sold/day</th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="${r.incomplete || r.illiquid ? "luck" : ""}">
      <td>${itemLink(r.itemId, r.itemName, r.quality)}${r.qty !== 1 ? ` <span class="muted">×${Number(r.qty)}</span>` : ""} ${craftFlags(r)}</td>
      <td class="muted">${esc(r.profession)}</td><td class="num">${r.skill == null ? "?" : Number(r.skill)}</td>
      <td class="chips">${reagentChips(r.reagents)}</td><td class="num">${money(r.cost)}</td><td class="num">${money(r.value)}</td><td class="num">${money(r.profit)}</td><td class="num">${marginTxt(r.margin)}</td><td class="num">${sold(r.soldPerDay)}</td></tr>`).join("")}
  </tbody></table>`;
}

export function craftSections(d) {
  let h = "";
  for (const r of d.craftedFrom ?? []) {
    h += `<h2>Crafted from${(d.craftedFrom.length > 1) ? ` (${esc(r.name)})` : ""}</h2>
      <div class="card"><div class="sub" style="margin-bottom:8px">${esc(r.profession)}${r.skill ? ` ${Number(r.skill)}` : ""}${r.category ? ` · ${esc(r.category)}` : ""} · makes ${Number(r.qty)} · ${r.learned === "recipe-item" ? "learned from a recipe item" : "trainer (presumed)"}</div>
      <table><thead><tr><th>Reagent</th><th class="num">Count</th><th class="num">Unit cost</th><th>Source</th><th class="num">AH min</th><th class="num">Vendor</th><th class="num">Total</th></tr></thead><tbody>
      ${r.reagents.map((g) => `<tr><td>${itemLink(g.itemId, g.name, g.quality)}</td><td class="num">${Number(g.count)}</td><td class="num">${money(g.unit)}</td>
        <td>${g.source ? `<span class="pill${g.source === "ah-thin" ? " lk" : ""}">${esc(SRC_LABEL[g.source])}</span>` : `<span class="pill lk">no price</span>`}</td>
        <td class="num">${money(g.ahUnit)}</td><td class="num">${money(g.vendorUnit)}</td><td class="num">${money(g.total)}</td></tr>`).join("")}
      </tbody></table>
      <div class="stats tight">
        <div class="stat"><div class="k">Cost</div><div class="v">${money(r.cost)}</div></div>
        <div class="stat"><div class="k">Value (${Number(r.qty)}×, ${esc(r.valueHow)})</div><div class="v">${money(r.value)}</div></div>
        <div class="stat"><div class="k">Profit</div><div class="v">${money(r.profit)}</div></div>
        <div class="stat"><div class="k">Margin</div><div class="v">${marginTxt(r.margin)}</div></div>
        <div class="stat"><div class="k">Sold / day</div><div class="v">${sold(r.soldPerDay)}</div></div>
      </div>${craftFlags(r) ? `<div class="note">${craftFlags(r)}</div>` : ""}</div>`;
  }
  if (d.usedIn?.length) {
    h += `<h2>Used in (${d.usedIn.length})</h2>${recipeTable(d.usedIn.slice(0, 100))}`
      + (d.usedIn.length > 100 ? `<div class="note">Top 100 of ${d.usedIn.length} by profit.</div>` : "");
  }
  return h;
}

/** Inline shopping list for N crafts of one recipe row (from /api/crafting). Totals are sums of the reagent lines. */
export function shoppingList(r, nCrafts = 1) {
  const k = Math.max(1, Math.floor(Number(nCrafts)) || 1);
  let total = 0, missing = 0;
  const lines = r.reagents.map((g) => {
    const t = g.unit == null ? null : g.unit * g.count * k;
    if (t == null) missing++; else total += t;
    const src = g.source ? SRC_LABEL[g.source] : "no price";
    return `<tr data-line="${t ?? ""}"><td>${itemLink(g.itemId, g.name, g.quality)}</td><td class="num">${g.count * k}${k > 1 ? ` <span class="muted">(${Number(g.count)}×${k})</span>` : ""}</td><td class="num">${money(g.unit)}</td><td class="num">${money(t)}</td><td><span class="pill${g.source === "ah-thin" ? " lk" : ""}">${esc(src)}</span></td></tr>`;
  }).join("");
  const profit = r.profit == null ? null : r.profit * k;
  return `<table class="shop"><thead><tr><th>Reagent</th><th class="num">Qty</th><th class="num">Unit cost</th><th class="num">Total</th><th>Source</th></tr></thead><tbody>${lines}</tbody>
    <tfoot><tr><td colspan="3">Total cost${missing ? ` <span class="muted">(${missing} unpriced, not counted)</span>` : ""}</td><td class="num" data-total="${total}">${money(total)}</td><td></td></tr>
    <tr><td colspan="3">Expected profit (${k} craft${k > 1 ? "s" : ""})</td><td class="num" data-profit="${profit ?? ""}">${profit == null ? `<span class="muted">-</span>` : `<span class="${profit >= 0 ? "" : "neg"}">${money(profit)}</span>`}</td><td></td></tr></tfoot></table>`;
}
