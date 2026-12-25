#!/usr/bin/env bun
// Weekly item watch: re-fetch every cached item tooltip (tooltips.ts cache, data/tooltips.sqlite) from the
// Battle.net Game Data API after Tuesday maintenance and diff it: stats, armor, damage, binding, effects,
// requirements, quality and vendor sell price. Changes go to item_changes, the cache and items.vendor_sell
// are updated (vendor price is the fallback value in the farm ranking), and one 'patch' Events entry is
// added per run. Prints NO_ACTION when nothing changed.
//   bun item-watch.ts             check and apply (weekly scheduled job)
//   bun item-watch.ts --dry-run   report only
//   bun item-watch.ts --limit N   check only the first N cached items (testing)
import { parseArgs } from "node:util";
import { openDb } from "./lib/db";
import { addEvent } from "./lib/events";
import { getTooltip, putTooltip, type Tooltip } from "./lib/tooltip";
import { fetchTooltip, fillTooltips, openTooltipDb } from "./tooltips";
import { tooltipDiff } from "./lib/item-diff";
import { makeThrottle } from "./lib/throttle";
import { reportFailures } from "./lib/fail";

reportFailures("wow-item-watch");

const { values } = parseArgs({ options: { "dry-run": { type: "boolean" }, limit: { type: "string" } } });
const DRY = !!values["dry-run"];
const GAP_MS = 50, WORKERS = 4;

const tdb = openTooltipDb();
const ids = (tdb.query("SELECT item_id FROM item_tooltips WHERE status = 'hit' ORDER BY item_id").all() as { item_id: number }[]).map((r) => r.item_id)
  .slice(0, values.limit ? Number(values.limit) : undefined);
type Change = { id: number; name: string; diff: string[]; before: Tooltip; after: Tooltip | null };
const changes: Change[] = [];
const throttle = makeThrottle(GAP_MS);
let next = 0, errors = 0, volatile = 0, firstError = "";
await Promise.all(Array.from({ length: WORKERS }, async () => {
  while (next < ids.length) {
    const id = ids[next++];
    await throttle();
    try {
      const before = getTooltip(tdb, id)?.tip;
      if (!before) continue;
      const after = await fetchTooltip(id);
      const diff = after ? tooltipDiff(before, after) : ["no longer in the item API"];
      if (!diff.length) continue;
      // Some items come back different on every request (random "of the Bear" suffixes, rolled spell values).
      // Only a change that two fresh fetches agree on counts.
      const again = await fetchTooltip(id);
      if ((after && again ? tooltipDiff(after, again).length : (after == null) !== (again == null))) { volatile++; continue; }
      changes.push({ id, name: after?.name ?? before.name, diff, before, after });
    } catch (e) { errors++; firstError ||= String(e).slice(0, 160); }
  }
}));
const volNote = volatile ? ` ${volatile} item(s) vary per request (random suffixes) and were skipped.` : "";
// Items Blizzard hadn't published (cached as misses, e.g. Forever-only crafts) get retried each week, so
// their real stats replace the recipe-based card once they appear.
const retried = DRY ? null : await fillTooltips(openDb(), tdb, { retryMisses: true }).catch((e) => { console.error(`item-watch: retrying missing items failed: ${String(e).slice(0, 200)}`); return null; });
const retryNote = retried?.hit ? ` ${retried.hit} newly published item(s) cached.` : "";
// Wowhead sunset tracker: Forever-only items still missing from Blizzard's item API (the hover card falls
// back to Wowhead for exactly these). At zero, the fallback in web/ui/tooltip.js can be removed.
const stillMissing = (tdb.query("SELECT COUNT(*) AS n FROM item_tooltips WHERE status = 'miss'").get() as { n: number }).n;
const sunsetNote = stillMissing === 0 ? " Wowhead fallback no longer needed: every item is in Blizzard's API, so it can be removed." : "";
const errNote = (errors ? ` (${errors} fetch errors, first: ${firstError}; those items are re-checked next run)` : "") + volNote + retryNote;
if (!changes.length) { console.log(errors > ids.length / 10 ? `wow-item-watch: nothing applied${errNote}` : sunsetNote ? `wow-item-watch:${sunsetNote}` : "NO_ACTION"); process.exit(0); }
changes.sort((a, b) => a.name.localeCompare(b.name));
if (DRY) { console.log(`[dry run] ${changes.length} item change(s) of ${ids.length}${errNote}\n${changes.map((c) => `  ${c.name} (${c.id}): ${c.diff.join("; ")}`).join("\n")}`); process.exit(0); }

const db = openDb();
db.exec(`CREATE TABLE IF NOT EXISTS item_changes (
  id INTEGER PRIMARY KEY, detected_at TEXT NOT NULL, item_id INTEGER NOT NULL, name TEXT NOT NULL, summary TEXT NOT NULL,
  before_json TEXT, after_json TEXT, event_id INTEGER)`);
const now = new Date().toISOString();
const lastCheck = (db.query("SELECT MAX(detected_at) AS t FROM item_changes").get() as { t: string | null }).t;
const sellChanged = changes.filter((c) => c.after && c.after.sell !== c.before.sell).length;
db.transaction(() => {
  const title = `Item changes: ${changes.length} item${changes.length > 1 ? "s" : ""}${sellChanged ? `, ${sellChanged} vendor price${sellChanged > 1 ? "s" : ""}` : ""}`;
  const notes = `Detected ${now.slice(0, 16)}Z by item-watch (Battle.net item API), changed since ${lastCheck ? lastCheck.slice(0, 16) + "Z" : "the tooltip cache was filled"}. ` +
    changes.slice(0, 8).map((c) => `${c.name}: ${c.diff.join(", ")}`).join("; ");
  // Blizzard's API data lags hotfixes until the next weekly publish, so link the hotfix posts (patch-watch.ts)
  // published since the previous check: they usually say when the change really went live.
  const since = lastCheck ?? (tdb.query("SELECT MIN(fetched_at) AS t FROM item_tooltips").get() as { t: string | null }).t ?? now;
  const hasPatch = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'patch_sections'").get();
  const posts = hasPatch ? db.query("SELECT section_date, url FROM patch_sections WHERE relevant = 1 AND posted_at > ? ORDER BY posted_at DESC LIMIT 4").all(since) as { section_date: string | null; url: string }[] : [];
  const links = posts.length ? ` Hotfix posts since then: ${posts.map((p) => `${p.section_date ?? ""} ${p.url}`).join(" ; ")}` : "";
  const eventId = addEvent(db, { at: now, kind: "patch", title, notes: (links + " " + notes).trim().slice(0, 1000), approximate: true });
  const ins = db.prepare("INSERT INTO item_changes (detected_at, item_id, name, summary, before_json, after_json, event_id) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const sell = db.prepare("UPDATE items SET vendor_sell = ? WHERE item_id = ?");
  for (const c of changes) {
    ins.run(now, c.id, c.name, c.diff.join("; "), JSON.stringify(c.before), c.after ? JSON.stringify(c.after) : null, eventId);
    if (c.after && c.after.sell !== c.before.sell) sell.run(c.after.sell ?? 0, c.id);
  }
})();
for (const c of changes) putTooltip(tdb, c.id, c.after);
console.log(`wow-item-watch: ${changes.length} item change(s)${errNote} ${stillMissing} item(s) still on the Wowhead fallback.${sunsetNote}\n${changes.slice(0, 10).map((c) => `• ${c.name}: ${c.diff.join("; ")}`).join("\n")}${changes.length > 10 ? `\n… and ${changes.length - 10} more (Events page)` : ""}`);
