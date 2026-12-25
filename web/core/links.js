// Icons and item / mob links.
import { esc } from "./esc.js";

export const icon = (id, big) =>
  Number(id) === 0
    ? `<span class="coin"></span>`
    : `<img class="icon${big ? " big" : ""}" data-src="/icons/${Number(id)}.jpg" alt="">`; // src is set near the viewport by ui/lazy-icons.js

export const itemLink = (id, name, q = 1) =>
  Number(id) === 0
    ? `<span class="it">${icon(0)}<span class="q6">Coin</span></span>`
    : `<a class="it" href="#/item/${Number(id)}">${icon(id)}<span class="q${Number(q)}">${esc(name)}</span></a>`;

export const mobHref = (src) => `#/mob/${encodeURIComponent(src)}`;
export const mobLink = (src) => `<a href="${mobHref(src)}">${esc(src)}</a>`;

// External Wowhead links. The internal app link stays primary; these are the small ↗ extras.
import { itemUrl, npcUrl, zoneUrl, searchUrl, npcIdFromSource } from "../ui/wowhead.js";
export { itemUrl, searchUrl };

/** Only http(s) URLs become links: escaping alone would still let a javascript: or data: URL from the server run. */
export const extLink = (url, label, title = "Open on Wowhead (Forever)") =>
  /^https?:\/\//i.test(url ?? "") ? `<a class="ext" href="${esc(url)}" target="_blank" rel="noopener noreferrer" title="${esc(title)}">${label}</a>` : "";
export const whItem = (id) => extLink(itemUrl(id), "↗");
const whNpc = (id) => extLink(npcUrl(id), "↗", "NPC on Wowhead (Forever)");
const whZone = (areaId) => extLink(zoneUrl(areaId), "↗", "Zone on Wowhead (Forever)");
/** npc ↗ from an explicit id, else parsed from "Name (id)"; "" when neither exists. */
export const whMob = (npcId, source) => whNpc(npcId ?? npcIdFromSource(source));
/** Zone name with an optional ↗ when the area id is known. */
export const zoneCell = (zone, areaId) => `${esc(zone ?? "?")}${areaId ? ` ${whZone(areaId)}` : ""}`;
