import assert from "node:assert/strict";
import test from "node:test";
import {
  combatNeedsPathfinder,
  combatProgressExpired,
  combatRetryCooldown
} from "../src/server/combat.js";
import { MinecraftBotController } from "../src/server/minecraft-bot.js";

test("combat uses pathfinding when a hostile is at a different height", () => {
  assert.equal(combatNeedsPathfinder(2, 2), true);
  assert.equal(combatNeedsPathfinder(3.2, 0), true);
  assert.equal(combatNeedsPathfinder(2.3, 0.5), false);
});

test("combat disengages when pathfinding makes no progress", () => {
  assert.equal(combatProgressExpired(5000, 0, 6, 0), true);
  assert.equal(combatProgressExpired(5000, 0, 2, 0.5), false);
  assert.equal(combatProgressExpired(3000, 0, 6, 3), false);
});

test("a living hostile receives a retry cooldown instead of immediately relocking combat", () => {
  assert.equal(combatRetryCooldown(false, 0), 900);
  assert.equal(combatRetryCooldown(true, 0), 3500);
  assert.equal(combatRetryCooldown(true, 1), 6500);
});

test("combat gives a vertically separated target to Pathfinder", async () => {
  const vector = (x, y, z) => ({
    x, y, z,
    distanceTo(other) { return Math.hypot(x - other.x, y - other.y, z - other.z); }
  });
  const target = { id: 2, name: "zombie", health: 20, isValid: true, position: vector(1, 3, 0) };
  const goals = [];
  class GoalFollow {
    constructor(entity, range) { this.entity = entity; this.range = range; }
  }
  const controller = new MinecraftBotController({ mcCombatAggression: 1 }, { publish() {} });
  controller.pathfinderApi = { goals: { GoalFollow } };
  controller.configureMovements = () => {};
  controller.equipBestArmor = async () => false;
  controller.bot = {
    entity: { position: vector(0, 0, 0), onGround: true },
    entities: { 2: target },
    inventory: { items: () => [] },
    pathfinder: {
      goal: null,
      setGoal(goal) {
        this.goal = goal;
        if (goal) {
          goals.push(goal);
          target.isValid = false;
        }
      }
    },
    health: 20,
    vehicle: null,
    clearControlStates() {}
  };

  await controller.engageHostile(target, { force: true });
  assert.equal(goals.length, 1);
  assert.equal(goals[0].entity, target);
  assert.equal(goals[0].range, 0.8);
});
