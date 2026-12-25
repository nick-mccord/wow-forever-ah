// #/watch  Watched items with target prices.
import { $, app, esc, api, apiSend, showLoadError, readOnly } from "../core/dom.js";
import { money, pct, n } from "../core/format.js";
import { itemLink } from "../core/links.js";
import { info } from "../core/info.js";
import { sparkline, fewListings } from "../ui/spark.js";
import { goldText, parseGold } from "../core/parse.js";
import { anomalyBadge, AHNOW_TIP } from "../ui/ahnow.js";

export async function pageWatch() {
  app.innerHTML = `<h1>Watchlist ${info(readOnly ? "A row lights up when P20 reaches its target price." : "Star an item on its page to add it. Set a target price in gold (e.g. 5g 20s or 5.2); the row lights up when P20 reaches it.")}</h1><div id="wl"><p class="muted">Loading…</p></div>`;
  await loadWatch();
}

async function loadWatch() {
  const el = $("#wl");
  let d;
  try { d = await api("/api/watch"); }
  catch (err) {
    if (el && /HTTP 404/.test(err.message)) el.innerHTML = `<p class="muted">Watchlist not available yet.</p>`;
    else if (el) showLoadError(el, err, loadWatch);
    return;
  }
  if (!el) return;
  if (!d.rows.length) { el.innerHTML = `<p class="muted">Nothing watched yet.${readOnly ? "" : " Use the ☆ next to an item's name."}</p>`; return; }
  el.innerHTML = `<div class="tablewrap"><table class="wlt"><thead><tr><th>Item</th><th>24h</th><th class="num">AH now ${info(`${AHNOW_TIP} Per unit.`)}</th><th class="num">Min</th><th class="num">24h %</th><th class="num">Listings</th><th>Target ${info("P20 target in gold, e.g. 5g 20s or 5.2. Blank clears it.")}</th><th>Note</th><th></th></tr></thead><tbody>
    ${d.rows.map((r) => `<tr data-id="${Number(r.item_id)}" class="${r.alert ? "wl-alert" : ""}"><td>${itemLink(r.item_id, r.name, r.quality)} ${fewListings(r.lowConfidence)}${r.alert ? ` <span class="pill wl-hit" data-info="P20 is at or above your target.">target hit</span>` : ""}</td>
      <td class="sparkcell">${sparkline(r.spark, { lowConfidence: r.lowConfidence, width: 64 })}</td>
      <td class="num">${money(r.p20)} ${anomalyBadge(r.anomaly)}</td><td class="num">${money(r.min)}</td><td class="num">${r.pct24 == null ? `<span class="muted">-</span>` : pct(r.pct24)}</td><td class="num">${n(r.listings)}</td>
      <td>${readOnly ? esc(goldText(r.target)) : `<input class="wl-target" value="${esc(goldText(r.target))}" placeholder="none" size="9" aria-label="Target price">`}</td>
      <td>${readOnly ? esc(r.note ?? "") : `<input class="wl-note" value="${esc(r.note ?? "")}" placeholder="note" maxlength="120" aria-label="Note">`}</td>
      <td>${readOnly ? "" : `<button class="wl-rm" title="Remove from watchlist" aria-label="Remove">✕</button>`}</td></tr>`).join("")}
    </tbody></table></div>`;
  if (readOnly) return;
  el.querySelectorAll("tr[data-id]").forEach((tr) => {
    const id = +tr.dataset.id, t = tr.querySelector(".wl-target"), note = tr.querySelector(".wl-note");
    const save = async (patch, input) => {
      try { await apiSend("POST", "/api/watch", { item_id: id, ...patch }); input.classList.remove("bad"); await loadWatch(); }
      catch (e) { input.classList.add("bad"); input.title = e.message; }
    };
    t.addEventListener("change", () => {
      const c = parseGold(t.value);
      if (t.value.trim() && c == null) { t.classList.add("bad"); t.title = "Try 5g 20s or 5.2"; return; }
      save({ target: c }, t);
    });
    note.addEventListener("change", () => save({ note: note.value.trim() || null }, note));
    tr.querySelector(".wl-rm").addEventListener("click", async () => {
      try { await apiSend("DELETE", `/api/watch/${id}`); window.dispatchEvent(new Event("watch-changed")); await loadWatch(); } catch (e) { console.error(e); }
    });
  });
}
