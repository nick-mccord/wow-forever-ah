# Recipe sources (2026-12-08)

Tried in the order the brief gave; stopped at the first that worked.

1. **Battle.net Game Data API — used.** `/data/wow/profession/index` in `static-forever-us` returns 200 and resolves to `static-1.60.1_70399-forever-us` (same data when that namespace is named directly). 13 professions (incl. `2933 Test Profession [DNT]`). Each crafting profession has one skill tier whose categories list recipe refs; `/data/wow/recipe/{id}` gives `reagents[{reagent, quantity}]`, `crafted_item` and `crafted_quantity`. Recipe ids are Battle.net recipe ids, not spell ids (`/recipe/17571`, the Mongoose spell id, is 404; `/spell/{id}` is 404 too). `static-classic1x-us` has no professions (404). The skill tier's `minimum/maximum_skill_level` (e.g. 1–75 for Alchemy) is not the per-recipe skill, and recipes carry no skill level.
2. **wago.tools DB2 via wow-forever-kb — used for skill level only.** The local `data/sources/forever-kb/wow_forever.db` (wago.tools export, product `wowf`, build 1.60.1.71309) has `item_sources` rows of kind `crafted` with profession, required skill and spell id, but no reagents. Joined on crafted item + profession name. No extra downloads were needed, so SpellReagents/SpellEffect were not fetched.
3. **vmangos/cmangos — not needed.**

Learned-from: the kb's "learned from recipe/trainer" field says "recipe" for 2,337 of 2,369 rows, which is not right for vanilla, so it is ignored. Instead, a recipe counts as `recipe-item` when an item named `Recipe:/Pattern:/Plans:/Formula:/Schematic:/Manual: <recipe name>` exists in items.json, else `trainer` (presumed).

Vendor-sold reagents: items.json `source_types` contains `vendor` and `buy_price_copper` > 0.
