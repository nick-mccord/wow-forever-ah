// #/events  Event list (weekly repeats collapsed into one series) and add form.
import { $, app, esc, api, apiSend, readOnly } from "../core/dom.js";
import { fmtWhen, zone, zoneName } from "../core/format.js";
import { info } from "../core/info.js";
import { extLink } from "../core/links.js";
import { blizzardSource } from "../ui/wowhead.js";

const localPart = (iso, o) => new Date(iso).toLocaleString("en-US", { timeZone: zone(), ...o });
const dayTime = (iso) => `${localPart(iso, { weekday: "short" })} ${localPart(iso, { hour: "numeric", minute: "2-digit" }).replace(":00", "").replace(" ", "").toLowerCase()}`;
const shortDate = (iso) => localPart(iso, { month: "short", day: "numeric" });
// Recipe changes behind a recipe-watch event, grouped by profession, collapsed by default.
const rcList = (xs) => {
  if (!xs?.length) return "";
  const by = Map.groupBy(xs, (x) => x.profession);
  return `<details class="rclist"><summary>${xs.length} changed recipes</summary>${[...by].map(([p, rs]) => `<div class="rcprof">${esc(p)} (${rs.length})</div><ul>${rs.map((x) => `<li>${x.item_id ? `<a class="it" href="#/item/${Number(x.item_id)}">${esc(x.name)}</a>` : esc(x.name)}: <span class="muted">${esc(x.summary)}</span></li>`).join("")}</ul>`).join("")}</details>`;
};
const src = (notes) => extLink(blizzardSource(notes), "Blizzard ↗", "Source: Blizzard news");
const APPROX = info("Approximate: the exact hour isn't confirmed by Blizzard (taken from guides or fan sites). Treat it as +/- a few hours.");

export async function pageEvents() {
  const d = await api("/api/events");
  const now = Date.now();
  const inSeries = new Set(d.series.flatMap((s) => s.ids));
  const approxOf = (s) => d.events.some((e) => s.ids.includes(e.id) && e.approximate);
  const seriesRows = d.series.map((s) => [Date.parse(s.next ?? s.first), `<tr class="evseries"><td class="nowrap">${esc(s.next ? fmtWhen(s.next) : "-")}</td>
      <td><span class="pill">${esc(s.kind)}</span></td><td>${esc(s.title)} ${src(d.events.find((e) => s.ids.includes(e.id))?.notes)} <span class="pill lk">every ${esc(dayTime(s.first))} ${esc(zoneName(s.first))}, until ${esc(shortDate(s.last))}</span>${approxOf(s) ? ` <span class="pill lk">approx.</span>${APPROX}` : ""} <span class="muted">(${Number(s.count)} left)</span></td>
      <td class="muted evnotes" title="">${esc(d.events.find((e) => s.ids.includes(e.id))?.notes ?? "")}</td><td>${readOnly ? "" : `<button class="btn danger" data-delids="${s.ids.map(Number).join(",")}">Remove series</button>`}</td></tr>`]);
  const oneOffs = d.events.filter((e) => !inSeries.has(e.id)).map((e) => [Date.parse(e.starts_at), `<tr class="${Date.parse(e.starts_at) < now - 72 * 3.6e6 ? "luck" : ""}"><td class="nowrap">${esc(fmtWhen(e.starts_at))}${e.ends_at ? ` → ${esc(fmtWhen(e.ends_at))}` : ""}${e.approximate ? ` <span class="pill lk">approx.</span>${APPROX}` : ""}</td>
        <td><span class="pill">${esc(e.kind)}</span></td><td>${esc(e.title)} ${src(e.notes)}${rcList(d.recipeChanges?.[e.id])}</td><td class="muted evnotes" ${e.notes ? `data-info="${esc(e.notes)}"` : ""}>${esc(e.notes ?? "")}</td><td>${readOnly ? "" : `<button class="btn danger" data-delids="${Number(e.id)}">Remove</button>`}</td></tr>`]);
  const rows = [...seriesRows, ...oneOffs].sort((a, b) => a[0] - b[0]).map((x) => x[1]).join("");
  app.innerHTML = `<h1>Events</h1>
    <div class="sub">Raids, patches, maintenance, holidays ${info(`They draw as dashed lines on item charts and are mentioned in sell verdicts for 72h after they start. Times are in ${zone()}.`)}</div>
    ${d.events.length ? `<table class="evtable"><thead><tr><th>Starts / next</th><th>Kind</th><th>Title</th><th>Notes</th><th></th></tr></thead><tbody>
      ${rows}
      </tbody></table>` : `<p class="muted">No events yet.</p>`}
    ${readOnly ? "" : `<h2>Add event</h2>
    <form id="evf" class="card evform">
      <label>Kind <select name="kind">${["raid", "patch", "maintenance", "holiday", "other"].map((k) => `<option>${k}</option>`).join("")}</select></label>
      <label>Title <input name="title" required maxlength="200" placeholder="e.g. Molten Core opens"></label>
      <label>Starts (${esc(zone())}) <input name="at" type="datetime-local" required></label>
      <label>Ends (${esc(zone())}, optional) <input name="ends" type="datetime-local"></label>
      <label class="chk"><input name="approximate" type="checkbox"> Approximate ${APPROX}</label>
      <label class="chk rep"><input name="weekly" type="checkbox"> Repeat weekly</label>
      <label class="until" hidden>Until (${esc(zone())}, optional) <input name="until" type="datetime-local"></label>
      <label class="wide">Notes <input name="notes" maxlength="1000"></label>
      <button class="btn" type="submit">Add</button><span id="everr" class="down"></span>
    </form>`}`;
  app.querySelectorAll("[data-delids]").forEach((b) => b.addEventListener("click", async () => {
    const ids = b.dataset.delids.split(",");
    if (!confirm(ids.length > 1 ? `Remove all ${ids.length} occurrences in this series?` : "Remove this event?")) return;
    for (const id of ids) await apiSend("DELETE", `/api/events/${id}`).catch((e) => alert(e.message));
    pageEvents();
  }));
  const form = $("#evf");
  if (!form) return;
  form.elements.weekly.addEventListener("change", (e) => { form.querySelector(".until").hidden = !e.target.checked; });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    const weekly = f.get("weekly") === "on";
    try {
      await apiSend("POST", "/api/events", { kind: f.get("kind"), title: f.get("title"), at: f.get("at"), ends: f.get("ends") || null, approximate: f.get("approximate") === "on", notes: f.get("notes") || null, ...(weekly ? { recur: "weekly", until: f.get("until") || null } : {}) });
      pageEvents();
    } catch (err) { $("#everr").textContent = err.message; }
  });
}
