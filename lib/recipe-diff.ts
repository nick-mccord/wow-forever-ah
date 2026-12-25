// Pure recipe comparison for recipe-watch.ts (plus the profession filter it shares with import-recipes.ts): what changed between two Battle.net /recipe bodies.
export type Ref = { id: number; name: string };

/** Professions import-recipes.ts and recipe-watch.ts skip: gathering and fishing have no recipes that
 *  create items worth pricing, and the test profession is not in the game. */
export const SKIP_PROFESSIONS = new Set(["Skinning", "Herbalism", "Fishing", "Test Profession [DNT]"]);
export type RecipeBody = {
  id: number; name: string; crafted_item?: Ref; reagents?: { reagent: Ref; quantity: number }[];
  crafted_quantity?: { value?: number; minimum?: number; maximum?: number };
};

const qty = (r: RecipeBody) => {
  const q = r.crafted_quantity ?? {};
  const lo = q.minimum ?? q.value ?? 1, hi = q.maximum ?? q.value ?? lo;
  return lo === hi ? `${lo}` : `${lo}-${hi}`;
};
const reagents = (r: RecipeBody) => new Map((r.reagents ?? []).map((g) => [g.reagent.id, { name: g.reagent.name, n: g.quantity }]));

/** Human-readable differences, e.g. ["Gromsblood 30→20", "Imbued Vial removed", "Crystal Vial ×1 added"]; [] when identical. */
export function recipeDiff(before: RecipeBody, after: RecipeBody): string[] {
  const out: string[] = [];
  const a = reagents(before), b = reagents(after);
  for (const [id, x] of a) {
    const y = b.get(id);
    if (!y) out.push(`${x.name} ×${x.n} removed`);
    else if (y.n !== x.n) out.push(`${x.name} ${x.n}→${y.n}`);
  }
  for (const [id, y] of b) if (!a.has(id)) out.push(`${y.name} ×${y.n} added`);
  if ((before.crafted_item?.id ?? null) !== (after.crafted_item?.id ?? null)) out.push(`makes ${after.crafted_item?.name ?? "nothing"} (was ${before.crafted_item?.name ?? "nothing"})`);
  if (qty(before) !== qty(after)) out.push(`yield ${qty(before)}→${qty(after)}`);
  return out;
}

/** Net reagent units, after minus before (negative = cheaper to craft). */
export const reagentDelta = (before: RecipeBody, after: RecipeBody) =>
  (after.reagents ?? []).reduce((s, g) => s + g.quantity, 0) - (before.reagents ?? []).reduce((s, g) => s + g.quantity, 0);
