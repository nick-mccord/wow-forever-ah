// Inline SVG line chart with a hover crosshair. Owns the #tip tooltip while hovering.
// times: ISO strings; series: [{ name, color, values: (number|null)[] }]; fmt: value -> text
// markers: [{ t: ISO, label }] drawn as dashed vertical lines; outside the range they pin to the nearest edge with an arrow and relative time.
// Markers bunched together share one "N events" label; hover it for the list.
import { esc, tip } from "../core/dom.js";
import { markerLayout } from "./marker-layout.js";
import { fmtAbs, fmtTime, moneyAxis, moneyText, zone } from "../core/format.js";

// Compact axis labels: "Dec 9" for multi-day ranges, "Dec 9 5pm" otherwise (display zone).
function tickLabel(t, multiDay) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone(), month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const hr = p.minute === "00" ? p.hour : `${p.hour}:${p.minute}`;
  return multiDay ? `${p.month} ${p.day}` : `${p.month} ${p.day} ${hr}${p.dayPeriod.toLowerCase()}`;
}
// One unit per money axis (g, s or c) with the same decimals on every tick.
function moneyAxisFmt(lo, hi) {
  // Big gold totals (market cap, volume) use M g / k g so the labels fit the left margin.
  const unit = hi >= 1e10 ? [1e10, "M g"] : hi >= 1e8 ? [1e7, "k g"] : hi >= 10000 ? [10000, "g"] : hi >= 100 ? [100, "s"] : [1, "c"];
  const step = (hi - lo) / 4 / unit[0];
  const dec = unit[1] === "c" ? 0 : step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  return (v) => (v / unit[0]).toFixed(dec) + unit[1];
}

export function lineChart(times, series, fmt, { height = 240, markers = [] } = {}) {
  const W = 900, H = height, L = 64, R = 16, T = 14, B = 34;
  const ts = times.map((t) => Date.parse(t));
  const all = series.flatMap((s) => s.values).filter((v) => v != null);
  if (!all.length) return `<div class="chart"><p class="muted" style="padding:20px">No data yet.</p></div>`;
  let lo = Math.min(...all), hi = Math.max(...all);
  if (lo === hi) { lo = lo * 0.9; hi = hi * 1.1 || 1; }
  const pad = (hi - lo) * 0.08;
  lo = Math.max(0, lo - pad); hi += pad;
  let t0 = Math.min(...ts), t1 = Math.max(...ts);
  if (t0 === t1) { t0 -= 3.6e6; t1 += 3.6e6; }
  const x = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);

  if (fmt === moneyAxis) { const f = moneyAxisFmt(lo, hi); fmt = f; fmt.money = true; }
  let g = "";
  for (let i = 0; i <= 4; i++) {
    const v = lo + ((hi - lo) * i) / 4, yy = y(v);
    g += `<line class="axis" x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke-dasharray="${i ? "2 4" : ""}"/>`
      + `<text x="${L - 8}" y="${yy + 4}" text-anchor="end">${esc(fmt(v))}</text>`;
  }
  const multiDay = t1 - t0 > 2 * 864e5; // date-only ticks so long ranges don't overlap
  const PW = W - L - R, cw = 6.4; // approx glyph width in viewBox units at 11px
  const nt = Math.min(6, Math.max(2, ts.length));
  let lastEnd = -Infinity;
  for (let i = 0; i < nt; i++) {
    const t = t0 + ((t1 - t0) * i) / (nt - 1);
    const label = tickLabel(t, multiDay), w = label.length * cw, anchor = i === 0 ? "start" : i === nt - 1 ? "end" : "middle";
    const xx = x(t), left = anchor === "start" ? xx : anchor === "end" ? xx - w : xx - w / 2;
    if (left < lastEnd + 14 && i !== nt - 1) continue; // never let labels touch
    if (left < lastEnd + 14 && i === nt - 1) { g = g.replace(/<text class="xt"[^>]*>[^<]*<\/text>(?![\s\S]*<text class="xt")/, ""); }
    lastEnd = left + w;
    g += `<text class="xt" x="${xx}" y="${H - 8}" text-anchor="${anchor}">${esc(label)}</text>`;
  }
  for (const m of markerLayout(markers, t0, t1, { x, L, R, W }, Date.now())) {
    const xx = m.x.toFixed(1), edge = m.edge, mc = /^#[0-9a-f]{6}$/i.test(m.color ?? "") ? m.color : "#e0b04a";
    g += `<line class="marker" x1="${xx}" x2="${xx}" y1="${T}" y2="${H - B}" stroke="${mc}" stroke-width="1.5" stroke-dasharray="5 4"${edge ? ` opacity=".55"` : ""}/>`
      + (m.text ? `<text class="marker-label${m.n > 1 ? " cluster" : ""}" x="${(m.anchor === "end" ? m.x - 4 : m.x + 4).toFixed(1)}" y="${T + 10 + m.row * 12}" text-anchor="${m.anchor}" fill="${m.n > 1 ? "#e0b04a" : mc}" style="fill:${m.n > 1 ? "#e0b04a" : mc}"><title>${esc(m.title ?? m.text)}</title>${esc(m.text)}</text>` : "");
  }
  for (const s of series) {
    let d = "", pen = false;
    s.values.forEach((v, i) => {
      if (v == null) { pen = false; return; }
      d += `${pen ? "L" : "M"}${x(ts[i]).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    g += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round"/>`;
    if (ts.length <= 40) s.values.forEach((v, i) => { if (v != null) g += `<circle cx="${x(ts[i])}" cy="${y(v)}" r="2.6" fill="${s.color}"/>`; });
  }

  const id = "c" + Math.random().toString(36).slice(2, 8);
  const legend = series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join("");
  queueMicrotask(() => {
    const svg = document.getElementById(id);
    if (!svg) return;
    const cross = svg.querySelector(".cross"), dots = [...svg.querySelectorAll(".hd")];
    svg.addEventListener("mousemove", (e) => {
      const r = svg.getBoundingClientRect();
      const mx = ((e.clientX - r.left) / r.width) * W;
      let best = 0;
      ts.forEach((t, i) => { if (Math.abs(x(t) - mx) < Math.abs(x(ts[best]) - mx)) best = i; });
      cross.setAttribute("x1", x(ts[best])); cross.setAttribute("x2", x(ts[best])); cross.style.display = "";
      dots.forEach((d, k) => { const v = series[k].values[best]; if (v == null) d.style.display = "none"; else { d.setAttribute("cx", x(ts[best])); d.setAttribute("cy", y(v)); d.style.display = ""; } });
      tip.innerHTML = `<div class="t">${esc(fmtAbs(times[best]))} <span style="opacity:.8">· ${esc(fmtTime(times[best]))}</span></div>` + series.map((s) =>
        `<div class="row"><span><i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${s.color};margin-right:5px"></i>${esc(s.name)}</span>`
        + `<span>${s.values[best] == null ? "-" : s.html ? s.html(s.values[best]) : esc(fmt.money ? moneyText(s.values[best]) : fmt(s.values[best]))}</span></div>`).join("");
      tip.hidden = false;
      const tx = Math.min(e.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
      tip.style.left = tx + "px"; tip.style.top = (e.clientY + 14) + "px";
    });
    svg.addEventListener("mouseleave", () => { tip.hidden = true; cross.style.display = "none"; dots.forEach((d) => (d.style.display = "none")); });
  });
  return `<div class="chart"><div class="legend">${legend}${ts.length === 1 ? `<span>one snapshot so far; the line fills in every hour</span>` : ""}</div>
    <svg id="${id}" viewBox="0 0 ${W} ${H}">${g}<line class="cross" x1="0" x2="0" y1="${T}" y2="${H - B}" stroke="#8592a3" stroke-dasharray="3 3" style="display:none"/>${series.map((s) => `<circle class="hd" r="4.2" fill="${s.color}" stroke="#0b0e12" stroke-width="1.5" style="display:none"/>`).join("")}</svg></div>`;
}
