/**
 * Selects a useful autonomous world action from inventory and nearby resources.
 * This function is pure so progression rules remain deterministic in tests;
 * randomness only breaks ties once basic survival progression is satisfied.
 */
export function chooseWorldAction(state, randomValue = Math.random()) {
  const {
    logs = 0,
    planks = 0,
    sticks = 0,
    craftingTables = 0,
    hasPlacedTable = false,
    hasPickaxe = false,
    cobblestone = 0,
    placeableBlocks = 0,
    nearbyLog = false,
    nearbyStone = false
  } = state;

  if (logs < 3 && nearbyLog) return { action: "mine_log", reason: "need_wood" };
  if (planks < 8 && logs > 0) return { action: "craft_planks", reason: "need_planks" };
  if (!hasPlacedTable && craftingTables < 1 && planks >= 4) return { action: "craft_table", reason: "need_crafting_table" };
  if (!hasPlacedTable && craftingTables > 0) return { action: "place_table", reason: "need_workspace" };
  if (sticks < 4 && planks >= 2) return { action: "craft_sticks", reason: "need_sticks" };
  if (!hasPickaxe && planks >= 3 && sticks >= 2 && hasPlacedTable) {
    return { action: "craft_pickaxe", reason: "need_pickaxe" };
  }
  if (hasPickaxe && cobblestone < 12 && nearbyStone) return { action: "mine_stone", reason: "need_stone" };

  if (placeableBlocks >= 16 && randomValue < .2) return { action: "place_block", reason: "spontaneous_building" };
  if (nearbyLog && randomValue < .48) return { action: "mine_log", reason: "stockpile_wood" };
  if (hasPickaxe && nearbyStone && randomValue < .72) return { action: "mine_stone", reason: "stockpile_stone" };
  return { action: "micro_action", reason: "humanlike_idle" };
}

export function summarizeInventory(items) {
  const count = (predicate) => items.filter(predicate).reduce((sum, item) => sum + item.count, 0);
  return {
    logs: count((item) => /(_log|_stem)$/.test(item.name)),
    planks: count((item) => item.name.endsWith("_planks")),
    sticks: count((item) => item.name === "stick"),
    craftingTables: count((item) => item.name === "crafting_table"),
    hasPickaxe: items.some((item) => item.name.endsWith("_pickaxe")),
    cobblestone: count((item) => item.name === "cobblestone"),
    placeableBlocks: count((item) => ["cobblestone", "dirt"].includes(item.name) || item.name.endsWith("_planks"))
  };
}

export function chooseOpenWorldAction(context, randomValue = Math.random()) {
  const candidates = [];
  const add = (action, weight = 1) => {
    if (Number(weight) > 0) candidates.push({ action, weight: Number(weight) });
  };
  if (context.hasInteractiveBlock) add("interact_block", 2);
  if (context.hasContainer && context.inventoryItems > 3) add("container_store", 2);
  if (context.hasContainer && context.freeSlots > 3) add("container_withdraw");
  if (context.hasDroppableItem && context.hasPlayerToGift) add("toss_item");
  if (context.hasUsableItem) add("use_item");
  if (context.hasPlaceableItem) add("place_random", 2 * frequency(context.placementFrequency));
  if (context.hasMineableBlock) add("mine_random", 2 * frequency(context.miningFrequency));
  if (context.hasCraftingTable) add("craft_random");
  if (context.hasBedAtNight) add("sleep");
  if (context.hasNearbyEntity) add("interact_entity", 2);
  if (context.hasArmor) add("equip_armor");
  add("micro_action", 2);
  const total = candidates.reduce((sum, candidate) => sum + candidate.weight, 0);
  let cursor = Math.min(.999999, Math.max(0, Number(randomValue) || 0)) * total;
  for (const candidate of candidates) {
    cursor -= candidate.weight;
    if (cursor < 0) return candidate.action;
  }
  return "micro_action";
}

function frequency(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.min(3, Math.max(0, numeric)) : 1;
}
