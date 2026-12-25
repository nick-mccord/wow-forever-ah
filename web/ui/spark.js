// Tiny inline price sparkline and the "few listings" badge.
// sparkline(values, { lowConfidence, width, height }) -> SVG string. Values are copper per unit, oldest first.
// Outliers (a single 99g asking price among 7c points) are clipped to 4x the series median so one
// gold-seller listing can't flatten the line; clipped points are marked with a dot.
import { esc } from "../core/dom.js";
import { moneyText } from "../core/format.js";

const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export function sparkline(values, { lowConfidence = false, width = 84, height = 20, fmt = moneyText, clipOutliers = true } = {}) {
  const v = (values ?? []).filter((x) => x != null && Number.isFinite(x));
  if (v.length < 2) return `<span class="muted spark-none" title="Not enough points yet">—</span>`;
  const cap = clipOutliers ? median(v) * 4 : Infinity;
  const clipped = v.map((x) => Math.min(x, cap));
  const lo = Math.min(...clipped), hi = Math.max(...clipped), span = hi - lo || 1;
  const pts = clipped.map((x, i) => [(i / (clipped.length - 1)) * (width - 2) + 1, height - 2 - ((x - lo) / span) * (height - 4)]);
  const up = v.at(-1) >= v[0];
  // Inline colours so dark-mode browser extensions can't flatten them.
  const color = lowConfidence ? "#6b7280" : up ? "#4ade80" : "#f87171";
  const dash = lowConfidence ? ` stroke-dasharray="3 2"` : "";
  const dots = v.map((x, i) => (x > cap ? `<circle cx="${pts[i][0].toFixed(1)}" cy="${pts[i][1].toFixed(1)}" r="1.6" fill="#fbbf24"/>` : "")).join("");
  const title = `${fmt(Math.min(...v))} – ${fmt(Math.max(...v))} over ${v.length} points${lowConfidence ? " · few listings, low confidence" : ""}${v.some((x) => x > cap) ? " · outliers clipped" : ""}`;
  return `<svg class="spark" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}"><title>${esc(title)}</title>`
    + `<polyline fill="none" stroke="${color}" stroke-width="1.5"${dash} points="${pts.map((p) => p.map((n) => n.toFixed(1)).join(",")).join(" ")}"/>${dots}</svg>`;
}

/** Badge for thin markets, modelled on poe.ninja's low-confidence marker. */
export const fewListings = (on) => (on ? `<span class="pill few" title="Fewer than 5 listings or under 3 price points: treat this price as a guess">few listings</span>` : "");
