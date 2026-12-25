// Hour-of-week heatmap: 7 rows (dow 0 = Sunday, display zone) x 24 hours, coloured by vsMeanPct.
// heatmap(h) takes the /api/item/:id/heatmap payload and returns HTML. Hover (data-info) shows
// day, hour, average p20 and samples. While h.ready is false a one-line progress state leads and
// the sparse grid is drawn faded as a preview.
import { esc } from "../core/dom.js";
import { moneyText, zoneName } from "../core/format.js";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const CLAMP = 20; // ±20% vs the item's mean saturates the colour

// Inline colours so dark-mode browser extensions can't flatten them.
function colour(p) {
  if (p == null) return "#1c232c";
  const a = (0.25 + 0.75 * Math.min(Math.abs(p), CLAMP) / CLAMP).toFixed(2);
  return p >= 0 ? `rgba(95,207,122,${a})` : `rgba(239,107,107,${a})`;
}

export function heatmap(h) {
  const buckets = h?.buckets ?? [];
  if (buckets.length !== 168) return `<p class="muted">No hour-of-week data.</p>`;
  const perSlot = Math.round((h.needSamples ?? 336) / 168);
  const progress = h.ready ? "" : (() => {
    const pctDone = Math.min(100, (h.samples / (h.needSamples || 1)) * 100);
    return `<div class="hm-progress" data-info="Each of the 168 hour-of-week slots needs ${perSlot} snapshots before the pattern means anything. ${Number(h.bucketsFilled ?? 0)}/168 slots seen so far. The grid below is a preview.">
      <span>Hour grid fills in at ${perSlot} samples per slot: ${Number(h.samples)}/${Number(h.needSamples)}</span>
      <span class="hm-bar"><i style="width:${pctDone.toFixed(1)}%;background:#e0b04a"></i></span></div>`;
  })();
  let cells = `<div class="hm-corner"></div>`;
  for (let hr = 0; hr < 24; hr++) cells += `<div class="hm-hr">${hr % 3 === 0 ? hr : ""}</div>`;
  for (let d = 0; d < 7; d++) {
    cells += `<div class="hm-day">${DAYS[d]}</div>`;
    for (let hr = 0; hr < 24; hr++) {
      const b = buckets[d * 24 + hr];
      const txt = b.samples
        ? `${DAYS[d]} ${String(hr).padStart(2, "0")}:00 ${zoneName()} · avg ${moneyText(b.avgP20)} · ${b.samples} sample${b.samples === 1 ? "" : "s"} · ${b.vsMeanPct >= 0 ? "+" : ""}${b.vsMeanPct}% vs mean`
        : `${DAYS[d]} ${String(hr).padStart(2, "0")}:00 ${zoneName()} · no samples yet`;
      cells += `<div class="hm-cell" style="background:${colour(b.vsMeanPct)}" data-info="${esc(txt)}"></div>`;
    }
  }
  return `<div class="heatmap${h.ready ? "" : " hm-preview"}">${progress}
    <div class="hm-grid">${cells}</div>
    <div class="hm-legend muted" data-info="Colour = average p20 in that hour vs this item's mean of ${esc(moneyText(h.mean))}. Grey = no samples yet."><i style="background:rgba(239,107,107,1)"></i>cheaper <i style="background:rgba(95,207,122,1)"></i>pricier</div></div>`;
}
