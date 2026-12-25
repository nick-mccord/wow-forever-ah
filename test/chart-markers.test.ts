import { expect, test } from "bun:test";
import { markerLayout } from "../web/ui/marker-layout.js";

const now = Date.parse("2026-12-09T12:00:00Z");
const geo = { x: (t: number) => 64 + ((t - (now - 864e5)) / 864e5) * 820, L: 64, R: 16, W: 900 };
const iso = (ms: number) => new Date(now + ms).toISOString();

test("future events pin to right edge with relative label", () => {
  const [m] = markerLayout([{ t: iso(36e5), label: "Raid" }], now - 864e5, now, geo, now);
  expect(m.x).toBe(884);
  expect(m.edge).toBe(true);
  expect(m.text).toBe("→ Raid in 1h");
  expect(m.anchor).toBe("end");
});
test("past-before-range pins left", () => {
  const [m] = markerLayout([{ t: iso(-3 * 864e5), label: "Reset" }], now - 864e5, now, geo, now);
  expect(m.x).toBe(64);
  expect(m.text).toBe("← Reset 3d ago");
});
test("simultaneous labels stack on different rows", () => {
  const out = markerLayout([{ t: iso(36e5), label: "Raid" }, { t: iso(72e5), label: "Reset" }], now - 864e5, now, geo, now);
  expect(out.map((o) => o.row)).toEqual([0, 1]);
});
test("in-range marker flips near the right edge", () => {
  const [m] = markerLayout([{ t: iso(-60000), label: "Maintenance" }], now - 864e5, now, geo, now);
  expect(m.edge).toBe(false);
  expect(m.anchor).toBe("end");
});
test("bunched in-range markers collapse into one 'N events' label, one line each", () => {
  const out = markerLayout([{ t: iso(-6 * 36e5), label: "Raid" }, { t: iso(-5.5 * 36e5), label: "Reset" }, { t: iso(-5 * 36e5), label: "Darkmoon" }, { t: iso(-12 * 36e5), label: "Fishing" }], now - 864e5, now, geo, now);
  expect(out.length).toBe(4);
  const labels = out.filter((o) => o.text);
  expect(labels.map((o) => o.text)).toEqual(["Fishing", "3 events"]);
  expect(labels[1].title).toBe("Raid\nReset\nDarkmoon");
  expect(labels.map((o) => o.row)).toEqual([0, 0]);
});
