// Money, time and number formatters. money() returns HTML spans; moneyText() strips them.
// Display time zone: the server's config `timeZone`, delivered by /api/status (main.js calls setZone).
let tz = "UTC";
export const zone = () => tz;
export const setZone = (z) => { tz = z || "UTC"; };
/** The zone's short name at `iso` ("UTC", "EST", "EDT"). */
export const zoneName = (iso) => new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" })
  .formatToParts(iso ? new Date(iso) : new Date()).find((x) => x.type === "timeZoneName").value;

// One date/time format app-wide: relative under 24h ("2h ago", "in 3h"), else "Dec 9, 5:23pm" in the display zone.
const abs = (iso, withYear) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true, ...(withYear ? { year: "numeric" } : {}),
  }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.month} ${p.day}${withYear ? `, ${p.year}` : ""}, ${p.hour}:${p.minute}${p.dayPeriod.toLowerCase()}`;
};
const yearOf = (iso) => new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric" }).format(new Date(iso));
export const fmtAbs = (iso) => abs(iso, yearOf(iso) !== yearOf(new Date().toISOString()));
export function fmtTime(iso) {
  const d = Date.parse(iso) - Date.now(), m = Math.abs(d) / 60000;
  if (m >= 1440) return fmtAbs(iso);
  const t = m < 1 ? "now" : m < 60 ? `${Math.round(m)}m` : `${Math.floor(m / 60)}h`;
  return t === "now" ? "just now" : d < 0 ? `${t} ago` : `in ${t}`;
}
export const fmtWhen = (iso, withTime = true) => (withTime ? fmtTime(iso) : fmtAbs(iso).replace(/, \d+:\d\d[ap]m$/, ""));

export function money(c, opts = {}) {
  if (c == null || Number.isNaN(c)) return `<span class="muted">-</span>`;
  const neg = c < 0;
  // Tight cells: drop copper at >=100g, drop silver at >=10,000g.
  const a = Math.abs(c), step = a >= 1e8 ? 1e4 : a >= 1e6 ? 100 : 1;
  const v = Math.round(a / step) * step;
  const g = Math.floor(v / 10000), s = Math.floor((v % 10000) / 100), cc = v % 100;
  const parts = [];
  if (g) parts.push(`<span class="g">${g.toLocaleString()}g</span>`);
  if (s || (g && cc)) parts.push(`<span class="s">${s}s</span>`);
  if (cc || (!g && !s)) parts.push(`<span class="c">${cc}c</span>`);
  return `<span class="money">${neg ? "-" : opts.sign ? "+" : ""}${parts.join(" ")}</span>`;
}
export const moneyText = (c) => money(c).replace(/<[^>]+>/g, "");
export const moneyAxis = (c) =>
  c >= 10000 ? (c / 10000).toFixed(c >= 1e6 ? 0 : 2) + "g" : c >= 100 ? (c / 100).toFixed(1) + "s" : Math.round(c) + "c";

export const pct = (p) => {
  const big = Math.abs(p) > 999;
  const t = big ? (p > 0 ? ">999%" : "<-999%") : `${p >= 0 ? "+" : ""}${Math.abs(p) >= 100 ? p.toFixed(0) : p.toFixed(1)}%`;
  return `<span class="${p >= 0 ? "up" : "down"}">${t}</span>`;
};
export const n = (x) => (x == null ? "-" : Number(x).toLocaleString());
export const rate = (r) => (r >= 0.1 ? r.toFixed(2) : r >= 0.001 ? r.toFixed(4) : r.toExponential(1));
