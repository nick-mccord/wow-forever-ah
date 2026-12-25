import type { Database } from "bun:sqlite";
import { ensureRunsSchema } from "./runs";

/** Source key for a mob: "<name> (<npcId>)". */
const NPC_KEY = /\((\d+)\)$/;
export const npcIdOfKey = (key: string): number | null => { const m = NPC_KEY.exec(key); return m ? Number(m[1]) : null; };

/**
 * Rename sources in drops (own-log only; droptables rows are rebuilt by the import), pace and runs.
 * `renames` maps old key -> new key. Own-log pace wins over an estimate already sitting on the new key.
 * Returns how many rows moved per table.
 */
export function migrateSourceKeys(db: Database, renames: Map<string, string>): { drops: number; pace: number; runs: number } {
  ensureRunsSchema(db);
  const out = { drops: 0, pace: 0, runs: 0 };
  db.transaction(() => {
    for (const [from, to] of renames) {
      if (from === to) continue;
      out.drops += db.query("UPDATE OR REPLACE drops SET source = ? WHERE source = ? AND origin = 'own-log'").run(to, from).changes;
      if (db.query("SELECT 1 FROM pace WHERE source = ? AND origin = 'own-log'").get(from)) db.query("DELETE FROM pace WHERE source = ?").run(to);
      out.pace += db.query("UPDATE OR IGNORE pace SET source = ? WHERE source = ?").run(to, from).changes;
      out.runs += db.query("UPDATE runs SET source = ? WHERE source = ?").run(to, from).changes;
    }
  })();
  return out;
}

/** Old "unnamed (<id>)" keys -> new keys, for every npc id whose name is now known. */
export function unnamedRenames(db: Database, names: Map<number, string>): Map<string, string> {
  ensureRunsSchema(db);
  const keys = new Set<string>();
  for (const t of ["drops", "pace", "runs"]) for (const r of db.query(`SELECT DISTINCT source FROM ${t} WHERE source LIKE 'unnamed (%)'`).all() as { source: string }[]) keys.add(r.source);
  const m = new Map<string, string>();
  for (const k of keys) { const id = npcIdOfKey(k); const n = id == null ? null : names.get(id); if (n) m.set(k, `${n} (${id})`); }
  return m;
}
