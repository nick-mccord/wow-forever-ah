// "AH now" and anomaly badges, shared by every page that shows an item's value (rules: lib/anomaly.ts).
import { esc } from "../core/dom.js";
import { money } from "../core/format.js";

export const VALUE_TIP = "Value = what you'd receive after the 5% AH cut. It follows the current p20, except a fresh spike (over 30% above the 7-day median) or a thin market (under 10 listings), which are held at the 7-day median. Buyouts, new price levels (high for 2h+, e.g. after a patch) and dips are flagged but valued at the current price.";
export const AHNOW_TIP = "AH now = the latest p20 listing price, before the 5% cut (p20: the 20th-percentile buyout per unit, ignoring the single lowest).";

// Inline colours so dark-mode browser extensions can't flatten them.
const AMBER = "color:#e0b04a;border-color:#5c4a20;background:#2a2210";
const STYLE = { spike: AMBER, buyout: AMBER, shift: "color:#c4b5fd;border-color:#4c3d7a;background:#1d1830", dip: "color:#60a5fa;border-color:#23456e;background:#121f33", thin: "color:#9aa4b2;border-color:#3a424f;background:#1b2028" };

export const anomalyBadge = (a) => (a ? `<span class="pill anom anom-${esc(a.kind)}" style="${STYLE[a.kind]}" tabindex="0" data-info="${esc(a.note)}">${esc(a.kind)} ⓘ</span>` : "");

/** "AH now <price>" plus the badge, as a small second line under a value. */
export const ahNowLine = (now, anomaly) => (now ? `<div class="ahnow">AH now ${money(now.p20)} ${anomalyBadge(anomaly)}</div>` : "");
