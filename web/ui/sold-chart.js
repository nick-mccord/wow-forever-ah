// Small inline-SVG bar chart of estimated units sold per snapshot (history[].sold).
// soldChart(times, sold) -> HTML. Uses the same width and side margins as lineChart so the bars
// sit under the price line. Empty state until any snapshot has counted a sale.
import { esc } from "../core/dom.js";
import { fmtTime } from "../core/format.js";

export function soldChart(times, sold, { height = 90 } = {}) {
  const W = 900, H = height, L = 64, R = 16, T = 8, B = 18;
  const pts = times.map((t, i) => ({ t: Date.parse(t), iso: t, v: sold[i] })).filter((p) => p.v != null && Number.isFinite(p.v));
  const total = pts.reduce((s, p) => s + p.v, 0);
  if (!pts.length || total <= 0) {
    return `<div class="chart sold-chart sold-empty"><span class="muted">No sales counted yet</span></div>`;
  }
  let t0 = Math.min(...pts.map((p) => p.t)), t1 = Math.max(...pts.map((p) => p.t));
  if (t0 === t1) { t0 -= 3.6e6; t1 += 3.6e6; }
  const hi = Math.max(...pts.map((p) => p.v)) || 1;
  const x = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
  const bw = Math.max(2, Math.min(24, ((W - L - R) / pts.length) * 0.7));
  let g = `<line class="axis" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/>`
    + `<text x="${L - 8}" y="${T + 8}" text-anchor="end">${hi.toLocaleString()}</text>`
    + `<text x="${L - 8}" y="${H - B}" text-anchor="end">0</text>`;
  for (const p of pts) {
    const h = (p.v / hi) * (H - T - B);
    const label = `${fmtTime(p.iso)}: ${p.v.toLocaleString()} sold`;
    g += `<rect x="${(x(p.t) - bw / 2).toFixed(1)}" y="${(H - B - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(h, p.v ? 1 : 0).toFixed(1)}" rx="1.5" fill="#6aa6ff"><title>${esc(label)}</title></rect>`;
  }
  return `<div class="chart sold-chart"><div class="legend"><span><i style="background:#6aa6ff"></i>Sold since previous snapshot (est.) · ${total.toLocaleString()} total</span></div>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Units sold per snapshot">${g}</svg></div>`;
}
