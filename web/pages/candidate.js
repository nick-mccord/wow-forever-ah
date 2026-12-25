// #/candidate  and  #/candidate/<name-surname>  Guild scouting: one character's profile, gear (in-game character
// sheet layout), Warcraft Logs parses (DPS / Healing toggle, per-raid last run and weekly lockout), talents (in-game
// tree layout), stats, professions, PvP, reputations, and an appendix of recent reports.
// Hash params: ?metric=hps|dps picks the Warcraft Logs table (default: the role the character plays).
// Read-only; data from /api/candidate/<slug> (Blizzard Profile API, cached 15 min server-side) and
// /api/candidate/<slug>/wcl. Item and talent hover cards go through the shared tooltip (ui/tooltip.js setLocalTips).
import { $, app, esc, hashParams, setHashParams } from "../core/dom.js";
import { fmtAbs, fmtWhen, fmtTime, n, zoneName } from "../core/format.js";
import { whItem, extLink } from "../core/links.js";
import { info } from "../core/info.js";
import { setLocalTips } from "../ui/tooltip.js";

export const CLASS_COLOR = { 1: "#c79c6e", 2: "#f58cba", 3: "#abd473", 4: "#fff569", 5: "#ffffff", 7: "#0070de", 8: "#69ccf0", 9: "#9482c9", 11: "#ff7d0a" };
// Character window: left column, right column, weapon row (WoW Classic order).
const LEFT = ["HEAD", "NECK", "SHOULDER", "BACK", "CHEST", "SHIRT", "TABARD", "WRIST"];
const RIGHT = ["HANDS", "WAIST", "LEGS", "FEET", "FINGER_1", "FINGER_2", "TRINKET_1", "TRINKET_2"];
const BOTTOM = ["MAIN_HAND", "OFF_HAND", "RANGED"];
const SLOT_ORDER = [...LEFT, ...RIGHT, ...BOTTOM];
const SLOT_LABEL = { HEAD: "Head", NECK: "Neck", SHOULDER: "Shoulder", BACK: "Back", CHEST: "Chest", SHIRT: "Shirt", TABARD: "Tabard", WRIST: "Wrist", HANDS: "Hands", WAIST: "Waist", LEGS: "Legs", FEET: "Feet", FINGER_1: "Finger", FINGER_2: "Finger", TRINKET_1: "Trinket", TRINKET_2: "Trinket", MAIN_HAND: "Main Hand", OFF_HAND: "Off Hand", RANGED: "Ranged" };
const RELIC_CLASSES = new Set([2, 7, 11]); // paladin, shaman, druid: the ranged slot holds a libram/totem/idol
const LEVEL_SOURCE = { app: "app item data", blizzard: "Blizzard (Forever)", "classic-era": "Blizzard Classic Era data", wowhead: "Wowhead (Forever)" };
const STAT_GROUPS = [
  ["Base", /^(health|power|power_type|strength|agility|intellect|stamina|spirit|armor|bonus_armor|defense|movement_speed|speed)$/],
  ["Melee", /^(attack_power|main_hand_|off_hand_|melee_|expertise|armor_penetration)/],
  ["Ranged", /^ranged_/],
  ["Spell", /^(spell_|mana_regen)/],
  ["Defense", /^(dodge|parry|block|avoidance|lifesteal)$/],
  ["Resistances", /_resistance$/],
  ["Other", /./],
];
const WCL_NOTE = "Parses come from the Warcraft Logs v2 API (forever.warcraftlogs.com). Only logged fights count: a raid nobody logged is invisible here. Fastest and Best DPS/HPS are coloured against each boss's median (DPS/HPS for the same spec; kill time once 10+ kills are seen), built from every character scouted here: green at or above (bold: 25%+ better), amber a little worse, red well worse. Hover for the median.";
const METRIC_LABEL = { dps: "DPS", hps: "Healing" };
const LOCK_TXT = { locked: "Locked this week", "not-locked": "Not locked", none: "No runs logged" };
const lockInfo = (reset) => `"Locked this week" means a boss kill in this raid was logged on Warcraft Logs since the weekly reset (${fmtAbs(reset.at)} ${zoneName(reset.at)}). ${reset.source === "events"
  ? "The reset time comes from the app's events list (US Tuesday 15:00 UTC, per foreverstatus.com; Blizzard hasn't confirmed the hour)."
  : "The reset time is assumed: US Tuesday 15:00 UTC (no reset row in the app's events list for this week)."} Every raid, Onyxia's Lair included, is treated as a weekly lockout; Forever's actual Onyxia cadence is unverified. Only logged runs are known: an unlogged run, or one older than the last 25 reports, doesn't show. "Last run" is the start of the latest logged report in that raid.`;
const GS_INFO = "An estimate using the TacoTip addon's GearScore formula (based on GearScoreLite): each item's level and quality scaled by a slot weight, shirt and tabard excluded, a two-hander counts double. It is an addon convention, not a Blizzard number, and Forever's item levels run higher than Classic Era's, so compare it only between Forever characters. Items whose level is unknown score 0.";

/** "Testy Testerson" -> "testy-testerson" (the server validates it again). */
export const toSlug = (s) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, "-");
const pctCls = (p) => (p == null ? "muted" : p >= 99 ? "q6" : p >= 95 ? "q5" : p >= 75 ? "q4" : p >= 50 ? "q3" : p >= 25 ? "q2" : "q0");
const pctTxt = (p) => (p == null ? "-" : Math.floor(p).toString());
const dur = (ms) => { if (!ms) return "-"; const t = Math.round(ms / 1000); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
// Colour against the boss median (boss-medians.ts): mb-great / good / fair / poor, with the median in the tooltip.
const BAND_TXT = { great: "well above", good: "at or above", fair: "a bit below", poor: "well below" };
function vsMedian(text, band, median, rows, what, fmt, lowerIsBetter, value) {
  if (!band || !median) return `<td class="num"${median === null ? ` title="No ${what} median yet: it builds up from the logs this app has seen as characters get scouted."` : ""}>${text}</td>`;
  const ratio = lowerIsBetter ? median / value : value / median;
  const pct = Math.round(Math.abs(ratio - 1) * 100);
  const rel = lowerIsBetter ? (value <= median ? `${pct}% faster` : `${pct}% slower`) : (value >= median ? `${pct}% above` : `${pct}% below`);
  const basis = lowerIsBetter ? `the median of ${n(rows)} kills of this boss seen in scouted logs` : `the ${what} at the 50th percentile for this spec, from ${n(rows)} scouted parses`;
  const tip = `Median ${what}: ${fmt(median)}, ${basis}. This is ${rel}: ${BAND_TXT[band]} median.`;
  return `<td class="num mb-${band}" title="${esc(tip)}">${text}</td>`;
}

export async function pageCandidate(rawSlug) {
  const slug = rawSlug ? toSlug(decodeURIComponent(rawSlug)) : "";
  // The header search bar is the lookup box on this page (ui/search.js switches it to character mode).
  app.innerHTML = `<h1>Candidate scouting</h1>
    <div class="sub">Look up a WoW: Forever character by name and surname: gear, talents, stats and logs, for guild recruiting.</div>
    <div id="cand-body">${slug ? `<p class="muted">Loading ${esc(slug)}…</p>` : `<div class="card cand-empty"><b>Search for a character in the bar at the top</b> (press <kbd>/</kbd>).
      <div class="note">Suggestions come from characters this app has already seen: earlier lookups, guild rosters it has crawled, and Warcraft Logs rankings. Anyone else: type the full name and surname, e.g. “Testy Testerson”, and press Enter.</div></div>`}</div>`;
  if (!slug) { $("#q")?.focus(); return; }
  const body = $("#cand-body");
  const r = await fetch(`/api/candidate/${encodeURIComponent(slug)}`);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    // Only the candidate route's own 404 carries `slug`; a bare 404 means the server predates the route (needs a restart).
    body.innerHTML = r.status === 404 && d.slug
      ?`<div class="card"><b>No character found for “${esc(slug)}”.</b><div class="note">Check the spelling (name and surname). Blizzard only lists characters that are level 10 or higher and have logged out at least once since launch; a brand-new character can take a while to appear.</div></div>`
      : `<p class="down">${esc(r.status === 404 ? "Character lookup isn't available on this server yet (it needs a restart to load the candidate API)." : d.error ?? `HTTP ${r.status}`)}</p>`;
    return;
  }
  document.title = `${d.profile.name} ${d.profile.surname ?? ""} · Candidate · Forever AH`;
  const tips = [];
  body.innerHTML = [header(d, slug), equipment(d, slug, tips),
    `<h2>Warcraft Logs</h2><div id="cand-wcl"><p class="muted">Asking Warcraft Logs…</p></div>`,
    talents(d, tips), stats(d), professionsPvp(d), more(d), `<div id="cand-appendix"></div>`,
    `<div class="note footer">Blizzard profile data as of ${esc(fmtTime(d.fetchedAt))} (cached up to 15 min).${d.missing.length ? ` Not available from Blizzard: ${esc(d.missing.join(", "))}.` : ""}</div>`].join("");
  setLocalTips(tips);
  wireSpecToggle();
  loadWcl(slug);
}

function header(d, slug) {
  const p = d.profile, active = d.talents.find((g) => g.active);
  const avatar = d.media.includes("avatar") ? `<img class="cand-avatar" src="/candidate-media/${encodeURIComponent(slug)}/avatar" alt="">` : "";
  const facets = [p.level ? `Level ${Number(p.level)}` : null, p.race ? esc(p.race) : null, p.className ? `<span style="color:${CLASS_COLOR[p.classId] ?? "inherit"}">${esc(p.className)}</span>` : null].filter(Boolean);
  const stat = (k, v, infoText) => `<div class="stat"><div class="k"${infoText ? ` data-info="${esc(infoText)}"` : ""}>${k}</div><div class="v">${v}</div></div>`;
  const il = d.itemLevel;
  const partial = il.known < il.slots ? ` <span class="muted cand-small">(${Number(il.known)}/${Number(il.slots)} known)</span>` : "";
  return `<div class="cand-head">${avatar}<div>
      <h1>${esc(p.name)} ${esc(p.surname ?? "")}${p.faction ? ` <span class="pill faction-${esc(p.faction.toLowerCase())}">${esc(p.faction)}</span>` : ""}</h1>
      <div class="sub">${facets.join(" · ")}${p.guild ? ` · &lt;${esc(p.guild.name)}&gt;` : ` · <span class="muted">no guild</span>`}${p.ruleset ? ` · ${esc(p.ruleset)} ruleset` : ""}</div>
    </div></div>
    <div class="stats">
      ${stat("Active talents", active ? esc(active.split) : "-", active ? active.trees.map((t) => `${t.name} ${t.points}`).join(", ") : "")}
      ${stat("Avg item level", il.avg != null ? `${Number(il.avg).toFixed(1)}${partial}` : "-", "Average over equipped slots except shirt and tabard, to one decimal. Blizzard's profile gives no item levels on Forever, so each level comes from the app's item data, Blizzard's item records (Forever, then Classic Era) or Wowhead, in that order; the per-item source is in each item's tooltip.")}
      <div class="stat"><div class="k">GearScore <span class="muted">(TacoTip formula)</span> ${info(GS_INFO + (il.unknownSlots.length ? ` Unknown here: ${il.unknownSlots.join(", ").toLowerCase().replace(/_/g, " ")}.` : ""))}</div><div class="v">${il.gearScore ? n(il.gearScore) : "-"}${partial}</div></div>
      ${stat("Honorable kills", n(d.pvp.honorableKills))}
      ${stat("Last login", p.lastLogin ? esc(fmtTime(p.lastLogin)) : "-", p.lastLogin ? fmtAbs(p.lastLogin) : "")}
    </div>`;
}

// ---------- Equipment: paperdoll + list ----------
/** Equipped item -> card lines in the in-game tooltip order. */
function itemTip(e) {
  const L = [];
  const add = (t, c, r) => { if (t) L.push({ t, ...(c ? { c } : {}), ...(r ? { r } : {}) }); };
  if (e.itemLevel != null) add(`Item Level ${e.itemLevel}`, "yellow");
  add(e.binding);
  add(e.unique);
  if (e.invName || e.subclass) add(e.invName ?? "", undefined, e.subclass ?? "");
  if (e.weapon) { add(e.weapon.damage, undefined, e.weapon.speed); add(e.weapon.dps); }
  if (e.armor) add(`${e.armor} Armor`);
  for (const s of e.stats.filter((s) => !s.equip)) add(s.text);
  for (const x of e.enchants) add(x, "green");
  add(e.durability);
  for (const x of e.requires) add(x);
  for (const s of e.stats.filter((s) => s.equip)) add(`Equip: ${s.text}`, "green");
  for (const x of e.spells) add(x, "green");
  if (e.set) {
    L.push({ t: "", c: "gap" });
    add(e.set, "yellow");
    for (const x of e.setItems) add(`  ${x.name}`, x.equipped ? "lightyellow" : "grey");
    L.push({ t: "", c: "gap" });
    for (const x of e.setEffects) add(x.text, x.active ? "green" : "grey");
  }
  if (e.description) add(`"${e.description}"`, "yellow");
  if (e.itemLevel == null) add("Item level unknown (not in Blizzard's or Wowhead's data)", "grey");
  else if (e.levelSource && e.levelSource !== "blizzard") add(`Item level from ${LEVEL_SOURCE[e.levelSource] ?? e.levelSource}`, "grey");
  if (e.source) {
    L.push({ t: "", c: "gap" });
    add(`Source: ${e.source.label}`, e.source.confidence ? "yellow" : "grey");
    for (const x of e.source.detail) add(`  Also: ${x}`, "grey");
  }
  return { name: e.name, quality: e.quality, lines: L };
}

/** Gear list "Source" cell. Unknown items link to where someone may have recorded them since. */
function sourceCell(s) {
  if (!s) return "";
  if (s.confidence) return `<span${s.detail.length ? ` title="${esc(`Also: ${s.detail.join("; ")}`)}"` : ""}>${esc(s.label)}</span>`;
  return [`<span class="muted">${esc(s.label)}</span>`, ...s.links.map((l) => extLink(l.url, `${esc(l.label)} ↗`, `Look this item up on ${l.label}`))].join(" · ");
}

function equipment(d, slug, tips) {
  if (!d.equipment.length) return `<h2>Equipment</h2><p class="muted">No equipment data.</p>`;
  const bySlot = new Map(d.equipment.map((e) => [e.slot, e]));
  d.equipment.forEach((e, i) => tips.push([`eq:${i}`, itemTip(e)]));
  const idx = new Map(d.equipment.map((e, i) => [e.slot, i]));
  const rangedLabel = RELIC_CLASSES.has(d.profile.classId) ? "Relic" : "Ranged";
  const slot = (s) => {
    const e = bySlot.get(s);
    const label = s === "RANGED" ? rangedLabel : SLOT_LABEL[s];
    if (!e) return `<div class="pd-slot empty" title="${esc(label)}: empty"><span>${esc(label)}</span></div>`;
    return `<button type="button" class="pd-slot q${Number(e.quality)}" data-local-tip="eq:${idx.get(s)}" aria-label="${esc(`${label}: ${e.name}${e.itemLevel != null ? `, item level ${e.itemLevel}` : ""}`)}">
      <img src="/icons/${Number(e.id)}.jpg" alt="" loading="lazy">${e.itemLevel != null && s !== "SHIRT" && s !== "TABARD" ? `<span class="pd-ilvl">${Number(e.itemLevel)}</span>` : ""}</button>`;
  };
  const render = d.media.includes("main-raw") ? `<img class="pd-render" src="/candidate-media/${encodeURIComponent(slug)}/main" alt="Character render">` : `<div class="muted pd-norender">No render available.</div>`;
  const doll = `<div class="pd card">
      <div class="pd-col">${LEFT.map(slot).join("")}</div>
      <div class="pd-center">${render}</div>
      <div class="pd-col">${RIGHT.map(slot).join("")}</div>
      <div class="pd-bottom">${BOTTOM.map(slot).join("")}</div>
    </div>`;
  const rank = (s) => { const i = SLOT_ORDER.indexOf(s); return i < 0 ? 99 : i; };
  const rows = [...d.equipment].sort((a, b) => rank(a.slot) - rank(b.slot)).map((e) => {
    const label = e.slot === "RANGED" ? rangedLabel : SLOT_LABEL[e.slot] ?? e.slotName;
    const tip = `data-local-tip="eq:${idx.get(e.slot)}"`; // our card (enchants, set pieces), not the generic item card
    const name = e.known ? `<a href="#/item/${Number(e.id)}" class="q${Number(e.quality)}" ${tip}>${esc(e.name)}</a>` : `<span class="q${Number(e.quality)}" ${tip}>${esc(e.name)}</span>`;
    return `<tr><td class="muted">${esc(label)}</td><td><span class="pd-mini q${Number(e.quality)}" data-local-tip="eq:${idx.get(e.slot)}" tabindex="0"><img src="/icons/${Number(e.id)}.jpg" alt="" loading="lazy"></span> ${name} ${whItem(e.id)}</td>
      <td class="num">${e.itemLevel != null ? Number(e.itemLevel) : `<span class="muted" title="unknown">?</span>`}</td><td class="pd-src cand-small">${sourceCell(e.source)}</td><td class="cand-green cand-small">${esc(e.enchants.join(", "))}</td></tr>`;
  }).join("");
  return `<h2>Equipment</h2><div class="pd-wrap">${doll}
    <div class="card tablewrap pd-list"><table><thead><tr><th>Slot</th><th>Item</th><th class="num">ilvl</th><th>Source</th><th>Enchant</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
}

// ---------- Talents: in-game trees ----------
function talentTip(t, nd) {
  const L = [{ t: `Rank ${nd.rank}/${nd.maxRank}` }, { t: nd.description, c: "yellow" }];
  if (nd.next) L.push({ t: "", c: "gap" }, { t: "Next rank:" }, { t: nd.next, c: "yellow" });
  return { name: nd.name, quality: 1, lines: L };
}

function talents(d, tips) {
  const groups = d.talentTrees ?? null;
  if (!d.talents.length) return `<h2>Talents</h2><p class="muted">No talent data.</p>`;
  const color = CLASS_COLOR[d.profile.classId] ?? "var(--accent)";
  const order = (gs) => gs.map((g, i) => ({ g, i })).sort((a, b) => b.g.active - a.g.active);
  const toggle = (gs) => gs.length > 1 ? `<div class="tt-toggle" role="tablist">${order(gs).map(({ g, i }, k) =>
    `<button type="button" role="tab" class="btn${k === 0 ? " on" : ""}" aria-selected="${k === 0}" data-spec="${i}">${g.active ? "Active" : "Inactive"} spec ${i + 1} · ${esc(g.split)}</button>`).join("")}</div>` : "";
  if (!groups) { // static trees unavailable: tidy list per tree, as before
    return `<h2>Talents</h2>${toggle(d.talents)}${order(d.talents).map(({ g, i }, k) => `<div class="cand-trees tt-group" data-spec="${i}"${k ? " hidden" : ""}>${g.trees.map((t) =>
      `<div class="card"><div class="cand-tree-h">${esc(t.name)} <span class="muted">${Number(t.points)}</span></div>${t.talents.length ? `<ul>${t.talents.map((x) => `<li title="${esc(x.description)}"><span class="muted">${Number(x.rank)}×</span> ${esc(x.name)}</li>`).join("")}</ul>` : `<div class="muted cand-small">none</div>`}</div>`).join("")}</div>`).join("")}
      <div class="note">Talent-tree layout isn't available from Blizzard right now, so spent talents are listed per tree.</div>`;
  }
  const tree = (t, gi, ti) => {
    const cells = t.nodes.map((nd, ni) => {
      const key = `tal:${gi}:${ti}:${ni}`;
      tips.push([key, talentTip(t, nd)]);
      const state = nd.rank === 0 ? "off" : nd.rank === nd.maxRank ? "max" : "part";
      return `<button type="button" class="tt-node ${state}" style="grid-row:${Number(nd.row)};grid-column:${Number(nd.col)}" data-local-tip="${key}" aria-label="${esc(`${nd.name} ${nd.rank}/${nd.maxRank}`)}">
        ${nd.spellId ? `<img src="/icons/spell/${Number(nd.spellId)}.jpg" alt="" loading="lazy">` : ""}<span class="tt-rank">${Number(nd.rank)}/${Number(nd.maxRank)}</span></button>`;
    }).join("");
    const extra = t.unplaced.length ? `<div class="cand-small muted">Also spent (not in Blizzard's tree data): ${t.unplaced.map((u) => `${esc(u.name)} ${Number(u.rank)}`).join(", ")}</div>` : "";
    return `<div class="tt-tree card"><div class="tt-head" style="--cc:${color}">${esc(t.name)} <b>${Number(t.points)}</b></div>
      <div class="tt-grid" style="grid-template-rows:repeat(${Math.max(t.rows, 7)},auto);grid-template-columns:repeat(${Number(t.cols)},auto)">${cells}</div>${extra}</div>`;
  };
  return `<h2>Talents</h2>${toggle(groups)}${order(groups).map(({ g, i }, k) =>
    `<div class="tt-trees tt-group" data-spec="${i}"${k ? " hidden" : ""}>${g.trees.map((t, ti) => tree(t, i, ti)).join("")}</div>`).join("")}`;
}

function wireSpecToggle() {
  for (const b of document.querySelectorAll(".tt-toggle button")) b.addEventListener("click", () => {
    for (const x of document.querySelectorAll(".tt-toggle button")) { x.classList.toggle("on", x === b); x.setAttribute("aria-selected", String(x === b)); }
    for (const g of document.querySelectorAll(".tt-group")) g.hidden = g.dataset.spec !== b.dataset.spec;
  });
}

function stats(d) {
  if (!d.stats.length) return `<h2>Character stats</h2><p class="muted">No stats data.</p>`;
  const used = new Set();
  const blocks = STAT_GROUPS.map(([name, re]) => {
    const rows = d.stats.filter((s) => !used.has(s.key) && re.test(s.key));
    rows.forEach((s) => used.add(s.key));
    return rows.length ? `<div class="card cand-statgroup"><div class="cand-tree-h">${name}</div><table>${rows.map((s) =>
      `<tr><td class="muted">${esc(s.label)}</td><td class="num">${esc(s.value)}${s.detail ? ` <span class="muted cand-small">${esc(s.detail)}</span>` : ""}</td></tr>`).join("")}</table></div>` : "";
  }).join("");
  return `<h2>Character stats</h2><div class="cand-statgrid">${blocks}</div>`;
}

function professionsPvp(d) {
  const row = (p) => `<tr><td>${esc(p.name)}</td><td class="num">${Number(p.skill)} / ${Number(p.max)}</td><td><span class="cand-bar"><i style="width:${p.max ? Math.min(100, (100 * p.skill) / p.max) : 0}%"></i></span></td></tr>`;
  const prof = [...d.professions.primary, ...d.professions.secondary];
  const pv = d.pvp;
  return `<div class="cand-two"><div><h2>Professions</h2><div class="card">${prof.length ? `<table>${d.professions.primary.map(row).join("")}${d.professions.secondary.length ? `<tr><td colspan="3" class="muted cand-small">Secondary</td></tr>${d.professions.secondary.map(row).join("")}` : ""}</table>` : `<p class="muted">None.</p>`}</div></div>
    <div><h2>PvP</h2><div class="card"><table><tr><td class="muted">Honorable kills</td><td class="num">${n(pv.honorableKills)}</td></tr><tr><td class="muted">PvP rank</td><td class="num">${pv.rank ? n(pv.rank) : "none"}</td></tr>
    ${pv.maps.map((m) => `<tr><td class="muted">${esc(m.name)}</td><td class="num">${Number(m.won)}W / ${Number(m.lost)}L <span class="muted">(${Number(m.played)})</span></td></tr>`).join("")}</table></div></div></div>`;
}

function more(d) {
  const reps = d.reputations.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.standing)}</td><td class="num">${r.max ? `${n(r.value)} / ${n(r.max)}` : n(r.value)}</td></tr>`).join("");
  const list = (xs) => (xs.length ? xs.map(esc).join(", ") : `<span class="muted">none</span>`);
  return `<h2>More</h2>
    <details class="card cand-more"><summary>Reputations (${d.reputations.length})</summary><table>${reps}</table></details>
    <details class="card cand-more"><summary>Mounts (${Number(d.mounts.count)}) · Pets (${Number(d.pets.count)})</summary><p><b>Mounts:</b> ${list(d.mounts.names)}</p><p><b>Pets:</b> ${list(d.pets.names)}</p></details>
    <details class="card cand-more"><summary>Recent achievements (${d.achievements.recent.length})${d.titles.length ? ` · Titles (${d.titles.length})` : ""}</summary>
      <ul>${d.achievements.recent.map((a) => `<li>${esc(a.name)} <span class="muted">${a.at ? esc(fmtTime(a.at)) : ""}</span></li>`).join("") || `<li class="muted">none</li>`}</ul>
      ${d.titles.length ? `<p><b>Titles:</b> ${list(d.titles)}</p>` : ""}</details>`;
}

// ---------- Warcraft Logs ----------
async function loadWcl(slug) {
  const el = $("#cand-wcl");
  let w;
  try {
    const r = await fetch(`/api/candidate/${encodeURIComponent(slug)}/wcl`);
    w = await r.json();
    if (!r.ok) throw new Error(w.error ?? `HTTP ${r.status}`);
  } catch (e) { if (el) el.innerHTML = `<p class="down">Couldn't reach the logs lookup: ${esc(e.message)}</p>`; return; }
  if (!el) return; // navigated away
  const links = `<div class="cand-links">${extLink(w.links.character, "Character on Warcraft Logs ↗", "Official Warcraft Logs character page")} · ${extLink(w.links.search, "Search Warcraft Logs ↗", "Search forever.warcraftlogs.com")}</div>`;
  const msg = {
    "not-configured": "Warcraft Logs not connected on this server (no API key), so parses can't be shown here. Use the links to open the official pages.",
    "not-found": "No logged kills found: Warcraft Logs doesn't know this character under the name and server we asked for. The links may still find them.",
    error: `Warcraft Logs didn't answer${w.error ? ` (${w.error})` : ""}. Try again later, or use the links.`,
  }[w.status];
  if (msg) { el.innerHTML = `<div class="card"><p class="${w.status === "error" ? "down" : "muted"}">${esc(msg)}</p>${links}</div>`; return; }
  renderWcl(el, w, slug, links);
  appendix(w);
}

function renderWcl(el, w, slug, links) {
  const asked = hashParams().get("metric");
  const metric = asked === "dps" || asked === "hps" ? asked : w.defaultMetric ?? "dps";
  const why = w.activeSpec ? `Opens on ${METRIC_LABEL[w.defaultMetric]} for the active ${w.activeSpec} spec.` : `Opens on ${METRIC_LABEL[w.defaultMetric]}: no active talent spec, so by the logged specs and parses.`;
  const seg = `<div class="controls cand-metric"><span class="seg" role="tablist" aria-label="Warcraft Logs metric">${["dps", "hps"].map((m) =>
    `<button type="button" role="tab" data-metric="${m}" aria-selected="${m === metric}" class="${m === metric ? "on" : ""}">${METRIC_LABEL[m]}</button>`).join("")}</span> ${info(why + " The choice is kept in the link (?metric=).")}</div>`;
  const byZone = new Map(w.zones.filter((z) => z.metric === metric).map((z) => [z.zoneId, z]));
  const label = METRIC_LABEL[metric];
  const raidBlock = (raid) => {
    const z = byZone.get(raid.zoneId);
    const lock = `<span class="cand-lock ${esc(raid.lockout)}">${esc(LOCK_TXT[raid.lockout])}</span>${raid.lastRun ? ` <span class="muted">· last run ${esc(fmtWhen(raid.lastRun, false))}</span>` : ""}`;
    const head = `<div class="cand-tree-h">${esc(raid.zoneName)} ${z ? `<span class="muted">best avg</span> <b class="${pctCls(z.bestAvg)}">${pctTxt(z.bestAvg)}</b> <span class="muted">median avg</span> <b class="${pctCls(z.medianAvg)}">${pctTxt(z.medianAvg)}</b>` : ""}
      <span class="cand-raidweek">${lock} ${info(lockInfo(w.reset))}</span></div>`;
    if (!z) return `<div class="card cand-zone">${head}<p class="muted cand-small">No ranked ${esc(label.toLowerCase())} kills logged here.</p></div>`;
    return `<div class="card cand-zone">${head}
    <table><thead><tr><th>Boss</th><th class="num">Best %</th><th class="num">Median %</th><th class="num">Kills</th><th class="num">Fastest</th><th class="num">Best ${esc(metric.toUpperCase())}</th><th>Spec</th><th>Log</th></tr></thead><tbody>
    ${z.encounters.map((e) => `<tr><td>${esc(e.name)}</td><td class="num ${pctCls(e.rankPercent)}">${pctTxt(e.rankPercent)}</td><td class="num ${pctCls(e.medianPercent)}">${pctTxt(e.medianPercent)}</td>
      <td class="num">${n(e.kills)}</td>${vsMedian(dur(e.fastestMs), e.killBand, e.killMedianMs, e.killRows, "kill time", dur, true, e.fastestMs)}${vsMedian(e.bestAmount == null ? "-" : n(Math.round(e.bestAmount)), e.amountBand, e.amountMedian, e.amountRows, `best ${metric.toUpperCase()}`, (v) => n(Math.round(v)), false, e.bestAmount)}<td>${esc(e.spec ?? "")}</td>
      <td>${e.report ? extLink(e.report, "best kill ↗", "Open this kill on Warcraft Logs") : `<span class="muted">-</span>`}</td></tr>`).join("")}</tbody></table></div>`;
  };
  const partial = w.partial ? `<p class="down cand-small">Warcraft Logs refused part of this lookup (API budget), so some parses or runs may be missing. Try again later.</p>` : "";
  el.innerHTML = `${seg}${partial}${(w.raids ?? []).map(raidBlock).join("")}${links}<div class="note">${esc(WCL_NOTE)}</div>`;
  for (const b of el.querySelectorAll(".cand-metric button")) b.addEventListener("click", () => {
    const np = hashParams();
    if (b.dataset.metric === w.defaultMetric) np.delete("metric"); else np.set("metric", b.dataset.metric);
    setHashParams(`#/candidate/${encodeURIComponent(slug)}`, np);
    renderWcl(el, w, slug, links);
  });
}

function appendix(w) {
  const el = $("#cand-appendix");
  if (!el || !w.recent.length) return;
  el.innerHTML = `<h2>Appendix</h2><div class="card"><div class="cand-tree-h">Recent Warcraft Logs reports</div><ul>${w.recent.map((r) => `<li>${extLink(r.url, `${esc(r.title || r.code)} ↗`, "Open the report on Warcraft Logs")} <span class="muted">${esc(r.zone ?? "")}${r.startTime ? ` · ${esc(fmtAbs(r.startTime))}` : ""}</span></li>`).join("")}</ul></div>`;
}
