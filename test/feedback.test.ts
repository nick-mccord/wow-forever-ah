import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { formatDigest, makeLimiter, markSent, MAX_TEXT, parseFeedback, saveFeedback, unsent } from "../lib/feedback";
import { setZone } from "../lib/time";

describe("parseFeedback", () => {
  test("cleans, caps and validates", () => {
    expect(parseFeedback({ text: "  Firewater price looks off\u0007 ", name: " Thrall ", page: "#/item/12820" })).toEqual({ text: "Firewater price looks off", name: "Thrall", page: "#/item/12820" });
    expect(parseFeedback({ text: "hi" })).toEqual({ error: "Write a few words first." });
    expect(parseFeedback({ text: "x".repeat(MAX_TEXT + 1) })).toMatchObject({ error: expect.stringContaining("2000") });
    expect(parseFeedback({ text: "good tool", page: "https://evil" })).toEqual({ text: "good tool", name: null, page: null });
    expect(parseFeedback(null)).toEqual({ error: "Write a few words first." });
  });
});

describe("limiter", () => {
  test("per visitor and overall, sliding hour", () => {
    const ok = makeLimiter(2, 3, 1000);
    expect([ok("a", 0), ok("a", 1), ok("a", 2)]).toEqual([true, true, false]);
    expect([ok("b", 3), ok("c", 4)]).toEqual([true, false]); // overall cap 3
    expect(ok("a", 1500)).toBe(true); // window slid
  });
  test("spraying keys forgets the least recently seen key, not everyone", () => {
    const ok = makeLimiter(1, Infinity, 1000, 3);
    expect(ok("a", 0)).toBe(true);
    expect(ok("b", 1)).toBe(true);
    expect(ok("a", 2)).toBe(false); // refused, but "a" is now the most recently seen
    expect([ok("c", 3), ok("d", 4)]).toEqual([true, true]); // 4 keys > 3: "b" is forgotten
    expect(ok("a", 5)).toBe(false); // "a" kept its history
    expect(ok("b", 6)).toBe(true); // "b" got a fresh allowance
  });
});

describe("store and digest", () => {
  test("unsent rows, digest text, mark sent", () => {
    setZone("America/New_York");
    const db = new Database(":memory:");
    saveFeedback(db, { text: "Add Shaper's Terrace", name: null, page: "#/" }, "guild", new Date("2026-12-24T19:05:00Z"));
    saveFeedback(db, { text: "Love the candidate page", name: "Jaina", page: null }, "private", new Date("2026-12-24T19:06:00Z"));
    const rows = unsent(db);
    expect(rows.length).toBe(2);
    const msg = formatDigest(rows);
    setZone(null);
    expect(msg).toContain("Forever AH feedback (2 new)");
    expect(msg).toContain("anonymous · guild site · Dec 24 at 2:05 PM EST · #/\nAdd Shaper's Terrace");
    expect(msg).toContain("Jaina · your copy");
    markSent(db, rows.map((r) => r.id));
    expect(unsent(db)).toEqual([]);
  });
});
