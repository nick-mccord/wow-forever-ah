// #/item/<id>  Price history, sell verdict, drop sources, crafting.
import { $, app, esc, api, apiSend, hashParams, readOnly } from "../core/dom.js";
import { fmtTime, money, moneyAxis, moneyText, n, rate, zoneName } from "../core/format.js";
import { icon, mobLink, whItem, whMob, zoneCell, extLink, itemUrl, searchUrl } from "../core/links.js";
import { flagsFromHash, flagsQuery, suspectPill } from "../core/flags.js";
import { lineChart } from "../ui/chart.js";
import { markerOf, shortLabel } from "../ui/event-tone.js";
import { craftSections } from "../ui/recipes.js";
import { info } from "../core/info.js";
import { anomalyBadge, AHNOW_TIP, VALUE_TIP } from "../ui/ahnow.js";
import { soldChart } from "../ui/sold-chart.js";
import { heatmap } from "../ui/heatmap.js";
import { bestWindow, timingLine } from "../ui/timing.js";
import { goldText, parseGold } from "../core/parse.js";

const rel = (r) => (r.origin === "own-log" || (r.observed ?? 0) >= 3 ? 1 : 0);

// Short chart-marker label: "Raid~", "Reset~"; full title stays in the next-event chip tooltip.
const until = (ms) => { const m = Math.round(ms / 6e4); return m < 60 ? `${m}m` : m < 2880 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.round(m / 1440)}d`; };

const DROP_NOTE = "Reliable sources first (seen on 3+ corpses), by value per kill. Faded rows were seen on fewer than 3 corpses: the rate is noise.";
const SELL_NOTE = (cut) => `AH cut ${cut}% is assumed from Classic, unverified for Forever. Rules of thumb (±15% vs normal, +50%/−40% listed quantity), not backtested. Sold/day counts only auctions that vanished while VERY_LONG, so it undercounts.`;

export async function pageItem(id) {
  const fl = flagsFromHash(hashParams());
  const d = await api(`/api/item/${id}?${flagsQuery(fl).slice(1)}`).catch(() => null);
  if (!d) { app.innerHTML = `<p class="muted">Unknown item ${esc(id)}.</p>`; return; }
  const m = d.meta ?? {}, q = Number(m.quality ?? 1), c = d.current;
  document.title = `${d.name} · Forever AH`;
  const h = d.history;
  const times = h.map((r) => r.t);
  const occ = d.eventOccurrences ?? d.events ?? [];
  const markers = occ.map((e) => markerOf(e, shortLabel(e)));
  const now = Date.now();
  const next = occ.filter((e) => Date.parse(e.starts_at) > now).sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at))[0];
  const nextChip = next ? ` <span class="pill ev-next" data-info="${esc(`${next.title} · ${fmtTime(next.starts_at)}${next.approximate ? " (time approximate)" : ""}`)}">next: ${esc(shortLabel(next))} in ${until(Date.parse(next.starts_at) - now)}</span>` : "";
  const priceChart = lineChart(times, [
    { name: "Min", color: "#5fcf7a", values: h.map((r) => r.min), html: money },
    { name: "P20", color: "#e0b04a", values: h.map((r) => r.p20), html: money },
    { name: "Median", color: "#6aa6ff", values: h.map((r) => r.median), html: money },
  ], moneyAxis, { markers });
  const qtyChart = lineChart(times, [
    { name: "Quantity", color: "#b664f5", values: h.map((r) => r.quantity) },
    { name: "Listings", color: "#8592a3", values: h.map((r) => r.listings) },
  ], (v) => Math.round(v).toLocaleString(), { height: 170, markers });
  const cov = d.coverage;
  const tags = [m.item_class, m.subclass, m.item_level ? `ilvl ${m.item_level}` : null, m.required_level ? `req ${m.required_level}` : null].filter(Boolean).map(esc).join(" · ");
  const valueNote = d.value.how === "vendor" && d.suspect && !fl.suspect
    ? ` <span class="pill" data-info="${esc('AH price excluded as a suspected gold-selling listing. Tick "Include grey & gold-seller prices" on the ranking pages to value it at the AH price.')}">AH excl.</span>`
    : d.value.how === "vendor" && q === 0 && !fl.grey ? ` <span class="pill" data-info="Grey item: AH price excluded from ranking.">AH excl.</span>` : "";
  const droppedRows = [...d.droppedBy].sort((a, b) => rel(b) - rel(a) || b.valuePerKill - a.valuePerKill).slice(0, 200).map((r) =>
    `<tr class="${r.origin !== "own-log" && (r.observed ?? 0) < 3 ? "luck" : ""}"><td>${mobLink(r.source)}${whMob(r.npcId, r.source)}</td><td class="muted">${zoneCell(r.zone, r.zoneAreaId)}</td><td>${esc(r.source_kind)}</td>
        <td class="num">${rate(r.drop_rate)}</td><td class="num">${money(r.valuePerKill)}</td><td class="num">${n(r.sample_size)}</td><td class="num">${n(r.observed)}</td><td class="muted">${esc(r.origin)}</td></tr>`).join("");
  const dropped = d.droppedBy.length
    ? `<div class="tablewrap"><table><thead><tr><th>Source</th><th>Zone</th><th>Type</th><th class="num">Expected / kill</th><th class="num">Value / kill</th><th class="num">Kills sample</th><th class="num" data-info="Corpses this item was seen on. Under 3 = rate is noise (faded row).">Seen on</th><th>Origin</th></tr></thead><tbody>
      ${droppedRows}
      </tbody></table></div>${d.droppedBy.length > 200 ? `<div class="note">Top 200 of ${d.droppedBy.length}.</div>` : ""}`
    : `<p class="muted">No recorded drops.</p>`;
  const sold = h.map((r) => r.sold);
  app.innerHTML = `<h1>${readOnly ? "" : `<button id="star" class="star ${d.watched ? "on" : ""}" aria-pressed="${!!d.watched}" title="${d.watched ? "Remove from watchlist" : "Add to watchlist"}">${d.watched ? "★" : "☆"}</button>`}${icon(d.id, true)}<span class="q${q}">${esc(d.name)}</span>${whItem(d.id)}${d.suspect ? suspectPill(d.suspect) : ""} ${anomalyBadge(d.anomaly)}</h1>
    <div class="sub">${tags}${` · <span class="whlinks">Wowhead: ${extLink(m.wowhead || itemUrl(d.id), "item ↗")}${extLink(searchUrl(d.name), "search ↗", "Search Wowhead (Forever) by name")}</span>`}${c ? ` · <span data-info="Prices as of ${esc(fmtTime(c.t))}">${esc(fmtTime(c.t))}</span>` : ""}</div>
    ${d.anomaly ? `<p class="anom-callout">${anomalyBadge(d.anomaly)} ${esc(d.anomaly.note)}</p>` : ""}
    <div class="stats">
      <div class="stat"><div class="k">AH now ${info(AHNOW_TIP)}</div><div class="v">${d.ahNow ? money(d.ahNow.p20) : `<span class="muted">none now</span>`}</div></div>
      <div class="stat"><div class="k">Ranking value ${info(VALUE_TIP)}</div><div class="v">${money(d.value.v)} <span class="pill">${esc(d.value.how)}</span>${valueNote}</div></div>
      <div class="stat"><div class="k">Min buyout</div><div class="v">${money(c?.min)}</div></div>
      <div class="stat"><div class="k">Median</div><div class="v">${money(c?.median)}</div></div>
      <div class="stat"><div class="k">Listings / qty</div><div class="v">${c ? `${n(c.listings)} / ${n(c.quantity)}` : `<span class="muted">none now</span>`}</div></div>
      <div class="stat"><div class="k">Vendor sell</div><div class="v">${money(d.vendor)}</div></div>
    </div>
    <h2>Should I sell? ${info(SELL_NOTE((d.sell.ahCut * 100).toFixed(0)))} <span class="pill" data-info="${esc(SELL_NOTE((d.sell.ahCut * 100).toFixed(0)))}">unvalidated</span></h2>
    <div class="card sell"><div id="sellbody">${sellCard(d.sell)}</div>
      <div class="sellctl"><label>Qty <input id="sq" type="number" min="1" step="1" value="${Number(d.defaultQty)}"></label>
      ${info(`Default ${d.kind === "commodities" ? "1 stack (assumed 20)" : "1"}`)}
      ${readOnly ? "" : `<label class="watchctl" id="wtl" ${d.watched ? "" : "hidden"}>Target price ${info("Alert on the Watchlist when P20 reaches this. Gold, e.g. 5g 20s or 5.2.")} <input id="wt" class="watch-target" size="9" placeholder="none" value="${esc(goldText(d.watchTarget))}"></label>`}</div>
    </div>
    <h2>Price history${nextChip}</h2>${priceChart}
    ${soldChart(times, sold)}
    <h2>Listed</h2>${qtyChart}
    <h2>Best time to sell ${info(`Hour-of-week average p20 vs this item's mean (${zoneName()}). Forecasts need ~${cov.needDaysForForecast ?? 21} days; ${cov.spanDays.toFixed(1)} days of snapshots so far.`)}</h2>
    ${bestWindow(d.sell.window)}
    <div id="hm"><p class="muted">Loading…</p></div>
    <h2>Dropped by ${info(DROP_NOTE)}</h2>
    ${dropped}
    ${craftSections(d)}`;
  api(`/api/item/${d.id}/heatmap`).then((hm) => { const el = $("#hm"); if (el) el.innerHTML = heatmap(hm); })
    .catch(() => { const el = $("#hm"); if (el) el.innerHTML = `<p class="muted">Heatmap unavailable.</p>`; });
  const star = $("#star"), wt = $("#wt"), wtl = $("#wtl");
  let watched = !!d.watched;
  star?.addEventListener("click", async () => {
    star.disabled = true;
    try {
      if (watched) await apiSend("DELETE", `/api/watch/${d.id}`); else await apiSend("POST", "/api/watch", { item_id: d.id });
      watched = !watched;
      star.textContent = watched ? "★" : "☆"; star.classList.toggle("on", watched); star.setAttribute("aria-pressed", watched);
      star.title = watched ? "Remove from watchlist" : "Add to watchlist"; wtl.hidden = !watched;
      if (!watched) wt.value = "";
      window.dispatchEvent(new Event("watch-changed"));
    } catch (e) { star.title = /404/.test(e.message) ? "Watchlist not available yet" : e.message; }
    star.disabled = false;
  });
  wt?.addEventListener("change", async () => {
    const c = parseGold(wt.value);
    if (wt.value.trim() && c == null) { wt.classList.add("bad"); wt.title = "Try 5g 20s or 5.2"; return; }
    try { await apiSend("POST", "/api/watch", { item_id: d.id, target: c }); wt.classList.remove("bad"); wt.title = ""; }
    catch (e) { wt.classList.add("bad"); wt.title = e.message; }
  });
  const sq = $("#sq");
  let pending = 0;
  sq.addEventListener("input", async () => {
    const qty = Math.max(1, Math.round(Number(sq.value) || 1));
    const ticket = ++pending;
    const r = await api(`/api/sell/${d.id}?qty=${qty}`).catch(() => null);
    if (r && ticket === pending && $("#sellbody")) $("#sellbody").innerHTML = sellCard(r);
  });
}

// Inline colours so dark-mode browser extensions can't flatten them.
const CONF = {
  low: "color:#f87171;border-color:#6a2c2c;background:#2a1515",
  medium: "color:#e0b04a;border-color:#5c4a20;background:#2a2210",
  high: "color:#5fcf7a;border-color:#2c5a37;background:#13261a",
};

function sellCard(r) {
  const v = r.verdict, vs = r.vs, dp = r.depth;
  const cls = v.verdict.startsWith("Sell now") ? "v-sell" : v.verdict.startsWith("Sell,") ? "v-split" : v.verdict.startsWith("Hold") ? "v-hold" : "v-none";
  const conf = v.confidence ?? "low";
  const label = vs.label ? ` <span class="pill flag-${esc(vs.label)}">${esc(vs.label)}</span>` : "";
  const evidence = [...(r.suspect ? [r.suspect] : []), ...(v.evidence ?? [])].slice(0, 5);
  const ev = evidence.length
    ? `<ul class="evidence">${evidence.map((e, i) => `<li${r.suspect && i === 0 ? ` class="ev-suspect"` : ""}>${esc(e)}</li>`).join("")}</ul>` : "";
  const soldPerDay = dp.soldPerDay == null
    ? `<span class="muted">unknown</span>`
    : `${dp.soldPerDay.toFixed(dp.soldPerDay < 10 ? 1 : 0)}${dp.daysOfDemand != null ? ` <span class="muted">· ${dp.daysOfDemand.toFixed(1)}d for ${n(dp.qty)}</span>` : ""}`;
  return `<div class="verdict-row"><span class="verdict ${cls}" data-info="${esc(v.reason)}">${esc(v.verdict)}</span>
      <span class="pill conf" style="${CONF[conf] ?? CONF.low}" data-info="Confidence in this verdict, from how much history backs it.">${esc(conf)} confidence</span></div>
    ${timingLine(r.timing)}
    ${ev}
    <div class="stats tight">
      <div class="stat"><div class="k">P20 now</div><div class="v">${money(vs.current)}${label}</div></div>
      <div class="stat"><div class="k">Net after ${(r.ahCut * 100).toFixed(0)}% cut</div><div class="v">${money(v.netEach)} <span class="muted">· ${moneyText(v.netTotal)} for ${n(dp.qty)}</span></div></div>
      <div class="stat"><div class="k">Sold / day</div><div class="v">${soldPerDay}</div></div>
    </div>`;
}
