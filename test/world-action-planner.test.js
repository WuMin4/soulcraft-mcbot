import assert from "node:assert/strict";
import test from "node:test";
import { chooseOpenWorldAction, chooseWorldAction, summarizeInventory } from "../src/server/world-action-planner.js";
import { armorScore, chooseArmorUpgrades, chooseBestWeapon, isHostileMobName } from "../src/server/combat.js";
import { createStructureOffsets, isUnimportantInventoryItem } from "../src/server/minecraft-bot.js";

test("自主资源循环按合理顺序推进", () => {
  assert.equal(chooseWorldAction({ nearbyLog: true }).action, "mine_log");
  assert.equal(chooseWorldAction({ logs: 3 }).action, "craft_planks");
  assert.equal(chooseWorldAction({ logs: 0, planks: 8 }).action, "craft_table");
  assert.equal(chooseWorldAction({ planks: 8, craftingTables: 1 }).action, "place_table");
  assert.equal(chooseWorldAction({ planks: 8, craftingTables: 0, hasPlacedTable: true }).action, "craft_sticks");
  assert.equal(chooseWorldAction({ planks: 8, craftingTables: 0, hasPlacedTable: true, sticks: 4 }).action, "craft_pickaxe");
});

test("Bot 识别敌对生物并选择最好的近战武器", () => {
  assert.equal(isHostileMobName("zombie"), true);
  assert.equal(isHostileMobName("creeper"), true);
  assert.equal(isHostileMobName("Wither Skeleton"), true);
  assert.equal(isHostileMobName("cow"), false);
  assert.equal(chooseBestWeapon([
    { name: "stone_sword" },
    { name: "iron_axe" },
    { name: "diamond_sword" }
  ]).name, "diamond_sword");
});

test("Bot 只会穿上比当前更好的各部位盔甲", () => {
  const upgrades = chooseArmorUpgrades([
    { name: "diamond_helmet" },
    { name: "golden_chestplate" },
    { name: "iron_leggings" },
    { name: "leather_boots" }
  ], {
    head: { name: "iron_helmet" },
    torso: { name: "leather_chestplate" },
    legs: null,
    feet: { name: "iron_boots" }
  });
  assert.deepEqual(upgrades.map(({ destination, item }) => [destination, item.name]), [
    ["head", "diamond_helmet"],
    ["torso", "golden_chestplate"],
    ["legs", "iron_leggings"]
  ]);
  assert.ok(armorScore("netherite_chestplate") > armorScore("diamond_chestplate"));
});

test("背包整理只选择低价值物品并保护装备、食物和稀有资源", () => {
  assert.equal(isUnimportantInventoryItem({ name: "rotten_flesh", count: 2 }), true);
  assert.equal(isUnimportantInventoryItem({ name: "dirt", count: 32 }), true);
  assert.equal(isUnimportantInventoryItem({ name: "dirt", count: 4 }), false);
  assert.equal(isUnimportantInventoryItem({ name: "diamond", count: 3 }), false);
  assert.equal(isUnimportantInventoryItem({ name: "iron_sword", count: 1 }), false);
  assert.equal(isUnimportantInventoryItem({ name: "bread", count: 8 }, { bread: {} }), false);
});

test("开放动作池只从当前可执行能力中随机选择", () => {
  const context = {
    hasInteractiveBlock: true,
    hasContainer: true,
    inventoryItems: 8,
    freeSlots: 10,
    hasDroppableItem: true,
    hasUsableItem: true,
    hasPlaceableItem: true,
    hasMineableBlock: true,
    hasCraftingTable: true
  };
  const outputs = new Set([0, .2, .4, .6, .8, .99].map((value) => chooseOpenWorldAction(context, value)));
  assert.ok(outputs.size >= 4);
  assert.equal(chooseOpenWorldAction({}, 0), "micro_action");
  assert.notEqual(chooseOpenWorldAction({ hasDroppableItem: true }, 0), "toss_item");
  assert.equal(chooseOpenWorldAction({ hasDroppableItem: true, hasPlayerToGift: true }, 0), "toss_item");
  assert.equal(chooseOpenWorldAction({ hasMineableBlock: true, miningFrequency: 0 }, 0), "micro_action");
  assert.equal(chooseOpenWorldAction({ hasPlaceableItem: true, placementFrequency: 0 }, 0), "micro_action");
});

test("拥有工作台和材料后制作工具并采石", () => {
  assert.equal(chooseWorldAction({ planks: 8, craftingTables: 0, hasPlacedTable: true, sticks: 0 }).action, "craft_sticks");
  assert.equal(chooseWorldAction({ planks: 8, craftingTables: 1, hasPlacedTable: true, sticks: 0 }).action, "craft_sticks");
  assert.equal(chooseWorldAction({ planks: 8, craftingTables: 1, hasPlacedTable: true, sticks: 4 }).action, "craft_pickaxe");
  assert.equal(chooseWorldAction({ planks: 8, craftingTables: 1, hasPlacedTable: true, sticks: 4, hasPickaxe: true, nearbyStone: true }).action, "mine_stone");
});

test("背包摘要识别原料、工具和可放置方块", () => {
  assert.deepEqual(summarizeInventory([
    { name: "oak_log", count: 3 },
    { name: "oak_planks", count: 8 },
    { name: "stick", count: 4 },
    { name: "wooden_pickaxe", count: 1 },
    { name: "cobblestone", count: 12 }
  ]), {
    logs: 3,
    planks: 8,
    sticks: 4,
    craftingTables: 0,
    hasPickaxe: true,
    cobblestone: 12,
    placeableBlocks: 20
  });
});

test("随机结构模板尺寸受限且包含规则方块序列", () => {
  for (const [kind, width, depth, height, maxCount] of [
    ["arch", 4, 3, 4, 24],
    ["courtyard", 4, 4, 4, 40],
    ["terrace", 4, 4, 3, 28],
    ["obelisk", 3, 3, 4, 36],
    ["zigzag", 4, 4, 3, 24]
  ]) {
    const offsets = createStructureOffsets(kind, width, depth, height);
    assert.ok(offsets.length >= 8 && offsets.length <= maxCount);
    assert.equal(new Set(offsets.map(({ x, y, z }) => `${x},${y},${z}`)).size, offsets.length);
    assert.ok(offsets.every(({ x, y, z }) => x >= 0 && x < width && y >= 0 && y < height && z >= 0 && z < depth));
  }
});
