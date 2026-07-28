const HOSTILE_NAMES = new Set([
  "zombie", "zombie_villager", "husk", "drowned",
  "skeleton", "stray", "bogged", "wither_skeleton",
  "creeper", "spider", "cave_spider", "witch",
  "pillager", "vindicator", "evoker", "vex", "ravager",
  "slime", "magma_cube", "phantom", "silverfish", "endermite",
  "guardian", "elder_guardian", "shulker", "blaze", "ghast",
  "hoglin", "zoglin", "piglin_brute", "breeze", "warden", "wither"
]);

const MATERIAL_SCORE = {
  leather: 1,
  golden: 2,
  chainmail: 3,
  iron: 4,
  turtle: 4.2,
  diamond: 5,
  netherite: 6
};

export function isHostileMobName(name = "") {
  const normalized = String(name)
    .toLowerCase()
    .replace(/^minecraft:/, "")
    .replace(/[\s-]+/g, "_");
  return HOSTILE_NAMES.has(normalized);
}

export function armorSlotForItem(name = "") {
  if (name === "turtle_helmet" || name.endsWith("_helmet")) return "head";
  if (name.endsWith("_chestplate")) return "torso";
  if (name.endsWith("_leggings")) return "legs";
  if (name.endsWith("_boots")) return "feet";
  return null;
}

export function armorScore(name = "") {
  const slot = armorSlotForItem(name);
  if (!slot) return 0;
  const material = Object.keys(MATERIAL_SCORE).find((key) => name.startsWith(`${key}_`));
  const materialScore = MATERIAL_SCORE[material] || 0;
  const slotWeight = { head: .03, torso: .04, legs: .02, feet: .01 }[slot] || 0;
  return materialScore + slotWeight;
}

export function weaponScore(name = "") {
  const material = ["wooden", "golden", "stone", "iron", "diamond", "netherite"]
    .find((key) => name.startsWith(`${key}_`));
  const materialScore = { wooden: 1, golden: 1.1, stone: 2, iron: 3, diamond: 4, netherite: 5 }[material] || 0;
  if (name.endsWith("_sword")) return materialScore + 3;
  if (name.endsWith("_axe")) return materialScore + 2.2;
  if (name === "trident") return 7.5;
  return 0;
}

export function chooseBestWeapon(items = []) {
  return items
    .filter((item) => weaponScore(item?.name) > 0)
    .sort((a, b) => weaponScore(b.name) - weaponScore(a.name))[0] || null;
}

export function chooseArmorUpgrades(items = [], equipped = {}) {
  const upgrades = [];
  for (const destination of ["head", "torso", "legs", "feet"]) {
    const currentScore = armorScore(equipped[destination]?.name);
    const best = items
      .filter((item) => armorSlotForItem(item?.name) === destination && armorScore(item.name) > currentScore)
      .sort((a, b) => armorScore(b.name) - armorScore(a.name))[0];
    if (best) upgrades.push({ destination, item: best });
  }
  return upgrades;
}

export function combatNeedsPathfinder(distance, verticalGap) {
  return Number(distance) > 2.65 || Number(verticalGap) > 1.25;
}

export function combatProgressExpired(now, lastProgressAt, distance, verticalGap, timeoutMs = 4200) {
  return Number(now) - Number(lastProgressAt) > timeoutMs &&
    (Number(distance) > 3 || Number(verticalGap) > 1.35);
}

export function combatRetryCooldown(targetAlive, randomValue = Math.random()) {
  if (!targetAlive) return 900;
  const value = Math.min(1, Math.max(0, Number(randomValue) || 0));
  return 3500 + value * 3000;
}
