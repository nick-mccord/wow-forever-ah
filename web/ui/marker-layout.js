// Pure (DOM-free) event-marker layout for lineChart.
const relText = (ms) => { const m = Math.round(Math.abs(ms) / 6e4); return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`; };

// In-range markers closer than this (viewBox units, ~5% of the plot) collapse into one "N events" label;
// each keeps its own dashed line and the label's hover title lists them all.
const CLUSTER = 44;

// Pure layout for event markers: in-range at their time; future ones pinned to the right edge as
// "→ Raid in 1h", earlier-than-range ones to the left edge as "← Raid 2d ago". Labels get stacked
// onto the first row where their estimated box doesn't touch an earlier label. Every output item is
// one line; text is "" for the non-first members of a cluster, and title carries the full list.
export function markerLayout(markers, t0, t1, { x, L, R, W }, now = Date.now(), cw = 6.2) {
  const placed = [], out = [];
  const sorted = markers.map((mk) => ({ mk, mt: Date.parse(mk.t) })).filter((o) => Number.isFinite(o.mt)).sort((a, b) => a.mt - b.mt);
  const groups = [];
  for (const o of sorted) {
    o.edge = o.mt > t1 ? "right" : o.mt < t0 ? "left" : null;
    o.x = o.edge === "right" ? W - R : o.edge === "left" ? L : x(o.mt);
    const g = groups.at(-1);
    if (!o.edge && g && !g[0].edge && o.x - g.at(-1).x < CLUSTER) g.push(o);
    else groups.push([o]);
  }
  for (const g of groups) {
    const { mk, mt, edge, x: xx } = g[0];
    const text = g.length > 1 ? `${g.length} events`
      : edge === "right" ? `→ ${mk.label} ${mt > now ? "in " + relText(mt - now) : relText(now - mt) + " ago"}` : edge === "left" ? `← ${mk.label} ${relText(now - mt)} ago` : mk.label;
    const title = g.length > 1 ? g.map((o) => o.mk.label).join("\n") : mk.label;
    const w = text.length * cw;
    const anchor = edge === "right" || (!edge && xx + 4 + w > W - R) ? "end" : "start";
    const a = anchor === "end" ? xx - 4 - w : xx + 4, b = a + w;
    let row = 0;
    while (placed.some((p) => p.row === row && a < p.b + 6 && b > p.a - 6)) row++;
    placed.push({ row, a, b });
    g.forEach((o, i) => out.push({ x: o.x, text: i ? "" : text, title, anchor, row, edge: !!o.edge, color: o.mk.color, n: i ? 0 : g.length }));
  }
  return out;
}
