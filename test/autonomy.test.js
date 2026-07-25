import assert from "node:assert/strict";
import test from "node:test";
import { Behavior, chooseAutonomousDecision, chooseGestureResponse } from "../src/server/autonomy.js";

test("生存与环境需求优先于玩家社交状态", () => {
  assert.equal(chooseAutonomousDecision({ health: 6, food: 4, playerDistance: 2 }).action, Behavior.EVADING);
  assert.equal(chooseAutonomousDecision({ health: 20, food: 8, playerDistance: 2, newContact: true }).action, Behavior.EATING);
  assert.equal(chooseAutonomousDecision({ health: 20, food: 8, hasFood: false, playerDistance: Infinity }).action, Behavior.IDLE);
  assert.equal(chooseAutonomousDecision({ health: 20, food: 20, raining: true, playerDistance: 2 }).action, Behavior.IDLE);
});

test("玩家状态只作为决策输入而不是直接命令", () => {
  assert.equal(chooseAutonomousDecision({ playerDistance: 2, approachingSpeed: 1 }).action, Behavior.INSPECTING);
  assert.equal(chooseAutonomousDecision({ playerDistance: 4, newContact: true }).action, Behavior.GREETING);
  assert.equal(chooseAutonomousDecision({ playerDistance: 10, bondSeconds: 30, playerMovingSpeed: .4 }).action, Behavior.FOLLOWING);
  assert.equal(chooseAutonomousDecision({ playerDistance: 24, followRadius: 32, bondSeconds: 30 }).action, Behavior.FOLLOWING);
  assert.equal(chooseAutonomousDecision({ playerDistance: Infinity, idleSeconds: 20 }).action, Behavior.WANDERING);
});

test("明显互动会亲近，但静止且没有对视时不保持互动状态", () => {
  const interested = chooseAutonomousDecision({
    health: 20,
    food: 20,
    playerDistance: 6,
    reactionRadius: 5,
    interactionIntent: 2.2
  });
  const stationary = chooseAutonomousDecision({
    health: 20,
    food: 20,
    playerDistance: 4,
    reactionRadius: 5,
    playerStationarySeconds: 4
  });
  assert.equal(interested.action, Behavior.INSPECTING);
  assert.equal(stationary.action, Behavior.IDLE);
  assert.notEqual(interested.action, Behavior.CAUTIOUS);
});

test("只有玩家看向 Bot 时才保持相互观察", () => {
  assert.equal(chooseAutonomousDecision({ playerDistance: 3, playerLookingAtBot: true }).action, Behavior.OBSERVING);
  assert.equal(chooseAutonomousDecision({ playerDistance: 3, playerLookingAtBot: false }).action, Behavior.IDLE);
});

test("同一个玩家动作可能被回应也可能被忽略", () => {
  assert.equal(chooseGestureResponse("wave", { distance: 3, bondSeconds: 0 }, .2).action, Behavior.GREETING);
  assert.equal(chooseGestureResponse("wave", { distance: 3, bondSeconds: 0 }, .9).action, Behavior.OBSERVING);
  assert.equal(chooseGestureResponse("jump", { distance: 3, bondSeconds: 10 }, .9).action, Behavior.PLAYING);
  assert.equal(chooseGestureResponse("jump", { distance: 3, health: 6 }, .1).action, Behavior.OBSERVING);
});
