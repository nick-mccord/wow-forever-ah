// One include toggle for junk prices: grey items AND suspected gold-selling listings move together
// (st.grey and st.suspect stay separate fields so the API's ?grey=1&suspect=1 contract is unchanged).
// URL wins; otherwise the last choice (localStorage) is the default. Excluded items are valued at vendor.
import { $, esc } from "./dom.js";

const FLAG_KEY = "wowah.include";
const savedFlags = () => { try { return JSON.parse(localStorage.getItem(FLAG_KEY)) ?? {}; } catch { return {}; } };

export const flagsFromHash = (p) => {
  const sv = savedFlags();
  const fromUrl = p.has("grey") || p.has("suspect");
  const on = fromUrl ? p.get("grey") === "1" || p.get("suspect") === "1" : !!(sv.grey || sv.suspect);
  return { grey: on, suspect: on };
};
// The choice is also the saved default (bindFlags), so only an included flag needs to be in the URL; absent means excluded.
export function flagsToParams(np, st) { for (const k of ["grey", "suspect"]) if (st[k]) np.set(k, "1"); }
export const flagsQuery = (st) => (st.grey ? "&grey=1" : "") + (st.suspect ? "&suspect=1" : "");

const TIP = "Off (default): grey items and suspected gold-selling listings are valued at vendor price and kept off the movers lists. Suspected = gear up to ilvl 30 at 100x+ vendor (50s+) or green gear under ilvl 25 at 200x+ (5g+); grey goods at 1g+ and 50x+ vendor; other goods at 5g+ and 200x+ vendor with no sales in 7 days (recipes exempt).";

export const flagControls = (st) => `<label title="${esc(TIP)}"><input id="fjunk" type="checkbox" ${st.grey || st.suspect ? "checked" : ""}> Include grey &amp; gold-seller prices <span class="muted" style="cursor:help">ⓘ</span></label>`;

export function bindFlags(st, apply) {
  $("#fjunk").addEventListener("change", (e) => {
    st.grey = st.suspect = e.target.checked;
    localStorage.setItem(FLAG_KEY, JSON.stringify({ grey: st.grey, suspect: st.suspect }));
    apply();
  });
}

export const suspectPill = (why) => `<span class="pill" style="color:#f87171;border-color:#6a2c2c;background:#2a1515" title="${esc(why)}">Suspected gold-selling listing</span>`;
