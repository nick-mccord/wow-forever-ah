// Chart-marker colour for an event, shared by the market and item charts.
//   reset  (purple): weekly reset / maintenance
//   market (yellow): raid launches, recipe or item changes, hotfixes judged medium/high market impact
//   minor  (green):  hotfixes that are mostly class tuning or bug fixes (impact none/low)
//   other  (gold):   holidays, manual events nobody has judged
const TONES = {
  reset: { color: "#b48ead", label: "Weekly reset" },
  market: { color: "#facc15", label: "Market-moving change" },
  minor: { color: "#4ade80", label: "Minor patch (class tuning, bug fixes)" },
  other: { color: "#e0b04a", label: "Other event" },
};
function eventTone(e) {
  if (e.kind === "maintenance") return "reset";
  if (e.kind === "raid") return "market";
  if (e.kind === "patch") return e.impact === "none" || e.impact === "low" ? "minor" : "market";
  return "other";
}
export const markerOf = (e, label) => ({ t: e.starts_at, label, color: TONES[eventTone(e)].color });
const KIND_LABEL = { raid: "Raid", maintenance: "Reset", patch: "Patch", holiday: "Holiday" };
/** Short chart-marker label: "Raid~", "Reset~". */
export const shortLabel = (e) => `${KIND_LABEL[e.kind] ?? (e.title.length > 16 ? e.title.slice(0, 15) + "…" : e.title)}${e.approximate ? "~" : ""}`;
/** Legend for the tones actually present. */
export const toneLegend = (events) => {
  const used = [...new Set(events.map(eventTone))];
  return used.length ? `<div class="tone-legend">${used.map((k) => `<span><i style="border-color:${TONES[k].color}"></i>${TONES[k].label}</span>`).join("")}</div>` : "";
};
