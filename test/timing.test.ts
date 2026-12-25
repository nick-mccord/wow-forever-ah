import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import type { Sample } from "../lib/signals";
import { DAY, HOUR, setZone, zoneName } from "../lib/time";
import { setZone as setUiZone } from "../web/core/format.js";
import { BLOCKS, blockLabel, blockOf, nextWindow, timingAdvice, weekProfile } from "../lib/timing";
import { bestWindow, timingLine } from "../web/ui/timing.js";

// A DST zone, pinned so blocks don't depend on the local config.
const NY = "America/New_York";
setZone(NY);
setUiZone(NY);
afterAll(() => { setZone(null); setUiZone(null); });
const LABEL = `Thu 8pm–12am ${zoneName(Date.now(), NY)}`;

const T0 = Date.parse("2026-12-08T23:23:00Z");
const THU_EVE = 4 * 6 + 5; // Thursday 8pm-12am local
// Deterministic noise in [-1, 1].
const noise = (i: number) => { const x = Math.sin(i * 12.9898) * 43758.5453; return (x - Math.floor(x)) * 2 - 1; };
const series = (days: number, price: (t: number, i: number) => number, over: Partial<Sample> = {}): Sample[] =>
  Array.from({ length: Math.round(days * 24) + 1 }, (_, i) => {
    const t = T0 + i * HOUR;
    return { t: new Date(t).toISOString(), p20: Math.round(price(t, i)), quantity: 500, listings: 40, sold: 5, ...over };
  });
const weekly = (t: number) => (blockOf(t) === THU_EVE ? 1.1 : 1);

describe("weekProfile", () => {
  test("block labels are local time with the zone name", () => {
    expect(blockLabel(THU_EVE)).toBe(LABEL);
    expect(blockOf(Date.parse("2026-12-11T02:30:00Z"))).toBe(THU_EVE); // Thu 21:30 EST
  });
  test("not ready before two full weeks, however strong the pattern", () => {
    const p = weekProfile(series(13, (t) => 10_000 * weekly(t)));
    expect(p).toMatchObject({ ready: false, best: null });
    expect(weekProfile([])).toMatchObject({ ready: false, best: null, weeks: 0 });
  });
  test("finds a repeating window through noise; confidence grows with weeks", () => {
    const at = (days: number) => weekProfile(series(days, (t, i) => 10_000 * weekly(t) * (1 + 0.02 * noise(i))));
    const p = at(14);
    expect(p.ready).toBe(true);
    expect(p.best).toMatchObject({ block: THU_EVE, weeks: 2, confidence: "low", soldPerWeek: 20 });
    expect(p.best!.pct).toBeGreaterThan(0.08);
    expect(p.best!.pct).toBeLessThan(0.12);
    expect(at(21).best!.confidence).toBe("medium");
    expect(at(28).best!.confidence).toBe("high");
  });
  test("a plain trend is not a weekly pattern", () => {
    for (const perDay of [-0.03, 0.03]) {
      const p = weekProfile(series(21, (t) => 10_000 * Math.exp(perDay * ((t - T0) / DAY))));
      expect(p.ready).toBe(true);
      expect(p.best).toBeNull();
      expect(p.trendPerDay).toBeCloseTo(perDay, 3);
    }
  });
  test("noise alone and a one-off spike give no window", () => {
    expect(weekProfile(series(14, (_, i) => 10_000 * (1 + 0.05 * noise(i)))).best).toBeNull();
    const spike = weekProfile(series(14, (t) => (t < T0 + 4 * DAY ? 10_000 * weekly(t) : 10_000)));
    expect(spike.ready).toBe(true);
    expect(spike.best).toBeNull();
  });
  test("one block missing in one week keeps it locked", () => {
    const s = series(14, (t) => 10_000 * weekly(t)).filter((x) => { const t = Date.parse(x.t); return !(t > T0 + 8 * DAY && blockOf(t) === 3); });
    expect(weekProfile(s)).toMatchObject({ ready: false, blocksReady: BLOCKS - 1 });
  });
  test("prices over fewer than 3 listings don't count", () => {
    expect(weekProfile(series(14, (t) => 10_000 * weekly(t), { listings: 2 })).weeks).toBe(0);
  });
});

describe("serve.ts", () => {
  test("item and sell endpoints carry the window and timing; the web bundle builds with them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wfa-timing-")), path = join(dir, "ah.sqlite");
    const house = (await Bun.file(join(import.meta.dir, "..", "config.json")).json() as { houseIds: number[] }).houseIds[0];
    setZone(null); // the spawned server uses the configured zone
    const db = openDb(path), start = Date.now() - 15 * DAY;
    db.query("INSERT INTO items (item_id, name, vendor_sell) VALUES (14047, 'Runecloth', 400)").run();
    const snap = db.prepare("INSERT INTO snapshots (id, house_id, kind, fetched_at, market_at, n_auctions) VALUES (?, ?, 'commodities', ?, ?, 1)");
    const price = db.prepare("INSERT INTO item_prices (snapshot_id, item_id, listings, quantity, min_unit, p20_unit, median_unit, sold_est) VALUES (?, 14047, 40, 500, ?, ?, ?, 5)");
    db.transaction(() => {
      for (let i = 1; i <= 15 * 24; i++) {
        const t = start + i * HOUR, iso = new Date(t).toISOString(), p = Math.round(1000 * weekly(t));
        snap.run(i, house, iso, iso); price.run(i, p, p, p);
      }
    })();
    db.close();
    setZone(NY);
    const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "serve.ts"), "--port", "0", "--db", path, "--no-prewarm"], { stdout: "pipe", stderr: "pipe" });
    try {
      let out = "", base = "";
      for await (const chunk of proc.stdout) { out += new TextDecoder().decode(chunk); base = out.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0] ?? ""; if (base) break; }
      const item = await (await fetch(`${base}/api/item/14047`)).json() as any;
      expect(item.sell.window).toMatchObject({ ready: true, best: { block: THU_EVE, confidence: "low" } });
      const sell = await (await fetch(`${base}/api/sell/14047?qty=60`)).json() as any;
      expect(sell.timing).toMatchObject({ qty: 60, confidence: "low" });
      const js = (await (await fetch(`${base}/`)).text()).match(/src="([^"]+\.js)"/)![1];
      expect(await (await fetch(new URL(js, base))).text()).toContain("Best window: ");
    } finally { proc.kill(); rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);
});

describe("timingAdvice", () => {
  const p = weekProfile(series(14, (t) => 10_000 * weekly(t)));
  const tue = Date.parse("2026-12-22T18:00:00Z"); // Tue 1pm EST
  test("holds until the next window, net of the 5% cut", () => {
    const a = timingAdvice(p, 10_000, 20, tue, "Sell now");
    expect(a).toMatchObject({ action: "hold", until: "2026-12-25T01:00:00.000Z", netNow: 190_000 });
    expect(a.gainPct).toBeCloseTo(0.1, 2);
    expect(Math.abs(a.netThen! - 209_000)).toBeLessThan(200);
  });
  test("sells inside the window", () => {
    const t = Date.parse("2026-12-25T03:00:00Z");
    expect(nextWindow(THU_EVE, t)).toBe(t);
    expect(timingAdvice(p, 11_000, 20, t, "Sell now").action).toBe("sell-now");
  });
  test("a falling price cancels the hold, a rising one adds nothing", () => {
    expect(timingAdvice({ ...p, trendPerDay: -0.05 }, 10_000, 20, tue, "Sell now")).toMatchObject({ action: "sell-now", until: null });
    expect(timingAdvice({ ...p, trendPerDay: 0.05 }, 10_000, 20, tue, "Sell now").gainPct).toBeCloseTo(0.1, 2);
  });
  test("never contradicts the undercut or Hold verdicts, and is silent without a window or price", () => {
    expect(timingAdvice(p, 10_000, 20, tue, "Sell now, before the undercut").action).toBe("none");
    expect(timingAdvice(p, 10_000, 20, Date.parse("2026-12-25T03:00:00Z"), "Hold — price below normal").action).toBe("none");
    expect(timingAdvice({ ...p, best: null }, 10_000, 20, tue, "Sell now")).toMatchObject({ action: "none", confidence: null });
    expect(timingAdvice(p, null, 20, tue, "Sell now").action).toBe("none");
  });
  test("rendering", () => {
    expect(bestWindow(p)).toContain(`Best window: ${LABEL}`);
    expect(bestWindow(weekProfile([]))).toContain("not enough history");
    expect(timingLine(timingAdvice(p, 10_000, 200, tue, "Sell now"))).toMatch(/hold until Dec 24, 8:00pm EST.*About 20 sell in that window/);
    expect(timingLine(timingAdvice({ ...p, best: null }, 10_000, 20, tue, "Sell now"))).toBe("");
  });
});
