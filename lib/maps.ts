// Classic uiMapIDs for open-world zones. Forever-only maps (e.g. 2482, 2521, 2548) and instances
// are not listed: they show as "map <id>" and get no default pace, since a dungeon "kill" isn't a
// repeatable open-world pull.
export const ZONES: Record<number, string> = {
  1411: "Durotar", 1412: "Mulgore", 1413: "The Barrens", 1416: "Alterac Mountains", 1417: "Arathi Highlands",
  1418: "Badlands", 1419: "Blasted Lands", 1420: "Tirisfal Glades", 1421: "Silverpine Forest",
  1422: "Western Plaguelands", 1423: "Eastern Plaguelands", 1424: "Hillsbrad Foothills", 1425: "The Hinterlands",
  1426: "Dun Morogh", 1427: "Searing Gorge", 1428: "Burning Steppes", 1429: "Elwynn Forest", 1430: "Deadwind Pass",
  1431: "Duskwood", 1432: "Loch Modan", 1433: "Redridge Mountains", 1434: "Stranglethorn Vale",
  1435: "Swamp of Sorrows", 1436: "Westfall", 1437: "Wetlands", 1438: "Teldrassil", 1439: "Darkshore",
  1440: "Ashenvale", 1441: "Thousand Needles", 1442: "Stonetalon Mountains", 1443: "Desolace", 1444: "Feralas",
  1445: "Dustwallow Marsh", 1446: "Tanaris", 1447: "Azshara", 1448: "Felwood", 1449: "Un'Goro Crater",
  1450: "Moonglade", 1451: "Silithus", 1452: "Winterspring",
};

// Non-open-world maps we can name. Kept apart from ZONES so they get no default pace (isOpenWorld stays ZONES-only).
export const OTHER_MAPS: Record<number, string> = {
  213: "Ragefire Chasm", 1453: "Stormwind City", 1454: "Orgrimmar", 1455: "Ironforge", 1456: "Thunder Bluff",
  1457: "Darnassus", 1458: "Undercity", 2482: "Mount Hyjal", // 2482: inferred from mob names (Hyjal Bear/Stag/Owl); unconfirmed
};
// Continents: too coarse to be a useful zone, so a kb zone is preferred when one is known.
export const CONTINENTS: Record<number, string> = { 1414: "Kalimdor", 1415: "Eastern Kingdoms" };
// 2521, 2548, 2652 are Forever-only maps whose mobs span unrelated kb zones, so they stay "map <id>".

// uiMapID -> Wowhead AreaTable ID (Wowhead /zone=<id>). All from AreaTable knowledge; the ones marked
// "unsure" in the comment should be eyeballed once against wowhead.com/forever/zone=<id>.
export const WOWHEAD_ZONE: Record<number, number> = {
  1411: 14, 1412: 215, 1413: 17, 1416: 36, 1417: 45, 1418: 3, 1419: 4, 1420: 85, 1421: 130, 1422: 28, 1423: 139,
  1424: 267, 1425: 47, 1426: 1, 1427: 51, 1428: 46, 1429: 12, 1430: 41, 1431: 10, 1432: 38, 1433: 44, 1434: 33,
  1435: 8, 1436: 40, 1437: 11, 1438: 141, 1439: 148, 1440: 331, 1441: 400, 1442: 406, 1443: 405, 1444: 357,
  1445: 15, 1446: 440, 1447: 16, 1448: 361, 1449: 490, 1450: 493, 1451: 1377, 1452: 618,
  213: 2437, 1453: 1519, 1454: 1637, 1455: 1537, 1456: 1638, 1457: 1657, 1458: 1497,
  2482: 616, // unsure: retail Mount Hyjal id; Forever's own zone id may differ
};
export const wowheadZone = (mapId: number): number | null => WOWHEAD_ZONE[mapId] ?? null;

export const zoneName = (mapId: number): string => ZONES[mapId] ?? OTHER_MAPS[mapId] ?? CONTINENTS[mapId] ?? `map ${mapId}`;

/** Zone for a mob: a specific named map wins; otherwise (no map, continent, unnamed Forever map) the kb zone; else the map label. */
export function resolveZone(mapId: number | null, kbZone?: string | null): string | null {
  const named = mapId != null && (mapId in ZONES || mapId in OTHER_MAPS);
  if (named) return zoneName(mapId!);
  if (kbZone) return kbZone;
  return mapId == null ? null : zoneName(mapId);
}

/** Display name: dataset name, else kb name, else "unnamed". The key stays "<name> (<npcId>)". */
export function resolveMobName(datasetName?: string | null, kbName?: string | null): string {
  return datasetName?.trim() || kbName?.trim() || "unnamed";
}
export const sourceKey = (name: string, npcId: number | string): string => `${name} (${npcId})`;
export const isOpenWorld = (mapId: number): boolean => mapId in ZONES;
