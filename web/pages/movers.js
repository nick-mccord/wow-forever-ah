// #/movers  Biggest price changes between snapshots.
import { $, app, esc, api, hashParams, setHashParams, showLoadError } from "../core/dom.js";
import { fmtTime, money, n, pct } from "../core/format.js";
import { itemLink } from "../core/links.js";
import { starBtn } from "../ui/star.js";
import { info } from "../core/info.js";
import { sparkline, fewListings } from "../ui/spark.js";
import { bindFlags, flagControls, flagsFromHash, flagsQuery, flagsToParams } from "../core/flags.js";

export async function pageMovers() {
  const p = hashParams();
  const st = { vs: p.get("vs") === "prev" ? "prev" : "24h", minListings: p.get("minListings") ?? "5", minPriceS: p.get("minPriceS") ?? "50", tab: p.get("tab") === "opp" ? "opp" : "move", flag: p.get("flag") ?? "all", ...flagsFromHash(p) };
  const FLAGS = [["all", "All"], ["high", "High vs normal"], ["cheap", "Cheap vs normal"], ["undercut", "Undercut risk"], ["thin", "Supply thin"]];
  app.innerHTML = `<h1>Movers</h1><div class="sub">Biggest price changes since an earlier snapshot ${info("Ranking price is the lower of p20 and median. Both snapshots need the minimum listings, so thin items are filtered out.")}</div>
    <div class="subtabs"><button data-tab="move" class="${st.tab === "move" ? "on" : ""}">Movers</button><button data-tab="opp" class="${st.tab === "opp" ? "on" : ""}">Opportunities ${info("Items whose listings fell 60% or more vs ~24h ago (supply drying up). Ignores the Flag filter.")}</button></div>
    <div class="controls">
      <span class="seg"><button data-vs="24h" class="${st.vs === "24h" ? "on" : ""}">vs ~24h ago</button><button data-vs="prev" class="${st.vs === "prev" ? "on" : ""}">vs previous snapshot</button></span>
      <label>Min listings ${info("Both snapshots must have at least this many listings. Default 5.")} <input id="ml" type="number" min="1" value="${esc(st.minListings)}"></label>
      <label>Min price (silver) ${info("Hides cheap junk where a 1c change is thousands of percent. Default 50s.")} <input id="mp" type="number" min="0" step="1" value="${esc(st.minPriceS)}"></label>
      <label>Flag <select id="fl">${FLAGS.map(([v, t]) => `<option value="${v}" ${st.flag === v ? "selected" : ""}>${t}</option>`).join("")}${st.flag === "sellnow" ? `<option value="sellnow" selected>Sell now</option>` : ""}</select></label>
      <button id="presetSell" class="btn ${st.flag === "sellnow" ? "on" : ""}" title="High vs normal, and one stack is at most a day of estimated demand">Sell now preset</button>
      ${flagControls(st)}
    </div><div id="mv"><p class="muted">Loading…</p></div>`;
  const apply = () => {
    const np = new URLSearchParams();
    if (st.vs !== "24h") np.set("vs", st.vs);
    if (st.minListings !== "5") np.set("minListings", st.minListings);
    if (st.minPriceS !== "50") np.set("minPriceS", st.minPriceS);
    if (st.flag !== "all") np.set("flag", st.flag);
    if (st.tab === "opp") np.set("tab", "opp");
    flagsToParams(np, st);
    setHashParams("#/movers", np);
    loadMovers(st);
  };
  app.querySelectorAll(".subtabs button").forEach((b) => b.addEventListener("click", () => {
    st.tab = b.dataset.tab;
    app.querySelectorAll(".subtabs button").forEach((x) => x.classList.toggle("on", x === b));
    apply();
  }));
  $("#fl").addEventListener("change", (e) => { st.flag = e.target.value; $("#presetSell").classList.toggle("on", st.flag === "sellnow"); apply(); });
  $("#presetSell").addEventListener("click", () => { st.flag = st.flag === "sellnow" ? "all" : "sellnow"; pageMoversRefresh(st); apply(); });
  app.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => {
    st.vs = b.dataset.vs;
    app.querySelectorAll(".seg button").forEach((x) => x.classList.toggle("on", x === b));
    apply();
  }));
  $("#ml").addEventListener("change", (e) => { st.minListings = e.target.value || "1"; apply(); });
  $("#mp").addEventListener("change", (e) => { st.minPriceS = e.target.value || "0"; apply(); });
  bindFlags(st, apply);
  loadMovers(st);
}

function pageMoversRefresh(st) {
  const sel = $("#fl");
  if (st.flag === "sellnow" && ![...sel.options].some((o) => o.value === "sellnow")) sel.insertAdjacentHTML("beforeend", `<option value="sellnow">Sell now</option>`);
  sel.value = st.flag;
  $("#presetSell").classList.toggle("on", st.flag === "sellnow");
}

const vsPill = (r) => (r.vsLabel
  ? `<span class="pill flag-${esc(r.vsLabel)}" title="vs ${esc(r.vsBasis)} median">${esc(r.vsLabel)} ${r.vsPct >= 0 ? "+" : ""}${(r.vsPct * 100).toFixed(0)}%</span>`
  : `<span class="muted" title="needs 3+ earlier snapshots in 24h">-</span>`);
const shockPill = (r) => ({
  "undercut-risk": `<span class="pill shock-undercut-risk">undercut risk</span>`,
  thin: `<span class="pill shock-thin">supply thin</span>`,
  adjusting: `<span class="pill">adjusting</span>`,
}[r.shock] ?? `<span class="muted">-</span>`);

const pctCap = (p) => (Math.abs(p) > 999 ? `<span class="${p >= 0 ? "up" : "down"}" title="${p >= 0 ? "+" : ""}${p.toFixed(0)}%">${p >= 0 ? ">+999%" : "<-999%"}</span>` : pct(p));
const sparkCell = (r) => `<td class="sparkcell">${sparkline(r.spark, { lowConfidence: r.lowConfidence, width: 64 })}</td>`;
const badge = (r) => fewListings(r.lowConfidence || (r.l1 < 5 && r.l1 >= 0));

async function loadMovers(st) {
  const opp = st.tab === "opp";
  const url = `/api/movers?vs=${opp ? "24h" : st.vs}&minListings=${opp ? 1 : encodeURIComponent(st.minListings)}&minPrice=${Math.round(Number(st.minPriceS) * 100) || 0}&flag=${opp ? "all" : encodeURIComponent(st.flag)}&limit=${opp ? 1000 : 200}${flagsQuery(st)}`;
  let d;
  try { d = await api(url); }
  catch (err) { const el = $("#mv"); if (el) showLoadError(el, err, () => loadMovers(st)); return; }
  const el = $("#mv");
  if (!el) return;
  if (!d.windows.length) {
    el.innerHTML = `<p class="muted">Only one snapshot so far. Movers appear after the next snapshot; the 24h view fills in over a day.</p>`;
    return;
  }
  const win = d.windows[0] ? `${esc(fmtTime(d.windows[0].from))} → ${esc(fmtTime(d.windows[0].to))} (${d.windows[0].hours.toFixed(1)} h)` : "";
  const shortHistory = (opp || st.vs === "24h") && d.windows.some((w) => w.hours < 20) ? ` ${info("History is shorter than 24h, so this compares against the oldest snapshot.")}` : "";
  const head = `<div class="note" style="margin-bottom:12px">${win} · ${n(d.compared)} items compared${shortHistory}</div>`;
  if (opp) {
    const all = [...d.up, ...d.down].filter((r) => r.l0 >= 5 && r.l1 <= r.l0 * 0.4).sort((a, b) => (b.l0 - b.l1) / b.l0 - (a.l0 - a.l1) / a.l0 || b.p1 - a.p1);
    const rows = all.slice(0, 100);
    el.innerHTML = head + (rows.length
      ? `<table class="mvt"><thead><tr><th>Item</th><th class="num">Listings</th><th class="num">Drop</th><th class="num">Price now</th><th class="num">Price 24h ago</th><th>24h</th><th>Sold/day</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td><span class="sw">${starBtn(r.item_id)}${itemLink(r.item_id, r.name, r.quality)}</span> ${badge(r)}</td><td class="num">${n(r.l0)} → ${n(r.l1)}</td><td class="num down">-${Math.round((1 - r.l1 / r.l0) * 100)}%</td><td class="num">${money(r.p1)}</td><td class="num">${money(r.p0)}</td>${sparkCell(r)}<td class="num">${r.soldPerDay != null ? n(Math.round(r.soldPerDay)) : `<span class="muted">-</span>`}</td></tr>`).join("")}
      </tbody></table>${all.length > rows.length ? `<div class="note">Showing the top ${rows.length} of ${all.length}.</div>` : ""}`
      : `<p class="muted">No items with listings down 60% or more.</p>`)
      + `<h2>Sold out ${info("Items with 3+ listings 24h ago and none now: sold through, or pulled. Last price is what the final listings asked.")}</h2><div id="gone"><p class="muted">Loading…</p></div>`;
    loadGone();
    return;
  }
  // The API filters on the latest price only; also require the earlier price to clear the floor so 7c -> 74s artifacts don't top the list.
  const floor = Math.round(Number(st.minPriceS) * 100) || 0;
  const keep = (rows) => rows.filter((r) => r.p0 >= floor).slice(0, 50);
  d.up = keep(d.up); d.down = keep(d.down);
  const tbl = (rows) => rows.length
    ? `<table class="mvt"><thead><tr><th>Item</th><th class="num">Was → now</th><th class="num">Change</th><th>24h</th><th>vs normal</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td><span class="sw">${starBtn(r.item_id)}${itemLink(r.item_id, r.name, r.quality)}</span> ${badge(r)}<div class="note sublist">${n(r.l0)} → ${n(r.l1)} listings</div></td><td class="num">${money(r.p0)}<br>→ ${money(r.p1)}</td><td class="num">${pctCap(r.pct)}</td>${sparkCell(r)}<td class="nowrap">${vsPill(r)}${r.shock && r.shock !== "normal" ? ` <span class="shockdot" data-info="Supply: ${esc(r.shock)}">●</span>` : ""}</td></tr>`).join("")}
    </tbody></table>`
    : `<p class="muted">None${st.flag !== "all" ? " with this flag" : ""}. ${st.flag !== "all" ? info("Flags need 3+ earlier snapshots in 24h; the Sell now preset needs a day of sales data.") : ""}</p>`;
  el.innerHTML = `${head}<div class="mv-split"><div><h2>Up</h2>${tbl(d.up)}</div><div><h2>Down</h2>${tbl(d.down)}</div></div>`;
}

async function loadGone() {
  const g = await api("/api/movers/gone?hours=24&minListings=3").catch((e) => e);
  const el = $("#gone");
  if (!el) return;
  if (g instanceof Error) { el.innerHTML = `<p class="muted">${/HTTP 404/.test(g.message) ? "Not available yet." : "Couldn't load."}</p>`; return; }
  el.innerHTML = g.rows.length
    ? `<div class="tablewrap"><table class="mvt"><thead><tr><th>Item</th><th class="num">Last listings</th><th class="num">Last price</th><th>Last seen</th></tr></thead><tbody>
      ${g.rows.slice(0, 100).map((r) => `<tr><td><span class="sw">${starBtn(r.item_id)}${itemLink(r.item_id, r.name, r.quality)}</span></td><td class="num">${n(r.lastListings)}</td><td class="num">${money(r.lastPrice)}</td><td class="nowrap">${esc(fmtTime(r.lastSeenAt))}</td></tr>`).join("")}
      </tbody></table></div>${g.rows.length > 100 ? `<div class="note">Showing 100 of ${g.rows.length}.</div>` : ""}`
    : `<p class="muted">Nothing sold out in the last ${Number(g.hours ?? 24)}h.</p>`;
}
