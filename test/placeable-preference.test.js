import assert from "node:assert/strict";
import test from "node:test";
import { isNaturallyObtainedBlock, placeableItemScore } from "../src/server/minecraft-bot.js";

test("raw naturally obtained blocks are distinguished from processed blocks", () => {
  for (const name of ["oak_log", "dirt", "stone", "diamond_ore", "oak_leaves", "netherrack"]) {
    assert.equal(isNaturallyObtainedBlock(name), true, name);
  }
  for (const name of ["oak_planks", "stone_bricks", "glass", "white_concrete", "chiseled_deepslate"]) {
    assert.equal(isNaturallyObtainedBlock(name), false, name);
  }
});

test("processed placeable blocks have a higher placement score", () => {
  assert.ok(placeableItemScore("oak_planks") > placeableItemScore("oak_log"));
  assert.ok(placeableItemScore("stone_bricks") > placeableItemScore("stone"));
  assert.ok(placeableItemScore("glass") > placeableItemScore("dirt"));
});
