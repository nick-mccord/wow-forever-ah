// #/mob/<source>  Drops for one mob or source.
import { $, app, esc, api, apiSend, apiIndex, readOnly } from "../core/dom.js";
import { fmtAbs, money, moneyText, n, rate } from "../core/format.js";
import { itemLink, whMob, zoneCell } from "../core/links.js";
import { starBtn } from "../ui/star.js";
import { info } from "../core/info.js";
import { sparkline } from "../ui/spark.js";

const RELIABLE = "Drops seen on 3+ corpses (or in your own log). This is what drives the ranking.";
const LUCK = "Rarer drops whose rate is mostly noise: real upside, not bankable.";

export async function pageMob(src, runNote = "") {
  const d = await api(`/api/mob/${encodeURIComponent(src)}`).catch(() => null);
  if (!d) { app.innerHTML = `<p class="muted">Unknown source ${esc(src)}.</p>`; return; }
  const t = d.totals;
  const kill = d.drops.filter((x) => x.source_kind !== "skin"), skin = d.drops.filter((x) => x.source_kind === "skin");
  // Sparkline column appears only once /api/mob sends `spark` per drop.
  const hasSpark = d.drops.some((x) => Array.isArray(x.spark));
  const table = (rows) => `<div class="tablewrap"><table><thead><tr><th>Item</th>${hasSpark ? `<th>24h</th>` : ""}<th class="num">Expected / kill</th><th class="num">Unit value</th><th></th><th class="num">Value / kill</th><th class="num">Seen on</th><th>Counts as</th></tr></thead><tbody>
    ${rows.map((x) => `<tr class="${x.reliable ? "" : "luck"}"><td><span class="sw">${starBtn(x.item_id)}${itemLink(x.item_id, x.name, x.quality)}</span></td>${hasSpark ? `<td class="spark-cell">${sparkline(x.spark, { lowConfidence: x.lowConfidence })}</td>` : ""}<td class="num">${x.item_id === 0 ? money(x.drop_rate) : rate(x.drop_rate)}${x.rateHigh > x.rateLow ? `<div class="range" title="90% range from ${n(x.observed)} sightings in ${n(x.sample_size)} kills">${x.item_id === 0 ? `${moneyText(x.rateLow)} – ${moneyText(x.rateHigh)}` : `${rate(x.rateLow)} – ${rate(x.rateHigh)}`}</div>` : ""}</td><td class="num">${money(x.value)}</td><td><span class="pill">${esc(x.how)}</span></td>
      <td class="num">${money(x.perKill)}</td><td class="num">${n(x.observed)}</td><td>${x.reliable ? `<span class="pill rel" data-info="${esc(RELIABLE)}">reliable</span>` : `<span class="pill lk" data-info="${esc(LUCK)}">luck</span>`}</td></tr>`).join("")}
    </tbody></table></div>`;
  // ~43 kills gives a ±25% pace range (half-width ≈ 1.645/√kills); say how much more timing that takes.
  const m = d.measured;
  const more = m && m.kills < 43 ? Math.ceil(((43 - m.kills) / m.perHour) * 60) : 0;
  const pace = m
    ? `measured ${Math.round(m.perHour)} kills/h <span class="muted">(90% range ${Math.round(m.range[0])}–${Math.round(m.range[1])}, ${n(m.kills)} kills over ${n(m.minutes)} min${more ? `; time about ${more} more min for ±25%` : ""})</span>`
    : d.pace
      ? `pace ${Number(d.pace.per_hour)}/h <span class="pill" data-info="Pace source: ${esc(d.pace.origin)}. A flat guess for every open-world mob until you time a run.">${esc(d.pace.origin)}</span>`
      : "no pace yet";
  app.innerHTML = `<h1>${esc(d.source)}${whMob(d.npcId, d.source)}</h1>
    <div class="sub">${zoneCell(d.zone, d.zoneAreaId)} · ${n(d.kills)} kills · ${pace}</div>
    <div class="stats">
      <div class="stat"><div class="k">Gold / hour</div><div class="v">${t.perHour == null ? `<span class="muted">no pace</span>` : money(t.perHour)}</div></div>
      <div class="stat"><div class="k">Reliable / kill ${info(RELIABLE)}</div><div class="v">${money(t.reliable)}</div></div>
      <div class="stat"><div class="k">Luck / kill ${info(LUCK)}</div><div class="v">${money(t.luck)}</div></div>
      ${skin.length ? `<div class="stat"><div class="k">Skinning / skin</div><div class="v">${money(t.skinReliable)} <span class="muted">+ ${moneyText(t.skinLuck)} luck</span></div></div>` : ""}
    </div>
    <h2>Drops (${kill.length})</h2>${table(kill)}
    ${skin.length ? `<h2>Skinning (${skin.length})</h2>${table(skin)}` : ""}
    ${readOnly ? "" : `<h2>Log a run ${info("Time it for 20+ minutes including drink and respawn waits: a 10-minute sample is only ~10-15 kills, about ±45% on kills/h. Runs add up, so several short ones work too. Your loot counts toward drop rates, but those need hundreds of kills, so a few runs mostly check the database rather than replace it.")}</h2>
    <div class="card runlog" id="runlog"></div>`}`;
  if (!readOnly) runForm(d, kill, runNote);
}

async function findItem(q) {
  q = q.trim();
  if (/^\d+$/.test(q)) return { id: +q, name: `#${q}` };
  const { items } = await apiIndex();
  const lc = q.toLowerCase();
  const hit = items.find(([, nm]) => nm.toLowerCase() === lc) ?? items.find(([, nm]) => nm.toLowerCase().startsWith(lc));
  return hit ? { id: hit[0], name: hit[1] } : null;
}

function runForm(d, kill, runNote) {
  const el = $("#runlog");
  const rows = new Map(); // item_id -> name for extra loot rows
  const lootRow = (id, name) => `<label class="loot" data-id="${Number(id)}"><span>${esc(name)}</span><input type="number" min="0" step="1" placeholder="0" aria-label="${esc(name)} count"></label>`;
  el.innerHTML = `<form id="runform"><div class="runrow"><label>Minutes <input name="minutes" type="number" min="1" step="1" required></label>
      <label>Kills <input name="kills" type="number" min="1" step="1" required></label></div>
    <div class="lootgrid" id="lootgrid">${kill.slice(0, 40).map((x) => lootRow(x.item_id, x.name)).join("")}</div>
    <div class="runrow"><input id="extra" placeholder="Add other item: name or ID" size="26"><button type="button" id="addx" class="btn">Add</button>
      <button type="submit" class="btn on">Log run</button></div>
    <div id="runmsg" class="note">${esc(runNote)}</div></form><div id="runs"></div>`;
  $("#addx").addEventListener("click", async () => {
    const inp = $("#extra"), msg = $("#runmsg");
    if (!inp.value.trim()) return;
    const it = await findItem(inp.value).catch(() => null);
    if (!it) { msg.textContent = "No item matches that name."; return; }
    if (!$(`#lootgrid [data-id="${it.id}"]`)) $("#lootgrid").insertAdjacentHTML("beforeend", lootRow(it.id, it.name));
    inp.value = ""; msg.textContent = "";
  });
  $("#runform").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target, msg = $("#runmsg");
    const loot = [...f.querySelectorAll(".loot")].map((l) => ({ item_id: +l.dataset.id, count: Math.max(0, Math.round(Number(l.querySelector("input").value) || 0)) })).filter((x) => x.count > 0);
    try {
      const r = await apiSend("POST", "/api/runs", { source: d.source, zone: d.zone ?? undefined, kind: "mob", minutes: Number(f.minutes.value), kills: Number(f.kills.value), loot });
      const ph = r.perHour == null ? "" : `, ${n(Math.round(r.perHour))} kills/h`;
      await pageMob(d.source, `${r.runs} run${r.runs === 1 ? "" : "s"}${ph}: your own rates now override the database.`);
    } catch (err) { msg.textContent = /404/.test(err.message) ? "Run logging not available yet." : err.message; }
  });
  api(`/api/runs?source=${encodeURIComponent(d.source)}`).then((r) => {
    const box = $("#runs");
    if (!box || !r.rows.length) return;
    box.innerHTML = `<div class="note">Recent runs</div><ul class="runlist">${r.rows.slice(0, 5).map((x) => `<li>${esc(fmtAbs(x.at))} · ${n(x.minutes)} min · ${n(x.kills)} kills · ${n((x.loot ?? []).reduce((a, l) => a + l.count, 0))} items</li>`).join("")}</ul>`;
  }).catch(() => {});
}
