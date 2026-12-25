// Minimal Lua 5.1 literal writer for the ForeverAH addon's Data.lua (lib/addon-export.ts).
// Deterministic: same input, same bytes (table keys sorted, numbers in one canonical form).

/** A Lua 5.1 string literal. Escapes backslash, quote and every control byte (as \ddd, Lua's decimal escape). */
export function luaString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    // A digit after \ddd would extend the escape, so control bytes always get three digits.
    else if (c < 32 || c === 127) out += "\\" + String(c).padStart(3, "0");
    else out += ch; // UTF-8 passes through; WoW's Lua strings are byte strings
  }
  return out + '"';
}

/** A Lua number literal. Integers print as integers; others with at most `digits` decimals, trailing zeros cut.
 *  NaN, ±Infinity and null become nil (Lua has no literal for them). */
export function luaNumber(n: number | null | undefined, digits = 2): string {
  if (n == null || !Number.isFinite(n)) return "nil";
  if (Number.isInteger(n)) return Object.is(n, -0) ? "0" : String(n);
  const s = n.toFixed(digits).replace(/\.?0+$/, "");
  return s === "-0" ? "0" : s;
}
