import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/server/config.js";

test("loads standalone bot defaults", () => {
  const config = loadConfig({});
  assert.equal(config.mcHost, "localhost");
  assert.equal(config.mcPort, 25565);
  assert.equal(config.mcAutoConnect, true);
  assert.equal(config.mcAutonomy, true);
  assert.equal(config.botDebugMode, false);
  assert.equal(config.botDebugPrefix, "!bot");
  assert.equal(Object.keys(config).some((key) => /^(pet|live2d)/i.test(key)), false);
});

test("limits configurable behavior ranges", () => {
  const config = loadConfig({
    MC_FOLLOW_RADIUS: "48",
    MC_INTERACTION_FREQUENCY: "0.5",
    MC_MINING_FREQUENCY: "1.7",
    MC_PLACEMENT_FREQUENCY: "0.25",
    MC_COMBAT_AGGRESSION: "1.4",
    MC_INVENTORY_RELIEF_SLOTS: "3",
    BOT_DEBUG_MODE: "true",
    BOT_DEBUG_PREFIX: "!debug"
  });

  assert.equal(config.mcFollowRadius, 48);
  assert.equal(config.mcInteractionFrequency, 0.5);
  assert.equal(config.mcMiningFrequency, 1.7);
  assert.equal(config.mcPlacementFrequency, 0.25);
  assert.equal(config.mcCombatAggression, 1.4);
  assert.equal(config.mcInventoryReliefSlots, 3);
  assert.equal(config.botDebugMode, true);
  assert.equal(config.botDebugPrefix, "!debug");
  assert.equal(loadConfig({ MC_INTERACTION_FREQUENCY: "99" }).mcInteractionFrequency, 3);
});
