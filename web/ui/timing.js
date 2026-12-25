// Best weekly window (item page) and the timing line in the sell card. Data: lib/timing.ts via
// /api/item/:id and /api/sell/:id (`window`, `timing`). No DOM access, so bun test can import it.
import { esc } from "../core/esc.js";
import { fmtAbs, moneyText, n, zoneName } from "../core/format.js";

const pct = (x) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;

/** Line above the hour-of-week grid. */
export function bestWindow(w) {
  if (!w) return "";
  if (!w.ready) return `<p class="muted">Best window: not enough history yet. ${esc(w.note)}.</p>`;
  if (!w.best) return `<p class="muted">No clear best window: ${esc(w.note)}.</p>`;
  const b = w.best;
  return `<p><b>Best window: ${esc(b.label)}</b> · ${pct(b.pct)} vs this item's usual price · <span data-info="Low = 2 weeks of data, medium = 3, high = 4 or more. The pattern had to repeat every week.">${esc(b.confidence)} confidence (${Number(b.weeks)} weeks)</span></p>`;
}

/** Timing line for the sell card; empty when there is no backed window. */
export function timingLine(t) {
  if (!t || !t.confidence) return "";
  const conf = `<span class="muted">${esc(t.confidence)} confidence</span>`;
  if (t.action === "none") return `<p class="muted">Timing: ${esc(t.reason)}.</p>`;
  if (t.action === "sell-now") return `<p><b>Timing: sell now</b>, ${esc(t.reason)}. ${conf}</p>`;
  const thin = t.windowSold != null && t.qty > t.windowSold ? ` About ${n(Math.round(t.windowSold))} sell in that window, so ${n(t.qty)} may not all go.` : "";
  return `<p><b>Timing: hold until ${fmtAbs(t.until)} ${zoneName(t.until)}</b> (${pct(t.gainPct)}): about ${moneyText(t.netThen)} after the cut for ${n(t.qty)}, vs ${moneyText(t.netNow)} now; ${esc(t.reason)}.${thin} ${conf}</p>`;
}
