// Talent-tree layout for the candidate page. The profile's /specializations lists only the talents a character
// spent points in (talent id + rank); the static Game Data API (static-forever-us, verified 2026-12-22) has the
// whole tree with its in-game grid: /data/wow/talent-tree/index -> spec_talent_trees[] hrefs
// ".../talent-tree/{treeId}/playable-specialization/{specId}", and each of those returns spec_talent_nodes[] with
// display_row (tier, 1-7), display_col (class-wide column, see layoutTree), every rank's description and spell id, and unlocks/locked_by.
// Pure: the server fetches and caches the JSON, these functions only map it.

type J = Record<string, any>;

/** A spec_talent_trees href: /talent-tree/<tree id>/playable-specialization/<spec id>. */
const TREE_HREF = /\/talent-tree\/(\d+)\/playable-specialization\/(\d+)/;

/** Tree id for a specialization id, read from the index's hrefs. null when the index doesn't list the spec. */
export function treeIdForSpec(index: J, specId: number): number | null {
  for (const t of (index?.spec_talent_trees ?? []) as J[]) {
    const m = TREE_HREF.exec(String(t?.key?.href ?? ""));
    if (m && Number(m[2]) === specId) return Number(m[1]);
  }
  return null;
}

export type TalentNode = {
  row: number; col: number; talentId: number; name: string; spellId: number | null;
  rank: number; maxRank: number; description: string; next: string | null;
  unlocks: number[]; nodeId: number;
};
export type TalentTree = { name: string; specId: number | null; points: number; rows: number; cols: number; nodes: TalentNode[]; unplaced: { name: string; rank: number; description: string }[] };

/** One spec tree with the character's ranks applied. `chosen` is talent id -> rank from the profile.
 *  A chosen talent the static tree doesn't have is kept in `unplaced`, never dropped. */
export function layoutTree(tree: J, name: string, specId: number | null, points: number, chosen: Map<number, { rank: number; name: string; description: string }>): TalentTree {
  const nodes: TalentNode[] = [];
  const seen = new Set<number>();
  for (const n of (tree?.spec_talent_nodes ?? []) as J[]) {
    const ranks = ((n.ranks ?? []) as J[]).filter((r) => r?.tooltip?.talent?.id != null).sort((a, b) => a.rank - b.rank);
    const row = Number(n.display_row), col = Number(n.display_col);
    if (!ranks.length || !Number.isInteger(row) || !Number.isInteger(col) || row < 1 || col < 1) continue;
    const talentId = Number(ranks[0].tooltip.talent.id);
    const rank = Math.min(chosen.get(talentId)?.rank ?? 0, ranks.length);
    seen.add(talentId);
    const desc = (r: number) => String(ranks[r - 1]?.tooltip?.spell_tooltip?.description ?? "");
    nodes.push({
      row, col, talentId, nodeId: Number(n.id) || 0, name: String(ranks[0].tooltip.talent.name ?? "?"),
      spellId: Number(ranks[Math.max(rank, 1) - 1]?.tooltip?.spell_tooltip?.spell?.id) || null,
      rank, maxRank: ranks.length, description: desc(Math.max(rank, 1)), next: rank > 0 && rank < ranks.length ? desc(rank + 1) : null,
      unlocks: ((n.unlocks ?? []) as unknown[]).map(Number).filter(Number.isInteger),
    });
  }
  // display_col is class-wide (shaman 2026-12-22: Elemental 1-4, Enhancement 7-10, Restoration 14-17), so shift
  // each tree to start at column 1. Assumes the tree uses its leftmost column somewhere, which every tree checked does.
  const base = Math.min(...nodes.map((n) => n.col));
  for (const n of nodes) n.col -= base - 1;
  nodes.sort((a, b) => a.row - b.row || a.col - b.col);
  const unplaced = [...chosen].filter(([id]) => !seen.has(id)).map(([, v]) => v);
  return { name, specId, points, rows: Math.max(0, ...nodes.map((n) => n.row)), cols: Math.max(4, ...nodes.map((n) => n.col)), nodes, unplaced };
}

/** The candidate mapper's view of one spec group (lib/character.ts). */
export type ProfileGroup = { active: boolean; split: string; trees: { name: string; specId: number | null; points: number; talents: { id: number | null; name: string; rank: number; description: string }[] }[] };

/** All of a class's trees for one spec group: every spec of the class (from the index, so a tree with no points
 *  still shows), in index order, each with that group's ranks. `trees` maps spec id -> static tree JSON. */
export function layoutGroup(group: ProfileGroup, specs: { specId: number; name: string }[], trees: Map<number, J>): TalentTree[] {
  const bySpec = new Map(group.trees.filter((t) => t.specId != null).map((t) => [t.specId!, t]));
  const order = specs.length ? specs : [...bySpec.values()].map((t) => ({ specId: t.specId!, name: t.name }));
  return order.map(({ specId, name }) => {
    const s = bySpec.get(specId);
    const chosen = new Map<number, { rank: number; name: string; description: string }>();
    for (const t of s?.talents ?? []) if (t.id != null) chosen.set(t.id, { rank: t.rank, name: t.name, description: t.description });
    return layoutTree(trees.get(specId) ?? {}, s?.name ?? name, specId, s?.points ?? 0, chosen);
  });
}

/** The class's specs from the index, in index order: entries whose tree id matches the tree of any known spec. */
export function classSpecs(index: J, anySpecId: number): { specId: number; name: string }[] {
  const tree = treeIdForSpec(index, anySpecId);
  if (tree == null) return [];
  const out: { specId: number; name: string }[] = [];
  for (const t of (index?.spec_talent_trees ?? []) as J[]) {
    const m = TREE_HREF.exec(String(t?.key?.href ?? ""));
    if (m && Number(m[1]) === tree) out.push({ specId: Number(m[2]), name: String(t.name ?? "?") });
  }
  return out;
}
