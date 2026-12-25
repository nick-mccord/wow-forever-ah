// Parse a gold string into copper: "5g 20s", "5g20s3c", "20s", "5.2" (bare number = gold). null = blank/invalid.
export function parseGold(s) {
  const t = String(s ?? "").trim().toLowerCase();
  if (!t) return null;
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(Number(t) * 10000);
  const m = t.match(/^(?:(\d+(?:\.\d+)?)\s*g)?\s*(?:(\d+(?:\.\d+)?)\s*s)?\s*(?:(\d+)\s*c)?$/);
  if (!m || (m[1] == null && m[2] == null && m[3] == null)) return null;
  return Math.round(Number(m[1] ?? 0) * 10000 + Number(m[2] ?? 0) * 100 + Number(m[3] ?? 0));
}
// Copper -> editable text, e.g. 52000 -> "5g 20s".
export function goldText(c) {
  if (c == null || !Number.isFinite(c)) return "";
  const g = Math.floor(c / 10000), s = Math.floor((c % 10000) / 100), cc = c % 100;
  return [g && `${g}g`, s && `${s}s`, cc && `${cc}c`].filter(Boolean).join(" ") || "0c";
}
