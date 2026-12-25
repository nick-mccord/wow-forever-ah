// Forever AH local UI. Native ES modules; serve.ts bundles them in memory (one hashed JS + CSS). Hash routes:
//   #/  farm ranking   #/market   #/watch   #/crafting   #/item/<id>   #/mob/<source>   #/movers   #/events   #/candidate[/<name-surname>]
import { setZone, zone, zoneName } from "./core/format.js";
import { $, app, esc, api, tip, setReadOnly } from "./core/dom.js";
import { initSearch } from "./ui/search.js";
import { initSortable } from "./ui/sortable.js";
import { initInfoTips } from "./core/info.js";
import { pageRank } from "./pages/rank.js";
import { pageCrafting } from "./pages/crafting.js";
import { pageMovers } from "./pages/movers.js";
import { pageMarket } from "./pages/market.js";
import { pageEvents } from "./pages/events.js";
import { pageItem } from "./pages/item.js";
import { pageMob } from "./pages/mob.js";
import { pageWatch } from "./pages/watch.js";
import { pageCandidate } from "./pages/candidate.js";
import { initItemTooltips } from "./ui/tooltip.js";
import { initStars, loadWatched } from "./ui/star.js";
import { initLazyIcons } from "./ui/lazy-icons.js";
import { initFeedback } from "./ui/feedback.js";

// First match wins; the last row is the fallback. nav is the header link to highlight.
const ROUTES = [
  { re: /^\/item\/(\d+)$/, nav: "", title: () => "Item · Forever AH", load: (m) => pageItem(+m[1]) },
  { re: /^\/mob\/(.+)$/, nav: "", title: (m) => `${decodeURIComponent(m[1])} · Forever AH`, load: (m) => pageMob(decodeURIComponent(m[1])) },
  { re: /^\/movers/, nav: "movers", title: () => "Movers · Forever AH", load: pageMovers },
  { re: /^\/market/, nav: "market", title: () => "Market · Forever AH", load: pageMarket },
  { re: /^\/crafting/, nav: "crafting", title: () => "Crafting · Forever AH", load: pageCrafting },
  { re: /^\/watch/, nav: "watch", title: () => "Watchlist · Forever AH", load: pageWatch },
  { re: /^\/events/, nav: "events", title: () => "Events · Forever AH", load: pageEvents },
  { re: /^\/candidate(?:\/([^/?]+))?\/?$/, nav: "candidate", title: () => "Candidate · Forever AH", load: (m) => pageCandidate(m[1] ?? "") },
  { re: /^/, nav: "", title: () => "Farm ranking · Forever AH", load: pageRank },
];

async function route() {
  tip.hidden = true;
  const h = location.hash.replace(/^#/, "") || "/";
  const path = h.split("?")[0];
  const r = ROUTES.find((x) => x.re.test(path)); // the last row matches anything
  const section = r.nav || (path === "/" ? "rank" : "");
  document.querySelectorAll("nav a").forEach((a) => a.classList.toggle("active", a.dataset.nav === section));
  try {
    const m = path.match(r.re);
    document.title = r.title(m);
    await loadWatched();
    await r.load(m);
    window.scrollTo(0, 0);
  } catch (e) {
    app.innerHTML = `<p class="down">Error: ${esc(e.message)}</p>`;
    console.error(e);
  }
}

window.addEventListener("hashchange", route);
// Watchlist nav link with a count badge; pages fire "watch-changed" after add/remove.
document.querySelector("nav").insertAdjacentHTML("beforeend", `<a href="#/watch" data-nav="watch">Watchlist<span class="nav-badge" id="watchcount" hidden></span></a>`);
const loadWatchCount = () => api("/api/watch").then((d) => { const b = $("#watchcount"); b.textContent = d.rows.length; b.hidden = !d.rows.length; }).catch(() => {});
window.addEventListener("watch-changed", loadWatchCount);
loadWatchCount();
// Header freshness stamp: always visible, age recomputed every minute, status refetched every 5.
let fresh = null;
const clockTime = (iso) => new Date(iso).toLocaleTimeString("en-US", { timeZone: zone(), hour: "numeric", minute: "2-digit" }).replace(/ ([AP])M/, (_, c) => c.toLowerCase() + "m").replace(":00", "");
function renderFresh() {
  const el = $("#status");
  if (!fresh) return;
  const at = fresh.marketAt ?? fresh.lastSnapshot;
  if (!at) { el.textContent = "No market data yet"; return; }
  const min = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60000));
  const age = min < 90 ? `${min} min` : `${(min / 60).toFixed(1)} h`;
  const nxt = fresh.nextExpectedAt ?? fresh.nextPublishAt;
  const due = nxt && Date.parse(nxt) < Date.now();
  el.textContent = `Market data ${age} old${nxt ? ` · ${due ? "update due" : `next update ~${clockTime(nxt)}`}` : ""}`;
  el.className = fresh.stale ? "fresh-stale" : min > 75 ? "fresh-warn" : "fresh-ok";
  const c = fresh.cadence;
  el.dataset.info = `House ${fresh.house} ${fresh.ruleset ?? ""} ${fresh.faction ?? ""} · ${fresh.snapshots} snapshots. Blizzard publishes AH data about every ${c?.intervalMin ?? 60} min; we poll at :${String(c?.pollMinute ?? 30).padStart(2, "0")} past the hour (times in ${zoneName()}).${fresh.stale ? " Data is stale: publishing looks late." : min > 75 ? " Older than 75 min: a publish was probably missed." : ""}`;
}
const loadFresh = () => api("/api/status").then((m) => { fresh = m; setZone(m.timeZone); setReadOnly(m.public); renderFresh(); }).catch(() => {});
// The first page renders after the status call, which carries the display time zone.
loadFresh().finally(route);
setInterval(renderFresh, 60000);
setInterval(loadFresh, 300000);
initSearch();
initItemTooltips();
initStars();
initLazyIcons();
initFeedback();
initSortable();
initInfoTips();
