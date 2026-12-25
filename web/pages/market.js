// #/market  AH economy: market cap, trade volume, staples price index (CPI), AH cut, categories, basket.
import { app, esc, api, hashParams, setHashParams, showLoadError } from "../core/dom.js";
import { fmtAbs, money, moneyAxis, moneyText, n, pct } from "../core/format.js";
import { itemLink } from "../core/links.js";
import { starBtn } from "../ui/star.js";
import { info } from "../core/info.js";
import { lineChart } from "../ui/chart.js";
import { markerOf, shortLabel, toneLegend } from "../ui/event-tone.js";

const DAYS = [1, 7, 30];

// Compact gold for big totals: 1.03M g, 22.3k g; exact value in the title.
const gold = (c) => {
  if (c == null) return `<span class="muted">-</span>`;
  const g = c / 10000;
  const t = g >= 1e6 ? `${(g / 1e6).toFixed(2)}M` : g >= 1e4 ? `${(g / 1e3).toFixed(1)}k` : null;
  return t ? `<span class="money" title="${esc(moneyText(c))}"><span class="g">${t} g</span></span>` : money(c);
};
const delta = (p, label = "24h") => (p == null ? `<span class="muted">no ${label} baseline yet</span>` : `${pct(p)} <span class="muted">vs ${label} ago</span>`);

const TIP = {
  page: "One auction house only. Grey items and suspected gold-selling listings are always excluded here (the include toggle on other pages doesn't apply). Each price is the lower of p20 and median, clipped to 4x the item's own 24h median so one absurd listing can't move the totals.",
  cap: "Σ listed units × price, for every item with 3+ listings. What everything on the AH would fetch at today's prices, not what it will sell for.",
  vol: "Σ estimated units sold × price over the selected window (1d/7d/30d), compared with the window before it, same item set as market cap. A sale is a VERY_LONG listing that vanished before the next snapshot, so cancellations count as sales and short listings that sold are missed.",
  cpi: (b) => `Price index of a fixed basket of ${b.length} liquid staples: commodities with 20+ listings in every snapshot, top by traded gold, weighted by their share of it. 100 = basket prices at ${b[0]?.baseAt ? fmtAbs(b[0].baseAt) : "the base time"}. Above 100: staples cost more than then. The basket is chosen once and kept (bun market.ts --rebuild-basket).`,
  cut: "5% of the trade volume over the selected window, compared with the window before it: the AH's cut of each sale, gold that leaves the economy. Rate assumed from Classic, unverified for Forever; deposits lost on expired listings aren't counted.",
  cats: "Market cap now and trade volume over the last 24h by item class. Shares are of the included items only.",
};

export async function pageMarket() {
  const p = hashParams();
  const days = DAYS.includes(+p.get("days")) ? +p.get("days") : 7;
  app.innerHTML = `<h1>Market</h1><div class="sub">The auction house economy: size, turnover and staple prices ${info(TIP.page)}</div>
    <div class="controls"><span class="seg">${DAYS.map((d) => `<button data-days="${d}" class="${d === days ? "on" : ""}">${d}d</button>`).join("")}</span></div>
    <div id="mk"><p class="muted">Loading…</p></div>`;
  app.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => {
    const np = new URLSearchParams();
    if (b.dataset.days !== "7") np.set("days", b.dataset.days);
    setHashParams("#/market", np);
    pageMarket();
  }));
  await loadMarket(days);
}

async function loadMarket(days) {
  const el = document.querySelector("#mk");
  let d;
  try { d = await api(`/api/market?days=${days}`); }
  catch (err) { if (el) showLoadError(el, err, () => loadMarket(days)); return; }
  if (!el?.isConnected) return;
  if (!d.latest) { el.innerHTML = `<p class="muted">No market data yet. It fills in after the next snapshot (or run <code>bun market.ts</code>).</p>`; return; }
  const L = d.latest, s = d.series, times = s.map((x) => x.at);
  const markers = d.events.map((e) => markerOf(e, shortLabel(e)));
  // Cards follow the 1d/7d/30d filter: totals over the window, changes vs the window before (cap/CPI: vs a point one window ago).
  const W = d.window ?? { days: 1, volume: L.volume24h, ahcut: L.ahcut24h, hours: L.hours, change: { ...d.change24h, ahcut: null } };
  const wl = W.days === 1 ? "24h" : `${Number(W.days)}d`;
  const partial = W.hours < W.days * 24 ? ` <span class="muted">(${Number(W.hours)}h so far)</span>` : "";
  const cpiFmt = (v) => v.toFixed(1);
  const tile = (k, tip, v, sub) => `<div class="stat mk-tile"><div class="k">${k} ${info(tip)}</div><div class="v">${v}</div><div class="mk-sub">${sub}</div></div>`;

  el.innerHTML = `<div class="stats mk-tiles">
      ${tile("Market cap", TIP.cap, gold(L.cap), delta(W.change.cap, wl))}
      ${tile(`Trade volume ${wl}`, TIP.vol, gold(W.volume) + partial, delta(W.change.volume, `previous ${wl}`))}
      ${tile("Staples index (CPI)", TIP.cpi(d.basket), L.cpi == null ? `<span class="muted">-</span>` : L.cpi.toFixed(1), delta(W.change.cpi, wl))}
      ${tile(`Gold destroyed by AH cut ${wl}`, TIP.cut, gold(W.ahcut) + partial, `${delta(W.change.ahcut, `previous ${wl}`)}<br><span class="muted">${n(L.items)} items · ${n(L.listings)} listings · ${n(L.units)} units</span>`)}
    </div>
    ${toneLegend(d.events)}
    <div class="mk-charts">
      <div><h2>Market cap ${info(TIP.cap)}</h2>${lineChart(times, [{ name: "Market cap", color: "#e0b04a", values: s.map((x) => x.cap) }], moneyAxis, { height: 200, markers })}</div>
      <div><h2>Trade volume per update ${info(TIP.vol + " Each point is the sales since the previous update (about an hour).")}</h2>${lineChart(times, [{ name: "Volume", color: "#5fcf7a", values: s.map((x) => x.volume) }, { name: "AH cut", color: "#ef6b6b", values: s.map((x) => x.ahcut) }], moneyAxis, { height: 200, markers })}</div>
    </div>
    <h2>Staples price index ${info(TIP.cpi(d.basket))}</h2>
    ${lineChart(times, [{ name: "CPI (100 = base)", color: "#7aa2f7", values: s.map((x) => x.cpi) }], cpiFmt, { height: 200, markers })}
    <div class="mk-split">
      <div><h2>By category ${info(TIP.cats)}</h2>${catTable(d.categories, "Category")}</div>
      <div><h2>Trade goods by type ${info("The Trade Goods row split by subclass (Cloth, Herb, Metal & Stone…). Unknown: no subclass in the item data.")}</h2>${catTable(d.tradeGoods, "Type")}</div>
    </div>
    <h2>CPI basket ${info("The fixed staples basket. Weight is the item's share of the basket's traded gold when it was chosen. Base is its price at the base time; Now is the latest price (clipped like everything else).")}</h2>
    ${basketTable(d.basket)}`;
}

const bar = (p, cls) => `<td class="num" data-v="${Number(p)}"><span class="mk-bar"><i class="${cls}" style="width:${Math.min(100, p)}%"></i></span>${p.toFixed(1)}%</td>`;
function catTable(rows, label) {
  if (!rows.length) return `<p class="muted">None.</p>`;
  return `<table class="mk-cat"><thead><tr><th>${label}</th><th class="num">Market cap</th><th class="num">Cap share</th><th class="num">24h volume</th><th class="num">Volume share</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td>${esc(r.name)}</td><td class="num" data-v="${Number(r.cap)}">${gold(r.cap)}</td>${bar(r.capPct, "cap")}<td class="num" data-v="${Number(r.volume)}">${gold(r.volume)}</td>${bar(r.volPct, "vol")}</tr>`).join("")}
  </tbody></table>`;
}

function basketTable(rows) {
  if (!rows.length) return `<p class="muted">No basket yet: it is chosen on the first market update from commodities with 20+ listings in every snapshot.</p>`;
  return `<table class="mk-basket"><thead><tr><th>Item</th><th class="num">Weight</th><th class="num">Base</th><th class="num">Now</th><th class="num">Change</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td><span class="sw">${starBtn(r.item_id)}${itemLink(r.item_id, r.name, r.quality)}</span></td><td class="num" data-v="${Number(r.weight)}">${(r.weight * 100).toFixed(1)}%</td><td class="num">${money(r.base)}</td><td class="num">${money(r.price)}</td><td class="num"${r.pct == null ? "" : ` data-v="${Number(r.pct)}"`}>${r.pct == null ? `<span class="muted">-</span>` : pct(r.pct)}</td></tr>`).join("")}
  </tbody></table>`;
}
