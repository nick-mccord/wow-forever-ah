// #/  Farm ranking.
import { $, app, esc, api, apiSend, hashParams, setHashParams, showLoadError } from "../core/dom.js";
import { money, moneyText, n, fmtAbs } from "../core/format.js";
import { itemLink, mobLink, whMob, zoneCell } from "../core/links.js";
import { starBtn } from "../ui/star.js";
import { info } from "../core/info.js";
import { sparkline, fewListings } from "../ui/spark.js";
import { ahNowLine, AHNOW_TIP, VALUE_TIP } from "../ui/ahnow.js";
import { bindFlags, flagControls, flagsFromHash, flagsToParams } from "../core/flags.js";

let zonesCache = null;

export async function pageRank() {
  const p = hashParams();
  const st = { minKills: p.get("minKills") ?? "30", skin: p.get("skin") === "1", all: p.get("all") === "1", zone: p.get("zone") ?? "", group: p.get("group") === "solo" ? "solo" : "5man", dungeonMobs: p.get("dungeonMobs") === "1", show: ["dungeon", "world"].includes(p.get("show")) ? p.get("show") : "", ...flagsFromHash(p) };
  zonesCache ??= await api("/api/zones");
  app.innerHTML = `<h1>Farm ranking</h1>
    <div class="sub">Gold/h from reliable drops at current prices ${info(`Only drops seen on 3+ corpses count, valued at current house prices. Ranked on the low end of each source's 90% range, so a small sample can't top the list on a lucky streak. Pace is assumed (a flat 60 kills/h) until you log a run, so gold/h is an estimate. ${VALUE_TIP} Units beyond about a day of sales per hour farmed count at vendor.`)}</div>
    <div class="controls">
      <span class="seg" id="show" role="tablist" aria-label="Source type">${[["", "All"], ["world", "Open world"], ["dungeon", "Dungeons"]].map(([v, l]) => `<button type="button" data-show="${v}" class="${st.show === v ? "on" : ""}">${l}</button>`).join("")}</span>
      <span class="seg"><button data-all="0" class="${st.all ? "" : "on"}">Gold/h</button><button data-all="1" class="${st.all ? "on" : ""}">Everything, per kill</button></span>
      <label>Min kills ${info("Hide sources with fewer logged kills than this; small samples make drop rates noisy.")} <input id="mk" type="number" min="0" step="10" value="${esc(st.minKills)}"></label>
      <label><input id="sk" type="checkbox" ${st.skin ? "checked" : ""}> Include skinning</label>
      <span class="seg" id="grp">${info("Dungeon clears (levels 55-60, plus Zul'Farrak): 5-man shares every item drop and the coin five ways; solo counts the full loot.")}<button data-g="5man" class="${st.group === "5man" ? "on" : ""}">5-man</button><button data-g="solo" class="${st.group === "solo" ? "on" : ""}">Solo</button></span>
      <label><input id="dm" type="checkbox" ${st.dungeonMobs ? "checked" : ""}> Dungeon mobs as rows ${info("55-60 dungeon trash and bosses are counted inside their dungeon clear row, so they are hidden as single mobs unless this is on (their value is then counted twice).")}</label>
      <label>Zone <select id="zn"><option value="">All zones</option>${zonesCache.map((z) => `<option ${z.zone === st.zone ? "selected" : ""}>${esc(z.zone)}</option>`).join("")}</select></label>
      ${flagControls(st)}
    </div><div id="tbl"><p class="muted">Loading…</p></div>`;
  const apply = () => {
    const np = new URLSearchParams();
    if (st.minKills !== "30") np.set("minKills", st.minKills);
    if (st.skin) np.set("skin", "1");
    if (st.all) np.set("all", "1");
    if (st.zone) np.set("zone", st.zone);
    if (st.group === "solo") np.set("group", "solo");
    if (st.dungeonMobs) np.set("dungeonMobs", "1");
    if (st.show) np.set("show", st.show);
    flagsToParams(np, st);
    setHashParams("#/", np);
    loadRankTable(st);
  };
  app.querySelectorAll(".seg button[data-all]").forEach((b) => b.addEventListener("click", () => {
    st.all = b.dataset.all === "1";
    app.querySelectorAll(".seg button[data-all]").forEach((x) => x.classList.toggle("on", x === b));
    apply();
  }));
  app.querySelectorAll("#show button").forEach((b) => b.addEventListener("click", () => {
    st.show = b.dataset.show;
    app.querySelectorAll("#show button").forEach((x) => x.classList.toggle("on", x === b));
    apply();
  }));
  app.querySelectorAll("#grp button").forEach((b) => b.addEventListener("click", () => {
    st.group = b.dataset.g;
    app.querySelectorAll("#grp button").forEach((x) => x.classList.toggle("on", x === b));
    apply();
  }));
  $("#dm").addEventListener("change", (e) => { st.dungeonMobs = e.target.checked; apply(); });
  $("#mk").addEventListener("change", (e) => { st.minKills = e.target.value || "0"; apply(); });
  $("#sk").addEventListener("change", (e) => { st.skin = e.target.checked; apply(); });
  $("#zn").addEventListener("change", (e) => { st.zone = e.target.value; apply(); });
  bindFlags(st, apply);
  loadRankTable(st);
}

async function loadRankTable(st) {
  const qs = new URLSearchParams({ minKills: st.minKills, top: "100" });
  if (st.skin) qs.set("skin", "1");
  if (st.all) qs.set("all", "1");
  if (st.zone) qs.set("zone", st.zone);
  if (st.grey) qs.set("grey", "1");
  if (st.suspect) qs.set("suspect", "1");
  if (st.group === "solo") qs.set("group", "solo");
  if (st.dungeonMobs) qs.set("dungeonMobs", "1");
  if (st.show) qs.set("show", st.show);
  let d;
  try { d = await api("/api/rank?" + qs); }
  catch (err) { const el = $("#tbl"); if (el) showLoadError(el, err, () => loadRankTable(st)); return; }
  const el = $("#tbl");
  if (!el) return;
  if (!d.rows.length) {
    el.innerHTML = `<p class="muted">Nothing matches. Lower min kills, or switch to "Everything" for zones without a pace estimate.</p>`;
    return;
  }
  const vsLabel = d.prev ? Math.round(d.prev.hours) + "h" : "24h";
  const rows = d.rows.map((r, i) => `<tr${r.kind === "dungeon" ? ` class="dg-row" data-dg="${esc(r.dungeon.key)}"` : ""}><td class="rank">${i + 1}</td><td>${r.kind === "dungeon" ? dungeonCell(r, d.public) : `${mobLink(r.source)}${whMob(r.npcId, r.source)}${r.ownLog ? ` <span class="pill rel">own log</span>` : ""}`}</td><td class="muted">${r.kind === "dungeon" ? esc(r.dungeon.group === "solo" ? "solo" : "5-man") : zoneCell(r.zone, r.zoneAreaId)}</td>
      <td class="num">${r.perHour == null ? `<span class="muted">no pace</span>` : `${money(r.perHour)}${r.perHourLow != null ? `<div class="range" title="90% range from drop-rate sample size (pace not included)">${moneyText(r.perHourLow)} – ${moneyText(r.perHourHigh)}</div>` : ""}${r.paceAssumed ? `<div class="range" title="${r.kind === "dungeon" ? `Clear time assumed (${esc(r.pace)}): enter your own time in the row` : `Pace assumed: ${esc(r.pace)} until a run is logged for this source`}">${r.kind === "dungeon" ? "clear time assumed" : "pace assumed"}</div>` : ""}${r.saturated ? `<div class="range" title="${esc(r.saturatedItem ?? "")}: one hour of farming makes more than a day of its AH sales (${r.hoursToSaturate != null ? (r.hoursToSaturate * 60).toFixed(0) + " min fills a day" : ""}); the excess is valued at vendor">market saturates</div>` : ""}`}</td><td class="num">${money(r.perKill)}${r.kind === "dungeon" ? `<div class="range">per clear</div>` : ""}</td><td class="num">${r.kind === "dungeon" ? `<span title="Estimated runs behind the drop samples (median boss corpse count)">${r.dungeon.runsEstimate == null ? "-" : "~" + n(r.dungeon.runsEstimate)}</span><div class="range">runs est.</div>` : n(r.kills)}</td><td class="num">${money(r.luck)}</td><td class="num">${rankMove(r, d.prev)}</td>
      <td>${r.best.itemId == null ? `<span class="muted">-</span>` : `<span class="sw">${starBtn(r.best.itemId)}${itemLink(r.best.itemId, r.best.name, r.bestQuality)}</span> <span class="muted">(${moneyText(r.best.v)})</span> ${r.bestSpark ? `${sparkline(r.bestSpark.spark, { lowConfidence: r.bestSpark.lowConfidence, width: 64, height: 18 })}${fewListings(r.bestSpark.lowConfidence)}` : ""}${ahNowLine(r.bestAhNow, r.bestAnomaly)}`}</td></tr>${r.kind === "dungeon" ? `<tr class="dg-detail" data-dgd="${esc(r.dungeon.key)}" hidden><td></td><td colspan="8">${dungeonDetail(r.dungeon)}</td></tr>` : ""}`).join("");
  const movement = d.prev ? `vs ${esc(fmtAbs(d.prev.asOf))} (${Number(d.prev.hours)}h)` : "no earlier snapshot yet";
  const th = (label, tip, cls = "num") => `<th class="${cls}">${label}${info(tip)}</th>`;
  const vsTip = `Rank and gold/h change vs prices ${vsLabel} earlier${d.prev && d.prev.hours < 20 ? " (under 24h of history so far)" : ""}. Drop rates and pace are unchanged, so moves are price-driven.`;
  el.innerHTML = `<table><thead><tr><th>#</th><th>Source</th><th>Zone</th>${th("Gold/h (pace assumed)", "Expected gold per hour: per kill value times pace. Pace is assumed — 60 kills/h until a run is logged. The small line is the 90% range from how many kills the drop rates rest on; rows are ordered by its low end. Pace uncertainty is not included.")}${th("Per kill", "Expected gold from one kill: sum of drop chance times price over reliable drops.")}${th("Kills", "Corpses logged for this source. More kills, steadier drop rates.")}${th("Luck/kill", "Per kill value from rare drops seen only once or twice. Treat as upside, not income.")}${th(`vs ${vsLabel} ago`, vsTip)}<th>Top reliable drop${info(`In brackets: what this drop adds per kill (drop chance × unit value). AH now is the price of one unit. ${VALUE_TIP} ${AHNOW_TIP}`)}</th></tr></thead><tbody>
    ${rows}
    </tbody></table><div class="note">${d.rows.length} of ${Number(d.total)} · ${Number(d.snaps)} snapshots · ${movement}</div>`;
  bindDungeonRows(el, st);
}

// ---------- dungeon clear rows (lib/dungeons.ts) ----------
const CLEAR_SRC = { logged: "from your logged runs", entered: "your time", assumed: "assumed" };

function dungeonCell(r, readOnly) {
  const g = r.dungeon;
  const input = readOnly ? `<span class="muted">${esc(String(g.minutes))} min</span>`
    : `<input class="dg-min" type="number" min="1" max="600" step="1" placeholder="${esc(String(g.assumedMinutes))}" value="${esc(String(g.enteredMinutes ?? ""))}" title="My clear time in minutes (blank = assumed ${esc(String(g.assumedMinutes))})" style="width:4.5em"> min`;
  return `<button class="linkish dg-toggle" title="Show bosses, trash and estimates">${esc(r.source)}</button> <span class="pill">dungeon clear</span>${r.ownLog ? ` <span class="pill rel">own log</span>` : ""}
    <div class="range">My clear time ${input} <span class="muted">· ${esc(String(g.minutes))} min ${esc(CLEAR_SRC[g.clearSource])}${g.loggedRuns ? ` (${Number(g.loggedRuns)} run${g.loggedRuns === 1 ? "" : "s"})` : ""}</span></div>`;
}

function dungeonDetail(g) {
  const itemList = (xs) => xs.map((x) => `${itemLink(x.itemId, x.name)}${x.bop ? ` <span class="pill" title="Binds on pickup: vendor price only">BoP</span>` : !x.bindingKnown ? ` <span class="pill lk" title="Binding unknown (not looked up yet, or missing from Forever&#39;s item API): valued as tradeable">bind?</span>` : ""} <span class="muted">${moneyText(x.perClear)}</span>`).join(", ");
  const bosses = g.bosses.slice(0, 8).map((b) => `<li><b>${esc(b.boss)}</b> ${moneyText(b.perClear)} <span class="muted">(${b.from === "drops" ? "drop tables" : "ForeverDB"}${b.sample ? `, ${n(b.sample)} kills` : ""})</span><br>${itemList(b.top.filter((x) => x.perClear > 0).slice(0, 4)) || `<span class="muted">nothing of value</span>`}</li>`).join("");
  const trash = g.trash.slice(0, 10).map((t) => `<li>${mobLink(t.source)} <span class="muted">~${Number(t.count)} per clear (${n(t.corpses)} corpses ÷ ${g.runsEstimate == null ? "default" : "~" + n(g.runsEstimate) + " runs"})</span> ${moneyText(t.perClear)}</li>`).join("");
  const bop = g.bopExcluded.length ? `<p class="muted">Soulbound (BoP or quest), valued at vendor only: ${g.bopExcluded.map((x) => `${itemLink(x.itemId, x.name)} ${moneyText(x.perClear)}/clear${x.lost > 0 ? ` (AH value ${moneyText(x.lost)}/unit excluded)` : ""}`).join(", ")}</p>` : "";
  return `<div class="dg-detail-body">
    <p>Per clear (${g.group === "solo" ? "solo" : "5-man, items ÷ 5, coin whole"}): bosses ${moneyText(g.totals.boss)} · trash ${moneyText(g.totals.trash)} (coin ${moneyText(g.totals.coin)}) · luck ${moneyText(g.luck)}. ${Number(g.bossCount)} bosses once each, ~${n(g.trashKills)} trash kills.
    <span class="muted">Trash counts are estimates: corpses ÷ median boss corpses${g.runsEstimate == null ? " (too few boss samples, so a default 3 per mob)" : ""}.${g.bindingUnknown ? ` ${Number(g.bindingUnknown)} items have no known binding and count as tradeable.` : ""}</span></p>
    <p><b>Top items:</b> ${itemList(g.topItems)}</p>
    <div style="display:flex;gap:2em;flex-wrap:wrap"><div><b>Bosses</b><ul>${bosses}</ul></div><div><b>Trash</b><ul>${trash || `<li class="muted">no trash data</li>`}</ul></div></div>
    ${bop}</div>`;
}

function bindDungeonRows(el, st) {
  el.querySelectorAll(".dg-toggle").forEach((b) => b.addEventListener("click", () => {
    const key = b.closest("tr").dataset.dg;
    const det = el.querySelector(`tr[data-dgd="${CSS.escape(key)}"]`);
    if (det) det.hidden = !det.hidden;
  }));
  el.querySelectorAll(".dg-min").forEach((inp) => inp.addEventListener("change", async () => {
    const key = inp.closest("tr").dataset.dg;
    inp.disabled = true;
    try { await apiSend("POST", "/api/dungeon-time", { dungeon: key, minutes: inp.value === "" ? null : Number(inp.value) }); loadRankTable(st); }
    catch (err) { inp.disabled = false; inp.title = String(err.message ?? err); inp.style.outline = "1px solid #f87171"; }
  }));
}

// Rank movement vs the earlier ranking: arrow + places, then gold/h (or per kill) % change. Inline colours so dark-mode browser extensions can't flatten them.
function rankMove(r, prev) {
  if (!prev) return `<span class="muted">-</span>`;
  if (r.prevRank == null) return `<span style="color:#60a5fa" title="Not in the earlier ranking">new</span>`;
  const d = r.prevRank - r.rank;
  const arrow = d > 0 ? `<span style="color:#4ade80">▲${d}</span>` : d < 0 ? `<span style="color:#f87171">▼${-d}</span>` : `<span class="muted">=</span>`;
  const now = r.perHour ?? r.perKill, was = r.perHour != null ? r.prevPerHour : r.prevPerKill;
  const pct = was ? (now - was) / was * 100 : null;
  const pctTxt = pct == null || Math.abs(pct) < 0.5 ? "" : ` <span style="color:${pct > 0 ? "#4ade80" : "#f87171"}">${pct > 0 ? "+" : ""}${pct.toFixed(0)}%</span>`;
  return `<span title="Was #${Number(r.prevRank)}">${arrow}</span>${pctTxt}`;
}
